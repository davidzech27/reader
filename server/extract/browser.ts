/**
 * Pages are loaded in a Chromium (Playwright) that the server starts once and keeps open: one browser with a
 * profile kept on disk (data/browser-profile), one tab per page. Scripts run, so client-rendered pages work, and
 * the site's real colours and fonts can be measured. There are no logins: nothing is ever typed into a page except
 * by the person passing a bot check (below).
 *
 * Chromium makes its own connections, so sites see an ordinary browser and the profile's cookies; but it can only
 * reach the network through guard.ts, which refuses private addresses on every connection (redirects, frames and
 * web sockets included). Images, media and fonts are never fetched; frames only when asked for.
 *
 * Bot checks ("are you human") are for a person to pass, never for this code. When a page shows one, the load waits
 * and the check is offered through pendingChecks / checkPicture / checkInput: the reader's own page shows pictures
 * of the tab and sends the person's taps and typing back. Once passed, the profile remembers it.
 *
 * Setup: `bunx playwright install chromium` once. CHROMIUM_PATH points at another Chromium/Chrome binary.
 * READER_PROFILE moves the profile. READER_BROWSER chooses how the browser runs:
 *   own         (the default) an ordinary Chrome: the Chrome installed on this machine, started as a program of
 *               its own with its own profile (next to the other one), which the reader then attaches to and looks
 *               into. It has no window, so nothing appears on the screen of the machine running the reader; a check
 *               is passed through the reader's own page.
 *   own-window  the same Chrome with its window, for a check that will not pass without one. It is then also a
 *               browser the person can use directly.
 *               For both: READER_CHROME_ARGS adds launch arguments (space separated).
 *               Sites that check for bots turn away a browser that says it is driven by a program, before a person
 *               can do anything. Chrome says so in two ways when the reader is attached: a mark pages can read
 *               (navigator.webdriver), and, without a window, the name "HeadlessChrome". It is started without the
 *               mark and under its plain name, "Chrome", same version. Those are the only things about it that are
 *               not as Chrome would have them, and they are for a reader one person uses at their own pace, with any
 *               check still passed by that person: sites look for them to keep out bulk traffic, which this must
 *               never become. READER_CHROME_UNMARKED=0 leaves both as Chrome has them.
 *   headless    no window, started by Playwright (says it is automated)
 *   window      the same with a real window
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { CheckField, CheckInput, PendingCheck } from '../../shared/contracts.ts';
import path from 'node:path';
import { startGuard } from './guard.ts';
import type { Guard } from './guard.ts';
import { BROWSER_UA, Cancelled } from './net.ts';

export interface CapturedSheet { url: string; text: string }

/** The slice of a browser page (or of one frame in it) the extraction code uses. */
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
  /**
   * For a page that is only a wrapper: loads it again with its frames, and returns the document of the frame that
   * fills most of it (going further in while that one is a wrapper too). Null when no frame does.
   */
  mainFrame(): Promise<ReaderPage | null>;
}

export interface PageOptions {
  url: string;
  timeoutMs?: number;
  /** Stops the load: the tab is closed, its requests are dropped, and the call rejects. */
  signal?: AbortSignal;
  /** The article this page is being loaded for, so a check on it is shown to whoever asked for that article. */
  article?: string;
  /**
   * False for a page that cannot be asking anything of the person: a Wayback copy. If the page it archived was a
   * check, or had one on it, that is a picture of a check, not a check.
   */
  mayCheck?: boolean;
}

export class BrowserError extends Error {
  constructor(message: string, readonly reason: 'not_installed' | 'failed' | 'challenge') { super(message); }
}

const MAX_PAGES = 4; // the three routes to one article, and a theme measurement
const MAX_REQUESTS = 250;
const MAX_SHEETS = 24;
const MAX_SHEET_BYTES = 4 * 1024 * 1024;
/** What a page needs to render its text and styling. Images, media and fonts are never fetched here. */
const ALLOWED = new Set(['document', 'stylesheet', 'script', 'xhr', 'fetch']);
const VIEWPORT = { width: 1280, height: 900 };
/** While a person is passing a check: small enough to read on a phone. */
const CHECK_VIEWPORT = { width: 420, height: 640 };

const profileDir = () => process.env.READER_PROFILE || path.join(import.meta.dirname, '../../data/browser-profile');
type Mode = 'own' | 'own-window' | 'headless' | 'window';
const mode = (): Mode => {
  const asked = process.env.READER_BROWSER;
  return asked === 'own-window' || asked === 'headless' || asked === 'window' ? asked : 'own';
};
const windowed = () => mode() === 'window';
const own = () => mode() === 'own' || mode() === 'own-window';
const unmarked = () => process.env.READER_CHROME_UNMARKED !== '0';

interface Session { context: any; guard: Guard; stop(): Promise<void> }
let sessionPromise: Promise<Session> | null = null;

const notInstalled = () => new BrowserError('Chromium is not installed. Run `bunx playwright install chromium` (or set CHROMIUM_PATH).', 'not_installed');

/** The Chrome a person on this machine would use, else whatever Chromium Playwright has. */
function installedChrome(chromium: any): string {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    `${process.env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  const bundled: string = chromium.executablePath();
  if (!existsSync(bundled)) throw notInstalled();
  return bundled;
}

interface Chrome { port: string; /** e.g. "Chrome/158.0.8127.88" */ product: string; userAgent: string; stop(): Promise<void>; onExit(fn: () => void): void }

/** Start Chrome as an ordinary program and wait until it says where to attach. */
async function startChrome(exe: string, dir: string, args: string[]): Promise<Chrome> {
  const portFile = path.join(dir, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const child = spawn(exe, [`--user-data-dir=${dir}`, '--remote-debugging-port=0', ...args, 'about:blank'], { stdio: 'ignore' });
  let exited = false;
  const gone = new Promise<void>((r) => { child.once('exit', () => { exited = true; r(); }); child.once('error', () => { exited = true; r(); }); });
  const stop = async () => { if (!exited) { child.kill(); await Promise.race([gone, sleep(5000)]); } };
  try {
    let port = '';
    for (let i = 0; i < 150 && !port; i++) {
      if (exited) throw new Error('Chrome closed as soon as it was started (is another Chrome already using this profile?)');
      try { port = readFileSync(portFile, 'utf8').split('\n')[0].trim(); } catch { /* not written yet */ }
      if (!port) await sleep(100);
    }
    if (!/^\d+$/.test(port)) throw new Error('Chrome did not say where to attach');
    const v = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { Browser?: string; 'User-Agent'?: string };
    return { port, product: v.Browser ?? '', userAgent: v['User-Agent'] ?? '', stop, onExit: (fn) => void gone.then(fn) };
  } catch (e) {
    await stop();
    throw e;
  }
}

/**
 * The ordinary Chrome (see the top of this file): started as a program of its own, not by Playwright, with no
 * automation switches. The reader attaches over Chrome's remote-debugging port (bound to loopback, on a port Chrome
 * picks) and opens its tabs there. The guard is still its only way out.
 */
async function startOwn(chromium: any, guard: Guard): Promise<{ context: any; stop(): Promise<void> }> {
  const dir = `${profileDir()}-chrome`; // not shared with the Playwright browser: two versions must not write one profile
  mkdirSync(dir, { recursive: true });
  const exe = installedChrome(chromium);
  const hidden = mode() === 'own';
  const args = (userAgent?: string) => [
    `--proxy-server=http://127.0.0.1:${guard.port}`, '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--no-first-run', '--no-default-browser-check', `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    ...(hidden ? ['--headless=new'] : []),
    ...(unmarked() ? ['--disable-blink-features=AutomationControlled'] : []),
    ...(userAgent ? [`--user-agent=${userAgent}`] : []),
    // Chrome refuses to run as root with its sandbox on (a container; never a person's own machine).
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    ...(process.env.READER_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean),
  ];
  // Without a window Chrome calls itself "HeadlessChrome". Its plain name is the same string with "Chrome" in that
  // place; the version is whatever this Chrome is, so it is read from the browser itself (and again after an update).
  const nameFile = path.join(dir, 'reader-user-agent.txt');
  const plainName = hidden && unmarked();
  let saved = '';
  if (plainName) try { saved = readFileSync(nameFile, 'utf8').trim(); } catch { /* first start */ }
  let chrome = await startChrome(exe, dir, args(saved || undefined));
  const major = /\/(\d+)\./.exec(chrome.product)?.[1];
  if (plainName && major && (/Headless/.test(chrome.userAgent) || /Chrome\/(\d+)/.exec(chrome.userAgent)?.[1] !== major)) {
    const plain = chrome.userAgent.replace('HeadlessChrome/', 'Chrome/').replace(/Chrome\/\d+/, `Chrome/${major}`);
    await chrome.stop();
    writeFileSync(nameFile, plain);
    chrome = await startChrome(exe, dir, args(plain));
  }
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${chrome.port}`);
    const context = browser.contexts()[0];
    if (!context) throw new Error('Chrome has no window to open tabs in');
    chrome.onExit(() => context.emit('close')); // it was closed: the next page starts it again
    const running = chrome;
    return { context, stop: async () => { await browser.close().catch(() => {}); await running.stop(); } };
  } catch (e) {
    await chrome.stop();
    throw e;
  }
}

function getSession(): Promise<Session> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      let chromium: any;
      try { ({ chromium } = await import('playwright')); }
      catch { throw new BrowserError('The "playwright" package is not installed. Run `bun install`.', 'not_installed'); }
      const guard = await startGuard();
      try {
        let context: any, stop: () => Promise<void>;
        if (own()) ({ context, stop } = await startOwn(chromium, guard));
        else {
          context = await chromium.launchPersistentContext(profileDir(), {
            headless: !windowed(),
            // The full browser in both cases (not the cut-down headless shell), so the profile behaves the same in each.
            ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
            proxy: { server: `http://127.0.0.1:${guard.port}`, bypass: '<-loopback>' },
            // Nothing may leave except through the guard.
            args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
            // With a window it says what it is. Headless, its own name would be "HeadlessChrome".
            ...(windowed() ? {} : { userAgent: BROWSER_UA }),
            viewport: VIEWPORT,
            locale: 'en-US',
            colorScheme: 'light',
            serviceWorkers: 'block',
          });
          stop = () => context.close();
        }
        const mine = sessionPromise;
        context.on('close', () => { if (sessionPromise === mine) sessionPromise = null; guard.close().catch(() => {}); });
        return { context, guard, stop };
      } catch (e: any) {
        await guard.close().catch(() => {});
        if (e instanceof BrowserError) throw e;
        const msg = String(e?.message ?? e);
        throw /Executable doesn't exist|playwright install|ENOENT/i.test(msg) ? notInstalled() : new BrowserError(msg.split('\n')[0], 'failed');
      }
    })();
    sessionPromise.catch(() => { sessionPromise = null; });
  }
  return sessionPromise;
}

let active = 0;
const waiters: (() => void)[] = [];
/** A place among the MAX_PAGES tabs. A load that is cancelled while it queues gives its place up. */
const acquire = (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new Cancelled());
  if (active < MAX_PAGES) { active++; return resolve(); }
  const onAbort = () => {
    const i = waiters.indexOf(go);
    if (i >= 0) waiters.splice(i, 1);
    reject(new Cancelled());
  };
  const go = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
  waiters.push(go);
  signal?.addEventListener('abort', onAbort, { once: true });
});
const release = () => { const next = waiters.shift(); if (next) next(); else active--; };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the text of a page (or frame) has stopped growing: client-rendered pages fill in after load.
 * A page with no text at all and one frame filling it is not going to grow any: that is not waited out.
 */
async function settle(frame: any, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1, wrapper = 0;
  while (Date.now() < deadline) {
    const s = await frame.evaluate(`({
      ready: document.readyState, len: document.body ? document.body.innerText.trim().length : 0,
      framed: [...document.querySelectorAll('iframe, frame')].some((f) => { const r = f.getBoundingClientRect(); return r.width * r.height >= innerWidth * innerHeight * 0.5; }),
    })`).catch(() => null);
    if (s && s.ready === 'complete' && s.len > 0) {
      if (s.len === lastLen) return;
      lastLen = s.len;
    } else if (s && s.ready === 'complete' && s.framed && ++wrapper >= 3) return;
    await sleep(250);
  }
}

/* ───────────────────────── bot checks, passed by a person ───────────────────────── */

const HUMAN_WAIT_MS = Number(process.env.READER_HUMAN_WAIT_MS) || 100_000;

/** True while the page is showing a human check rather than content. A real article that merely mentions one is long. */
const CHALLENGE = `(() => {
  const text = document.body ? document.body.innerText : '';
  const widget = document.querySelector('.g-recaptcha, #g-recaptcha, iframe[src*="recaptcha"], .h-captcha, iframe[src*="hcaptcha"], .cf-turnstile, iframe[src*="challenges.cloudflare.com"], #challenge-form, #cf-challenge-running');
  if (widget && text.length < 3000) return true;
  return text.length < 1500 && /security check|security verification|not a robot|are you (a )?human|one more step|verify you are human|unusual traffic/i.test(document.title + ' ' + text);
})()`;

const checks = new Map<string, { info: PendingCheck; page: any }>();
/** Keys a person may press in a checked tab besides characters. Nothing that leaves the page (no F-keys, no shortcuts). */
const KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);

/** Checks a person could pass right now. */
export function pendingChecks(): PendingCheck[] {
  return [...checks.values()].map((c) => c.info);
}

/** What the checked tab looks like now (JPEG), or null when that check is over. */
export async function checkPicture(id: string): Promise<Uint8Array | null> {
  const c = checks.get(id);
  if (!c) return null;
  try { return await c.page.screenshot({ type: 'jpeg', quality: 70, timeout: 5000 }); } catch { return null; }
}

/** Where the visible text fields of one document are, in its own viewport. Runs in the page. */
const FIELDS = `[...document.querySelectorAll('input, textarea, [contenteditable=""], [contenteditable="true"]')]
  .filter((e) => !(e.tagName === 'INPUT' && /^(checkbox|radio|button|submit|reset|hidden|range|file|color|image)$/i.test(e.type)) && !e.disabled && !e.readOnly)
  .map((e) => e.getBoundingClientRect()).filter((r) => r.width > 4 && r.height > 4)
  .map((r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }))`;

/**
 * Where a person could type in the checked tab, frames included, in the picture's own pixels: so the reader on a
 * phone can open its keyboard when one of them is tapped. Empty when there is nowhere, or the check is over.
 */
export async function checkFields(id: string): Promise<CheckField[]> {
  const c = checks.get(id);
  if (!c) return [];
  const out: CheckField[] = [];
  for (const frame of c.page.frames().slice(0, 12)) {
    try {
      let dx = 0, dy = 0;
      if (frame !== c.page.mainFrame()) {
        const box = await (await frame.frameElement()).boundingBox();
        if (!box) continue; // a frame that is not drawn
        dx = box.x; dy = box.y;
      }
      for (const r of (await frame.evaluate(FIELDS)) as CheckField[]) out.push({ x: Math.round(r.x + dx), y: Math.round(r.y + dy), width: r.width, height: r.height });
    } catch { /* a frame that went away */ }
  }
  return out.slice(0, 40);
}

/** A tap or typing from the person, played in the checked tab. False when that check is over. */
export async function checkInput(id: string, input: CheckInput): Promise<boolean> {
  const c = checks.get(id);
  if (!c) return false;
  try {
    if (input.type === 'tap' || input.type === 'move' || input.type === 'down' || input.type === 'up') {
      const x = Math.min(c.info.width, Math.max(0, Number(input.x))), y = Math.min(c.info.height, Math.max(0, Number(input.y)));
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      if (input.type === 'tap') await c.page.mouse.click(x, y);
      else {
        await c.page.mouse.move(x, y);
        if (input.type === 'down') await c.page.mouse.down();
        if (input.type === 'up') await c.page.mouse.up();
      }
    } else if (input.type === 'text') {
      await c.page.keyboard.type(String(input.text).slice(0, 200));
    } else if (input.type === 'key' && KEYS.has(input.key)) {
      await c.page.keyboard.press(input.key);
    } else return false;
    return true;
  } catch { return false; }
}

/** The page is showing a check: offer it to the person and wait until it is gone. */
async function waitForPerson(page: any, host: string, article?: string): Promise<void> {
  const id = randomUUID();
  await page.setViewportSize(CHECK_VIEWPORT).catch(() => {});
  checks.set(id, { info: { id, host, ...(article ? { article } : {}), ...CHECK_VIEWPORT }, page });
  console.log(`[browser] ${host} is asking for a human check: it is shown in the reader for a person to pass (waiting up to ${Math.round(HUMAN_WAIT_MS / 1000)} s)`);
  try {
    const deadline = Date.now() + HUMAN_WAIT_MS;
    for (;;) {
      await sleep(500);
      if (page.isClosed()) throw new BrowserError(`The load was stopped during ${host}'s human check`, 'challenge');
      if (!(await page.evaluate(CHALLENGE).catch(() => true))) break; // mid-navigation counts as "not through yet"
      if (Date.now() > deadline) throw new BrowserError(`${host} asked for a human check that nobody passed in time`, 'challenge');
    }
    console.log(`[browser] ${host}: check passed`);
  } finally {
    checks.delete(id);
    if (!page.isClosed()) await page.setViewportSize(VIEWPORT).catch(() => {});
  }
  await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {});
  await settle(page, 4000);
}

/* ───────────────────────── frames ───────────────────────── */

/** Marks the frame that covers at least half of what is visible, if there is one. */
const MARK_MAIN_FRAME = `(() => {
  const vw = innerWidth, vh = innerHeight;
  let best = null, share = 0;
  for (const f of document.querySelectorAll('iframe, frame')) {
    f.removeAttribute('data-reader-main-frame');
    const r = f.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)), h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    const s = (w * h) / (vw * vh);
    if (s >= 0.5 && s > share) { best = f; share = s; }
  }
  if (best) best.setAttribute('data-reader-main-frame', '1');
  return !!best;
})()`;
/** A frame with less text than this of its own is looked through, into the frame that fills it. */
const WRAPPER_CHARS = 200;

async function mainFrameOf(page: any): Promise<any | null> {
  let frame: any = page.mainFrame();
  let found: any = null;
  for (let depth = 0; depth < 3; depth++) {
    if (!(await frame.evaluate(MARK_MAIN_FRAME).catch(() => false))) break;
    const el = await frame.$('[data-reader-main-frame="1"]').catch(() => null);
    const child = el ? await el.contentFrame().catch(() => null) : null;
    if (!child || !/^https?:/i.test(child.url())) break;
    await child.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
    await settle(child, 4000);
    found = frame = child;
    const own = await child.evaluate('document.body ? document.body.innerText.length : 0').catch(() => 0);
    if (own >= WRAPPER_CHARS) break;
  }
  return found;
}

/* ───────────────────────── one page ───────────────────────── */

/** Open `url` in a new tab of the session, run `fn` against it, and close it. */
export async function withPage<T>(opts: PageOptions, fn: (s: PageSession) => Promise<T>): Promise<T> {
  await acquire(opts.signal);
  let page: any;
  const onAbort = () => { page?.close().catch(() => {}); }; // ends the navigation and every pending call on the tab
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const { context } = await getSession();
    if (opts.signal?.aborted) throw new Cancelled();
    page = await context.newPage();
    if (opts.signal?.aborted) throw new Cancelled();
    if (own()) { // an ordinary Chrome's tab is as big as its window and follows the system's colours: pin both
      await page.setViewportSize(VIEWPORT);
      await page.emulateMedia({ colorScheme: 'light' });
    }
    const sheets: Promise<CapturedSheet | null>[] = [];
    let count = 0;
    let frames = false;
    // A check is showing: whatever its page asks for is let through. The check itself is a frame with pictures in it,
    // and it cannot draw (or be passed) with those held back.
    let checking = false;

    await page.route('**/*', async (route: any) => {
      try {
        const req = route.request();
        const type: string = req.resourceType();
        if (!/^https?:/i.test(req.url())) return await route.abort();
        if (checking) return await route.continue();
        if (!ALLOWED.has(type)) return await route.abort();
        // Embeds are not needed to read an article (frames are let in only for a page that is nothing but a frame).
        if (type === 'document' && req.frame() !== page.mainFrame() && !frames) return await route.abort();
        if (++count > MAX_REQUESTS) return await route.abort();
        await route.continue();
      } catch {
        await route.abort().catch(() => {});
      }
    });
    page.on('response', (res: any) => {
      if (res.request().resourceType() !== 'stylesheet' || !res.ok() || sheets.length >= MAX_SHEETS) return;
      sheets.push(res.text().then((text: string) => (text.length <= MAX_SHEET_BYTES ? { url: res.url(), text } : null), () => null));
    });

    const timeout = opts.timeoutMs ?? 20_000;
    // A slow stylesheet or script must not sink the whole page: on timeout we use what has loaded.
    const open = () => page.goto(opts.url, { waitUntil: 'load', timeout }).catch((e: any) => {
      if (!/Timeout/i.test(String(e?.message))) throw new BrowserError(String(e?.message ?? e).split('\n')[0], 'failed');
    });
    const arrive = async () => {
      await open();
      await settle(page, 4000);
      if (opts.mayCheck === false || !(await page.evaluate(CHALLENGE).catch(() => false))) return;
      // Loaded again with nothing held back; it may then let the browser through by itself.
      checking = true;
      try {
        await open();
        await settle(page, 4000);
        if (await page.evaluate(CHALLENGE).catch(() => false)) await waitForPerson(page, new URL(opts.url).host, opts.article);
      } finally {
        checking = false;
      }
    };
    await arrive();

    const reader = (f: any): ReaderPage => ({ evaluate: (expression) => f.evaluate(expression), content: () => f.content(), url: async () => f.url() });
    return await fn({
      page: reader(page),
      loadSheets: async () => (await Promise.all(sheets)).filter((s): s is CapturedSheet => !!s),
      mainFrame: async () => {
        if (!(await page.evaluate(MARK_MAIN_FRAME).catch(() => false))) return null; // nothing to go back for
        frames = true;
        count = 0;
        await arrive();
        const f = await mainFrameOf(page);
        return f ? reader(f) : null;
      },
    });
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    await page?.close().catch(() => {});
    release();
  }
}

/** Start Chromium ahead of the first request, and say clearly at startup whether it is there. */
export function warmBrowser(): void {
  getSession().then(
    () => console.log(`  browser: ready (${{ own: 'an ordinary Chrome, no window', 'own-window': 'an ordinary Chrome, with its window', headless: 'Playwright, headless', window: 'Playwright, with a window' }[mode()]}; profile kept in ${profileDir()}${own() ? '-chrome' : ''})`),
    (e: Error) => console.warn(`  browser: unavailable (${e.message}) Until it is, pages are fetched directly: no scripts, default colours and fonts.`),
  );
}

export async function closeBrowser(): Promise<void> {
  const p = sessionPromise;
  sessionPromise = null;
  if (p) await p.then((s) => s.stop().then(() => s.guard.close())).catch(() => {});
}
