/** Gesture demo entry. ?scroller=element uses an inner scrolling div instead of the document; ?p=N paragraphs. */
import { attachGesturesWith } from '../index.ts';
import type { GestureDebug } from '../index.ts';
import { createMockPlayer } from './mockPlayer.ts';
import { createMockView } from './mockView.ts';

const q = new URLSearchParams(location.search);
const mount = document.getElementById('app')!;
const view = createMockView(mount, {
  elementScroller: q.get('scroller') === 'element',
  paragraphs: Number(q.get('p') ?? 120),
});
const player = createMockPlayer(view.wordCount);

const debugEl = document.createElement('div');
debugEl.className = 'mv-debug';
mount.appendChild(debugEl);

let dbg: GestureDebug = { phase: 'idle', actions: [], scrubTarget: null, geometry: null };
const render = () => {
  const s = player.getState();
  const max = view.scroller.scrollHeight - view.scroller.clientHeight;
  debugEl.textContent =
    `machine: ${dbg.phase}   mode: ${view.mode}   player: ${s.status}  rate ${s.rate.toFixed(2)}\n`
    + `word ${s.wordIndex}/${s.wordCount}   scrollTop ${view.scroller.scrollTop.toFixed(0)}/${max}`
    + (dbg.scrubTarget !== null ? `  target ${dbg.scrubTarget.toFixed(0)}` : '') + '\n'
    + (dbg.geometry ? `edges ${dbg.geometry.top.toFixed(0)}..${dbg.geometry.bottom.toFixed(0)}  ` : '')
    + `actions: ${dbg.actions.join(' ')}`;
};

player.subscribe((s) => { view.setCurrentWord(s.wordIndex); view.setPlayerState(s); render(); });
(q.get('scroller') === 'element' ? view.scroller : window).addEventListener('scroll', render, { passive: true });

const detach = attachGesturesWith({ view, player }, { onDebug: (d) => { dbg = { ...d, actions: [...d.actions] }; render(); } });
view.setCurrentWord(0);
render();

// Hooks for the Playwright script.
Object.assign(window, { __demo: { view, player, detach, debug: () => dbg } });
