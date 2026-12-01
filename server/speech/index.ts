/**
 * Speech routes: GET /api/voices, POST /api/speech (see shared/contracts.ts §3).
 * One request = one text block. Results are cached on disk by content hash.
 * API keys: ELEVENLABS_API_KEY / CARTESIA_API_KEY env vars (in the Claude cloud session the
 * egress proxy injects them, so the placeholder default is enough there).
 */
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SpeechRequest, SpeechResult, SpeechTiming, Voice } from '../../shared/contracts.ts';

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

/* ── mock: silence with plausible timings, so everything works with no keys and no quota ── */
function mock(req: SpeechRequest): SpeechResult {
  let t = 150; const timings: SpeechTiming[] = [];
  for (const w of tokens(req.text)) {
    const d = 140 + 45 * w.text.length + (/[.!?]["”')]*$/.test(w.text) ? 320 : /[,;:]$/.test(w.text) ? 150 : 0);
    timings.push({ start: w.start, end: w.end, startMs: t, endMs: t + d }); t += d;
  }
  const rate = 8000, durationMs = t + 150;
  return { mime: 'audio/wav', audioBase64: wav(Buffer.alloc(Math.round(rate * durationMs / 1000) * 2), rate).toString('base64'), durationMs, timings: tidy(timings, durationMs) };
}

/* ── ElevenLabs: character-level alignment ── */
async function elevenlabs(req: SpeechRequest, signal?: AbortSignal): Promise<SpeechResult> {
  const model = req.voice.model || 'eleven_v3';
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(req.voice.voiceId)}/with-timestamps?output_format=mp3_44100_128`, {
    method: 'POST', signal, headers: { 'content-type': 'application/json', 'xi-api-key': key('ELEVENLABS_API_KEY') },
    body: JSON.stringify({ text: req.text, model_id: model }),
  });
  if (!r.ok) throw new Error(`ElevenLabs ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json() as { audio_base64: string; alignment: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] } };
  const a = j.alignment, n = a.characters.length;
  const durationMs = n ? a.character_end_times_seconds[n - 1] * 1000 : 0;
  // The alignment normally mirrors the input 1:1; if the lengths differ, scale offsets proportionally.
  const scale = n === req.text.length ? 1 : n / Math.max(1, req.text.length);
  const at = (i: number) => Math.min(n - 1, Math.max(0, Math.round(i * scale)));
  const timings = tokens(req.text).map((w) => ({
    start: w.start, end: w.end,
    startMs: a.character_start_times_seconds[at(w.start)] * 1000,
    endMs: a.character_end_times_seconds[at(w.end - 1)] * 1000,
  }));
  return { mime: 'audio/mpeg', audioBase64: j.audio_base64, durationMs, timings: tidy(timings, durationMs) };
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
  if (req.voice.provider === 'mock') return mock(req);
  // Providers reject text with nothing to pronounce (a stray "[" or "—" paragraph): give it a short silence instead.
  if (!/[\p{L}\p{N}]/u.test(req.text)) return silence(req);
  const hash = createHash('sha256').update(JSON.stringify([req.voice, req.lang || '', req.text])).digest('hex');
  const file = path.join(CACHE_DIR, hash + '.json');
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  let res: SpeechResult;
  try { res = await slot(req.voice.provider, signal, () => withRetry(signal, () => (req.voice.provider === 'elevenlabs' ? elevenlabs(req, signal) : cartesia(req, signal)))); }
  catch (e) {
    // Text the provider refuses as input (e.g. a bare footnote marker "[1]") is skipped rather than stopping playback.
    if (signal?.aborted || !/invalid|\b(400|422)\b/i.test((e as Error).message)) throw e;
    console.warn(`[speech] skipped ${JSON.stringify(req.text.slice(0, 60))}: ${(e as Error).message}`);
    res = silence(req);
  }
  await mkdir(CACHE_DIR, { recursive: true }); await writeFile(file, JSON.stringify(res));
  return res;
}

function voices(): Voice[] {
  const out: Voice[] = [{ ref: { provider: 'mock', voiceId: 'silent' }, name: 'Silent (timing only)', description: 'No audio, no API usage — for development.' }];
  try {
    const list = JSON.parse(readFileSync(path.join(ROOT, 'elo/voices.json'), 'utf8')) as { provider: string; name: string; model: string; voiceId: string }[];
    for (const v of list) out.push({ ref: { provider: v.provider === 'ElevenLabs' ? 'elevenlabs' : 'cartesia', voiceId: v.voiceId, model: v.model }, name: v.name, description: `${v.provider} · ${v.model}` });
  } catch { /* ranker list is optional */ }
  return out;
}

export const speech = new Hono();
speech.get('/api/voices', (c) => c.json(voices()));
speech.post('/api/speech', async (c) => {
  let req: SpeechRequest;
  try { req = await c.req.json(); } catch { return c.json({ error: { code: 'internal', message: 'Body must be JSON.' } }, 400); }
  if (!req?.text?.trim() || !req.voice?.provider || !req.voice.voiceId) return c.json({ error: { code: 'internal', message: 'text and voice are required.' } }, 400);
  if (req.text.length > MAX_CHARS) return c.json({ error: { code: 'internal', message: `Text block too long (max ${MAX_CHARS} chars).` } }, 413);
  try { return c.json(await synthesize(req, c.req.raw.signal)); }
  catch (e) { return c.json({ error: { code: 'upstream_error', message: (e as Error).message } }, 502); }
});
