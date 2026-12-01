/**
 * Single process for the whole app (Bun): bundles and serves the frontend and mounts the API.
 *   bun run dev    ->  http://localhost:8787   (PORT overrides; also reachable from your phone on the same network)
 */
import { app } from './server/index.ts';
import { closeBrowser, warmBrowser } from './server/extract/browser.ts';
import index from './web/index.html';
import viewDemo from './web/view-demo.html';
import gestureDemo from './web/gesture-demo.html';

// Optional lock for public deployments: with APP_PASSWORD set, the API (page fetching and paid speech)
// requires HTTP Basic auth — any username, this password. The browser asks once and remembers.
const PASSWORD = process.env.APP_PASSWORD;
function denied(req: Request): Response | null {
  if (!PASSWORD) return null;
  const [scheme, value] = (req.headers.get('authorization') ?? '').split(' ');
  if (scheme === 'Basic' && value) {
    const given = Buffer.from(atob(value).split(':').slice(1).join(':'));
    const want = Buffer.from(PASSWORD);
    if (given.length === want.length && crypto.timingSafeEqual(given, want)) return null;
  }
  return new Response('Password required', { status: 401, headers: { 'www-authenticate': 'Basic realm="Reader"' } });
}

// With a password, "/" asks for it (a page load is what makes the browser prompt) and then hands over to the app.
const page: Record<string, unknown> = PASSWORD
  ? { '/': (req: Request) => denied(req) ?? Response.redirect('/app' + new URL(req.url).search, 302), '/app': index }
  : { '/': index };

const server = Bun.serve({
  port: Number(process.env.PORT ?? 8787),
  hostname: '0.0.0.0',
  idleTimeout: 120, // extraction of heavy pages and long speech blocks can take a while
  development: process.env.NODE_ENV !== 'production',
  routes: {
    ...(page as { '/': typeof index }),
    '/view-demo.html': viewDemo,
    '/gesture-demo.html': gestureDemo,
    '/api/*': (req, srv) => denied(req) ?? app.fetch(req, { ip: srv.requestIP(req)?.address }),
  },
  fetch: () => new Response('Not found', { status: 404 }),
});

console.log(`Reader running at ${server.url}`);
for (const k of ['CARTESIA_API_KEY', 'ELEVENLABS_API_KEY']) if (!process.env[k]) console.log(`  note: ${k} is not set — that provider's voices will fail`);
if (!PASSWORD && process.env.NODE_ENV === 'production') console.log('  note: APP_PASSWORD is not set — anyone with the URL can use your speech credits');
warmBrowser();

const stop = () => { server.stop(); closeBrowser().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
