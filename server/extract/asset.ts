/**
 * GET /api/asset?url=<abs>[&ref=<page origin>] — streaming proxy for images, fonts and media.
 * Forwards Range / conditional headers, sends a plausible Referer (hotlink protection), and
 * answers with permissive CORS + caching. Same SSRF guard as extraction (every redirect hop).
 */
import { BROWSER_UA, parseTarget, ReaderError, safeFetch } from './net.ts';

const MAX_STATIC_BYTES = 30 * 1024 * 1024; // images, fonts
const MAX_MEDIA_BYTES = 500 * 1024 * 1024; // video, audio (per response; Range keeps them small)
const HEADER_TIMEOUT_MS = 20_000;

const EXT_TYPES: Record<string, string> = {
  woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', opus: 'audio/ogg',
};

/** Returns the content-type to serve, or null if the upstream type is not an allowed asset type. */
export function allowedType(upstream: string | null, url: URL): string | null {
  const type = (upstream ?? '').split(';')[0].trim().toLowerCase();
  if (/^(image|font|video|audio)\//.test(type)) return upstream!;
  if (/^application\/(x-)?font-|^application\/vnd\.ms-fontobject$/.test(type)) return upstream!;
  if (type === '' || type === 'application/octet-stream' || type === 'binary/octet-stream') {
    // Fonts (and some media) are routinely served as octet-stream: trust the extension instead.
    const ext = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase() ?? '';
    return EXT_TYPES[ext] ?? null;
  }
  return null;
}

function refererFor(target: URL, ref: string | null): string {
  if (ref) {
    try {
      const r = new URL(ref);
      if (r.protocol === 'http:' || r.protocol === 'https:') return `${r.origin}/`;
    } catch {}
  }
  return `${target.origin}/`;
}

const HOST_SPACING_MS = 250;
const nextSlot = new Map<string, number>();
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}
/** Start at most one upstream request per host every HOST_SPACING_MS. */
async function hostSlot(host: string, signal: AbortSignal): Promise<void> {
  const now = Date.now(), at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + HOST_SPACING_MS);
  if (nextSlot.size > 2000) nextSlot.clear();
  if (at > now) await sleep(at - now, signal);
}

export async function proxyAsset(rawUrl: string, ref: string | null, req: Request): Promise<Response> {
  const target = parseTarget(rawUrl);
  const pick = (name: string) => req.headers.get(name) ?? undefined;
  const range = pick('range');
  if (range && !/^bytes=[\d,\s-]+$/.test(range)) throw new ReaderError('bad_url', 'Malformed Range header');

  // Abort upstream when the client goes away; time out only while waiting for headers.
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  req.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(new DOMException('timeout', 'TimeoutError')), HEADER_TIMEOUT_MS);

  let res: Response;
  let url: URL;
  try {
    // CDNs (Wikimedia in particular) answer bursts with 429; space requests per host and retry politely.
    for (let attempt = 0; ; attempt++) {
      await hostSlot(target.host, ctl.signal);
      ({ res, url } = await safeFetch(target, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: {
        'user-agent': BROWSER_UA,
        accept: pick('accept') ?? '*/*',
        'accept-language': 'en-US,en;q=0.9',
        'accept-encoding': 'identity', // keep Content-Length / Range arithmetic honest
        referer: refererFor(target, ref),
        range,
        'if-none-match': pick('if-none-match'),
        'if-modified-since': pick('if-modified-since'),
        'if-range': pick('if-range'),
      },
      signal: ctl.signal,
    }));
      if ((res.status !== 429 && res.status !== 503) || attempt >= 3) break;
      const after = Number(res.headers.get('retry-after'));
      await res.body?.cancel().catch(() => {});
      await sleep(Math.min(3000, after > 0 ? after * 1000 : 500 * 2 ** attempt) + Math.random() * 250, ctl.signal);
    }
  } catch (e) {
    req.signal.removeEventListener('abort', onAbort);
    throw e;
  } finally {
    clearTimeout(timer);
  }

  const headers = new Headers({
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'content-length, content-range, accept-ranges, etag',
    'cross-origin-resource-policy': 'cross-origin',
    'timing-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    // An SVG opened directly from our origin must not be able to run script.
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });

  if (res.status === 304) {
    for (const h of ['etag', 'last-modified']) if (res.headers.get(h)) headers.set(h, res.headers.get(h)!);
    headers.set('cache-control', 'public, max-age=86400');
    return new Response(null, { status: 304, headers });
  }
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    const status = res.status === 404 || res.status === 410 ? 404 : res.status === 416 ? 416 : 502;
    throw new ReaderError('upstream_error', `${url.host} responded with HTTP ${res.status}`, status);
  }

  const type = allowedType(res.headers.get('content-type'), url);
  if (!type) {
    await res.body?.cancel().catch(() => {});
    throw new ReaderError('upstream_error', `Content type "${res.headers.get('content-type') ?? 'unknown'}" is not a proxyable asset`, 415);
  }
  const isMedia = /^(video|audio)\//.test(type);
  const cap = isMedia ? MAX_MEDIA_BYTES : MAX_STATIC_BYTES;
  const length = Number(res.headers.get('content-length') ?? NaN);
  if (length > cap) {
    await res.body?.cancel().catch(() => {});
    throw new ReaderError('upstream_error', 'Asset too large', 413);
  }

  headers.set('content-type', type);
  headers.set('cache-control', 'public, max-age=86400, stale-while-revalidate=604800');
  const encoded = res.headers.get('content-encoding');
  if (!encoded || encoded === 'identity') {
    if (!Number.isNaN(length)) headers.set('content-length', String(length));
    for (const h of ['content-range', 'accept-ranges']) if (res.headers.get(h)) headers.set(h, res.headers.get(h)!);
  }
  for (const h of ['etag', 'last-modified']) if (res.headers.get(h)) headers.set(h, res.headers.get(h)!);

  if (req.method === 'HEAD' || !res.body) {
    await res.body?.cancel().catch(() => {});
    return new Response(null, { status: res.status, headers });
  }

  // Pass-through with a hard byte cap (Content-Length can lie or be absent).
  let sent = 0;
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        sent += value.byteLength;
        if (sent > cap) {
          ctl.abort();
          return controller.error(new Error('asset exceeds size cap'));
        }
        controller.enqueue(value);
      } catch (e) {
        controller.error(e);
      }
    },
    cancel() {
      ctl.abort();
    },
  });
  return new Response(body, { status: res.status, headers });
}
