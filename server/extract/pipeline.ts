/**
 * URL -> ReaderDocument.
 *
 *   1. The page is opened in the kept-open Chromium (see browser.ts), its rendered DOM is
 *      read back, and Readability + block conversion run on that. A page that is only a wrapper around one big
 *      frame (old framesets, hosts that show a document inside a sandboxed frame) is read from that frame.
 *   2. Theme: measured in that same tab on the real article elements, cached per origin + styling
 *      fingerprint so later articles built from the same template skip the measurement.
 *   3. If the browser is not available, fall back to a plain HTTP fetch with the default theme, so the app still
 *      works for simple public pages.
 *   4. Three routes to the page start at the same moment: the live page, the Wayback Machine's copy and
 *      archive.today's copy (see archive.ts). The best one that works is used and the others are stopped: by
 *      default an archived copy before the live page, with `prefer: 'live'` the other way round (see routes.ts).
 *      An archived copy goes through the same two steps; its document keeps the original address and says it is
 *      archived.
 */
import { createHash } from 'node:crypto';
import type { ReaderDocument, Theme } from '../../shared/contracts.ts';
import {
  archivedAssetUrl, archiveTodayContent, archiveTodayLookup, cleanArchiveDom, parseWayback, stripChromeExpression,
  unwrapArchiveUrl, waybackClosest, waybackHistory, waybackOrigin, waybackSnapshot,
} from './archive.ts';
import type { Snapshot } from './archive.ts';
import { assetRewriter, extractArticle, MARK_OWN_LINES } from './blocks.ts';
import type { ExtractedArticle } from './blocks.ts';
import { BrowserError, withPage } from './browser.ts';
import type { PageSession } from './browser.ts';
import { fetchPage } from './fetchPage.ts';
import type { FetchedPage } from './fetchPage.ts';
import { assertPublicHost, Cancelled, Challenged, parseTarget, ReaderError } from './net.ts';
import { decide } from './routes.ts';
import type { Prefer, RouteName, RouteState } from './routes.ts';
import { fallbackTheme, measureTheme, themeProbes } from './theme.ts';
import { forgetDocument, loadDocument, saveDocument } from '../history/db.ts';

/** Below this even the rendered page is not an article. */
const MIN_CHARS = 140;
/**
 * A page with less text than this of its own may be a wrapper: a title, a few buttons and a notice around a frame
 * that holds the real document. If one frame fills it, that frame is read too, and wins when it has more to say.
 */
const WRAPPER_CHARS = 1500;

const DOC_TTL_MS = 10 * 60_000;
const THEME_TTL_MS = 60 * 60_000;
const MAX_DOCS = 200;

export interface ExtractMeta {
  cache: 'hit' | 'saved' | 'miss';
  /** 'browser' = loaded in headless Chromium; 'static' = plain-fetch fallback. An archived copy is prefixed with its archive: 'wayback+browser'. */
  source: string;
  theme: 'measured' | 'template-cache' | 'fallback';
  timings: Record<string, number>;
}

interface CacheEntry { doc: ReaderDocument; meta: ExtractMeta; expires: number }
const docCache = new Map<string, CacheEntry>();
const themeCache = new Map<string, { theme: Theme; expires: number }>();
/** Loads under way. One load serves everyone asking for the same page; it is stopped when the last of them has gone. */
const inflight = new Map<string, { job: Promise<{ doc: ReaderDocument; meta: ExtractMeta }>; waiting: number; nobody: AbortController }>();

export function clearCaches(): void {
  noArchive.clear();
  docCache.clear();
  themeCache.clear();
}

/**
 * Theme cache key: origin + fingerprint of the page's styling inputs (stylesheet URLs, inline
 * <head> styles, <html> attributes). Pages built from the same template share a theme; a page
 * with different CSS (say a dark landing page vs. a light article) is measured separately.
 */
function themeKey(origin: string, html: string): string {
  const head = html.slice(0, html.search(/<\/head\s*>/i) >>> 0 || 200_000).slice(0, 400_000);
  const parts: string[] = [/<html[^>]*>/i.exec(head)?.[0] ?? ''];
  const links = head.match(/<link\b[^>]*>/gi) ?? [];
  parts.push(...links.filter((l) => /rel\s*=\s*["']?[^"'>]*stylesheet/i.test(l)).map((l) => /href\s*=\s*["']?([^"'\s>]+)/i.exec(l)?.[1] ?? '').sort());
  parts.push(...(head.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? []));
  return `${origin}#${createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16)}`;
}

function cacheKey(url: URL): string {
  const u = new URL(url.href);
  if (!/^#[!/]/.test(u.hash)) u.hash = ''; // keep hash-router routes, drop plain anchors
  return u.href;
}

function toDocument(url: string, a: ExtractedArticle, theme: Theme): ReaderDocument {
  const doc: ReaderDocument = { url, title: a.title, theme, blocks: a.blocks };
  if (a.byline) doc.byline = a.byline;
  if (a.siteName) doc.siteName = a.siteName;
  if (a.publishedAt) doc.publishedAt = a.publishedAt;
  if (a.lang) doc.lang = a.lang;
  if (a.dir) doc.dir = a.dir;
  return doc;
}

let warned = false;

type Result = { doc: ReaderDocument; meta: ExtractMeta };

/** Extraction of an archived page: original addresses for links, archived copies for assets, no archive chrome. */
export function extractArchived(html: string, snap: Snapshot, target: URL, pageUrl: string): { article: ExtractedArticle | null; snap: Snapshot } {
  if (snap.source === 'wayback') {
    const proxy = assetRewriter(waybackOrigin());
    return {
      snap,
      article: extractArticle(html, snap.original, {
        link: unwrapArchiveUrl,
        asset: (abs) => proxy(archivedAssetUrl(abs, snap)),
        prepare: (d) => cleanArchiveDom(d, 'wayback'),
      }),
    };
  }
  // archive.today: only the snapshot container is ever looked at.
  const inner = archiveTodayContent(html);
  if (!inner) return { article: null, snap };
  const at = { ...snap, snapshotUrl: pageUrl, capturedAt: inner.capturedAt };
  return { snap: at, article: extractArticle(inner.html, pageUrl, { link: unwrapArchiveUrl, asset: assetRewriter(pageUrl), hostUrl: target.href }) };
}

/**
 * Load one page (the live one, or an archived copy of it when `via` is given) and turn it into a document.
 * Browser first; a plain fetch when the browser is not available.
 */
interface LoadOptions {
  via?: Snapshot;
  /** Stops the load (another route won); it then rejects with Cancelled. */
  signal?: AbortSignal;
}

async function load(target: URL, timings: Record<string, number>, { via, signal }: LoadOptions = {}): Promise<Result> {
  const clock = () => {
    const t = performance.now();
    return (name: string) => (timings[name] = Math.round(performance.now() - t));
  };

  let article: ExtractedArticle | null = null;
  let finalUrl = target.href;
  let snap: Snapshot | undefined = via;
  let browser = true;
  let theme: Theme | null = null;
  let themeSource: ExtractMeta['theme'] = 'fallback';
  let tKey: string | null = null;
  const openUrl = via ? via.openUrl : target.href;

  let done = clock();
  try {
    await withPage({ url: openUrl, signal, article: target.href, mayCheck: via?.source !== 'wayback' }, async (s) => {
      // The archive's toolbar and stylesheets must be gone before the page is read or measured.
      // (archive.today is not measured at all, and its header carries the capture time: left as it is.)
      if (via?.source === 'wayback') await s.page.evaluate(stripChromeExpression('wayback')).catch(() => 0);
      await s.page.evaluate(MARK_OWN_LINES).catch(() => 0);
      const [html, url] = [await s.page.content(), await s.page.url()];
      done('load');
      let tabUrl = openUrl;
      if (typeof url === 'string' && /^https?:/i.test(url)) tabUrl = url;
      // The browser followed any redirects itself; never hand back a page that ended up on a private address.
      await assertPublicHost(parseTarget(tabUrl));
      // An error page is not an article, however much text it has.
      const status = await s.page.evaluate(`(performance.getEntriesByType('navigation')[0] || {}).responseStatus || 0`).catch(() => 0);
      if (status >= 400) throw new ReaderError('upstream_error', `${new URL(tabUrl).host} responded with HTTP ${status}`);
      done = clock();
      if (via?.source === 'wayback') {
        // Wayback redirects to the capture it actually has; anything else is not a capture at all.
        const at = parseWayback(tabUrl);
        if (!at) throw new ReaderError('not_article', 'The archive did not return a capture');
        snap = waybackSnapshot(at.original, at.ts);
      }
      if (snap) ({ article, snap } = extractArchived(html, snap, target, tabUrl));
      else article = extractArticle(html, (finalUrl = tabUrl));
      done('extract');
      // The page as it will be measured: itself, or the frame its text turned out to be in.
      let measured: PageSession = s;
      let measuredUrl = tabUrl;
      let sheetHtml = html;
      if (!snap && (!article || article.textChars < WRAPPER_CHARS)) {
        // Little or nothing on the page itself. If it is a wrapper around one big frame, the article is that frame's document.
        done = clock();
        const frame = await s.mainFrame();
        const frameUrl = frame ? await frame.url() : '';
        if (frame && /^https?:/i.test(frameUrl)) {
          await assertPublicHost(parseTarget(frameUrl));
          await frame.evaluate(MARK_OWN_LINES).catch(() => 0);
          const inner = await frame.content();
          const found = extractArticle(inner, frameUrl);
          if (found && found.textChars >= MIN_CHARS && found.textChars > (article?.textChars ?? 0)) {
            article = found;
            measured = { ...s, page: frame };
            measuredUrl = frameUrl;
            sheetHtml = inner;
          }
        }
        done('frame');
      }
      if (!article || article.textChars < MIN_CHARS) return;
      // archive.today re-inlines every style under its own wrapper: nothing measured there can be trusted.
      if (snap?.source === 'archive.today') return;

      const origin = new URL(snap ? snap.original : finalUrl).origin;
      tKey = themeKey(snap ? `${snap.source}:${origin}` : measuredUrl === tabUrl ? origin : new URL(measuredUrl).origin, sheetHtml);
      const cached = themeCache.get(tKey);
      if (cached && cached.expires > Date.now()) {
        theme = cached.theme;
        themeSource = 'template-cache';
        return;
      }
      done = clock();
      try {
        const s0 = snap;
        const proxy = s0 ? assetRewriter(waybackOrigin()) : assetRewriter(measuredUrl === tabUrl ? finalUrl : measuredUrl);
        theme = await measureTheme(measured, themeProbes(article.blocks, article.title), measuredUrl, s0 ? (abs) => proxy(archivedAssetUrl(abs, s0)) : proxy);
        themeSource = 'measured';
      } catch (e: any) {
        console.warn(`[extract] theme measurement failed for ${origin}: ${e?.message ?? e}`);
      }
      done('theme');
    });
  } catch (e: any) {
    if (signal?.aborted) throw new Cancelled(); // whatever the closed tab threw, and no second try without the browser
    if (e instanceof ReaderError) throw e;
    if (e instanceof BrowserError && e.reason === 'challenge') throw new Challenged(new URL(openUrl).host); // a person was asked, and did not pass it
    // Chromium missing or the page failed to load: plain fetch still serves simple public pages.
    if (!warned || !(e instanceof BrowserError) || e.reason === 'failed') console.warn(`[extract] the browser could not load ${openUrl}: ${e?.message ?? e} — falling back to a direct fetch`);
    warned = true;
    if (via && !via.rawUrl) throw new ReaderError('fetch_failed', `${via.source} needs the browser`);
    done = clock();
    const page: FetchedPage = await fetchPage(via?.rawUrl ?? target, signal).catch((fe) => { throw signal?.aborted ? new Cancelled() : fe; });
    done('fetch');
    browser = false;
    theme = null;
    themeSource = 'fallback';
    tKey = null;
    if (via) {
      const at = parseWayback(page.url);
      if (!at) throw new ReaderError('not_article', 'The archive did not return a capture');
      ({ article, snap } = extractArchived(page.html, waybackSnapshot(at.original, at.ts), target, page.url));
    } else {
      finalUrl = page.url;
      article = extractArticle(page.html, finalUrl);
    }
  }

  const found = article as ExtractedArticle | null;
  if (!found || found.textChars < MIN_CHARS) throw new ReaderError('not_article', 'Could not find a readable article on this page');
  // (casts: the values are assigned inside the withPage callback, which the type checker cannot follow)
  const measured = theme as Theme | null;
  if (measured && (themeSource as ExtractMeta['theme']) === 'measured' && tKey) {
    if (themeCache.size > 500) themeCache.clear();
    themeCache.set(tKey as string, { theme: measured, expires: Date.now() + THEME_TTL_MS });
  }
  const used = snap as Snapshot | undefined;
  // An archived page keeps the address the reader asked for. The site's own theme-color still counts on a
  // Wayback copy (it is the original markup); archive.today's page has none of the original <head>.
  const doc = toDocument(used ? target.href : finalUrl, found, measured ?? fallbackTheme(found.themeColor));
  const via2 = browser ? 'browser' : 'static';
  if (used) {
    doc.archived = { source: used.source, snapshotUrl: used.snapshotUrl };
    if (used.capturedAt) doc.archived.capturedAt = used.capturedAt;
  }
  return { doc, meta: { cache: 'miss', source: used ? `${used.source}+${via2}` : via2, theme: themeSource, timings } };
}

/* ───────────────────────── archived copies ───────────────────────── */

/** After this long the Wayback route starts no further capture. */
const ARCHIVE_BUDGET_MS = 45_000;
/** How long the default (archive-first) mode keeps a loaded live page waiting for an archived copy. */
const ARCHIVE_FIRST_WAIT_MS = Number(process.env.READER_ARCHIVE_WAIT_MS) || 10_000;
const NO_ARCHIVE_TTL_MS = 10 * 60_000;
const noArchive = new Map<string, number>();

/** Failures of the live page that an archived copy can make up for. */
export function archivable(e: unknown): 'gone' | 'empty' | null {
  if (!(e instanceof ReaderError)) return null;
  if (e.code === 'not_article') return 'empty';
  if (e.code === 'fetch_failed' || e.code === 'timeout') return 'gone';
  if (e.code === 'upstream_error') {
    const status = Number(/HTTP (\d{3})/.exec(e.message)?.[1]);
    if (status === 404 || status === 410 || status === 451 || status >= 500) return 'gone';
  }
  return null;
}

/** For archive.today copies: the original site's look, measured on a Wayback capture of the same address. */
async function themeFromWayback(wb: Snapshot, article: ExtractedArticle): Promise<Theme | null> {
  try {
    return await withPage({ url: wb.openUrl, mayCheck: false }, async (s) => {
      await s.page.evaluate(stripChromeExpression('wayback')).catch(() => 0);
      const url = await s.page.url();
      const at = typeof url === 'string' ? parseWayback(url) : null;
      if (!at) return null;
      const snap = waybackSnapshot(at.original, at.ts);
      const proxy = assetRewriter(waybackOrigin());
      return measureTheme(s, themeProbes(article.blocks, article.title), url, (abs) => proxy(archivedAssetUrl(abs, snap)));
    });
  } catch {
    return null;
  }
}

/**
 * The Wayback route: the latest good capture, then earlier ones whose content differs (the latest capture of a
 * removed page is often the removal notice itself). One request after another, never side by side: archive.org
 * answers bursts with 429. `seen` is told of every capture it learns of.
 */
async function viaWayback(target: URL, timings: Record<string, number>, signal: AbortSignal, seen: (snap: Snapshot) => void): Promise<Result | null> {
  const deadline = Date.now() + ARCHIVE_BUDGET_MS;
  const tried = new Set<string>();
  const attempt = async (snap: Snapshot): Promise<Result | null> => {
    if (signal.aborted) throw new Cancelled();
    if (Date.now() > deadline || tried.has(snap.openUrl)) return null;
    tried.add(snap.openUrl);
    try {
      return await load(target, timings, { via: snap, signal });
    } catch (e: any) {
      if (e instanceof Cancelled) throw e;
      if (!(e instanceof ReaderError) || e.code === 'blocked_host') console.warn(`[extract] ${snap.source} copy of ${target.href} failed: ${e?.message ?? e}`);
      return null;
    }
  };
  const lookup = <T>(what: string, job: Promise<T>, none: T): Promise<T> => job.catch((e) => {
    if (signal.aborted) throw new Cancelled();
    console.warn(`[extract] Wayback ${what} failed: ${e?.message ?? e}`);
    return none;
  });

  const closest = await lookup('lookup', waybackClosest(target.href, signal), null);
  if (closest) seen(closest);
  let r = closest ? await attempt(closest) : null;
  if (r || Date.now() > deadline) return r;
  const older = await lookup('history', waybackHistory(target.href, 3, signal), [] as Snapshot[]);
  if (!closest && older[0]) seen(older[0]);
  for (const snap of older.filter((o) => o.ts !== closest?.ts).slice(0, 2)) {
    if ((r = await attempt(snap))) return r;
  }
  return null;
}

/** archive.today copies get the original site's look from a Wayback capture, or the defaults: never their own styling. */
async function dressToday(r: Result, wb: Snapshot | undefined): Promise<Result> {
  const theme = wb ? await themeFromWayback(wb, { title: r.doc.title, blocks: r.doc.blocks, textChars: 0 }) : null;
  r.doc.theme = theme ?? fallbackTheme();
  r.meta.theme = theme ? 'measured' : 'fallback';
  return r;
}

export type { Prefer } from './routes.ts';

/**
 * The live page, the Wayback copy and archive.today's copy are all started here, at once. `decide` (routes.ts)
 * names the winner by preference as results come in; the moment there is one, the others are stopped.
 */
async function run(target: URL, prefer: Prefer = 'archive', nobodyWaiting?: AbortSignal): Promise<Result> {
  const key = cacheKey(target);
  const t0 = performance.now();
  const stop = new AbortController();
  const routes: Partial<Record<RouteName, RouteState<Result>>> = {};
  const timings: Record<RouteName, Record<string, number>> = { live: {}, wayback: {}, 'archive.today': {} };
  let wake = () => {};
  const start = (name: RouteName, job: () => Promise<Result | null>) => {
    routes[name] = { status: 'pending' };
    Promise.resolve().then(job).then(
      (value) => { routes[name] = value ? { status: 'ok', value } : { status: 'failed' }; },
      (error) => { routes[name] = { status: 'failed', error, final: name === 'live' && !archivable(error) }; },
    ).then(() => wake());
  };

  /** A Wayback capture of the page, for the look of an archive.today copy. */
  let wb: Snapshot | undefined;

  if (prefer !== 'archive-only') start('live', () => load(target, timings.live, { signal: stop.signal }));
  if ((noArchive.get(key) ?? 0) > Date.now()) {
    routes.wayback = routes['archive.today'] = { status: 'failed' }; // both said no a moment ago
  } else {
    start('wayback', () => viaWayback(target, timings.wayback, stop.signal, (snap) => (wb ??= snap)));
    start('archive.today', () => load(target, timings['archive.today'], { via: archiveTodayLookup(target.href), signal: stop.signal }).catch((e: any) => {
      if (!(e instanceof ReaderError) && !(e instanceof Cancelled)) console.warn(`[extract] archive.today copy of ${target.href} failed: ${e?.message ?? e}`);
      throw e;
    }));
  }

  let patienceOver = false;
  const patience = prefer === 'archive' ? setTimeout(() => { patienceOver = true; wake(); }, ARCHIVE_FIRST_WAIT_MS) : undefined;
  // Whoever asked has gone (closed the page, opened another): every route stops, and so does any check it was showing.
  nobodyWaiting?.addEventListener('abort', () => wake(), { once: true });
  let decision = decide(prefer, routes);
  while (decision === 'wait' && !nobodyWaiting?.aborted) {
    await new Promise<void>((r) => (wake = r));
    decision = decide(prefer, routes, patienceOver);
  }
  clearTimeout(patience);
  if (decision === 'wait') {
    stop.abort(new Cancelled());
    throw new Cancelled();
  }
  // Both archives answered, and neither has the page: they are not asked again for a while. (A bot check that
  // nobody passed is not an answer.)
  const failure = (n: RouteName) => (routes[n]?.status === 'failed' ? (routes[n] as { error?: unknown }).error : undefined);
  const unanswered = (n: RouteName) => routes[n]?.status !== 'failed' || failure(n) instanceof Cancelled || failure(n) instanceof Challenged;
  if (!unanswered('wayback') && !unanswered('archive.today')) {
    if (noArchive.size > 500) noArchive.clear();
    noArchive.set(key, Date.now() + NO_ARCHIVE_TTL_MS);
  }
  stop.abort(new Cancelled()); // the losers: their tabs close and their requests are dropped

  if (decision !== 'fail') {
    const won = (routes[decision.win] as { status: 'ok'; value: Result }).value;
    won.meta.timings.race = Math.round(performance.now() - t0); // start to winner, all routes side by side
    return decision.win === 'archive.today' ? dressToday(won, wb) : won;
  }

  const liveError = failure('live');
  const check = failure('archive.today') instanceof Challenged ? ' archive.today asked for a human check that nobody passed.' : '';
  if (prefer === 'archive-only') throw new ReaderError('not_article', `No archived copy of this page could be loaded${check && `.${check}`}`);
  if (liveError instanceof ReaderError && archivable(liveError)) throw new ReaderError(liveError.code, `${liveError.message.replace(/\.? For more information.*$/, '')}. No archived copy could be loaded either.${check}`);
  throw liveError;
}

/**
 * An article that has been loaded once is kept on disk and served from there from then on, so it reopens at once,
 * reads the same as it did (the resume point stays true) and outlives the page. `fresh` loads it again. `archived` skips the live page and loads the best archived copy instead (for pages
 * that still answer but no longer say what they used to).
 */
/** Raise when the extraction changes what an article's blocks are, so saved copies are made again. */
const EXTRACTOR = 3;

export async function extract(rawUrl: string, opts: { fresh?: boolean; prefer?: Prefer; /** Aborts when the one asking has gone. */ signal?: AbortSignal } = {}): Promise<{ doc: ReaderDocument; meta: ExtractMeta }> {
  const target = parseTarget(rawUrl);
  await assertPublicHost(target);
  const prefer = opts.prefer ?? 'archive';
  const key = `${prefer}:${cacheKey(target)}`;

  if (opts.fresh) {
    docCache.delete(key);
    try { forgetDocument(key); } catch { /* the store is a convenience */ }
    noArchive.delete(cacheKey(target));
    for (const k of themeCache.keys()) if (k.startsWith(`${target.origin}#`)) themeCache.delete(k);
  }
  let stale: { doc: ReaderDocument; source: string } | null = null;
  const hit = docCache.get(key);
  if (hit && hit.expires > Date.now()) return { doc: hit.doc, meta: { ...hit.meta, cache: 'hit', timings: {} } };
  if (!opts.fresh) {
    let saved: { doc: ReaderDocument; source: string } | null = null;
    try { saved = loadDocument<ReaderDocument>(key); } catch { /* fall through to loading the page */ }
    // A copy made by an older extraction is made again; if the page can no longer be loaded, the old copy stands.
    if (saved && saved.doc.extractor !== EXTRACTOR) stale = saved;
    else if (saved) return { doc: saved.doc, meta: { cache: 'saved', source: saved.source, theme: 'measured', timings: {} } };
  }

  let load = inflight.get(key);
  if (!load) {
    const nobody = new AbortController();
    const mine = (load = { job: run(target, prefer, nobody.signal).finally(() => { if (inflight.get(key) === mine) inflight.delete(key); }), waiting: 0, nobody });
    inflight.set(key, load);
  }
  const { job } = load;
  load.waiting++;
  const waitingFor = load;
  opts.signal?.addEventListener('abort', () => { if (--waitingFor.waiting === 0) waitingFor.nobody.abort(); }, { once: true });
  let result: Awaited<typeof job>;
  try { result = await job; } catch (e) {
    if (stale) return { doc: stale.doc, meta: { cache: 'saved', source: stale.source, theme: 'measured', timings: {} } };
    throw e;
  }
  result.doc.extractor = EXTRACTOR;

  const now = Date.now();
  for (const [k, v] of docCache) if (v.expires <= now) docCache.delete(k);
  while (docCache.size >= MAX_DOCS) docCache.delete(docCache.keys().next().value!);
  docCache.set(key, { ...result, expires: now + DOC_TTL_MS });
  try { saveDocument(key, result.doc.url, result.meta.source, result.doc); } catch (e) { console.error('[extract] could not save the article:', e); }
  return result;
}
