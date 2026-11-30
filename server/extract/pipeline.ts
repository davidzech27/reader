/**
 * URL -> ReaderDocument.
 *
 *   1. plain fetch (fast path) + Readability + block conversion
 *   2. if that is not article-like (JS-rendered shell): render in headless Chromium and re-extract
 *   3. theme: measured in Chromium on the real article elements. When step 1 sufficed this is a
 *      cheap CSS-only pass (scripts/images/fonts blocked, main document served from the bytes we
 *      already fetched) and its result is cached per origin + styling fingerprint, so later articles built from the
 *      same template skip it.
 */
import { createHash } from 'node:crypto';
import type { ReaderDocument, Theme } from '../../shared/contracts.ts';
import { assetRewriter, extractArticle } from './blocks.ts';
import type { ExtractedArticle } from './blocks.ts';
import { withPage } from './browser.ts';
import { fetchPage } from './fetchPage.ts';
import type { FetchedPage } from './fetchPage.ts';
import { assertPublicHost, parseTarget, ReaderError } from './net.ts';
import { fallbackTheme, measureTheme, themeProbes } from './theme.ts';

/** Enough readable text that we trust the static HTML. */
const STATIC_MIN_CHARS = 600;
/** Below this even the rendered page is not an article. */
const MIN_CHARS = 140;

const DOC_TTL_MS = 10 * 60_000;
const THEME_TTL_MS = 60 * 60_000;
const MAX_DOCS = 200;

export interface ExtractMeta {
  cache: 'hit' | 'miss';
  source: 'static' | 'rendered';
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

async function run(target: URL): Promise<{ doc: ReaderDocument; meta: ExtractMeta }> {
  const timings: Record<string, number> = {};
  const clock = () => {
    const t = performance.now();
    return (name: string) => (timings[name] = Math.round(performance.now() - t));
  };

  let done = clock();
  let fetchError: ReaderError | null = null;
  const page: FetchedPage = await fetchPage(target);
  done('fetch');

  done = clock();
  let article = extractArticle(page.html, page.url);
  done('extract');

  const finalUrl = page.url;
  const asset = assetRewriter(finalUrl);
  const origin = new URL(finalUrl).origin;
  const tKey = themeKey(origin, page.html);
  let source: ExtractMeta['source'] = 'static';
  let theme: Theme | null = null;
  let themeSource: ExtractMeta['theme'] = 'fallback';

  const staticOk = !!article && article.textChars >= STATIC_MIN_CHARS;
  if (staticOk) {
    const cached = themeCache.get(tKey);
    if (cached && cached.expires > Date.now()) {
      theme = cached.theme;
      themeSource = 'template-cache';
    } else {
      done = clock();
      try {
        theme = await withPage(
          { url: finalUrl, prefetched: { bytes: page.bytes, contentType: page.contentType }, javaScript: false },
          (s) => measureTheme(s, themeProbes(article!.blocks, article!.title), finalUrl, asset),
        );
        themeSource = 'measured';
      } catch (e: any) {
        console.warn(`[extract] theme pass failed for ${origin}: ${e?.message ?? e}`);
      }
      done('theme');
    }
  } else {
    // JS-rendered shell: one browser session does both the render and the theme measurement.
    done = clock();
    try {
      await withPage({ url: finalUrl, prefetched: { bytes: page.bytes, contentType: page.contentType }, javaScript: true }, async (s) => {
        await s.page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
        const html: string = await s.page.content();
        const rendered = extractArticle(html, finalUrl);
        if (rendered && rendered.textChars > (article?.textChars ?? 0)) {
          article = rendered;
          source = 'rendered';
        }
        if (article && article.textChars >= MIN_CHARS) {
          try {
            theme = await measureTheme(s, themeProbes(article.blocks, article.title), finalUrl, asset);
            themeSource = 'measured';
          } catch (e: any) {
            console.warn(`[extract] theme measurement failed for ${origin}: ${e?.message ?? e}`);
          }
        }
      });
    } catch (e: any) {
      console.warn(`[extract] render pass failed for ${finalUrl}: ${e?.message ?? e}`);
      fetchError = e instanceof ReaderError ? e : null;
    }
    done('render');
  }

  if (!article || article.textChars < MIN_CHARS) {
    if (fetchError && fetchError.code === 'timeout') throw fetchError;
    throw new ReaderError('not_article', 'Could not find a readable article on this page');
  }
  // Rendered pages get their styling from scripts, which the fingerprint cannot see: never cache those.
  if (theme && themeSource === 'measured' && source === 'static') {
    if (themeCache.size > 500) themeCache.clear();
    themeCache.set(tKey, { theme, expires: Date.now() + THEME_TTL_MS });
  }
  const doc = toDocument(finalUrl, article, theme ?? fallbackTheme(article.themeColor));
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
