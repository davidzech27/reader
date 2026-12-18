/**
 * Reading history, stored in SQLite at data/reader.db (override with READER_DB).
 *   articles  one row per URL: what it is, its text, how far the reader got, total listening time
 *   sessions  one row per time the article was opened and read
 *   documents the extracted article as it was shown, so it reopens at once and outlives the page
 */
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

let db: Database | null = null;
function open(): Database {
  if (db) return db;
  const FILE = process.env.READER_DB || path.join(ROOT, 'data/reader.db');
  if (FILE !== ':memory:') mkdirSync(path.dirname(FILE), { recursive: true });
  db = new Database(FILE, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS articles (
      url TEXT PRIMARY KEY, title TEXT NOT NULL, site TEXT, byline TEXT, lang TEXT,
      word_count INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '',
      first_opened_at TEXT NOT NULL, last_read_at TEXT NOT NULL,
      word_index INTEGER NOT NULL DEFAULT 0, furthest_word INTEGER NOT NULL DEFAULT 0,
      listened_ms INTEGER NOT NULL DEFAULT 0, opens INTEGER NOT NULL DEFAULT 0, completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, url TEXT NOT NULL REFERENCES articles(url) ON DELETE CASCADE,
      started_at TEXT NOT NULL, ended_at TEXT NOT NULL,
      from_word INTEGER NOT NULL, to_word INTEGER NOT NULL, listened_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS documents (
      key TEXT PRIMARY KEY, url TEXT NOT NULL, source TEXT NOT NULL, doc TEXT NOT NULL, saved_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS documents_url ON documents(url);
    CREATE INDEX IF NOT EXISTS sessions_url ON sessions(url);
    CREATE INDEX IF NOT EXISTS sessions_started ON sessions(started_at);
    CREATE INDEX IF NOT EXISTS articles_last ON articles(last_read_at);
  `);
  return db;
}

export interface OpenInput { url: string; title: string; site?: string; byline?: string; lang?: string; wordCount: number; text: string }
export interface ArticleRow {
  url: string; title: string; site: string | null; byline: string | null; lang: string | null;
  word_count: number; first_opened_at: string; last_read_at: string;
  word_index: number; furthest_word: number; listened_ms: number; opens: number; completed_at: string | null;
}
export interface SessionRow { id: string; url: string; title: string; started_at: string; ended_at: string; from_word: number; to_word: number; listened_ms: number; word_count: number }

/** A word index counts as "finished" this close to the end (trailing footnotes and sign-offs are rarely listened to). */
const DONE_FRACTION = 0.97;
const now = () => new Date().toISOString();

/** Record that an article was opened. Returns the new session id and where the reader left off last time. */
export function recordOpen(a: OpenInput): { sessionId: string; resumeWord: number; completed: boolean } {
  const d = open(), t = now();
  const prev = d.query<{ word_index: number; completed_at: string | null }, [string]>('SELECT word_index, completed_at FROM articles WHERE url = ?').get(a.url);
  d.query(`INSERT INTO articles (url, title, site, byline, lang, word_count, text, first_opened_at, last_read_at, opens)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 1)
           ON CONFLICT(url) DO UPDATE SET title = ?2, site = ?3, byline = ?4, lang = ?5, word_count = ?6, text = ?7, opens = opens + 1`)
    .run(a.url, a.title, a.site ?? null, a.byline ?? null, a.lang ?? null, a.wordCount, a.text, t);
  const sessionId = crypto.randomUUID();
  const resumeWord = prev && !prev.completed_at ? Math.min(prev.word_index, Math.max(0, a.wordCount - 1)) : 0;
  d.query('INSERT INTO sessions (id, url, started_at, ended_at, from_word, to_word) VALUES (?, ?, ?, ?, ?, ?)').run(sessionId, a.url, t, t, resumeWord, resumeWord);
  return { sessionId, resumeWord, completed: !!prev?.completed_at };
}

/** Record progress within a session. listenedMs is the listening time since the previous report. */
export function recordProgress(p: { sessionId: string; wordIndex: number; listenedMs: number }): boolean {
  const d = open(), t = now();
  const s = d.query<{ url: string }, [string]>('SELECT url FROM sessions WHERE id = ?').get(p.sessionId);
  if (!s) return false;
  const w = Math.max(0, Math.round(p.wordIndex)), ms = Math.min(10 * 60_000, Math.max(0, Math.round(p.listenedMs)));
  d.query('UPDATE sessions SET ended_at = ?, to_word = ?, listened_ms = listened_ms + ? WHERE id = ?').run(t, w, ms, p.sessionId);
  d.query(`UPDATE articles SET word_index = ?1, furthest_word = CASE WHEN ?2 > 0 THEN MAX(furthest_word, ?1) ELSE furthest_word END, listened_ms = listened_ms + ?2,
             last_read_at = CASE WHEN ?2 > 0 THEN ?3 ELSE last_read_at END,
             completed_at = CASE WHEN completed_at IS NULL AND ?2 > 0 AND word_count > 0 AND ?1 >= word_count * ${DONE_FRACTION} THEN ?3 ELSE completed_at END
           WHERE url = ?4`).run(w, ms, t, s.url);
  return true;
}

export function listArticles(o: { limit?: number; since?: string; query?: string; status?: 'any' | 'finished' | 'unfinished' } = {}): ArticleRow[] {
  const where: string[] = ['listened_ms > 0 OR opens > 0'], args: (string | number)[] = [];
  if (o.since) { where.push('last_read_at >= ?'); args.push(o.since); }
  if (o.query) { where.push("(title LIKE ? OR site LIKE ? OR url LIKE ? OR text LIKE ?)"); const q = `%${o.query}%`; args.push(q, q, q, q); }
  if (o.status === 'finished') where.push('completed_at IS NOT NULL');
  if (o.status === 'unfinished') where.push('completed_at IS NULL');
  args.push(Math.min(200, Math.max(1, o.limit ?? 20)));
  return open().query<ArticleRow, (string | number)[]>(
    `SELECT url, title, site, byline, lang, word_count, first_opened_at, last_read_at, word_index, furthest_word, listened_ms, opens, completed_at
     FROM articles WHERE ${where.map((w) => `(${w})`).join(' AND ')} ORDER BY last_read_at DESC LIMIT ?`).all(...args);
}

export function getArticle(url: string): (ArticleRow & { text: string }) | null {
  return open().query<ArticleRow & { text: string }, [string]>('SELECT * FROM articles WHERE url = ?').get(url) ?? null;
}

export function listSessions(o: { limit?: number; since?: string; until?: string; url?: string } = {}): SessionRow[] {
  const where: string[] = ['s.listened_ms > 0'], args: (string | number)[] = [];
  if (o.since) { where.push('s.started_at >= ?'); args.push(o.since); }
  if (o.until) { where.push('s.started_at < ?'); args.push(o.until); }
  if (o.url) { where.push('s.url = ?'); args.push(o.url); }
  args.push(Math.min(500, Math.max(1, o.limit ?? 50)));
  return open().query<SessionRow, (string | number)[]>(
    `SELECT s.id, s.url, a.title, s.started_at, s.ended_at, s.from_word, s.to_word, s.listened_ms, a.word_count
     FROM sessions s JOIN articles a ON a.url = s.url WHERE ${where.join(' AND ')} ORDER BY s.started_at DESC LIMIT ?`).all(...args);
}

export function deleteArticle(url: string): boolean {
  const d = open();
  d.query('DELETE FROM sessions WHERE url = ?').run(url);
  d.query('DELETE FROM documents WHERE url = ?').run(url);
  return d.query('DELETE FROM articles WHERE url = ?').run(url).changes > 0;
}

/** Keep an extracted article. `key` is the request it answers; `url` is the article's own address (what history uses). */
export function saveDocument(key: string, url: string, source: string, doc: unknown): void {
  open().query('INSERT OR REPLACE INTO documents (key, url, source, doc, saved_at) VALUES (?, ?, ?, ?, ?)').run(key, url, source, JSON.stringify(doc), now());
}

export function loadDocument<T>(key: string): { doc: T; source: string } | null {
  const r = open().query<{ doc: string; source: string }, [string]>('SELECT doc, source FROM documents WHERE key = ?').get(key);
  if (!r) return null;
  try { return { doc: JSON.parse(r.doc) as T, source: r.source }; } catch { return null; }
}

export function forgetDocument(key: string): void {
  open().query('DELETE FROM documents WHERE key = ?').run(key);
}
