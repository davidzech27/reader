/**
 * Pages are loaded in the user's own Ardia browser through its `ardia browse` command line
 * (https://ardia.dev/cli/). The article loads in a background tab with the user's real logins, so signed-in
 * and paywalled pages work, and the tab is closed again when we are done.
 *
 * Requirements: Ardia running, with command-line control turned on (Settings > Plugins > Command Line; on Linux
 * "Let the ardia command control Ardia"). The first call may show Ardia's approval prompt.
 *
 * Each command is a short-lived `ardia browse --session <name> --json <command>` process; Ardia keeps a small
 * daemon per session that owns the tab. Answers are `{"success","data","error"}`.
 */
import { spawn } from 'node:child_process';
import { safeFetch } from './net.ts';

export interface CapturedSheet { url: string; text: string }

/** The slice of a browser page the extraction code uses. */
export interface ReaderPage {
  /** Evaluate a JavaScript expression (synchronous, JSON-serialisable result) in the page. */
  evaluate(expression: string): Promise<any>;
  /** Serialised DOM as it is now, after scripts ran. */
  content(): Promise<string>;
  /** Address after redirects. */
  url(): Promise<string>;
}

export interface PageSession {
  page: ReaderPage;
  /** Stylesheets the page links (final URL + text), for static @font-face parsing. Fetched on first call. */
  loadSheets(): Promise<CapturedSheet[]>;
}

export interface PageOptions {
  url: string;
  timeoutMs?: number;
}

const BIN = process.env.ARDIA_BIN || 'ardia';
const SESSIONS = ['reader-1', 'reader-2']; // at most two articles load at once
const MAX_SHEETS = 24;
const MAX_SHEET_BYTES = 3_000_000;

export class ArdiaError extends Error {
  constructor(message: string, readonly reason: 'not_installed' | 'not_running' | 'failed') { super(message); }
}

interface Reply { success?: boolean; data?: any; error?: any }

/** Run one `ardia` command and return its JSON answer's data. */
function ardia(args: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new ArdiaError(`ardia ${args.slice(0, 4).join(' ')} timed out`, 'failed')); }, opts.timeoutMs ?? 30_000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT'
        ? new ArdiaError(`The "${BIN}" command was not found. Install Ardia's command line (Settings > Plugins > Command Line).`, 'not_installed')
        : new ArdiaError(e.message, 'failed'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let reply: Reply | null = null;
      // The answer is the last JSON object on stdout.
      for (const line of out.trim().split('\n').reverse()) { try { reply = JSON.parse(line); break; } catch { /* not JSON */ } }
      if (!reply) { try { reply = JSON.parse(out); } catch { /* not JSON */ } }
      if (reply && reply.success !== false && code === 0) return resolve('data' in reply ? reply.data : reply);
      const e = reply?.error;
      const message = (typeof e === 'string' ? e : e?.message) || err.trim() || out.trim().slice(0, 300) || `ardia exited with code ${code}`;
      reject(new ArdiaError(message, /isn't running|not running|Command Line isn't installed|control/i.test(message) ? 'not_running' : 'failed'));
    });
    child.stdin.end(opts.stdin ?? '');
  });
}

const browse = (session: string, args: string[], opts?: { stdin?: string; timeoutMs?: number }) =>
  ardia(['browse', '--session', session, '--json', ...args], opts);

/** Evaluate an expression in the session's tab. The value crosses as a JSON string so its shape cannot be reinterpreted on the way. */
async function evaluate(session: string, expression: string): Promise<any> {
  const data = await browse(session, ['eval', '--stdin'], { stdin: `JSON.stringify((${expression}))`, timeoutMs: 60_000 });
  let value = data && typeof data === 'object' && 'result' in data ? data.result : data;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* a plain string */ } }
  return value;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the document has loaded and its text has stopped growing (client-rendered pages fill in late). */
async function settle(session: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1, stable = 0;
  while (Date.now() < deadline) {
    const s = await evaluate(session, '({ ready: document.readyState, len: document.body ? document.body.innerText.length : 0 })').catch(() => null);
    if (s && s.ready === 'complete' && s.len > 0) {
      stable = s.len === lastLen ? stable + 1 : 0;
      lastLen = s.len;
      if (stable >= 1) return;
    }
    await sleep(300);
  }
}

async function fetchSheets(urls: string[], referer: string): Promise<CapturedSheet[]> {
  const out = await Promise.all(urls.slice(0, MAX_SHEETS).map(async (u): Promise<CapturedSheet | null> => {
    try {
      const { res, url } = await safeFetch(u, { headers: { accept: 'text/css,*/*;q=0.1', referer }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return null; }
      const text = await res.text();
      return text.length <= MAX_SHEET_BYTES ? { url: url.href, text } : null;
    } catch { return null; }
  }));
  return out.filter((s): s is CapturedSheet => !!s);
}

/* ── two sessions, handed out one request at a time ── */
const free = [...SESSIONS];
const waiting: ((s: string) => void)[] = [];
const acquire = () => new Promise<string>((resolve) => { const s = free.pop(); if (s) resolve(s); else waiting.push(resolve); });
const release = (s: string) => { const next = waiting.shift(); if (next) next(s); else free.push(s); };

/** Open `url` in a background Ardia tab, run `fn` against it, and close the tab. */
export async function withPage<T>(opts: PageOptions, fn: (s: PageSession) => Promise<T>): Promise<T> {
  const session = await acquire();
  try {
    await browse(session, ['open', opts.url], { timeoutMs: 75_000 }); // includes Ardia's approval prompt on first use
    await settle(session, opts.timeoutMs ?? 12_000);
    let sheets: CapturedSheet[] | null = null;
    const page: ReaderPage = {
      evaluate: (expression) => evaluate(session, expression),
      content: async () => '<!doctype html>' + (await evaluate(session, 'document.documentElement.outerHTML')),
      url: () => evaluate(session, 'location.href'),
    };
    return await fn({
      page,
      async loadSheets() {
        if (!sheets) {
          const hrefs: string[] = await evaluate(session, 'Array.from(document.styleSheets).map((s) => s.href).filter(Boolean)').catch(() => []);
          sheets = await fetchSheets([...new Set(hrefs)], opts.url);
        }
        return sheets;
      },
    });
  } finally {
    await browse(session, ['close'], { timeoutMs: 10_000 }).catch(() => {});
    release(session);
  }
}

/** Startup check: says clearly whether Ardia is reachable (and surfaces its approval prompt early). */
export function warmBrowser(): void {
  ardia(['windows', '--json'], { timeoutMs: 75_000 }).then(
    () => console.log('  Ardia is reachable — pages will load in your browser.'),
    (e: ArdiaError) => console.warn(`  Ardia is not reachable (${e.message}). Until it is, pages are fetched directly: no logins, default colours and fonts.`),
  );
}

export async function closeBrowser(): Promise<void> {
  await Promise.all(SESSIONS.map((s) => browse(s, ['close'], { timeoutMs: 5000 }).catch(() => {})));
}
