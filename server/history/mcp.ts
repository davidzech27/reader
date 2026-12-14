/**
 * MCP server over the reading history: what was read, when, how far, and the text itself.
 * Served two ways: over HTTP at /mcp by the app (app.ts), and over stdio by `bun mcp.ts`.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getArticle, listArticles, listSessions, type ArticleRow } from './db.ts';

const minutes = (ms: number) => Math.round(ms / 6000) / 10;
const pct = (word: number, count: number) => (count > 0 ? Math.min(100, Math.round((word / count) * 100)) : 0);

function summary(a: ArticleRow) {
  return {
    url: a.url, title: a.title, site: a.site ?? undefined, byline: a.byline ?? undefined,
    words: a.word_count,
    progress_percent: pct(a.word_index, a.word_count),
    furthest_percent: pct(a.furthest_word, a.word_count),
    finished: !!a.completed_at, finished_at: a.completed_at ?? undefined,
    minutes_listened: minutes(a.listened_ms),
    times_opened: a.opens,
    first_opened_at: a.first_opened_at, last_read_at: a.last_read_at,
  };
}
const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: 'reader-history', version: '1.0.0' });

  server.registerTool('list_reading_history', {
    title: 'List reading history',
    description: 'Articles the user has opened in Reader, most recently read first, with how far they got (progress_percent is where they are now, furthest_percent the furthest point reached), whether they finished, and minutes listened. Use get_article for the text of one.',
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional().describe('How many articles to return (default 20).'),
      since: z.string().optional().describe('Only articles read at or after this ISO 8601 time, e.g. 2026-12-01 or 2026-12-01T00:00:00Z.'),
      query: z.string().optional().describe('Only articles whose title, site, URL or text contains this.'),
      status: z.enum(['any', 'finished', 'unfinished']).optional().describe('Filter by whether the article was finished (default any).'),
    },
    annotations: { readOnlyHint: true },
  }, async (a) => reply(listArticles(a).map(summary)));

  server.registerTool('get_article', {
    title: 'Get an article from the reading history',
    description: 'The stored text of an article the user read in Reader, with the same progress details as list_reading_history. The text is split at the point the reader has reached, so you can tell what they have and have not heard yet.',
    inputSchema: {
      url: z.string().describe('The article URL, as returned by list_reading_history.'),
      part: z.enum(['all', 'read', 'unread']).optional().describe('all (default): the whole text. read: only what the reader has heard so far. unread: only the rest.'),
    },
    annotations: { readOnlyHint: true },
  }, async ({ url, part }) => {
    const a = getArticle(url);
    if (!a) return { ...reply({ error: `No article with URL ${url} in the reading history.` }), isError: true };
    // Find the character offset of the furthest word reached: words are whitespace-delimited, paragraphs are separated by blank lines.
    let cut = 0, n = 0;
    const re = /\S+/g;
    for (let m: RegExpExecArray | null; n < a.furthest_word && (m = re.exec(a.text)); n++) cut = m.index + m[0].length;
    const read = a.text.slice(0, cut), unread = a.text.slice(cut).trimStart();
    return reply({ ...summary(a), ...(part === 'read' ? { text_read: read } : part === 'unread' ? { text_unread: unread } : { text_read: read, text_unread: unread }) });
  });

  server.registerTool('list_reading_sessions', {
    title: 'List reading sessions',
    description: 'Individual listening sessions in Reader, newest first: which article, when, how long, and which part of it (as percentages). Use this for questions about a particular day or about reading habits over time.',
    inputSchema: {
      since: z.string().optional().describe('Only sessions that started at or after this ISO 8601 time.'),
      until: z.string().optional().describe('Only sessions that started before this ISO 8601 time.'),
      url: z.string().optional().describe('Only sessions for this article.'),
      limit: z.number().int().min(1).max(500).optional().describe('How many sessions to return (default 50).'),
    },
    annotations: { readOnlyHint: true },
  }, async (a) => reply(listSessions(a).map((s) => ({
    url: s.url, title: s.title, started_at: s.started_at, ended_at: s.ended_at, minutes_listened: minutes(s.listened_ms),
    from_percent: pct(s.from_word, s.word_count), to_percent: pct(s.to_word, s.word_count),
  }))));

  return server;
}
