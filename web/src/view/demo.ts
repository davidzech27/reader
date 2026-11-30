/**
 * View-track demo harness (web/view-demo.html). Not part of the app: mounts fixtures with a fake
 * player and exposes debug controls for every visual state.
 *
 *   ?fixture=longform|dark|short   skip the entry screen
 *   ?debug=0                       hide the debug panel (clean screenshots)
 *   ?autoplay=1&rate=2&word=120    start state
 */
import { RATE_MAX, RATE_MIN, tokenize, type InteractionMode, type Player, type ReaderView } from '../../../shared/contracts.ts';
import { fixtures } from '../fixtures/index.ts';
import { renderEntry, renderReader, TOGGLE_EVENT, type EntryView } from './index.ts';
import { createFakePlayer } from './demo-player.ts';

const params = new URLSearchParams(location.search);
const mount = document.getElementById('app')!;
const showDebug = params.get('debug') !== '0';

let view: ReaderView | null = null;
let player: Player | null = null;
let entry: EntryView | null = null;
let panel: HTMLElement | null = null;

const FIXTURE_URLS: Record<string, string> = Object.fromEntries(Object.entries(fixtures).map(([k, d]) => [d.url, k]));

function teardown(): void {
  player?.destroy(); player = null;
  view?.destroy(); view = null;
  entry?.destroy(); entry = null;
  panel?.remove(); panel = null;
}

function openEntry(): void {
  teardown();
  history.replaceState(null, '', location.pathname + (showDebug ? '' : '?debug=0'));
  entry = renderEntry(mount, {
    examples: Object.values(fixtures).map((d) => ({
      label: d.title, url: d.url,
      note: `${d.siteName ?? new URL(d.url).hostname} · ${Math.max(1, Math.round(tokenize(d).length / 165))} min`,
    })),
    onSubmit(url) {
      const name = FIXTURE_URLS[url];
      // Fake the round trip so the loading and error states can be seen.
      setTimeout(() => {
        if (name) openFixture(name);
        else entry?.setError('This demo is offline: it can only open the three sample articles below. (The real app fetches through /api/extract.)');
      }, name ? 900 : 1400);
    },
  });
  Object.assign(window, { __demo: { entry, openFixture, openEntry } });
}

function openFixture(name: string): void {
  teardown();
  const doc = fixtures[name] ?? fixtures.longform;
  const words = tokenize(doc);
  const v = (view = renderReader(doc, words, mount));
  const p = (player = createFakePlayer(words));
  p.subscribe((s) => {
    v.setPlayerState(s);
    v.setCurrentWord(s.status === 'idle' && s.wordIndex === 0 ? null : s.wordIndex);
  });
  v.setPlayerState(p.getState());
  const toggle = () => (p.getState().status === 'playing' ? p.pause() : p.play());
  mount.addEventListener(TOGGLE_EVENT, toggle);
  // Stand-in for the gesture track's single tap: tap the text to toggle.
  let downX = 0, downY = 0, downT = 0;
  v.scroller.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; downT = e.timeStamp; });
  v.scroller.addEventListener('click', (e) => {
    if ((e.target as Element).closest('a, button, iframe, video, audio, pre, .rd-table')) return;
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 8 || e.timeStamp - downT > 400) return;
    toggle();
  });
  const origDestroy = v.destroy.bind(v);
  v.destroy = () => { mount.removeEventListener(TOGGLE_EVENT, toggle); origDestroy(); };

  const rate = Number(params.get('rate'));
  if (rate) p.setRate(rate);
  const word = Number(params.get('word'));
  if (word) p.seekToWord(word);
  if (params.get('autoplay') === '1') p.play();
  if (showDebug) buildPanel(name);
  Object.assign(window, { __demo: { view: v, player: p, words, doc, openFixture, openEntry } });
}

function buildPanel(current: string): void {
  const el = (panel = document.createElement('details'));
  el.className = 'demo-panel';
  el.innerHTML = `
    <summary>debug</summary>
    <div class="demo-grid">
      <label>fixture <select data-k="fixture">${Object.keys(fixtures).map((k) => `<option${k === current ? ' selected' : ''}>${k}</option>`).join('')}</select></label>
      <label>rate <select data-k="rate">${[0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4].map((r) => `<option${r === 1 ? ' selected' : ''}>${r}</option>`).join('')}</select></label>
      <div class="demo-row"><button data-k="toggle">play / pause</button><button data-k="restart">restart</button><button data-k="skip">+60 words</button><button data-k="entry">entry screen</button></div>
      <div class="demo-row" data-k="modes">${(['idle', 'held', 'scrubbing', 'speed'] as InteractionMode[]).map((m) => `<button data-mode="${m}">${m}</button>`).join('')}</div>
      <label>rate preview <input data-k="preview" type="range" min="${RATE_MIN}" max="${RATE_MAX}" step="0.05" value="1"><button data-k="preview-off">hide</button></label>
      <label>status <select data-k="status"><option>(player)</option><option>loading</option><option>error</option><option>ended</option></select></label>
    </div>`;
  document.body.appendChild(el);
  const q = <T extends HTMLElement>(k: string) => el.querySelector<T>(`[data-k="${k}"]`)!;
  q<HTMLSelectElement>('fixture').onchange = (e) => openFixture((e.target as HTMLSelectElement).value);
  q<HTMLSelectElement>('rate').onchange = (e) => player?.setRate(Number((e.target as HTMLSelectElement).value));
  q('toggle').onclick = () => (player?.getState().status === 'playing' ? player.pause() : player?.play());
  q('restart').onclick = () => player?.seekToWord(0);
  q('skip').onclick = () => player && player.seekToWord(player.getState().wordIndex + 60);
  q('entry').onclick = () => openEntry();
  q('modes').onclick = (e) => {
    const m = (e.target as HTMLElement).dataset.mode as InteractionMode | undefined;
    if (!m || !view || !player) return;
    if (m === 'held' || m === 'scrubbing') player.pause();
    view.setInteractionMode(m);
    if (m === 'speed') view.setRatePreview(player.getState().rate);
    if (m === 'idle') view.setRatePreview(null);
  };
  q<HTMLInputElement>('preview').oninput = (e) => {
    const r = Number((e.target as HTMLInputElement).value);
    player?.setRate(r);
    view?.setRatePreview(r);
  };
  q('preview-off').onclick = () => view?.setRatePreview(null);
  q<HTMLSelectElement>('status').onchange = (e) => {
    const s = (e.target as HTMLSelectElement).value;
    if (!view || !player) return;
    const base = player.getState();
    if (s === 'loading') view.setPlayerState({ ...base, status: 'loading' });
    else if (s === 'error') view.setPlayerState({ ...base, status: 'error', error: 'Speech service unavailable' });
    else if (s === 'ended') view.setPlayerState({ ...base, status: 'ended', wordIndex: base.wordCount - 1 });
    else view.setPlayerState(base);
  };
}

const initial = params.get('fixture');
if (initial) openFixture(initial); else openEntry();
