/**
 * Reading history routes.
 *   POST /api/history/open      body: OpenInput              -> { sessionId, resumeWord, completed }
 *   POST /api/history/progress  body: { sessionId, wordIndex, listenedMs }  (also accepts sendBeacon's text/plain)
 *   GET  /api/history           ?limit=&since=&query=        -> ArticleRow[]
 *   DELETE /api/history?url=                                 -> forget one article
 *   ALL  /mcp                                                -> MCP (streamable HTTP, stateless)
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { deleteArticle, listArticles, recordOpen, recordProgress, type OpenInput } from './db.ts';
import { createMcpServer } from './mcp.ts';

const MAX_TEXT = 3_000_000;
const bad = (message: string) => ({ error: { code: 'internal', message } });

export const history = new Hono();

history.post('/api/history/open', async (c) => {
  const a = await c.req.json<OpenInput>().catch(() => null);
  if (!a || typeof a.url !== 'string' || typeof a.title !== 'string' || typeof a.text !== 'string' || a.text.length > MAX_TEXT) return c.json(bad('url, title and text are required.'), 400);
  return c.json(recordOpen({ ...a, wordCount: Math.max(0, Math.round(Number(a.wordCount) || 0)) }));
});

history.post('/api/history/progress', async (c) => {
  let p: { sessionId?: string; wordIndex?: number; listenedMs?: number } | null = null;
  try { p = JSON.parse(await c.req.text()); } catch { /* handled below */ }
  if (!p || typeof p.sessionId !== 'string' || !Number.isFinite(p.wordIndex)) return c.json(bad('sessionId and wordIndex are required.'), 400);
  return recordProgress({ sessionId: p.sessionId, wordIndex: p.wordIndex!, listenedMs: Number(p.listenedMs) || 0 }) ? c.json({ ok: true }) : c.json(bad('Unknown session.'), 404);
});

history.get('/api/history', (c) => c.json(listArticles({ limit: Number(c.req.query('limit')) || undefined, since: c.req.query('since'), query: c.req.query('query') })));

history.delete('/api/history', (c) => {
  const url = c.req.query('url');
  return url && deleteArticle(url) ? c.json({ ok: true }) : c.json(bad('No such article.'), 404);
});

// Stateless MCP: a fresh server and transport per request, so there is no session to lose on restart.
history.all('/mcp', async (c) => {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = createMcpServer();
  await server.connect(transport);
  return transport.handleRequest(c.req.raw);
});
