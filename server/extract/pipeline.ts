/**
 * URL -> ReaderDocument.
 *
 *   1. The page is opened in headless Chromium (see browser.ts), its rendered DOM is
 *      read back, and Readability + block conversion run on that.
 *   2. Theme: measured in that same tab on the real article elements, cached per origin + styling
 *      fingerprint so later articles built from the same template skip the measurement.
 *   3. If the browser is not available, fall back to a plain HTTP fetch with the default theme, so the app still
 *      works for simple public pages.
 *   0. By default the archives are asked first (Wayback and archive.today at once) and their copy is used when
 *      there is one; the live page is the fallback. `prefer: 'live'` turns that round.
 *   4. If the page is gone (404/410/5xx, dead host) or no longer has an article on it, the same two steps run
 *      on an archived copy (see archive.ts). The document keeps the original address and says it is archived.
 */
import { createHash } from 'node:crypto';
import type { ReaderDocument, Theme } from '../../shared/contracts.ts';
import {
  archivedAssetUrl, archiveTodayContent, archiveTodayLookup, cleanArchiveDom, parseWayback, stripChromeExpression,
  unwrapArchiveUrl, waybackClosest, waybackHistory, waybackOrigin, waybackSnapshot,
} from './archive.ts';
import type { Snapshot } from './archive.ts';
import { assetRewriter, extractArticle } from './blocks.ts';
import type { ExtractedArticle } from './blocks.ts';
import { BrowserError, canShowWindow, withPage } from './browser.ts';
import type { PageOptions } from './browser.ts';
import { fetchPage } from './fetchPage.ts';
import type { FetchedPage } from './fetchPage.ts';
import { assertPublicHost, parseTarget, ReaderError } from './net.ts';
import { fallbackTheme, measureTheme, themeProbes } from './theme.ts';
import { forgetDocument, loadDocument, saveDocument } from '../history/db.ts';

/** Below this even the rendered page is not an article. */
const MIN_CHARS = 140;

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
const inflight = new Map<string, Promise<{ doc: ReaderDocument; meta: ExtractMeta }>>();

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
async function load(target: URL, timings: Record<string, number>, via?: Snapshot, how?: PageOptions['via']): Promise<Result> {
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
    await withPage({ url: openUrl, via: how }, async (s) => {
      // The archive's toolbar and stylesheets must be gone before the page is read or measured.
      // (archive.today is not measured at all, and its header carries the capture time: left as it is.)
      if (via?.source === 'wayback') await s.page.evaluate(stripChromeExpression('wayback')).catch(() => 0);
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
      if (!article || article.textChars < MIN_CHARS) return;
      // archive.today re-inlines every style under its own wrapper: nothing measured there can be trusted.
      if (snap?.source === 'archive.today') return;

      const origin = new URL(snap ? snap.original : finalUrl).origin;
      tKey = themeKey(snap ? `${snap.source}:${origin}` : origin, html);
      const cached = themeCache.get(tKey);
      if (cached && cached.expires > Date.now()) {
        theme = cached.theme;
        themeSource = 'template-cache';
        return;
      }
      done = clock();
      try {
        const s0 = snap;
        const proxy = s0 ? assetRewriter(waybackOrigin()) : assetRewriter(finalUrl);
        theme = await measureTheme(s, themeProbes(article.blocks, article.title), tabUrl, s0 ? (abs) => proxy(archivedAssetUrl(abs, s0)) : proxy);
        themeSource = 'measured';
      } catch (e: any) {
        console.warn(`[extract] theme measurement failed for ${origin}: ${e?.message ?? e}`);
      }
      done('theme');
    });
  } catch (e: any) {
    if (e instanceof ReaderError) throw e;
    if (e instanceof BrowserError && e.reason === 'challenge') throw e; // the caller decides who gets to pass the check
    // Chromium missing or the page failed to load: plain fetch still serves simple public pages.
    if (!warned || !(e instanceof BrowserError) || e.reason === 'failed') console.warn(`[extract] the browser could not load ${openUrl}: ${e?.message ?? e} — falling back to a direct fetch`);
    warned = true;
    if (via && !via.rawUrl) throw new ReaderError('fetch_failed', `${via.source} needs the browser`);
    done = clock();
    const page: FetchedPage = await fetchPage(via?.rawUrl ?? target);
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

const ARCHIVE_BUDGET_MS = 45_000;
/** How long the default (archive-first) mode waits for an archived copy before using the live page. */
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
    return await withPage({ url: wb.openUrl }, async (s) => {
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

/** `allowHuman: false` never opens a window for archive.today's human check (used while the live page is still an option). */
async function fromArchives(target: URL, why: 'gone' | 'empty', timings: Record<string, number>, allowHuman = true): Promise<Result | null> {
  const key = cacheKey(target);
  if ((noArchive.get(key) ?? 0) > Date.now()) return null;
  const t0 = performance.now();
  const deadline = Date.now() + ARCHIVE_BUDGET_MS;
  const tried = new Set<string>();
  let checkSkipped = false;
  const attempt = async (snap: Snapshot): Promise<Result | null> => {
    if (Date.now() > deadline || tried.has(snap.openUrl)) return null;
    tried.add(snap.openUrl);
    try {
      return await load(target, timings, snap);
    } catch (e: any) {
      if (!(e instanceof ReaderError) || e.code === 'blocked_host') console.warn(`[extract] ${snap.source} copy of ${target.href} failed: ${e?.message ?? e}`);
      return null;
    }
  };
  const finish = (r: Result | null) => {
    timings.archive = Math.round(performance.now() - t0);
    if (!r && !humanCheckPending && !checkSkipped) { // an unpassed human check is worth retrying straight away
      if (noArchive.size > 500) noArchive.clear();
      noArchive.set(key, Date.now() + NO_ARCHIVE_TTL_MS);
    }
    return r;
  };

  // Both archives are asked at once. Wayback is preferred when it has the page (the site's own look can be measured
  // there); archive.today's answer is already on its way if it does not.
  // archive.today: only for a page that is gone (one that merely has no article on it is not worth a second archive).
  const today = archiveTodayLookup(target.href);
  const todayTimings: Record<string, number> = {};
  const viaToday = (how: PageOptions['via']) => load(target, todayTimings, today, how);
  const todayFirst: Promise<Result | 'challenge' | null> = why !== 'gone' ? Promise.resolve(null) : viaToday('profile').catch((e: any) => {
    if (e instanceof BrowserError && e.reason === 'challenge') return 'challenge' as const;
    if (!(e instanceof ReaderError)) console.warn(`[extract] archive.today copy of ${target.href} failed: ${e?.message ?? e}`);
    return null;
  });

  // 1. Wayback Machine: the latest good capture, then earlier ones whose content differs (the latest capture of a
  //    removed page is often the removal notice itself).
  const closest = await waybackClosest(target.href).catch((e) => (console.warn(`[extract] Wayback lookup failed: ${e?.message ?? e}`), null));
  let r = closest ? await attempt(closest) : null;
  if (r) return finish(r);
  const older = Date.now() < deadline ? await waybackHistory(target.href, why === 'gone' ? 3 : 2).catch(() => [] as Snapshot[]) : [];
  for (const snap of older.filter((o) => o.ts !== closest?.ts).slice(0, why === 'gone' ? 2 : 1)) {
    if ((r = await attempt(snap))) return finish(r);
  }

  // 2. archive.today. Its styling is its own, so the look comes from Wayback or the defaults.
  let t = await todayFirst;
  if (t === 'challenge' && !allowHuman) {
    checkSkipped = true;
    t = null;
  } else if (t === 'challenge') {
    // It wants a human. Nothing else has the page, so now it is worth it: a window on this machine for the person
    // to pass the check themselves (remembered afterwards).
    const how = canShowWindow() ? 'human' : null;
    if (!how) console.warn(`[extract] archive.today is asking for a human check and there is no screen to show it on`);
    t = how ? await viaToday(how).catch((e: any) => (console.warn(`[extract] archive.today copy of ${target.href} failed: ${e?.message ?? e}`), null)) : null;
    if (!t) humanCheckPending = how ? ' archive.today asked for a human check that nobody passed: open the page again at the computer running Reader and pass it in the window that appears.' : ' archive.today asked for a human check, and the computer running Reader has no screen to show it on.';
  }
  r = t as Result | null;
  if (r) {
    const wb = closest ?? older[0];
    const theme = wb && Date.now() < deadline ? await themeFromWayback(wb, { title: r.doc.title, blocks: r.doc.blocks, textChars: 0 }) : null;
    r.doc.theme = theme ?? fallbackTheme();
    r.meta.theme = theme ? 'measured' : 'fallback';
  }
  return finish(r);
}

/** Set when the last archive.today attempt stopped at an unpassed human check (for the error message). */
let humanCheckPending = '';

export type Prefer = 'archive' | 'live' | 'archive-only';

/**
 *   archive       (default) the archived copy when an archive has one, otherwise the live page
 *   live          the live page, and the archives only if it is gone or has no article on it
 *   archive-only  the archived copy or nothing
 */
async function run(target: URL, prefer: Prefer = 'archive'): Promise<Result> {
  const timings: Record<string, number> = {};
  if (prefer === 'archive-only') {
    const archived = await fromArchives(target, 'gone', timings);
    if (archived) return archived;
    throw new ReaderError('not_article', 'No archived copy of this page could be loaded');
  }
  let live: Promise<Result> | null = null;
  if (prefer === 'archive') {
    // The live page loads alongside, so falling back to it costs no extra time, and the archives get a limited
    // wait. With the live page still an option, archive.today's human check is not worth a window yet.
    live = load(target, {});
    live.catch(() => {});
    const archived = await Promise.race([
      fromArchives(target, 'gone', timings, false).catch((ae) => (console.warn(`[extract] archives failed: ${ae?.message ?? ae}`), null)),
      new Promise<null>((r) => setTimeout(r, ARCHIVE_FIRST_WAIT_MS, null)),
    ]);
    if (archived) return archived;
  }
  try {
    return await (live ?? load(target, timings));
  } catch (e) {
    const why = archivable(e);
    if (!why) throw e;
    const archived = await fromArchives(target, why, timings).catch((ae) => (console.warn(`[extract] archive fallback failed: ${ae?.message ?? ae}`), null));
    if (archived) return archived;
    const check = humanCheckPending;
    humanCheckPending = '';
    if (e instanceof ReaderError) throw new ReaderError(e.code, `${e.message.replace(/\.? For more information.*$/, '')}. No archived copy could be loaded either.${check}`);
    throw e;
  }
}

/**
 * An article that has been loaded once is kept on disk and served from there from then on, so it reopens at once,
 * reads the same as it did (the resume point stays true) and outlives the page. `fresh` loads it again. `archived` skips the live page and loads the best archived copy instead (for pages
 * that still answer but no longer say what they used to).
 */
/** Raise when the extraction changes what an article's blocks are, so saved copies are made again. */
const EXTRACTOR = 2;

export async function extract(rawUrl: string, opts: { fresh?: boolean; prefer?: Prefer } = {}): Promise<{ doc: ReaderDocument; meta: ExtractMeta }> {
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

  let job = inflight.get(key);
  if (!job) {
    job = run(target, prefer).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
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
