/** Throwaway fake Player: ticks through words on a timer. No audio. */
import { RATE_DEFAULT, RATE_MAX, RATE_MIN } from '../../../../shared/contracts.ts';
import type { Player, PlayerState } from '../../../../shared/contracts.ts';

export function createMockPlayer(wordCount: number, msPerWord = 260): Player & { calls: string[] } {
  let state: PlayerState = { status: 'paused', wordIndex: 0, wordCount, rate: RATE_DEFAULT };
  const listeners = new Set<(s: PlayerState) => void>();
  const calls: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const emit = () => listeners.forEach((l) => l(state));
  const set = (patch: Partial<PlayerState>) => { state = { ...state, ...patch }; emit(); };
  const stop = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  const schedule = () => {
    stop();
    timer = setTimeout(() => {
      if (state.status !== 'playing') return;
      if (state.wordIndex + 1 >= wordCount) { set({ status: 'ended' }); return; }
      set({ wordIndex: state.wordIndex + 1 });
      schedule();
    }, msPerWord / state.rate);
  };

  return {
    calls,
    getState: () => state,
    play() {
      calls.push('play');
      if (state.status === 'playing') return;
      set({ status: 'playing', wordIndex: state.status === 'ended' ? 0 : state.wordIndex });
      schedule();
    },
    pause() {
      calls.push('pause');
      if (state.status !== 'playing') return;
      stop();
      set({ status: 'paused' });
    },
    seekToWord(index) {
      calls.push(`seek:${index}`);
      set({ wordIndex: Math.max(0, Math.min(wordCount - 1, index)) });
      if (state.status === 'playing') schedule();
    },
    setRate(rate) {
      calls.push(`rate:${rate}`);
      set({ rate: Math.max(RATE_MIN, Math.min(RATE_MAX, rate)) });
      if (state.status === 'playing') schedule();
    },
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    destroy() { stop(); listeners.clear(); },
  };
}
