import { RATE_DEFAULT, RATE_MAX, RATE_MIN, type Player, type PlayerState, type Word } from '../../../shared/contracts.ts';

/**
 * A silent stand-in for the speech player (demo only): walks the words on a timer whose per-word
 * duration follows word length and trailing punctuation, like real speech timings do.
 */
export function createFakePlayer(words: Word[]): Player {
  let state: PlayerState = { status: 'idle', wordIndex: 0, wordCount: words.length, rate: RATE_DEFAULT };
  const listeners = new Set<(s: PlayerState) => void>();
  let timer = 0;

  const emit = () => { for (const l of listeners) l(state); };
  const set = (patch: Partial<PlayerState>) => { state = { ...state, ...patch }; emit(); };

  const durationMs = (w: Word | undefined) => {
    if (!w) return 200;
    let ms = 150 + w.text.length * 46;
    if (/[.!?]["”’)]?$/.test(w.text)) ms += 300;
    else if (/[,;:—]$/.test(w.text)) ms += 140;
    const next = words[w.index + 1];
    if (next && next.blockIndex !== w.blockIndex) ms += 380;
    return ms / state.rate;
  };

  const schedule = () => {
    clearTimeout(timer);
    if (state.status !== 'playing') return;
    timer = window.setTimeout(() => {
      if (state.wordIndex >= words.length - 1) { set({ status: 'ended' }); return; }
      set({ wordIndex: state.wordIndex + 1 });
      schedule();
    }, durationMs(words[state.wordIndex]));
  };

  return {
    getState: () => state,
    play() {
      if (state.status === 'playing' || !words.length) return;
      if (state.status === 'ended') state = { ...state, wordIndex: 0 };
      set({ status: 'playing' });
      schedule();
    },
    pause() {
      if (state.status !== 'playing') return;
      clearTimeout(timer);
      set({ status: 'paused' });
    },
    seekToWord(index) {
      const i = Math.max(0, Math.min(words.length - 1, Math.round(index)));
      set({ wordIndex: i, status: state.status === 'ended' ? 'paused' : state.status });
      schedule();
    },
    setRate(rate) {
      const r = Math.max(RATE_MIN, Math.min(RATE_MAX, rate));
      if (r === state.rate) return;
      set({ rate: r });
      schedule();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    destroy() { clearTimeout(timer); listeners.clear(); },
  };
}
