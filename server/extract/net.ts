/**
 * Network safety layer shared by /api/extract, /api/asset and the browser (through guard.ts):
 *   - URL validation (scheme, credentials, port allowlist)
 *   - SSRF guard (DNS resolution + private/loopback/link-local/metadata range rejection)
 *   - safeFetch(): fetch with manual redirect following that re-validates every hop
 *
 * Known limitation (POC): the DNS check and the connection are two separate lookups, so a
 * hostile resolver could rebind between them. Pinning the checked IP needs a custom undici
 * dispatcher (not exposed by Node's built-in fetch). When an egress proxy is in use the proxy
 * does the resolving anyway.
 */
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import type { ApiError } from '../../shared/contracts.ts';

export type ErrorCode = ApiError['error']['code'];

const STATUS: Record<ErrorCode, number> = {
  bad_url: 400,
  rate_limited: 429,
  blocked_host: 403,
  fetch_failed: 502,
  timeout: 504,
  not_article: 422,
  upstream_error: 502,
  internal: 500,
};

export class ReaderError extends Error {
  code: ErrorCode;
  status: number;
  constructor(code: ErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status ?? STATUS[code];
  }
  toJSON(): ApiError {
    return { error: { code: this.code, message: this.message } };
  }
}

/** The site put a bot check in front of the page, and nobody passed it. An archived copy can stand in. */
export class Challenged extends ReaderError {
  constructor(host: string) { super('fetch_failed', `${host} asked for a human check that nobody passed`); }
}

/** Thrown inside a load that was stopped because another route to the same page won (see pipeline.ts). */
export class Cancelled extends Error {
  constructor() { super('cancelled'); }
}

const HOST_SPACING_MS = 250;
const nextSlot = new Map<string, number>();
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}
/**
 * Start at most one request per host every HOST_SPACING_MS. For the hosts that answer bursts with 429
 * (Wikimedia's CDN, archive.org): the asset proxy and the archive lookups both queue here.
 */
export async function hostSlot(host: string, signal?: AbortSignal): Promise<void> {
  const now = Date.now(), at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + HOST_SPACING_MS);
  if (nextSlot.size > 2000) nextSlot.clear();
  if (at > now) await sleep(at - now, signal);
}

export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);

/** Dev escape hatch: ALLOW_LOCAL=1 permits loopback targets (any port). Never set in production. */
export function allowLocal(): boolean {
  return process.env.ALLOW_LOCAL === '1';
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (also Alibaba metadata 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
] as const) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 (can map to private v4)
  ['64:ff9b:1::', 48],
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (can embed private v4)
  ['fc00::', 7], // unique local (incl. fd00:ec2::254 metadata)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const) blocked.addSubnet(net, prefix, 'ipv6');

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** Extract the embedded IPv4 of an IPv4-mapped / -compatible IPv6 address, if any. */
function embeddedV4(ip: string): string | null {
  const m = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return m[1];
  const h = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (h) {
    const a = parseInt(h[1], 16);
    const b = parseInt(h[2], 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return null;
}

export function isLoopbackIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return loopback.check(ip, 'ipv4');
  if (fam === 6) {
    const v4 = embeddedV4(ip);
    return v4 ? loopback.check(v4, 'ipv4') : loopback.check(ip, 'ipv6');
  }
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return blocked.check(ip, 'ipv4');
  if (fam === 6) {
    const v4 = embeddedV4(ip);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return true; // not an IP at all
}

/** Syntactic validation only. Throws bad_url / blocked_host. */
export function parseTarget(raw: string | URL): URL {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(String(raw).trim());
  } catch {
    throw new ReaderError('bad_url', 'Not a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ReaderError('bad_url', `Unsupported scheme "${url.protocol.replace(':', '')}" (http/https only)`);
  }
  if (url.username || url.password) throw new ReaderError('bad_url', 'URLs with credentials are not allowed');
  if (!url.hostname) throw new ReaderError('bad_url', 'URL has no host');
  if (!ALLOWED_PORTS.has(url.port)) {
    const host = bareHost(url);
    const local = host === 'localhost' || isLoopbackIp(host);
    if (!(allowLocal() && local)) throw new ReaderError('blocked_host', `Port ${url.port} is not allowed`);
  }
  return url;
}

function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

/** True when Node's fetch will send this request through an env-configured proxy. */
function viaEnvProxy(url: URL): boolean {
  if (process.env.NODE_USE_ENV_PROXY !== '1') return false;
  const proxy =
    url.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy;
  return !!proxy;
}

const dnsCache = new Map<string, { at: number; ok: boolean }>();

/** Resolve the host and reject anything that is not a public address. Throws blocked_host / fetch_failed. */
export async function assertPublicHost(url: URL): Promise<void> {
  const host = bareHost(url);
  const deny = () => new ReaderError('blocked_host', `Host "${host}" is not allowed`);

  if (isIP(host)) {
    if (allowLocal() && isLoopbackIp(host)) return;
    if (isBlockedIp(host)) throw deny();
    return;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (allowLocal()) return;
    throw deny();
  }
  if (!host.includes('.') || /\.(local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/.test(host)) {
    throw deny();
  }

  const cached = dnsCache.get(host);
  if (cached && Date.now() - cached.at < 60_000) {
    if (!cached.ok) throw deny();
    return;
  }
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch (e) {
    // Behind an egress proxy the sandbox often has no DNS at all: the proxy resolves (and
    // polices) the name itself, so there is nothing local to protect by refusing here.
    if (viaEnvProxy(url)) return;
    throw new ReaderError('fetch_failed', `Could not resolve host "${host}"`);
  }
  const ok = addrs.length > 0 && addrs.every((a) => !isBlockedIp(a.address));
  if (dnsCache.size > 2000) dnsCache.clear();
  dnsCache.set(host, { at: Date.now(), ok });
  if (!ok) throw deny();
}

export interface SafeFetchInit {
  method?: string;
  headers?: Record<string, string | undefined>;
  body?: Uint8Array | string | null;
  signal?: AbortSignal;
  maxRedirects?: number;
}

/** fetch() that validates the target and every redirect hop. Never returns a followable 3xx. */
export async function safeFetch(raw: string | URL, init: SafeFetchInit = {}): Promise<{ res: Response; url: URL }> {
  let url = parseTarget(raw);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body ?? undefined;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) if (v != null && v !== '') headers[k.toLowerCase()] = v;
  const max = init.maxRedirects ?? 5;

  for (let hop = 0; ; hop++) {
    await assertPublicHost(url);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : (body as BodyInit | undefined),
        redirect: 'manual',
        signal: init.signal,
      });
    } catch (e: any) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw new ReaderError('timeout', `Timed out fetching ${url.host}`);
      }
      const why = e?.cause?.code || e?.cause?.message || e?.message || 'network error';
      throw new ReaderError('fetch_failed', `Could not fetch ${url.host}: ${why}`);
    }
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && res.status !== 304 && loc) {
      await res.body?.cancel().catch(() => {});
      if (hop >= max) throw new ReaderError('fetch_failed', 'Too many redirects');
      let next: URL;
      try {
        next = new URL(loc, url);
      } catch {
        throw new ReaderError('fetch_failed', 'Invalid redirect target');
      }
      if (next.origin !== url.origin) delete headers['authorization'];
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      url = parseTarget(next); // re-validated (incl. DNS) at the top of the loop
      continue;
    }
    return { res, url };
  }
}

/** Read a body up to `max` bytes. Over the cap: truncate (if allowed) or throw upstream_error. */
export async function readCapped(res: Response, max: number, truncate = false): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (!truncate && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new ReaderError('upstream_error', 'Response too large');
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > max) {
        if (!truncate) throw new ReaderError('upstream_error', 'Response too large');
        chunks.push(value.subarray(0, max - total));
        total = max;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (e: any) {
    if (e instanceof ReaderError) throw e;
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ReaderError('timeout', 'Timed out reading response');
    throw new ReaderError('fetch_failed', `Connection lost while reading response: ${e?.message ?? e}`);
  } finally {
    reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
