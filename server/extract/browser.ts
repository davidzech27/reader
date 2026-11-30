/**
 * Headless Chromium (Playwright, pre-installed globally) used for
 *   (a) measuring the source site's computed theme, and
 *   (b) rendering JS-only pages when the plain fetch is not article-like.
 *
 * Security/networking design: Chromium never talks to the network itself. Every request is
 * intercepted and fulfilled by Node through safeFetch(), so the SSRF guard, the redirect
 * re-validation and the env proxy (NODE_USE_ENV_PROXY/HTTPS_PROXY) apply to browser traffic
 * exactly as they do to the fast path. As a backstop the browser is launched with a dead proxy
 * (and loopback bypass disabled) so anything that escapes interception (WebSocket, WebRTC…) fails.
 */
import { createRequire } from 'node:module';
import { BROWSER_UA, readCapped, safeFetch } from './net.ts';

const require = createRequire(import.meta.url);

export interface CapturedSheet { url: string; text: string }

export interface PageSession {
  page: any;
  /** Stylesheets the page loaded (final URL + text), for static @font-face parsing. */
  sheets: CapturedSheet[];
}

export interface PageOptions {
  url: string;
  /** Already-fetched main document: served to the browser instead of fetching it twice. */
  prefetched?: { bytes: Uint8Array; contentType: string };
  /** false = theme-only pass (CSS, no scripts): fast and deterministic. true = full render. */
  javaScript: boolean;
  timeoutMs?: number;
}

let browserPromise: Promise<any> | null = null;

async function getBrowser(): Promise<any> {
  if (!browserPromise) {
    browserPromise = (async () => {
      const { chromium } = require('playwright'); // resolved via NODE_PATH (global install)
      const browser = await chromium.launch({
        proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
      });
      browser.on('disconnected', () => {
        browserPromise = null;
      });
      return browser;
    })();
    browserPromise.catch(() => {
      browserPromise = null;
    });
  }
  return browserPromise;
}

export async function closeBrowser(): Promise<void> {
  const p = browserPromise;
  browserPromise = null;
  if (p) await p.then((b) => b.close()).catch(() => {});
}

/** Start Chromium ahead of the first request (saves the launch time on a cold extract). */
export function warmBrowser(): void {
  getBrowser().catch((e) => console.warn('[browser] launch failed:', e?.message ?? e));
}

// Small semaphore: Chromium pages are memory-hungry.
const MAX_PAGES = 3;
let active = 0;
const waiters: (() => void)[] = [];
async function acquire(): Promise<void> {
  if (active < MAX_PAGES) {
    active++;
    return;
  }
  await new Promise<void>((r) => waiters.push(r));
}
function release(): void {
  const next = waiters.shift();
  if (next) next();
  else active--;
}

const MAX_SUBRESOURCE_BYTES = 4 * 1024 * 1024;
const MAX_REQUESTS = 200;

export async function withPage<T>(opts: PageOptions, fn: (s: PageSession) => Promise<T>): Promise<T> {
  await acquire();
  let context: any;
  try {
    const browser = await getBrowser();
    context = await browser.newContext({
      javaScriptEnabled: opts.javaScript,
      userAgent: BROWSER_UA,
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      colorScheme: 'light',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const sheets: CapturedSheet[] = [];
    const allowed = new Set(opts.javaScript ? ['document', 'stylesheet', 'script', 'xhr', 'fetch'] : ['document', 'stylesheet']);
    let served = false;
    let count = 0;

    await context.route('**/*', async (route: any) => {
      try {
        const req = route.request();
        const type: string = req.resourceType();
        const url: string = req.url();
        const method: string = req.method();
        if (!/^https?:/i.test(url) || !allowed.has(type)) return await route.abort();
        const isMain = type === 'document' && req.frame() === page.mainFrame();
        if (type === 'document' && !isMain) return await route.abort(); // embeds are not needed here
        if (isMain && !served && opts.prefetched && method === 'GET') {
          served = true;
          return await route.fulfill({
            status: 200,
            headers: { 'content-type': opts.prefetched.contentType || 'text/html' },
            body: Buffer.from(opts.prefetched.bytes),
          });
        }
        if (++count > MAX_REQUESTS) return await route.abort();
        if (method === 'OPTIONS') {
          return await route.fulfill({
            status: 204,
            headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' },
          });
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
        const body = await readCapped(res, isMain ? 6 * 1024 * 1024 : MAX_SUBRESOURCE_BYTES, isMain);
        if (type === 'stylesheet' && res.ok) sheets.push({ url: finalUrl.href, text: new TextDecoder().decode(body) });
        const status = res.status === 204 || res.status === 304 ? 200 : res.status;
        await route.fulfill({
          status,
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

    const timeout = opts.timeoutMs ?? (opts.javaScript ? 20_000 : 8_000);
    // A slow stylesheet/script must not sink the whole pass: on timeout we use what has loaded.
    await page.goto(opts.url, { waitUntil: 'load', timeout }).catch((e: any) => {
      if (!/Timeout/i.test(String(e?.message))) throw e;
    });
    return await fn({ page, sheets });
  } finally {
    await context?.close().catch(() => {});
    release();
  }
}
