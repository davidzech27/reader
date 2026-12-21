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
  fetchSpeech?: (req: SpeechRequest, signal?: AbortSignal) => Promise<SpeechResult>;
  /** How many upcoming segments (sentences) to synthesize ahead of the playhead. */
  prefetch?: number;
  initialRate?: number;
  /** Play through this element instead of a new one (see createPlayer). */
  audio?: HTMLAudioElement;
}

/** spoken: which of the segment's words are sent to the voice (absent = all of them). */
interface Segment { text: string; firstWord: number; wordCount: number; spoken?: boolean[] }

/** A footnote mark standing on its own ("[3]"), which a listener cannot follow and should not have to hear. */
const NOTE_MARK = /^\[\d{1,3}\][.,;:]?$/;
interface Clip { url: string; startsMs: number[]; durationMs: number }

// 0.1s of silence: played inside the first user gesture so iOS lets later programmatic play() calls through.
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

async function defaultFetchSpeech(req: SpeechRequest, signal?: AbortSignal): Promise<SpeechResult> {
  const r = await fetch('/api/speech', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req), signal });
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
  const ahead = opts.prefetch ?? 3;

  // Segments are sentences (never crossing a block). Short units mean a seek anywhere only has to
  // synthesize one sentence before audio starts, and any part of the article can be requested out of order.
  const MIN_CHARS = 60, MAX_CHARS = 500;
  const segments: Segment[] = [];
  const segOf: number[] = new Array(words.length);
  const blockText = new Map<number, string>();
  let start = 0; // first word of the segment being built
  const close = (endWord: number) => {
    const first = words[start], last = words[endWord];
    const seg: Segment = { text: blockText.get(first.blockIndex)!.slice(first.start, last.end), firstWord: start, wordCount: endWord - start + 1 };
    // Marks inside a paragraph are left out of what is spoken. One that opens a block is the note's own number: it stays.
    const spoken = words.slice(start, endWord + 1).map((w) => w.indexInBlock === 0 || !NOTE_MARK.test(w.text));
    if (spoken.includes(false) && spoken.includes(true)) {
      seg.spoken = spoken;
      seg.text = words.slice(start, endWord + 1).filter((_, i) => spoken[i]).map((w) => w.text).join(' ');
    }
    const si = segments.push(seg) - 1;
    for (let i = start; i <= endWord; i++) segOf[i] = si;
    start = endWord + 1;
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i], block = doc.blocks[w.blockIndex];
    if (!blockText.has(w.blockIndex)) blockText.set(w.blockIndex, isTextBlock(block) ? blockSpeechText(block) : '');
    const next = words[i + 1];
    const chars = w.end - words[start].start;
    const lastOfBlock = !next || next.blockIndex !== w.blockIndex;
    const sentenceEnd = /[.!?…]["”’')\]]*$/.test(w.text);
    const markNext = !lastOfBlock && NOTE_MARK.test(next!.text); // a mark belongs with the sentence it follows
    if (lastOfBlock || ((sentenceEnd && chars >= MIN_CHARS || chars >= MAX_CHARS) && !markNext)) close(i);
  }
  const segOfWord = (i: number) => segOf[i];

  // One element can be handed from player to player (opts.audio): on iOS an element that has played inside a user
  // gesture stays allowed to play, a new one is not.
  const audio = opts.audio ?? new Audio();
  const off = new AbortController();
  const on = (type: string, fn: () => void) => audio.addEventListener(type, fn, { signal: off.signal });
  audio.preload = 'auto';
  (audio as any).preservesPitch = true; (audio as any).webkitPreservesPitch = true;

  const clips = new Map<number, { promise: Promise<Clip>; ctl: AbortController; done: boolean }>();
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
    let e = clips.get(si);
    if (!e) {
      const ctl = new AbortController();
      const entry = { ctl, done: false, promise: null as unknown as Promise<Clip> };
      const promise = entry.promise = fetchSpeech({ text: segments[si].text, voice: opts.voice, lang: doc.lang }, ctl.signal).then((res) => {
        entry.done = true;
        const got = res.timings.map((t) => t.startMs), spoken = segments[si].spoken;
        if (!spoken) return { url: toBlobUrl(res), startsMs: got, durationMs: res.durationMs };
        // An unspoken word takes the moment of the next spoken one, so the highlight passes over it without stopping.
        const startsMs: number[] = new Array(spoken.length);
        let k = got.length;
        for (let i = spoken.length - 1, next = res.durationMs; i >= 0; i--) { if (spoken[i]) next = got[--k] ?? next; startsMs[i] = next; }
        return { url: toBlobUrl(res), startsMs, durationMs: res.durationMs };
      });
      e = entry;
      promise.catch(() => { if (clips.get(si) === entry) clips.delete(si); }); // allow retry
      clips.set(si, e);
    }
    return e.promise;
  }
  /** Request segment `from` and the next few; cancel unfinished requests elsewhere so a skip is never queued behind them. */
  function prefetch(from: number) {
    const to = Math.min(segments.length - 1, from + ahead);
    for (const [si, e] of clips) if (!e.done && (si < from || si > to)) { e.ctl.abort(); clips.delete(si); }
    for (let i = from; i <= to; i++) clip(i).catch(() => {});
  }

  function applyRate() { audio.defaultPlaybackRate = state.rate; audio.playbackRate = state.rate; }

  /** Put segment si in the element positioned at word `wi`, then play if wanted. */
  async function load(si: number, wi: number) {
    const my = ++seq;
    // Stop the old clip now: otherwise it keeps talking (and can run on into its successor) while the new one loads.
    audio.pause(); loaded = -1; loadedClip = null;
    if (wantPlaying) set({ status: 'loading', wordIndex: wi, error: undefined }); else set({ wordIndex: wi });
    prefetch(si);
    let c: Clip;
    try { c = await clip(si); } catch (e) { if (my === seq && !destroyed) fail(e); return; }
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

  on('playing', () => { if (audio.src === SILENCE) return; set({ status: 'playing' }); if (!raf) raf = requestAnimationFrame(tick); });
  on('waiting', () => { if (wantPlaying && audio.src !== SILENCE) set({ status: 'loading' }); });
  on('ended', () => {
    if (audio.src === SILENCE || loaded < 0) return;
    if (loaded + 1 < segments.length) void load(loaded + 1, segments[loaded + 1].firstWord);
    else { wantPlaying = false; set({ status: 'ended' }); }
  });
  on('error', () => { if (audio.src !== SILENCE && wantPlaying) fail(new Error('Audio could not be played.')); });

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
      destroyed = true; wantPlaying = false; off.abort(); audio.pause(); audio.removeAttribute('src'); cancelAnimationFrame(raf); listeners.clear();
      for (const e of clips.values()) { if (!e.done) e.ctl.abort(); e.promise.then((c) => URL.revokeObjectURL(c.url)).catch(() => {}); }
    },
  };
}
