/**
 * Lab — the playground. Every design question that is still open is built both ways and switched here, live.
 * The settings are kept in this browser. Once a question is settled its switch goes and the winner becomes the code.
 */
import './lab.css';

export interface LabSettings {
  /** Hold on the lit word and drag it to another word. */
  wordDrag: boolean;
  /** How far (px) around the lit word a hold still picks it up. */
  wordGrab: number;
  /** While the word is being dragged, the voice keeps reading or waits. */
  dragVoice: 'keeps' | 'pauses';
  /** Height (px) of the bands at the top and bottom where a dragged word scrolls the page. */
  edgeZone: number;
  /** Fastest edge scrolling, px per second. */
  edgeSpeed: number;
  /** Tap a word twice to read from it. */
  doubleTap: boolean;
  /** Outline card: 'hold' = the voice follows on release; 'look' = only the page moves, a button moves the voice. */
  peek: 'hold' | 'look' | 'off';
  /** Progress beside the page: a dark line that travels down the outline's ticks, or the ticks passed turn dark. */
  progress: 'line' | 'ticks';
  /** The voice waits while the outline card is pressed. */
  peekPause: boolean;
  /** Narrow screens: the card thins to its marks while pressed. */
  shrink: boolean;
  /** The voice waits while the speed is being changed. */
  speedPause: boolean;
  /** Stillness (ms) before a touch becomes a hold. */
  holdMs: number;
  /** Selecting text: nowhere, with a mouse only, or everywhere (a hold then selects and no longer changes speed). */
  select: 'off' | 'mouse' | 'all';
  /** Write every shorter length as soon as an article opens, instead of each one when it is first asked for. */
  preload: boolean;
  /** Show what the gesture layer made of each touch (for finding out why something does not respond on a device). */
  trace: boolean;
}

export const LAB_DEFAULTS: LabSettings = {
  wordDrag: true, wordGrab: 18, dragVoice: 'keeps', edgeZone: 90, edgeSpeed: 900, doubleTap: false,
  peek: 'hold', progress: 'line', peekPause: false, shrink: true, speedPause: false, holdMs: 250, select: 'off', trace: false, preload: true,
};

const KEY = 'reader.lab';
let hud: HTMLElement | null = null;
const lines: string[] = [];

/** One line for the on-screen trace (Lab → "Show what each touch did"). */
export function trace(text: string): void {
  if (!current.trace) return;
  lines.push(text);
  while (lines.length > 9) lines.shift();
  if (!hud) { hud = document.createElement('pre'); hud.className = 'lab-trace'; hud.setAttribute('aria-hidden', 'true'); }
  if (!hud.isConnected) document.body.appendChild(hud);
  hud.textContent = lines.join('\n');
}
const subs = new Set<() => void>();
let current: LabSettings = load();

function load(): LabSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    const out = { ...LAB_DEFAULTS } as Record<string, unknown>;
    for (const k of Object.keys(LAB_DEFAULTS)) if (typeof saved[k] === typeof out[k]) out[k] = saved[k];
    return out as unknown as LabSettings;
  } catch { return { ...LAB_DEFAULTS }; }
}

function paint(): void {
  const c = document.documentElement.classList;
  c.toggle('lab-select-mouse', current.select === 'mouse');
  c.toggle('lab-select-all', current.select === 'all');
  c.toggle('lab-look', current.peek === 'look');
  c.toggle('lab-prog-ticks', current.progress === 'ticks');
  c.toggle('lab-drag', current.wordDrag);
  if (!current.trace) hud?.remove();
}
paint();

export const lab = {
  get: (): LabSettings => current,
  set(patch: Partial<LabSettings>): void {
    current = { ...current, ...patch };
    try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* not kept, still applied */ }
    paint();
    for (const l of subs) l();
  },
  reset(): void { lab.set({ ...LAB_DEFAULTS }); },
  subscribe(l: () => void): () => void { subs.add(l); return () => subs.delete(l); },
};

/* ───────── the panel ───────── */

type Row =
  | { group: string }
  | { key: keyof LabSettings; label: string; hint?: string; kind: 'toggle' }
  | { key: keyof LabSettings; label: string; hint?: string; kind: 'choice'; options: [value: string, label: string][] }
  | { key: keyof LabSettings; label: string; hint?: string; kind: 'range'; min: number; max: number; step: number; unit: string };

const ROWS: Row[] = [
  { group: 'Moving the voice to a word' },
  { key: 'wordDrag', kind: 'toggle', label: 'Drag the lit word', hint: 'Hold on the highlighted word, then drag it to any word.' },
  { key: 'dragVoice', kind: 'choice', label: 'While dragging, the voice', options: [['keeps', 'keeps reading'], ['pauses', 'waits']] },
  { key: 'wordGrab', kind: 'range', label: 'Reach around the lit word', min: 4, max: 48, step: 2, unit: 'px' },
  { key: 'edgeZone', kind: 'range', label: 'Edge band that scrolls', min: 40, max: 220, step: 10, unit: 'px' },
  { key: 'edgeSpeed', kind: 'range', label: 'Fastest edge scrolling', min: 200, max: 2400, step: 100, unit: 'px/s' },
  { key: 'doubleTap', kind: 'toggle', label: 'Double-tap a word to read from it' },
  { group: 'Outline card' },
  { key: 'peek', kind: 'choice', label: 'Choosing a section or length', hint: 'Hold to look: the page shows what is under your finger and the voice follows when you let go. Look freely: only the page moves; “Read from here” moves the voice. No look: the page stays put until you let go.', options: [['hold', 'hold to look'], ['look', 'look freely'], ['off', 'no look']] },
  { key: 'peekPause', kind: 'toggle', label: 'Voice waits while the card is pressed' },
  { key: 'progress', kind: 'choice', label: 'Progress on the ticks', hint: 'A dark line that travels down the ticks with the voice, or the ticks it has passed turn dark.', options: [['line', 'moving line'], ['ticks', 'dark ticks']] },
  { key: 'shrink', kind: 'toggle', label: 'Card thins while pressed', hint: 'Narrow screens only.' },
  { key: 'preload', kind: 'toggle', label: 'Write every length on opening', hint: 'All the shorter versions and their outlines are ready before you ask. Costs a few Claude calls per new article.' },
  { group: 'Holding' },
  { key: 'speedPause', kind: 'toggle', label: 'Voice waits while the speed changes' },
  { key: 'holdMs', kind: 'range', label: 'Stillness before a hold', min: 120, max: 600, step: 10, unit: 'ms' },
  { key: 'trace', kind: 'toggle', label: 'Show what each touch did', hint: 'A running readout at the top of the screen.' },
  { key: 'select', kind: 'choice', label: 'Selecting text', hint: 'Everywhere: a hold selects text and no longer changes the speed.', options: [['off', 'off'], ['mouse', 'mouse'], ['all', 'everywhere']] },
];

/** The Lab button and its panel, inside `root`. */
export function attachLab(root: HTMLElement): () => void {
  const el = document.createElement('div');
  el.className = 'lab';
  el.dataset.gesture = 'native';
  const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'lab-btn', textContent: 'Lab' });
  btn.setAttribute('aria-expanded', 'false');
  const panel = document.createElement('div');
  panel.className = 'lab-panel';
  panel.hidden = true;
  el.append(btn, panel);

  const sync: (() => void)[] = [];
  for (const row of ROWS) {
    if ('group' in row) { panel.appendChild(Object.assign(document.createElement('h3'), { textContent: row.group })); continue; }
    const wrap = document.createElement('label');
    wrap.className = `lab-row lab-${row.kind}`;
    const text = document.createElement('span');
    text.className = 'lab-text';
    text.appendChild(Object.assign(document.createElement('b'), { textContent: row.label }));
    if (row.hint) text.appendChild(Object.assign(document.createElement('small'), { textContent: row.hint }));
    wrap.appendChild(text);
    const key = row.key;
    if (row.kind === 'toggle') {
      const input = Object.assign(document.createElement('input'), { type: 'checkbox' });
      input.addEventListener('change', () => lab.set({ [key]: input.checked } as Partial<LabSettings>));
      sync.push(() => { input.checked = current[key] as boolean; });
      wrap.appendChild(input);
    } else if (row.kind === 'choice') {
      const seg = document.createElement('span');
      seg.className = 'lab-seg';
      for (const [value, label] of row.options) {
        const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
        b.addEventListener('click', (e) => { e.preventDefault(); lab.set({ [key]: value } as Partial<LabSettings>); });
        sync.push(() => b.setAttribute('aria-pressed', String(current[key] === value)));
        seg.appendChild(b);
      }
      wrap.appendChild(seg);
    } else {
      const out = document.createElement('output');
      const input = Object.assign(document.createElement('input'), { type: 'range', min: String(row.min), max: String(row.max), step: String(row.step) });
      input.addEventListener('input', () => lab.set({ [key]: Number(input.value) } as Partial<LabSettings>));
      sync.push(() => { input.value = String(current[key]); out.textContent = `${current[key]} ${row.unit}`; });
      text.querySelector('b')!.append(' ', out);
      wrap.appendChild(input);
    }
    panel.appendChild(wrap);
  }
  const reset = Object.assign(document.createElement('button'), { type: 'button', className: 'lab-reset', textContent: 'Back to defaults' });
  reset.addEventListener('click', () => lab.reset());
  panel.appendChild(reset);

  const draw = () => { for (const s of sync) s(); };
  draw();
  const off = lab.subscribe(draw);
  const show = (v: boolean) => { panel.hidden = !v; btn.setAttribute('aria-expanded', String(v)); el.classList.toggle('is-open', v); };
  btn.addEventListener('click', () => show(panel.hidden !== false));
  // A press outside closes the panel and does nothing else: it must not also reach the page as a play / pause tap.
  let swallow = false;
  const outside = (e: Event) => {
    if (e.type === 'click') { if (swallow) { swallow = false; e.stopPropagation(); e.preventDefault(); } return; }
    if (panel.hidden || el.contains(e.target as Node)) { if (e.type !== 'touchstart') swallow = false; return; }
    e.stopPropagation();
    swallow = true;
    if (e.type === 'pointerdown') show(false);
  };
  // touchstart comes after pointerdown for the same finger, so the panel is already hidden by then: remember the press.
  const outsideTouch = (e: Event) => { if (swallow) e.stopPropagation(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !panel.hidden) { show(false); btn.focus(); } };
  document.addEventListener('keydown', onKey);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('touchstart', outsideTouch, true);
  document.addEventListener('click', outside, true);
  root.appendChild(el);
  return () => {
    off();
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('touchstart', outsideTouch, true);
    document.removeEventListener('click', outside, true);
    el.remove();
  };
}
