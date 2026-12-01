/**
 * Single process for the whole app (Bun): bundles and serves the frontend and mounts the API.
 *   bun run dev    ->  http://localhost:8787   (PORT overrides; also reachable from your phone on the same network)
 */
import { app } from './server/index.ts';
import { closeBrowser, warmBrowser } from './server/extract/browser.ts';
import index from './web/index.html';
import viewDemo from './web/view-demo.html';
import gestureDemo from './web/gesture-demo.html';

const server = Bun.serve({
  port: Number(process.env.PORT ?? 8787),
  hostname: '0.0.0.0',
  idleTimeout: 120, // extraction of heavy pages and long speech blocks can take a while
  development: process.env.NODE_ENV !== 'production',
  routes: {
    '/': index,
    '/view-demo.html': viewDemo,
    '/gesture-demo.html': gestureDemo,
    '/api/*': (req, srv) => app.fetch(req, { ip: srv.requestIP(req)?.address }),
  },
  fetch: () => new Response('Not found', { status: 404 }),
});

console.log(`Reader running at ${server.url}`);
for (const k of ['CARTESIA_API_KEY', 'ELEVENLABS_API_KEY']) if (!process.env[k]) console.log(`  note: ${k} is not set — that provider's voices will fail`);
warmBrowser();

const stop = () => { server.stop(); closeBrowser().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
