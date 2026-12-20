/**
 * POST /api/outline — an AI-written outline of the article, streamed as NDJSON.
 *   body:  OutlineRequest
 *   reply: one JSON object per line: OutlineEntry …, then {"done":true} or {"error":"…"}
 * Entries are anchored to text blocks, in reading order. Finished outlines are cached on disk.
 * Two ways to reach Claude, chosen by OUTLINE_VIA (api | claude-code):
 *   api          the Anthropic SDK (ANTHROPIC_API_KEY, or an `ant auth login` profile)
 *   claude-code  the local `claude` command in print mode, using whatever Claude Code is signed in with
 * Default: api when ANTHROPIC_API_KEY is set, otherwise claude-code.
 */
import Anthropic from '@anthropic-ai/sdk';
import { Hono } from 'hono';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OutlineItem { id: string; kind: 'heading' | 'paragraph' | 'quote' | 'listItem'; level?: number; text: string }
export interface OutlineRequest { title: string; lang?: string; items: OutlineItem[] }
/** back: the article's back matter (notes, acknowledgements) starts here; the shorter levels leave it out. */
export interface OutlineEntry { blockId: string; level: 1 | 2 | 3; title: string; back?: true }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE_DIR = path.join(ROOT, '.cache/outline');
const MODEL = 'claude-opus-5-5';
const VERSION = 3; // bump to invalidate cached outlines when the prompt changes
const MAX_CHARS = 1_500_000;
const MIN_ITEMS = 6; // shorter pages need no outline

const SYSTEM = `You write the navigation outline for a long article that is being read aloud. The reader sees your outline as a compact table of contents beside the text and uses it to jump around, so each entry has to tell them what that stretch of the article is about.

The article arrives as numbered blocks, one per line: [number] text. Blocks the author marked as headings carry their level, like [12] (h2) text.

Reply with the outline only, one entry per line, in this exact form:
number|level|title

- number is the block where that section starts. Entries go in ascending order and no number repeats.
- level is 1, 2 or 3: 1 for the article's main parts, 2 and 3 for points nested inside the part above them. Use level 0 for one thing only: the place where the article proper ends and what follows it begins, if anything does: footnotes, endnotes, appendices, updates and corrections added later, readers' letters, related reading, acknowledgements, references, an author bio. Give that entry a plain title such as "Notes" or "Appendices". Everything from there to the end is left out of the shortened versions, so place it where the argument itself is finished.
- title is at most seven words, in the article's own language, with no trailing punctuation. Say what the section claims or covers rather than labelling its role: "Why cold emails get ignored" helps a reader, "Introduction" or "Key point" does not.

The outline is also used to shorten the article: each main part, with everything nested in it, is summed up in a sentence or two, so a main part has to be about one thing. A main part is one line of argument, running from its entry to the next level 1 entry, and its title says what that whole stretch establishes, not merely what its opening paragraph says. Never gather unrelated points under a main part to make the outline look tidy: a point that belongs to no larger argument is a main part of its own with nothing nested in it, and an article that makes ten separate points has ten main parts. Start each entry where its substance starts; a sentence or two of transition belongs to the entry it introduces.

Cover the whole article from its opening to its end, at a grain that makes the outline useful for navigation: roughly one entry per minute or two of reading, more where the argument turns quickly, fewer through long stretches on one point. The author's headings are good anchors, and you can keep their wording when it is already clear, but articles are often under-headed or headed with jokes, so add entries where a real shift happens without a heading and rewrite headings that would not make sense out of context.`;

const client = new Anthropic();

function prompt(req: OutlineRequest): string {
  const lines = req.items.map((it, i) => `[${i}] ${it.kind === 'heading' ? `(h${it.level ?? 2}) ` : ''}${it.text.replace(/\s+/g, ' ').trim()}`);
  return `Title: ${req.title}\n\n${lines.join('\n')}`;
}

/** Turns the model's text stream into validated entries, tolerating partial lines. */
export function lineParser(items: OutlineItem[], emit: (e: OutlineEntry) => void) {
  let buf = '', last = -1;
  const take = (line: string) => {
    const m = /^\s*\[?(\d+)\]?\s*\|\s*([0123])\s*\|\s*(.+?)\s*$/.exec(line);
    if (!m) return;
    const n = Number(m[1]);
    if (n <= last || n >= items.length) return;
    last = n;
    emit(m[2] === '0' ? { blockId: items[n].id, level: 1, title: m[3].slice(0, 90), back: true } : { blockId: items[n].id, level: Number(m[2]) as 1 | 2 | 3, title: m[3].slice(0, 90) });
  };
  return {
    push(text: string) { buf += text; let i: number; while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); } },
    end() { take(buf); buf = ''; },
  };
}

function describe(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError || /authentication method|apiKey|authToken/i.test((e as Error)?.message ?? '')) return 'The outline needs an Anthropic API key (set ANTHROPIC_API_KEY or run `ant auth login`).';
  if (e instanceof Anthropic.RateLimitError) return 'The outline was rate limited by the Claude API.';
  if (e instanceof Anthropic.APIError) return `Claude API error ${e.status ?? ''}: ${e.message}`.trim();
  return (e as Error)?.message || 'Outline failed.';
}

export const VIA: 'api' | 'claude-code' =
  process.env.OUTLINE_VIA === 'api' || process.env.OUTLINE_VIA === 'claude-code' ? process.env.OUTLINE_VIA
    : process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? 'api' : 'claude-code';

/** Run `claude -p` with no tools and read its streamed text. OUTLINE_CLAUDE_MODEL picks the model (default: Claude Code's own). */
function viaClaudeCode(system: string, user: string, onText: (t: string) => void, signal: AbortSignal): Promise<void> {
  const parser = { push: onText };
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--system-prompt', system, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--effort', 'low'];
  if (process.env.OUTLINE_CLAUDE_MODEL) args.push('--model', process.env.OUTLINE_CLAUDE_MODEL);
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CLAUDE_BIN || 'claude', args, { stdio: ['pipe', 'pipe', 'pipe'], signal });
    let buf = '', err = '', failure = '', streamed = false;
    const take = (line: string) => {
      if (!line.trim()) return;
      let o: any;
      try { o = JSON.parse(line); } catch { return; }
      if (o.type === 'stream_event' && o.event?.type === 'content_block_delta' && o.event.delta?.type === 'text_delta') { streamed = true; parser.push(o.event.delta.text); }
      else if (o.type === 'result') {
        if (o.is_error) failure = String(o.result || o.subtype || 'Claude Code reported an error.');
        else if (!streamed && typeof o.result === 'string') parser.push(o.result); // no partial events: use the final text
      }
    };
    child.stdout.on('data', (d: Buffer) => { buf += d.toString('utf8'); let i: number; while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d: Buffer) => { err = (err + d.toString('utf8')).slice(-600); });
    child.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ENOENT' ? new Error('The outline is set to use Claude Code, but the `claude` command was not found. Install Claude Code, or set ANTHROPIC_API_KEY.') : e));
    child.on('close', (code) => {
      take(buf);
      if (failure || code) reject(new Error(`Claude Code: ${failure || err.trim() || `exited with code ${code}`}`)); else resolve();
    });
    child.stdin.on('error', () => { /* the process went away; 'close' reports it */ });
    child.stdin.end(user);
  });
}

/**
 * Send one prompt to Claude and stream the reply's text to onText. Shared by everything that asks Claude about an
 * article (the outline, the condensed levels). `what` names the job in the refusal message.
 */
export async function streamClaude(system: string, user: string, onText: (t: string) => void, signal: AbortSignal, what = 'outline'): Promise<void> {
  if (VIA === 'claude-code') return viaClaudeCode(system, user, onText, signal);
  try {
    await run(system, user, onText, signal, true, what);
  } catch (e) {
    // Some accounts and platforms don't have the server-side fallback beta: nothing here depends on it.
    if (!(e instanceof Anthropic.BadRequestError) && !(e instanceof Anthropic.PermissionDeniedError)) throw e;
    console.warn(`[${what}] retrying without the fallback beta: ${e.message}`);
    await run(system, user, onText, signal, false, what);
  }
}

async function run(system: string, user: string, onText: (t: string) => void, signal: AbortSignal, withFallback: boolean, what: string): Promise<void> {
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 32000,
    output_config: { effort: 'low' }, // it should start appearing quickly
    ...(withFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    system,
    messages: [{ role: 'user', content: user }],
  }, { signal });
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText(event.delta.text);
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === 'refusal') throw new Error(`Claude declined to ${what === 'outline' ? 'outline' : 'condense'} this page.`);
}

async function generate(req: OutlineRequest, emit: (e: OutlineEntry) => void, signal: AbortSignal): Promise<void> {
  const parser = lineParser(req.items, emit);
  await streamClaude(SYSTEM, prompt(req), (t) => parser.push(t), signal);
  parser.end();
}

/** Which model answers, for cache keys. */
export const MODEL_KEY = VIA === 'api' ? MODEL : `claude-code:${process.env.OUTLINE_CLAUDE_MODEL ?? ''}`;
export { describe as describeClaudeError };

export const outline = new Hono();
outline.post('/api/outline', async (c) => {
  let req: OutlineRequest;
  try { req = await c.req.json(); } catch { return c.json({ error: { code: 'internal', message: 'Body must be JSON.' } }, 400); }
  if (!Array.isArray(req?.items) || req.items.some((it) => typeof it?.id !== 'string' || typeof it?.text !== 'string')) {
    return c.json({ error: { code: 'internal', message: 'items are required.' } }, 400);
  }
  if (req.items.reduce((n, it) => n + it.text.length, 0) > MAX_CHARS) return c.json({ error: { code: 'internal', message: 'Article too long to outline.' } }, 413);

  const hash = createHash('sha256').update(JSON.stringify([VERSION, MODEL_KEY, req.title, req.items.map((it) => [it.id, it.kind, it.level, it.text])])).digest('hex');
  const file = path.join(CACHE_DIR, hash + '.json');
  const signal = c.req.raw.signal;
  const enc = new TextEncoder();

  const body = new ReadableStream<Uint8Array>({
    async start(ctl) {
      const send = (o: unknown) => { try { ctl.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch { /* client went away */ } };
      try {
        if (req.items.length < MIN_ITEMS) { send({ done: true }); return; }
        if (existsSync(file)) {
          for (const e of JSON.parse(await readFile(file, 'utf8')) as OutlineEntry[]) send(e);
          send({ done: true });
          return;
        }
        const entries: OutlineEntry[] = [];
        await generate(req, (e) => { entries.push(e); send(e); }, signal);
        if (!entries.length) throw new Error('Claude replied, but not with an outline.');
        await mkdir(CACHE_DIR, { recursive: true }); await writeFile(file, JSON.stringify(entries));
        send({ done: true });
      } catch (e) {
        if (!signal.aborted) { console.warn(`[outline] ${describe(e)}`); send({ error: describe(e) }); }
      } finally {
        try { ctl.close(); } catch { /* already closed */ }
      }
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
});
