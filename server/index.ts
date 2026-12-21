/**
 * Reader API server (Hono).  GET /api/extract, GET /api/asset — see shared/contracts.ts.
 * `app` is exported so other tracks can mount routes (e.g. speech) before or after import.
 *
 * Env: PORT (8787) · ALLOW_LOCAL=1 (dev only: permit loopback targets) · TRUST_PROXY=1 (use
 * X-Forwarded-For for rate limiting) · PUBLIC_BASE_URL (make /api/asset URLs absolute)
 * · NODE_USE_ENV_PROXY=1 + HTTPS_PROXY (outbound via proxy; set by `npm run server`).
 */
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { pathToFileURL } from 'node:url';
import type { ApiError } from '../shared/contracts.ts';
import { proxyAsset } from './extract/asset.ts';
import { checkInput, checkFields, checkPicture, closeBrowser, pendingChecks, warmBrowser } from './extract/browser.ts';
import { Cancelled, ReaderError } from './extract/net.ts';
import { extract } from './extract/pipeline.ts';
import { history } from './history/index.ts';
import { outline } from './outline/index.ts';
import { levels } from './levels/index.ts';
import { speech } from './speech/index.ts';

export const app = new Hono();

app.use('*', cors({ origin: '*', allowMethods: ['GET', 'HEAD', 'POST', 'OPTIONS'], exposeHeaders: ['server-timing', 'x-reader-cache', 'x-reader-source', 'x-reader-theme', 'content-range', 'accept-ranges'] }));

/* ── tiny per-IP fixed-window rate limit ── */
const buckets = new Map<string, { count: number; reset: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 60_000).unref();

function clientIp(c: Context): string {
  if (process.env.TRUST_PROXY === '1') {
    const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (fwd) return fwd;
  }
  const direct = (c.env as { ip?: string } | undefined)?.ip; // set by app.ts under Bun.serve
  if (direct) return direct;
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function rateLimit(name: string, perMinute: number) {
  return async (c: Context, next: () => Promise<void>) => {
    const key = `${name}:${clientIp(c)}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || b.reset <= now) buckets.set(key, (b = { count: 0, reset: now + 60_000 }));
    if (++b.count > perMinute) {
      c.header('retry-after', String(Math.ceil((b.reset - now) / 1000)));
      return c.json<ApiError>({ error: { code: 'rate_limited', message: 'Rate limit exceeded, slow down' } }, 429);
    }
    await next();
  };
}

function fail(c: Context, e: unknown): Response {
  if (e instanceof ReaderError) return c.json(e.toJSON(), e.status as any);
  if (e instanceof Cancelled) return c.body(null, 499 as any); // the one asking has gone; nobody reads this
  console.error('[server] unexpected error:', e);
  return c.json<ApiError>({ error: { code: 'internal', message: 'Internal error' } }, 500);
}

app.route('/', speech);
app.route('/', outline);
app.route('/', levels);
app.route('/', history);

app.get('/api/health', (c) => c.json({ ok: true }));

app.get('/api/extract', rateLimit('extract', Number(process.env.EXTRACT_RPM ?? 30)), async (c) => {
  const url = c.req.query('url');
  if (!url) return fail(c, new ReaderError('bad_url', 'Missing ?url='));
  try {
    const t = performance.now();
    const { doc, meta } = await extract(url, { signal: c.req.raw.signal, fresh: c.req.query('fresh') === '1', prefer: c.req.query('archived') === '1' ? 'archive-only' : c.req.query('live') === '1' ? 'live' : 'archive' });
    const timing = Object.entries({ ...meta.timings, total: Math.round(performance.now() - t) })
      .map(([k, v]) => `${k};dur=${v}`)
      .join(', ');
    c.header('server-timing', timing);
    c.header('x-reader-cache', meta.cache);
    c.header('x-reader-source', meta.source);
    c.header('x-reader-theme', meta.theme);
    return c.json(doc);
  } catch (e) {
    return fail(c, e);
  }
});

/* ── bot checks, for a person to pass (see shared/contracts.ts) ── */
app.get('/api/checks', (c) => {
  c.header('cache-control', 'no-store');
  return c.json({ checks: pendingChecks() });
});
app.get('/api/checks/:id/picture', async (c) => {
  const [jpeg, fields] = await Promise.all([checkPicture(c.req.param('id')), checkFields(c.req.param('id'))]);
  if (!jpeg) return c.body(null, 404);
  return c.body(jpeg as Uint8Array<ArrayBuffer>, 200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-reader-fields': JSON.stringify(fields) });
});
app.post('/api/checks/:id/input', async (c) => {
  const input = await c.req.json().catch(() => null);
  if (!input || typeof input !== 'object') return fail(c, new ReaderError('bad_url', 'Malformed input'));
  return c.body(null, (await checkInput(c.req.param('id'), input)) ? 204 : 404);
});

app.on(['GET', 'HEAD'], '/api/asset', rateLimit('asset', Number(process.env.ASSET_RPM ?? 1200)), async (c) => {
  const url = c.req.query('url');
  if (!url) return fail(c, new ReaderError('bad_url', 'Missing ?url='));
  try {
    return await proxyAsset(url, c.req.query('ref') ?? null, c.req.raw);
  } catch (e) {
    return fail(c, e);
  }
});

app.onError((e, c) => fail(c, e));

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(`[server] reader API on http://localhost:${info.port}${process.env.ALLOW_LOCAL === '1' ? '  (ALLOW_LOCAL=1: loopback targets permitted)' : ''}`);
    if (process.env.NODE_USE_ENV_PROXY !== '1' && (process.env.HTTPS_PROXY || process.env.https_proxy)) {
      console.warn('[server] HTTPS_PROXY is set but NODE_USE_ENV_PROXY!=1: outbound fetches will bypass the proxy');
    }
    warmBrowser();
  });
  const stop = () => {
    server.close();
    closeBrowser().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
