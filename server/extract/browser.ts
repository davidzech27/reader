/**
 * Pages are loaded in a headless Chromium (Playwright) that the server starts itself: scripts run, so
 * client-rendered pages work, and the site's real colours and fonts can be measured. There are no logins:
 * every page is read as a signed-out visitor.
 *
 * Chromium never talks to the network itself. Every request is intercepted and answered by the server through
 * safeFetch(), so the private-address guard, the redirect re-validation and any HTTPS proxy from the
 * environment apply to browser traffic exactly as they do to a plain fetch. As a backstop the browser is
 * launched with a dead proxy, so anything that escapes interception (WebSocket, WebRTC…) fails.
 *
 * Setup: `bunx playwright install chromium` once. CHROMIUM_PATH points at another Chromium/Chrome binary.
 */
import { BROWSER_UA, readCapped, safeFetch } from './net.ts';

export interface CapturedSheet { url: string; text: string }

/** The slice of a browser page the extraction code uses. */
export interface ReaderPage {
  /** Evaluate a JavaScript expression (JSON-serialisable result) in the page. */
  evaluate(expression: string): Promise<any>;
  /** Serialised DOM as it is now, after scripts ran. */
  content(): Promise<string>;
  /** Address after redirects. */
  url(): Promise<string>;
}

export interface PageSession {
  page: ReaderPage;
  /** Stylesheets the page loaded (final URL + text), for static @font-face parsing. */
  loadSheets(): Promise<CapturedSheet[]>;
}

export interface PageOptions {
  url: string;
  timeoutMs?: number;
}

export class BrowserError extends Error {
  constructor(message: string, readonly reason: 'not_installed' | 'failed') { super(message); }
}

const MAX_PAGES = 2; // at most two articles load at once
const MAX_REQUESTS = 250;
const MAX_MAIN_BYTES = 6 * 1024 * 1024;
const MAX_SUBRESOURCE_BYTES = 4 * 1024 * 1024;
const MAX_SHEETS = 24;
/** What a page needs to render its text and styling. Images, media and fonts are never fetched here. */
const ALLOWED = new Set(['document', 'stylesheet', 'script', 'xhr', 'fetch']);

let browserPromise: Promise<any> | null = null;

function getBrowser(): Promise<any> {
  if (!browserPromise) {
    browserPromise = (async () => {
      let chromium: any;
      try { ({ chromium } = await import('playwright')); }
      catch { throw new BrowserError('The "playwright" package is not installed. Run `bun install`.', 'not_installed'); }
      try {
        const browser = await chromium.launch({
          executablePath: process.env.CHROMIUM_PATH || undefined,
          proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
        });
        browser.on('disconnected', () => { browserPromise = null; });
        return browser;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        throw /Executable doesn't exist|playwright install|ENOENT/i.test(msg)
          ? new BrowserError('Chromium is not installed. Run `bunx playwright install chromium` (or set CHROMIUM_PATH).', 'not_installed')
          : new BrowserError(msg.split('\n')[0], 'failed');
      }
    })();
    browserPromise.catch(() => { browserPromise = null; });
  }
  return browserPromise;
}

let active = 0;
const waiters: (() => void)[] = [];
const acquire = () => new Promise<void>((resolve) => { if (active < MAX_PAGES) { active++; resolve(); } else waiters.push(resolve); });
const release = () => { const next = waiters.shift(); if (next) next(); else active--; };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the page's text has stopped growing (client-rendered pages fill in after load). */
async function settle(page: any, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1;
  while (Date.now() < deadline) {
    const s = await page.evaluate('({ ready: document.readyState, len: document.body ? document.body.innerText.length : 0 })').catch(() => null);
    if (s && s.ready === 'complete' && s.len > 0) {
      if (s.len === lastLen) return;
      lastLen = s.len;
    }
    await sleep(250);
  }
}

/** Open `url` in a fresh headless page, run `fn` against it, and close it. */
export async function withPage<T>(opts: PageOptions, fn: (s: PageSession) => Promise<T>): Promise<T> {
  await acquire();
  let context: any;
  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      userAgent: BROWSER_UA,
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      colorScheme: 'light',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const sheets: CapturedSheet[] = [];
    let count = 0;
    // A main document that redirected: kept so the page can be re-opened at its real address without a second fetch.
    let moved: { url: string; status: number; contentType: string; body: Uint8Array } | null = null;

    await context.route('**/*', async (route: any) => {
      try {
        const req = route.request();
        const type: string = req.resourceType();
        const url: string = req.url();
        const method: string = req.method();
        if (!/^https?:/i.test(url) || !ALLOWED.has(type)) return await route.abort();
        const isMain = type === 'document' && req.frame() === page.mainFrame();
        if (type === 'document' && !isMain) return await route.abort(); // embeds are not needed to read the article
        if (isMain && moved && url === moved.url && method === 'GET') {
          return await route.fulfill({ status: moved.status, headers: { 'content-type': moved.contentType }, body: Buffer.from(moved.body) });
        }
        if (++count > MAX_REQUESTS) return await route.abort();
        if (method === 'OPTIONS') {
          return await route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
        }
        if (method !== 'GET' && method !== 'POST') return await route.abort();
        const h = req.headers();
        const { res, url: finalUrl } = await safeFetch(url, {
          method,
          headers: {
            'user-agent': BROWSER_UA,
            accept: h['accept'],
            'accept-language': 'en-US,en;q=0.9',
            'content-type': method === 'POST' ? h['content-type'] : undefined,
            referer: isMain ? undefined : opts.url,
          },
          body: method === 'POST' ? req.postDataBuffer() : undefined,
          signal: AbortSignal.timeout(isMain ? 15_000 : 8_000),
        });
        const body = await readCapped(res, isMain ? MAX_MAIN_BYTES : MAX_SUBRESOURCE_BYTES, isMain);
        if (type === 'stylesheet' && res.ok && sheets.length < MAX_SHEETS) sheets.push({ url: finalUrl.href, text: new TextDecoder().decode(body) });
        // A redirected main document has to land on its real address, or relative links resolve against the wrong one.
        // (A redirect answered from here would be followed outside interception, so the page is re-opened instead.)
        if (isMain && !moved && finalUrl.href.split('#')[0] !== url.split('#')[0]) {
          moved = { url: finalUrl.href, status: res.status === 204 || res.status === 304 ? 200 : res.status, contentType: res.headers.get('content-type') ?? 'text/html', body };
          return await route.fulfill({ status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><title></title>' });
        }
        await route.fulfill({
          status: res.status === 204 || res.status === 304 ? 200 : res.status,
          headers: {
            'content-type': res.headers.get('content-type') ?? (type === 'stylesheet' ? 'text/css' : 'application/octet-stream'),
            'access-control-allow-origin': '*',
          },
          body: Buffer.from(body),
        });
      } catch {
        await route.abort().catch(() => {});
      }
    });

    const timeout = opts.timeoutMs ?? 20_000;
    // A slow stylesheet or script must not sink the whole page: on timeout we use what has loaded.
    const open = (url: string) => page.goto(url, { waitUntil: 'load', timeout }).catch((e: any) => {
      if (!/Timeout/i.test(String(e?.message))) throw new BrowserError(String(e?.message ?? e).split('\n')[0], 'failed');
    });
    await open(opts.url);
    if (moved) await open((moved as { url: string }).url);
    await settle(page, 4000);
    return await fn({
      page: {
        evaluate: (expression) => page.evaluate(expression),
        content: () => page.content(),
        url: async () => page.url(),
      },
      loadSheets: async () => sheets,
    });
  } finally {
    await context?.close().catch(() => {});
    release();
  }
}

/** Start Chromium ahead of the first request, and say clearly at startup whether it is there. */
export function warmBrowser(): void {
  getBrowser().then(
    () => console.log('  headless browser: ready'),
    (e: Error) => console.warn(`  headless browser: unavailable (${e.message}) Until it is, pages are fetched directly: no scripts, default colours and fonts.`),
  );
}

export async function closeBrowser(): Promise<void> {
  const p = browserPromise;
  browserPromise = null;
  if (p) await p.then((b) => b.close()).catch(() => {});
}
