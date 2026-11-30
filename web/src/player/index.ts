/**
 * Player (contract §6): plays a ReaderDocument block by block through one <audio> element,
 * tracks the current word from the audio clock, and changes rate instantly via playbackRate.
 */
import {
  RATE_DEFAULT, RATE_MAX, RATE_MIN, blockSpeechText, isTextBlock,
  type Player, type PlayerState, type ReaderDocument, type SpeechRequest, type SpeechResult, type VoiceRef, type Word,
} from '../../../shared/contracts.ts';

export interface PlayerOptions {
  voice: VoiceRef;
  /** Defaults to POST /api/speech. Injectable for tests and demos. */
  fetchSpeech?: (req: SpeechRequest) => Promise<SpeechResult>;
  /** How many upcoming blocks to synthesize ahead of the playhead. */
  prefetch?: number;
  initialRate?: number;
}

interface Segment { text: string; firstWord: number; wordCount: number }
interface Clip { url: string; startsMs: number[]; durationMs: number }

// 0.1s of silence: played inside the first user gesture so iOS lets later programmatic play() calls through.
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

async function defaultFetchSpeech(req: SpeechRequest): Promise<SpeechResult> {
  const r = await fetch('/api/speech', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message || `Speech request failed (${r.status})`);
  return j as SpeechResult;
}

function toBlobUrl(res: SpeechResult): string {
  const bin = atob(res.audioBase64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: res.mime }));
}

export function createPlayer(doc: ReaderDocument, words: Word[], opts: PlayerOptions): Player {
  const fetchSpeech = opts.fetchSpeech ?? defaultFetchSpeech;
  const ahead = opts.prefetch ?? 2;

  // One segment per text block that has words.
  const segments: Segment[] = [];
  const segOfBlock = new Map<number, number>();
  for (const w of words) {
    let si = segOfBlock.get(w.blockIndex);
    if (si === undefined) {
      const block = doc.blocks[w.blockIndex];
      if (!isTextBlock(block)) continue;
      si = segments.push({ text: blockSpeechText(block), firstWord: w.index, wordCount: 0 }) - 1;
      segOfBlock.set(w.blockIndex, si);
    }
    segments[si].wordCount++;
  }
  const segOfWord = (i: number) => segOfBlock.get(words[i].blockIndex)!;

  const audio = new Audio();
  audio.preload = 'auto';
  (audio as any).preservesPitch = true; (audio as any).webkitPreservesPitch = true;

  const clips = new Map<number, Promise<Clip>>();
  const listeners = new Set<(s: PlayerState) => void>();
  let state: PlayerState = { status: 'idle', wordIndex: 0, wordCount: words.length, rate: clampRate(opts.initialRate ?? RATE_DEFAULT) };
  let wantPlaying = false, unlocked = false, destroyed = false;
  let loaded = -1;            // segment whose clip is in the <audio> element
  let loadedClip: Clip | null = null;
  let seq = 0, raf = 0;

  function clampRate(r: number) { return Math.min(RATE_MAX, Math.max(RATE_MIN, Number.isFinite(r) ? r : RATE_DEFAULT)); }
  function set(patch: Partial<PlayerState>) {
    let changed = false;
    for (const k in patch) if ((state as any)[k] !== (patch as any)[k]) changed = true;
    if (!changed) return;
    state = { ...state, ...patch };
    for (const l of listeners) l(state);
  }
  function fail(e: unknown) { wantPlaying = false; audio.pause(); set({ status: 'error', error: e instanceof Error ? e.message : String(e) }); }

  function clip(si: number): Promise<Clip> {
    let p = clips.get(si);
    if (!p) {
      p = fetchSpeech({ text: segments[si].text, voice: opts.voice, lang: doc.lang }).then((res) => ({
        url: toBlobUrl(res), startsMs: res.timings.map((t) => t.startMs), durationMs: res.durationMs,
      }));
      p.catch(() => clips.delete(si)); // allow retry
      clips.set(si, p);
    }
    return p;
  }
  function prefetch(from: number) { for (let i = from; i < Math.min(segments.length, from + ahead + 1); i++) clip(i).catch(() => {}); }

  function applyRate() { audio.defaultPlaybackRate = state.rate; audio.playbackRate = state.rate; }

  /** Put segment si in the element positioned at word `wi`, then play if wanted. */
  async function load(si: number, wi: number) {
    const my = ++seq;
    if (wantPlaying) set({ status: 'loading', wordIndex: wi, error: undefined }); else set({ wordIndex: wi });
    prefetch(si);
    let c: Clip;
    try { c = await clip(si); } catch (e) { if (my === seq) fail(e); return; }
    if (my !== seq || destroyed) return;
    loaded = si; loadedClip = c;
    audio.src = c.url; applyRate();
    const offset = (c.startsMs[wi - segments[si].firstWord] ?? 0) / 1000;
    if (offset > 0) audio.currentTime = offset;
    if (wantPlaying) { try { await audio.play(); } catch (e) { if (my === seq && (e as Error).name !== 'AbortError') fail(e); } }
  }

  function wordAt(ms: number): number {
    const s = loadedClip!.startsMs; let lo = 0, hi = s.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (s[mid] <= ms) lo = mid; else hi = mid - 1; }
    return segments[loaded].firstWord + lo;
  }
  function tick() {
    raf = 0;
    if (destroyed || audio.paused || !loadedClip) return;
    set({ wordIndex: wordAt(audio.currentTime * 1000) });
    raf = requestAnimationFrame(tick);
  }

  audio.addEventListener('playing', () => { if (audio.src === SILENCE) return; set({ status: 'playing' }); if (!raf) raf = requestAnimationFrame(tick); });
  audio.addEventListener('waiting', () => { if (wantPlaying && audio.src !== SILENCE) set({ status: 'loading' }); });
  audio.addEventListener('ended', () => {
    if (audio.src === SILENCE || loaded < 0) return;
    if (loaded + 1 < segments.length) void load(loaded + 1, segments[loaded + 1].firstWord);
    else { wantPlaying = false; set({ status: 'ended' }); }
  });
  audio.addEventListener('error', () => { if (audio.src !== SILENCE && wantPlaying) fail(new Error('Audio could not be played.')); });

  return {
    getState: () => state,
    play() {
      if (destroyed || !segments.length) return;
      wantPlaying = true;
      if (!unlocked) { unlocked = true; audio.src = SILENCE; audio.play().catch(() => {}); }
      const wi = state.status === 'ended' ? 0 : state.wordIndex;
      const si = segOfWord(wi);
      if (si === loaded && loadedClip && audio.src === loadedClip.url && state.status !== 'ended') {
        applyRate(); audio.play().catch((e) => { if ((e as Error).name !== 'AbortError') fail(e); });
      } else void load(si, wi);
    },
    pause() {
      wantPlaying = false; audio.pause();
      if (state.status === 'playing' || state.status === 'loading') set({ status: 'paused' });
    },
    seekToWord(index: number) {
      if (!segments.length) return;
      const wi = Math.min(words.length - 1, Math.max(0, Math.round(index)));
      const si = segOfWord(wi);
      if (state.status === 'ended') set({ status: 'paused' });
      if (si === loaded && loadedClip && audio.src === loadedClip.url) {
        seq++; audio.currentTime = (loadedClip.startsMs[wi - segments[si].firstWord] ?? 0) / 1000; set({ wordIndex: wi });
        if (wantPlaying && audio.paused) audio.play().catch(() => {});
      } else void load(si, wi);
    },
    setRate(rate: number) { set({ rate: clampRate(rate) }); applyRate(); },
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    destroy() {
      destroyed = true; wantPlaying = false; audio.pause(); audio.removeAttribute('src'); cancelAnimationFrame(raf); listeners.clear();
      for (const p of clips.values()) p.then((c) => URL.revokeObjectURL(c.url)).catch(() => {});
    },
  };
}
