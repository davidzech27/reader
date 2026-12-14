/**
 * Speech route: POST /api/speech (Cartesia) (see shared/contracts.ts §3).
 * One request = one text block. Results are cached on disk by content hash.
 * API key: CARTESIA_API_KEY env var (in the Claude cloud session the
 * egress proxy injects it, so the placeholder default is enough there).
 */
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SpeechRequest, SpeechResult, SpeechTiming } from '../../shared/contracts.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE_DIR = path.join(ROOT, '.cache/speech');
const MAX_CHARS = 5000;

const key = (name: string) => process.env[name] || 'proxy-injected';

/** Whitespace-delimited tokens with char offsets — must match tokenize() in the contract. */
export function tokens(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  const re = /\S+/g; let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  return out;
}

/** Make timings monotonic and gap-free so exactly one word is current at any time. */
function tidy(t: SpeechTiming[], durationMs: number): SpeechTiming[] {
  for (let i = 0; i < t.length; i++) {
    const prevEnd = i ? t[i - 1].startMs : 0;
    t[i].startMs = Math.max(prevEnd, Math.round(t[i].startMs));
    const next = i + 1 < t.length ? Math.max(t[i].startMs, Math.round(t[i + 1].startMs)) : Math.round(durationMs);
    t[i].endMs = Math.max(t[i].startMs, next);
  }
  return t;
}

function wav(pcm: Buffer, sampleRate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/* ── Cartesia: SSE stream of raw PCM chunks + word timestamps ── */
async function cartesia(req: SpeechRequest, signal?: AbortSignal): Promise<SpeechResult> {
  const sampleRate = 24000;
  const r = await fetch('https://api.cartesia.ai/tts/sse', {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', 'Cartesia-Version': '2025-04-16', 'X-API-Key': key('CARTESIA_API_KEY') },
    body: JSON.stringify({
      model_id: req.voice.model || 'sonic-3', transcript: req.text, voice: { mode: 'id', id: req.voice.voiceId },
      output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: sampleRate }, language: (req.lang || 'en').slice(0, 2), add_timestamps: true,
    }),
  });
  if (!r.ok) throw new Error(`Cartesia ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const pcm: Buffer[] = []; const spoken: { text: string; start: number }[] = [];
  for (const line of (await r.text()).split('\n')) {
    if (!line.startsWith('data:')) continue;
    let e: any; try { e = JSON.parse(line.slice(5)); } catch { continue; }
    if (e.type === 'chunk' && e.data) pcm.push(Buffer.from(e.data, 'base64'));
    else if (e.type === 'timestamps') e.word_timestamps.words.forEach((w: string, i: number) => spoken.push({ text: w, start: e.word_timestamps.start[i] * 1000 }));
    else if (e.type === 'error') throw new Error(`Cartesia: ${e.error || JSON.stringify(e).slice(0, 200)}`);
  }
  const audio = Buffer.concat(pcm), durationMs = (audio.length / 2 / sampleRate) * 1000;
  // Cartesia's words may be split differently from ours; align by consuming non-space characters.
  // Punctuation-only tokens (dashes, bullets) are usually not reported; they inherit a neighbour's time.
  const size = (t: string) => (t.match(/[\p{L}\p{N}]/gu) || []).length;
  const toks = tokens(req.text); const starts: number[] = new Array(toks.length).fill(NaN);
  let ti = 0, used = 0; // letters/digits consumed in toks[ti]
  const skipEmpty = () => { while (ti < toks.length && size(toks[ti].text) === 0) ti++; };
  for (const s of spoken) {
    const n = size(s.text); if (!n) continue;
    skipEmpty(); if (ti >= toks.length) break;
    if (used === 0) starts[ti] = s.start;
    used += n;
    while (ti < toks.length && used >= size(toks[ti].text)) { used -= size(toks[ti].text); ti++; skipEmpty(); if (used > 0 && ti < toks.length) starts[ti] = s.start; }
  }
  // Unreported tokens take the next word's start, so tidy() gives them zero width and they are never 'current'.
  for (let i = starts.length - 1; i >= 0; i--) if (Number.isNaN(starts[i])) starts[i] = i + 1 < starts.length ? starts[i + 1] : durationMs;
  const timings = toks.map((w, i) => ({ start: w.start, end: w.end, startMs: starts[i], endMs: starts[i] }));
  return { mime: 'audio/wav', audioBase64: wav(audio, sampleRate).toString('base64'), durationMs, timings: tidy(timings, durationMs) };
}

function silence(req: SpeechRequest): SpeechResult {
  const timings = tokens(req.text).map((w) => ({ start: w.start, end: w.end, startMs: 0, endMs: 250 }));
  return { mime: 'audio/wav', audioBase64: wav(Buffer.alloc(4000), 8000).toString('base64'), durationMs: 250, timings };
}

/**
 * Providers cap simultaneous requests per account (Cartesia's entry plan allows 2), while the player asks for
 * several sentences at once. Requests queue here per provider; a request the listener has skipped past is dropped
 * from the queue, and a 429 is retried after a short wait instead of stopping playback.
 */
const LIMIT = Math.max(1, Number(process.env.SPEECH_CONCURRENCY) || 2);
const active = new Map<string, number>();
const queues = new Map<string, (() => void)[]>();
async function slot<T>(provider: string, signal: AbortSignal | undefined, job: () => Promise<T>): Promise<T> {
  if ((active.get(provider) ?? 0) >= LIMIT) {
    await new Promise<void>((resolve, reject) => {
      const q = queues.get(provider) ?? queues.set(provider, []).get(provider)!;
      const go = () => { signal?.removeEventListener('abort', cancel); resolve(); };
      const cancel = () => { const i = q.indexOf(go); if (i >= 0) q.splice(i, 1); reject(signal!.reason); };
      q.push(go);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  } else active.set(provider, (active.get(provider) ?? 0) + 1);
  try { return await job(); }
  finally {
    const next = queues.get(provider)?.shift();
    if (next) next(); // hand the slot straight to the next in line
    else active.set(provider, (active.get(provider) ?? 1) - 1);
  }
}
async function withRetry(signal: AbortSignal | undefined, job: () => Promise<SpeechResult>): Promise<SpeechResult> {
  for (let attempt = 0; ; attempt++) {
    try { return await job(); }
    catch (e) {
      if (signal?.aborted || attempt >= 4 || !/\b429\b|too many/i.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt + Math.random() * 200));
    }
  }
}

export async function synthesize(req: SpeechRequest, signal?: AbortSignal): Promise<SpeechResult> {
  // Providers reject text with nothing to pronounce (a stray "[" or "—" paragraph): give it a short silence instead.
  if (!/[\p{L}\p{N}]/u.test(req.text)) return silence(req);
  const hash = createHash('sha256').update(JSON.stringify([req.voice, req.lang || '', req.text])).digest('hex');
  const file = path.join(CACHE_DIR, hash + '.json');
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  let res: SpeechResult;
  try { res = await slot(req.voice.provider, signal, () => withRetry(signal, () => cartesia(req, signal))); }
  catch (e) {
    // Text the provider refuses as input (e.g. a bare footnote marker "[1]") is skipped rather than stopping playback.
    if (signal?.aborted || !/^Cartesia (400|422)\b|^Cartesia: .*invalid/i.test((e as Error).message)) throw e;
    console.warn(`[speech] skipped ${JSON.stringify(req.text.slice(0, 60))}: ${(e as Error).message}`);
    res = silence(req);
  }
  await mkdir(CACHE_DIR, { recursive: true }); await writeFile(file, JSON.stringify(res));
  return res;
}

export const speech = new Hono();
speech.post('/api/speech', async (c) => {
  let req: SpeechRequest;
  try { req = await c.req.json(); } catch { return c.json({ error: { code: 'internal', message: 'Body must be JSON.' } }, 400); }
  if (!req?.text?.trim() || req.voice?.provider !== 'cartesia' || !req.voice.voiceId) return c.json({ error: { code: 'internal', message: 'text and voice are required.' } }, 400);
  if (req.text.length > MAX_CHARS) return c.json({ error: { code: 'internal', message: `Text block too long (max ${MAX_CHARS} chars).` } }, 413);
  try { return c.json(await synthesize(req, c.req.raw.signal)); }
  catch (e) { return c.json({ error: { code: 'upstream_error', message: (e as Error).message } }, 502); }
});
