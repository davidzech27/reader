/**
 * AI outline: a column of ticks on the right edge, one per section, streamed in from /api/outline.
 *   hover (mouse) or touch          -> the list of section titles takes the place of the ticks
 *   press and slide along it        -> scrubs: the article follows the section under the pointer
 *   release                         -> reading jumps to that section (and resumes if it was playing)
 *   quick tap on the ticks (touch)  -> just opens the list; tap a title to go, tap elsewhere to close
 * When the article comes at several lengths, the card also carries the switch between them: a row of buttons, one
 * per level, above the titles. The outline then shows the sections of whichever level is on the page.
 */
import { isTextBlock, type Player, type ReaderDocument, type ReaderView, type Word } from '../../../shared/contracts.ts';
import './outline.css';

export interface OutlineEntry { blockId: string; level: 1 | 2 | 3; title: string; back?: true }
export interface OutlineDeps {
  doc: ReaderDocument;
  words: Word[];
  view: ReaderView;
  player: Pick<Player, 'getState' | 'play' | 'pause' | 'seekToWord' | 'subscribe'>;
  /** Override the source of entries (tests, demos). */
  source?: (doc: ReaderDocument, onEntry: (e: OutlineEntry) => void, signal: AbortSignal) => Promise<void>;
  /** The article's levels, to switch between from the card. */
  levels?: LevelSwitch;
}
export interface LevelSwitch {
  /** labels: one per level that exists. at: the one showing. more: a shorter one may exist. busy: one being written. */
  get(): { labels: string[]; at: number; more: boolean; busy?: number };
  pick(level: number): void;
  subscribe(onChange: () => void): () => void;
}

const TAP_MS = 260;
const TAP_SLOP = 6;
const LEAVE_MS = 180;
const HEAD_AT = 0.22; // where a section's first line lands, as a fraction of the viewport height

export async function fetchOutline(doc: ReaderDocument, onEntry: (e: OutlineEntry) => void, signal: AbortSignal): Promise<void> {
  const items = doc.blocks.filter(isTextBlock).map((b) => ({ id: b.id, kind: b.kind, level: b.level, text: b.inlines.map((i) => i.text).join('').replace(/\s+/g, ' ').trim() })).filter((it) => it.text);
  const r = await fetch('/api/outline', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: doc.title, lang: doc.lang, items }) });
  if (!r.ok || !r.body) throw new Error(`outline ${r.status}`);
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '';
  const take = (line: string) => {
    if (!line.trim()) return;
    const o = JSON.parse(line);
    if (o.error) throw new Error(o.error);
    if (o.blockId && o.title) onEntry(o as OutlineEntry);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  take(buf);
}

/** A level button was just used: the card should still be open on the level that replaces this one. */
let reopen: string | null = null;

/** Returns a detach function. */
export function attachOutline({ doc, words, view, player, source = fetchOutline, levels }: OutlineDeps): () => void {
  const root = view.scroller.parentElement ?? document.body;
  const { scroller, article } = view;

  const firstWord = new Map<string, number>();
  for (const w of words) if (!firstWord.has(w.blockId)) firstWord.set(w.blockId, w.index);

  const nav = document.createElement('nav');
  nav.className = 'ol';
  nav.dataset.gesture = 'native';
  nav.setAttribute('aria-label', 'Outline');
  const ticks = document.createElement('div');
  ticks.className = 'ol-ticks';
  const panel = document.createElement('div');
  panel.className = 'ol-panel';
  const label = document.createElement('div');
  label.className = 'ol-label';
  label.textContent = 'Contents';
  panel.appendChild(label);

  // The level switch: Full, then each shorter version by its length, then "…" while a shorter one may exist.
  let offLevels = () => {};
  if (levels) {
    const bar = document.createElement('div');
    bar.className = 'ol-levels';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Length');
    const by = document.createElement('div');
    by.className = 'ol-by';
    by.textContent = 'Shortened by Claude';
    const draw = () => {
      const s = levels.get();
      const names = s.more ? [...s.labels, '…'] : s.labels;
      while (bar.children.length > names.length) bar.lastChild!.remove();
      names.forEach((name, i) => {
        const b = (bar.children[i] as HTMLButtonElement | undefined) ?? bar.appendChild(Object.assign(document.createElement('button'), { type: 'button' }));
        b.textContent = name;
        b.dataset.level = String(i);
        b.setAttribute('aria-pressed', String(i === s.at));
        b.setAttribute('aria-label', i === 0 ? 'Full text' : i < s.labels.length ? `${name} of the full text` : 'Shorter');
        b.classList.toggle('is-at', i === s.at);
        b.classList.toggle('is-busy', i === s.busy);
      });
      by.hidden = s.at === 0;
      nav.classList.add('has-items');
    };
    bar.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('button[data-level]');
      if (!b) return;
      reopen = lastPointer;
      levels.pick(Number(b.dataset.level));
    });
    panel.append(bar, by);
    draw();
    offLevels = levels.subscribe(draw);
  }
  const pop = document.createElement('div');
  pop.className = 'ol-pop';
  pop.appendChild(panel);
  nav.append(ticks, pop);
  root.appendChild(nav);

  interface Item { entry: OutlineEntry; word: number; tick: HTMLElement; row: HTMLButtonElement }
  const items: Item[] = [];
  let now = -1;     // section being read
  let active = -1;  // section under the pointer while scrubbing
  let open = false, sticky = false;
  let lastPointer = 'mouse';

  function setOpen(v: boolean): void {
    if (open === v) return;
    open = v;
    if (!v) reopen = null;
    nav.classList.toggle('is-open', v);
    if (v && now >= 0) items[now].row.scrollIntoView({ block: 'nearest' });
  }

  function add(entry: OutlineEntry): void {
    const word = firstWord.get(entry.blockId);
    if (word == null || (items.length && word <= items[items.length - 1].word)) return;
    const tick = document.createElement('i');
    tick.className = `l${entry.level}`;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `ol-row l${entry.level}`;
    row.appendChild(document.createElement('span')).textContent = entry.title;
    const index = items.length;
    row.addEventListener('click', (e) => { if (e.detail === 0) go(index); }); // keyboard; pointers are handled below
    items.push({ entry, word, tick, row });
    ticks.appendChild(tick);
    panel.appendChild(row);
    nav.classList.add('has-items');
    markNow(player.getState().wordIndex);
  }

  function markNow(wordIndex: number): void {
    let i = -1;
    while (i + 1 < items.length && items[i + 1].word <= wordIndex) i++;
    if (i === now) return;
    if (now >= 0) { items[now].tick.classList.remove('is-now'); items[now].row.classList.remove('is-now'); }
    now = i;
    if (i >= 0) { items[i].tick.classList.add('is-now'); items[i].row.classList.add('is-now'); }
  }

  function setActive(i: number): void {
    if (i === active) return;
    if (active >= 0) { items[active].tick.classList.remove('is-active'); items[active].row.classList.remove('is-active'); }
    active = i;
    if (i < 0) return;
    items[i].tick.classList.add('is-active');
    items[i].row.classList.add('is-active');
    items[i].row.scrollIntoView({ block: 'nearest' });
    const el = article.querySelector<HTMLElement>(`[data-block="${CSS.escape(items[i].entry.blockId)}"]`);
    if (el) scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * HEAD_AT;
  }

  /** Section under a viewport point: a title if the pointer is on one, else the nearest tick by height. */
  function hit(x: number, y: number): number {
    if (!items.length) return -1;
    const row = (document.elementFromPoint(x, y) as Element | null)?.closest?.('.ol-row');
    if (row) { const i = items.findIndex((it) => it.row === row); if (i >= 0) return i; }
    let best = 0, bestD = Infinity;
    for (let i = 0; i < items.length; i++) {
      const r = items[i].tick.getBoundingClientRect();
      const d = Math.abs((r.top + r.bottom) / 2 - y);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /* ── press / slide / release ── */
  let drag: { id: number; x: number; y: number; t: number; touch: boolean; live: boolean; wasPlaying: boolean; startScroll: number; timer: number } | null = null;

  function begin(): void {
    if (!drag || drag.live) return;
    drag.live = true;
    const st = player.getState().status;
    drag.wasPlaying = st === 'playing' || st === 'loading';
    if (drag.wasPlaying) player.pause();
    view.setInteractionMode('scrubbing');
    nav.classList.add('is-scrubbing');
  }

  function go(i: number): void {
    if (i < 0 || i >= items.length) return;
    player.seekToWord(items[i].word);
    markNow(items[i].word);
  }

  function finish(commit: boolean): void {
    const d = drag;
    if (!d) return;
    drag = null;
    clearTimeout(d.timer);
    nav.classList.remove('is-scrubbing');
    const target = active;
    setActive(-1);
    if (!d.live) return;
    if (commit && target >= 0) go(target); else scroller.scrollTop = d.startScroll;
    view.setInteractionMode('idle');
    if (d.wasPlaying) player.play();
  }

  function onDown(e: PointerEvent): void {
    if ((e.target as Element).closest?.('.ol-levels')) { clearTimeout(leaveTimer); lastPointer = e.pointerType; return; } // the level buttons are ordinary buttons
    if (!items.length && e.pointerType !== 'mouse') { sticky = !sticky; setOpen(sticky); return; } // nothing to scrub: tap to show
    if (drag || !items.length || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const touch = e.pointerType !== 'mouse';
    const onRow = !!(e.target as Element).closest?.('.ol-row');
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), touch, live: false, wasPlaying: false, startScroll: scroller.scrollTop, timer: 0 };
    try { nav.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    setOpen(true);
    // A mouse press, or a touch on a title in the open list, acts at once; a touch on the ticks waits to
    // see whether it is a tap (open the list) or the start of a scrub.
    if (!touch || onRow) { begin(); setActive(hit(e.clientX, e.clientY)); }
    else drag.timer = window.setTimeout(() => { if (drag) { begin(); setActive(hit(drag.x, drag.y)); } }, TAP_MS);
    e.preventDefault();
  }
  function onMove(e: PointerEvent): void {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.live) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < TAP_SLOP) return;
      begin();
    }
    drag.x = e.clientX; drag.y = e.clientY;
    setActive(hit(e.clientX, e.clientY));
  }
  function onUp(e: PointerEvent): void {
    if (!drag || e.pointerId !== drag.id) return;
    const { touch, live } = drag;
    finish(true);
    if (touch) { sticky = !live; setOpen(sticky); } // a tap leaves the list open; a scrub closes it
  }
  function onCancel(e: PointerEvent): void {
    if (!drag || e.pointerId !== drag.id) return;
    finish(false);
    sticky = false; setOpen(false);
  }
  let leaveTimer = 0;
  const onEnter = (e: PointerEvent) => { if (e.pointerType === 'mouse') { clearTimeout(leaveTimer); setOpen(true); } };
  const onLeave = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(() => { if (!drag && !sticky) setOpen(false); }, LEAVE_MS); // forgiving of a pointer that strays for a moment
  };
  const onOutside = (e: PointerEvent) => { if (sticky && !nav.contains(e.target as Node)) { sticky = false; setOpen(false); } };
  const noScroll = (e: TouchEvent) => { if (drag?.live && e.cancelable) e.preventDefault(); };

  nav.addEventListener('pointerdown', onDown);
  nav.addEventListener('pointermove', onMove);
  nav.addEventListener('pointerup', onUp);
  nav.addEventListener('pointercancel', onCancel);
  nav.addEventListener('pointerenter', onEnter);
  nav.addEventListener('pointerleave', onLeave);
  nav.addEventListener('touchmove', noScroll, { passive: false });
  document.addEventListener('pointerdown', onOutside, true);

  const unsubscribe = player.subscribe((s) => markNow(s.wordIndex));
  if (reopen) { const by = reopen; setOpen(true); sticky = by !== 'mouse'; }

  const ctl = new AbortController();
  nav.classList.add('is-loading');
  source(doc, add, ctl.signal)
    .catch((e) => {
      if (ctl.signal.aborted) return;
      console.warn('[outline]', (e as Error).message);
      if (items.length) return; // keep whatever arrived before the failure
      // Say why there is no outline instead of showing nothing.
      label.textContent = 'No outline';
      const note = document.createElement('div');
      note.className = 'ol-note';
      note.textContent = (e as Error).message;
      panel.appendChild(note);
      ticks.appendChild(document.createElement('i')).className = 'l3';
      nav.classList.add('has-items', 'is-error');
    })
    .finally(() => {
      nav.classList.remove('is-loading');
      if (!ticks.children.length) ticks.appendChild(document.createElement('i')).className = 'l3'; // something to point at
    });

  return () => {
    ctl.abort();
    clearTimeout(leaveTimer);
    unsubscribe();
    offLevels();
    finish(false);
    document.removeEventListener('pointerdown', onOutside, true);
    nav.remove();
  };
}
