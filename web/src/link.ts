/**
 * The article's address is the page's own path, written plainly:
 *   /https://paulgraham.com/superlinear.html
 * The article's query string stays where it is; the reader's own switches (live, archived, scrub, fresh) share it and are
 * taken out again when the address is read back. A bare host works too (/paulgraham.com/…), and old ?url= links still do.
 */
const OWN = new Set(['live', 'archived', 'scrub', 'fresh']);

/** "nytimes.com/x" → "https://nytimes.com/x"; null if it can't be an http(s) URL. */
export function normalizeUrl(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
    return u.href;
  } catch { return null; }
}

export interface ReaderLocation { url: string | null; opts: URLSearchParams; legacy: boolean }

export function readLocation(loc: { pathname: string; search: string } = location): ReaderLocation {
  const opts = new URLSearchParams(), rest: string[] = [];
  let legacy: string | null = null;
  for (const part of loc.search.replace(/^\?/, '').split('&')) {
    if (!part) continue;
    const key = decodeURIComponent(part.split('=')[0].replace(/\+/g, ' '));
    const value = () => new URLSearchParams(part).get(key) ?? '';
    if (OWN.has(key)) opts.set(key, value());
    else if (key === 'url' && loc.pathname.length <= 1) legacy = value();
    else rest.push(part); // the article's own query, untouched
  }
  let raw = loc.pathname.slice(1);
  if (!raw) return { url: legacy ? normalizeUrl(legacy) : null, opts, legacy: !!legacy };
  if (/^https?%3A/i.test(raw)) { try { raw = decodeURIComponent(raw); } catch { /* leave it */ } }
  raw = raw.replace(/^(https?):\/+/i, '$1://'); // a proxy may have squeezed the double slash
  return { url: normalizeUrl(raw + (rest.length ? '?' + rest.join('&') : '')), opts, legacy: false };
}

/** The reader's address for an article. */
export function linkFor(url: string, opts?: URLSearchParams): string {
  const u = new URL(url);
  const own = opts ? [...opts].filter(([k]) => OWN.has(k)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`) : [];
  const query = [u.search.slice(1), ...own].filter(Boolean).join('&');
  return `/${u.protocol}//${u.host}${u.pathname}${query ? '?' + query : ''}`;
}
