/**
 * Single process for the whole app (Bun): bundles and serves the frontend and mounts the API.
 *   bun run dev    ->  http://localhost:8787   (PORT overrides; also reachable from your phone on the same network)
 */
import { VIA } from './server/outline/index.ts';
import { app } from './server/index.ts';
import { closeBrowser, warmBrowser } from './server/extract/browser.ts';
import index from './web/index.html';
import viewDemo from './web/view-demo.html';
import gestureDemo from './web/gesture-demo.html';

const server = Bun.serve({
  port: Number(process.env.PORT ?? 8787),
  hostname: '0.0.0.0',
  idleTimeout: 120, // extraction of heavy pages and long speech blocks can take a while
  // Always the production build, `bun run dev` included (it restarts on every change instead of hot-reloading).
  // Its stylesheet and script names change with their content. The development server's stylesheet names do not, so
  // anything caching in between (a CDN, the browser) kept serving old styles next to new code. READER_HMR=1 opts in.
  development: process.env.READER_HMR === '1',
  routes: {
    '/': index,
    '/*': index, // an article's address is the path itself: /https://example.com/post
    '/view-demo.html': viewDemo,
    '/gesture-demo.html': gestureDemo,
    '/api/*': (req, srv) => app.fetch(req, { ip: srv.requestIP(req)?.address }),
    '/mcp': (req, srv) => app.fetch(req, { ip: srv.requestIP(req)?.address }),
  },
  fetch: () => new Response('Not found', { status: 404 }),
});

console.log(`Reader running at ${server.url}`);
console.log(`  reading history over MCP: ${server.url}mcp  (or stdio: bun ${import.meta.dir}/mcp.ts)`);
if (!process.env.CARTESIA_API_KEY) console.log('  note: CARTESIA_API_KEY is not set — speech will fail');
console.log(`  outline: ${VIA === 'api' ? 'Claude API' : 'Claude Code (the local `claude` command)'}`);
warmBrowser();

const stop = () => { server.stop(); closeBrowser().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
