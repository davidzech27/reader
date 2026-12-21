/** Fast path: plain HTTP fetch of the page HTML (browser-like headers, redirects, timeout, size cap). */
import { BROWSER_UA, ReaderError, readCapped, safeFetch } from './net.ts';

export interface FetchedPage {
  /** Final URL after redirects. */
  url: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
  html: string;
}

const MAX_HTML_BYTES = 6 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  let charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
    charset = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export async function fetchPage(rawUrl: string | URL, signal?: AbortSignal): Promise<FetchedPage> {
  const { res, url } = await safeFetch(rawUrl, {
    headers: {
      'user-agent': BROWSER_UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'upgrade-insecure-requests': '1',
    },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ReaderError('upstream_error', `${url.host} responded with HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') ?? 'text/html';
  if (!/html|xml|text\/plain/i.test(contentType)) {
    await res.body?.cancel().catch(() => {});
    throw new ReaderError('not_article', `Not an HTML page (${contentType.split(';')[0]})`);
  }
  const bytes = await readCapped(res, MAX_HTML_BYTES, true);
  return { url: url.href, status: res.status, contentType, bytes, html: decodeHtml(bytes, contentType) };
}
