/**
 * URL -> ReaderDocument.
 *
 *   1. The page is opened in the user's Ardia browser (background tab, their logins), its rendered DOM is
 *      read back, and Readability + block conversion run on that.
 *   2. Theme: measured in that same tab on the real article elements, cached per origin + styling
 *      fingerprint so later articles built from the same template skip the measurement.
 *   3. If Ardia cannot be reached, fall back to a plain HTTP fetch with the default theme, so the app still
 *      works for simple public pages.
 */
import { createHash } from 'node:crypto';
import type { ReaderDocument, Theme } from '../../shared/contracts.ts';
import { assetRewriter, extractArticle } from './blocks.ts';
import type { ExtractedArticle } from './blocks.ts';
import { ArdiaError, withPage } from './browser.ts';
import { fetchPage } from './fetchPage.ts';
import type { FetchedPage } from './fetchPage.ts';
import { assertPublicHost, parseTarget, ReaderError } from './net.ts';
import { fallbackTheme, measureTheme, themeProbes } from './theme.ts';

/** Below this even the rendered page is not an article. */
const MIN_CHARS = 140;

const DOC_TTL_MS = 10 * 60_000;
const THEME_TTL_MS = 60 * 60_000;
const MAX_DOCS = 200;

export interface ExtractMeta {
  cache: 'hit' | 'miss';
  /** 'ardia' = loaded in the user's browser; 'static' = plain-fetch fallback. */
  source: 'ardia' | 'static';
  theme: 'measured' | 'template-cache' | 'fallback';
  timings: Record<string, number>;
}

interface CacheEntry { doc: ReaderDocument; meta: ExtractMeta; expires: number }
const docCache = new Map<string, CacheEntry>();
const themeCache = new Map<string, { theme: Theme; expires: number }>();
const inflight = new Map<string, Promise<{ doc: ReaderDocument; meta: ExtractMeta }>>();

export function clearCaches(): void {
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

async function run(target: URL): Promise<{ doc: ReaderDocument; meta: ExtractMeta }> {
  const timings: Record<string, number> = {};
  const clock = () => {
    const t = performance.now();
    return (name: string) => (timings[name] = Math.round(performance.now() - t));
  };

  let article: ExtractedArticle | null = null;
  let finalUrl = target.href;
  let source: ExtractMeta['source'] = 'ardia';
  let theme: Theme | null = null;
  let themeSource: ExtractMeta['theme'] = 'fallback';
  let tKey: string | null = null;

  let done = clock();
  try {
    await withPage({ url: target.href }, async (s) => {
      const [html, url] = [await s.page.content(), await s.page.url()];
      done('load');
      if (typeof url === 'string' && /^https?:/i.test(url)) finalUrl = url;
      // The browser followed any redirects itself; never hand back a page that ended up on a private address.
      await assertPublicHost(parseTarget(finalUrl));
      // An error page is not an article, however much text it has.
      const status = await s.page.evaluate(`(performance.getEntriesByType('navigation')[0] || {}).responseStatus || 0`).catch(() => 0);
      if (status >= 400) throw new ReaderError('upstream_error', `${new URL(finalUrl).host} responded with HTTP ${status}`);
      done = clock();
      article = extractArticle(html, finalUrl);
      done('extract');
      if (!article || article.textChars < MIN_CHARS) return;

      const origin = new URL(finalUrl).origin;
      tKey = themeKey(origin, html);
      const cached = themeCache.get(tKey);
      if (cached && cached.expires > Date.now()) {
        theme = cached.theme;
        themeSource = 'template-cache';
        return;
      }
      done = clock();
      try {
        theme = await measureTheme(s, themeProbes(article.blocks, article.title), finalUrl, assetRewriter(finalUrl));
        themeSource = 'measured';
      } catch (e: any) {
        console.warn(`[extract] theme measurement failed for ${origin}: ${e?.message ?? e}`);
      }
      done('theme');
    });
  } catch (e: any) {
    if (e instanceof ReaderError) throw e;
    // Ardia missing, not running, refused, or the tab failed: plain fetch still serves simple public pages.
    if (!warned || !(e instanceof ArdiaError) || e.reason === 'failed') console.warn(`[extract] Ardia could not load ${target.href}: ${e?.message ?? e} — falling back to a direct fetch`);
    warned = true;
    done = clock();
    const page: FetchedPage = await fetchPage(target);
    done('fetch');
    finalUrl = page.url;
    article = extractArticle(page.html, finalUrl);
    source = 'static';
    theme = null;
    themeSource = 'fallback';
    tKey = null;
  }

  const found = article as ExtractedArticle | null;
  if (!found || found.textChars < MIN_CHARS) throw new ReaderError('not_article', 'Could not find a readable article on this page');
  // (casts: the values are assigned inside the withPage callback, which the type checker cannot follow)
  const measured = theme as Theme | null;
  if (measured && (themeSource as ExtractMeta['theme']) === 'measured' && tKey) {
    if (themeCache.size > 500) themeCache.clear();
    themeCache.set(tKey as string, { theme: measured, expires: Date.now() + THEME_TTL_MS });
  }
  const doc = toDocument(finalUrl, found, measured ?? fallbackTheme(found.themeColor));
  return { doc, meta: { cache: 'miss', source, theme: themeSource, timings } };
}

export async function extract(rawUrl: string, opts: { fresh?: boolean } = {}): Promise<{ doc: ReaderDocument; meta: ExtractMeta }> {
  const target = parseTarget(rawUrl);
  await assertPublicHost(target);
  const key = cacheKey(target);

  if (opts.fresh) {
    docCache.delete(key);
    for (const k of themeCache.keys()) if (k.startsWith(`${target.origin}#`)) themeCache.delete(k);
  }
  const hit = docCache.get(key);
  if (hit && hit.expires > Date.now()) return { doc: hit.doc, meta: { ...hit.meta, cache: 'hit', timings: {} } };

  let job = inflight.get(key);
  if (!job) {
    job = run(target).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  const result = await job;

  const now = Date.now();
  for (const [k, v] of docCache) if (v.expires <= now) docCache.delete(k);
  while (docCache.size >= MAX_DOCS) docCache.delete(docCache.keys().next().value!);
  docCache.set(key, { ...result, expires: now + DOC_TTL_MS });
  return result;
}
