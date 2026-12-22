/**
 * AI outline: a column of ticks on the right edge, one per section of whatever is on the page. Pointing at them
 * swaps them for a card: a row of level buttons (the article at full length and at each shorter one) above the list
 * of section titles.
 *   hover (mouse) or tap the ticks   -> the card opens. It is plain buttons: a title takes the voice to that section,
 *                                       a level button moves the voice to that level; a long list scrolls.
 *   hold on the ticks and slide      -> a peek, with the card left shut and the ticks where they are: the page shows
 *                                       the section whose tick is under the finger, and its title appears beside it.
 *                                       The voice carries on where it was the whole time.
 *   release                          -> the voice jumps to that section
 *   release well left of the ticks   -> nothing changes; the page goes back to the voice
 * The card marks where the voice is the same way in both places: the title of its section and the name of its
 * level are dark, each with a dark line.
 * The outline is made once and outlives the pages it describes: setPage() hands it the level now showing.
 */
import { isTextBlock, type Player, type ReaderDocument, type ReaderView, type Word } from '../../../shared/contracts.ts';
import './outline.css';
import { lab } from '../lab/index.ts';

export interface OutlineEntry { blockId: string; level: 1 | 2 | 3; title: string; back?: true }
type Source = (doc: ReaderDocument, onEntry: (e: OutlineEntry) => void, signal: AbortSignal) => Promise<void>;
/** What is on the page: the outline lists its sections and scrolls its view. */
export interface OutlinePage { doc: ReaderDocument; words: Word[]; view: ReaderView; source?: Source }
export interface LevelSwitch {
  /** labels: one per level that exists. at: the one on the page. voice: the one being read. more: a shorter one may exist. busy: one being written. */
  get(): { labels: string[]; at: number; voice: number; more: boolean; busy?: number; /** per level: what to say about it under the bar (name, what it keeps, how long). */ captions?: string[][] };
  /** Show a level on the page without moving the voice. */
  peek(level: number): void;
  /** Move the voice to a level. */
  pick(level: number): void;
  /** Put the page back where the voice is. */
  cancel(): void;
  /** The page has been left on a level or section the voice is not at (Lab: "look freely"). */
  stay?(): void;
  subscribe(onChange: () => void): () => void;
}
export interface OutlineDeps {
  /** The element the outline lives in (the reader's root). */
  root: HTMLElement;
  /** Where the voice is, in the words of the page showing; seekToWord moves the voice there. */
  player: Pick<Player, 'getState' | 'seekToWord' | 'subscribe' | 'play' | 'pause'>;
  levels?: LevelSwitch;
}

const TAP_MS = 260;
const TAP_SLOP = 6;
const LEAVE_MS = 180;
const PAGE_GROW = 2.5; // the page's line is this many times as long as a tick
const HEAD_AT = 0.22; // where a section's first line lands, as a fraction of the viewport height
const OFF_TICKS = 96; // this far left of the ticks, a release changes nothing
const OFF_CARD = 28;  // this far left of the card, a release changes nothing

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

type Target = { kind: 'row' | 'level'; i: number } | null;
const same = (a: Target, b: Target) => a === b || (!!a && !!b && a.kind === b.kind && a.i === b.i);

export function createOutline({ root, player, levels }: OutlineDeps): { setPage(page: OutlinePage): void; destroy(): void } {
  const nav = document.createElement('nav');
  nav.className = 'ol';
  nav.dataset.gesture = 'native';
  nav.setAttribute('aria-label', 'Outline');
  // The lines are about 1.5px thick, rounded to a whole number of screen pixels: a fraction of a pixel is drawn as one
  // pixel on some lines and two on others, which reads as lines of different weights.
  // Their places are whole pixels too: each line has a slot of an even number of pixels, smaller when a long outline
  // would not fit the height of the page.
  const setLine = () => {
    const d = window.devicePixelRatio || 1;
    nav.style.setProperty('--ol-line', `${Math.max(1, Math.round(1.25 * d)) / d}px`);
    const base = window.matchMedia('(max-width: 720px)').matches ? 12 : 14;
    const room = root.clientHeight - 40 - 12, n = Math.max(1, ticks.querySelectorAll('i').length);
    nav.style.setProperty('--ol-slot', `${Math.max(4, Math.min(base, Math.floor(room / n / 2) * 2))}px`);
  };
  window.addEventListener('resize', setLine);
  const ticks = document.createElement('div');
  ticks.className = 'ol-ticks';
  // Two more lines among the ticks, in the lit word's colour. One is the voice: it travels down the column as the
  // voice reads, as long as the tick of the section it is in. The other is the page: it shows, fainter, only while
  // the page is somewhere the voice is not (scrolled away, or looking around from the ticks), at the place the page
  // is scrolled to. When the voice jumps to the page, the two swap: the page's line becomes the voice's and the old
  // voice line fades out where it was.
  let voiceLine = document.createElement('span');
  voiceLine.className = 'ol-mark';
  let pageLine = document.createElement('span');
  pageLine.className = 'ol-mark is-page';
  ticks.append(voiceLine, pageLine);
  const panel = document.createElement('div');
  panel.className = 'ol-panel';
  const label = document.createElement('div');
  label.className = 'ol-label';
  panel.appendChild(label);
  const bar = document.createElement('div');
  bar.className = 'ol-levels';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Length');
  const list = document.createElement('div');
  list.className = 'ol-list';
  const cap = document.createElement('div'); // about the length on the page: its name, what it keeps, how long it takes
  cap.className = 'ol-cap';
  if (levels) panel.append(bar, cap);
  panel.appendChild(list);
  const pop = document.createElement('div');
  pop.className = 'ol-pop';
  pop.appendChild(panel);
  const chip = document.createElement('div'); // the title under the finger, when the card has thinned out
  chip.className = 'ol-chip';
  chip.setAttribute('aria-hidden', 'true');
  nav.append(ticks, pop, chip);
  root.appendChild(nav);
  setLine();

  interface Item { entry: OutlineEntry; word: number; tick: HTMLElement; row: HTMLButtonElement }
  let page: OutlinePage | null = null;
  let firstWord = new Map<string, number>();
  let items: Item[] = [];
  let ctl: AbortController | null = null;
  let now = -1;             // section the voice is in
  let active: Target = null; // what is under the pointer during a press
  let open = false, sticky = false;

  function setOpen(v: boolean): void {
    if (open === v) return;
    open = v;
    if (v) unpin(); // a fresh opening is centred again (not on closing: the card would slide as it fades)
    nav.classList.toggle('is-open', v);
    if (v && now >= 0) items[now].row.scrollIntoView({ block: 'nearest' });
  }

  // The card is centred on the ticks, so it would shift whenever the list under the buttons changes length — out
  // from under a finger resting on a level button. Once pressed, its top edge stays where it is until it closes.
  let pinTop: number | null = null;
  function repin(): void {
    if (pinTop == null) return;
    pop.classList.add('is-pinned');
    pop.style.top = `${pinTop - nav.getBoundingClientRect().top}px`;
    panel.style.maxHeight = `${Math.max(120, window.innerHeight - pinTop - 16)}px`;
  }
  function pin(): void { if (pinTop == null) pinTop = panel.getBoundingClientRect().top; repin(); }
  function unpin(): void { pinTop = null; pop.classList.remove('is-pinned'); pop.style.top = ''; panel.style.maxHeight = ''; }

  /* ── the level buttons: Full, then each shorter version by its length, then "…" while a shorter one may exist ── */
  function drawLevels(): void {
    if (!levels) return;
    const s = levels.get();
    const names = s.more ? [...s.labels, '…'] : s.labels;
    while (bar.children.length > names.length) bar.lastChild!.remove();
    names.forEach((name, i) => {
      const b = (bar.children[i] as HTMLButtonElement | undefined) ?? bar.appendChild(Object.assign(document.createElement('button'), { type: 'button' }));
      b.textContent = name;
      b.dataset.level = String(i);
      b.setAttribute('aria-pressed', String(i === s.voice));
      b.setAttribute('aria-label', (i === 0 ? 'Full text' : i < s.labels.length ? `${name} of the full text` : 'Shorter') + (i === s.voice ? ', being read' : ''));
      b.classList.toggle('is-at', i === s.at);
      b.classList.toggle('is-voice', i === s.voice);
      b.classList.toggle('is-busy', i === s.busy);
      b.classList.toggle('is-active', active?.kind === 'level' && active.i === i);
    });
    nav.classList.add('has-items');
    const about = s.captions?.[active?.kind === 'level' && !noPeek() && active.i < s.labels.length ? active.i : s.at] ?? [];
    if (cap.dataset.text !== about.join('|')) {
      cap.dataset.text = about.join('|');
      cap.replaceChildren(...about.map((t) => Object.assign(document.createElement('span'), { textContent: t })));
    }
    placePill();
    // A level the finger is waiting on has arrived: show it.
    if (drag?.live && !noPeek() && active?.kind === 'level' && active.i < s.labels.length && s.at !== active.i) { drag.peeked = true; levels.peek(active.i); }
  }
  /**
   * Put the raised pill behind the length being looked at: the one under the finger during a press, otherwise the one
   * on the page. It slides there, except the first time it has somewhere to be.
   */
  function placePill(): void {
    const pressed = drag?.live && !noPeek() && active?.kind === 'level' ? (bar.children[active.i] as HTMLElement | undefined) : undefined;
    const b = pressed ?? bar.querySelector<HTMLElement>('button.is-at');
    if (!b || !b.offsetWidth) return; // not laid out (the card has never been shown)
    bar.style.setProperty('--pill-x', `${b.offsetLeft}px`);
    bar.style.setProperty('--pill-y', `${b.offsetTop}px`);
    bar.style.setProperty('--pill-w', `${b.offsetWidth}px`);
    bar.style.setProperty('--pill-h', `${b.offsetHeight}px`);
    if (!bar.classList.contains('is-placed')) requestAnimationFrame(() => bar.classList.add('is-placed'));
  }
  const pillWatch = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(placePill) : null;
  pillWatch?.observe(bar); // the buttons change width when a length is added, and the bar has no size until the card shows
  const offLevels = levels?.subscribe(drawLevels) ?? (() => {});

  /* ── the sections of the page showing ── */
  function setPage(next: OutlinePage): void {
    ctl?.abort();
    page = next;
    firstWord = new Map();
    for (const w of next.words) if (!firstWord.has(w.blockId)) firstWord.set(w.blockId, w.index);
    items = []; now = -1;
    if (active?.kind === 'row') active = null;
    ticks.replaceChildren(voiceLine, pageLine); list.replaceChildren();
    sectionEls = [];
    watchPage();
    nav.classList.remove('is-error');
    label.textContent = '';
    if (drag?.live) next.view.setInteractionMode('scrubbing'); // a press is under way: this page is a peek too
    const mine = ctl = new AbortController();
    nav.classList.add('is-loading');
    (next.source ?? fetchOutline)(next.doc, (e) => { if (ctl === mine) add(e); }, mine.signal)
      .catch((e) => {
        if (mine.signal.aborted) return;
        console.warn('[outline]', (e as Error).message);
        if (items.length) return; // keep whatever arrived before the failure
        // Say why there is no outline instead of showing nothing.
        label.textContent = 'No outline';
        const note = document.createElement('div');
        note.className = 'ol-note';
        note.textContent = (e as Error).message;
        list.appendChild(note);
        nav.classList.add('has-items', 'is-error');
      })
      .finally(() => {
        if (ctl !== mine) return;
        nav.classList.remove('is-loading');
        if (!ticks.children.length) ticks.appendChild(document.createElement('i')).className = 'l3'; // something to point at
        repin();
      });
    drawLevels();
    repin();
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
    row.addEventListener('click', (e) => choose(index, e.detail !== 0)); // detail 0: the keyboard, which leaves the card open
    items.push({ entry, word, tick, row });
    ticks.appendChild(tick);
    list.appendChild(row);
    setLine();
    nav.classList.add('has-items');
    markNow(player.getState().wordIndex);
    repin();
  }

  /* ── the two lines ── */
  const mid = (k: number) => items[k].tick.offsetTop + items[k].tick.offsetHeight / 2;
  const tickWidth = (k: number) => (k >= 0 && items[k] ? parseFloat(getComputedStyle(items[k].tick, '::before').width) : 0) || parseFloat(getComputedStyle(items[0].tick).width) || 12;
  /** A line `f` of the way from tick i to the next (i -1: before the first). It sits where a tick would: on whole pixels. */
  function place(el: HTMLElement, i: number, f: number, grow = 1): number {
    const from = i < 0 ? 6 : mid(i), to = i + 1 < items.length ? mid(i + 1) : ticks.clientHeight - 6;
    const d = window.devicePixelRatio || 1;
    const y = Math.round((from + (to - from) * Math.min(1, Math.max(0, f))) * d) / d;
    el.style.transform = `translateY(calc(${y}px - var(--ol-line, 1.5px)))`;
    el.style.width = `${tickWidth(lab.get().lineLen === 'main' ? -1 : i) * grow}px`;
    return y;
  }
  let voiceY = 0, pageY = 0, pageOn = false, fadeUntil = 0;

  /** Put the voice's line where the voice is: on a tick when its section starts, part-way to the next as it is read. */
  function drawMark(i: number, wordIndex: number): void {
    if (!items.length || !page) return;
    const a = i < 0 ? 0 : items[i].word, b = i + 1 < items.length ? items[i + 1].word : page.words.length;
    const ended = player.getState().status === 'ended';
    const before = voiceY;
    // The voice has jumped to where the page is: the page's line is the voice's from here on, and the old one fades.
    const from = i < 0 ? 6 : mid(i), to = i + 1 < items.length ? mid(i + 1) : ticks.clientHeight - 6;
    const next = ended ? ticks.clientHeight - 6 : from + (to - from) * (b > a ? Math.min(1, Math.max(0, (wordIndex - a) / (b - a))) : 0);
    if (pageOn && Math.abs(next - pageY) <= 10 && Math.abs(next - before) > 12) {
      [voiceLine, pageLine] = [pageLine, voiceLine];
      voiceLine.classList.remove('is-page', 'is-on');
      pageLine.classList.add('is-page'); pageLine.classList.remove('is-on', 'is-home'); voiceLine.classList.remove('is-home');
      pageOn = false; fadeUntil = performance.now() + 320;
    }
    voiceY = ended ? place(voiceLine, items.length - 1, 1) : place(voiceLine, i, b > a ? (wordIndex - a) / (b - a) : 0);
    drawPage();
  }

  /** The page's line: where the page is scrolled to, while that is not where the voice is. */
  let sectionEls: (HTMLElement | null)[] = [];
  function drawPage(): void {
    if (!items.length || !page) return;
    const { scroller, article } = page.view;
    const root = scroller.parentElement;
    // Away from the voice: the ticks are held, or the reader's own scrolling has taken the lit word off the screen
    // (known at once, without waiting for the page to settle and say so).
    const sr = scroller.getBoundingClientRect(), lr = article.querySelector(':not(.rd-b).is-cur')?.getBoundingClientRect();
    const off = !!lr && (lr.bottom < sr.top + 8 || lr.top > sr.bottom - 8);
    if (!off) scrolledOff = false; else if (performance.now() - lastHand < 1200) scrolledOff = true;
    const away = !!drag?.live && !noPeek() || scrolledOff || (off && !!root?.classList.contains('is-away'));
    if (!away) {
      // Back with the voice: the line springs home onto the voice's and goes once it is there (unless it is the old
      // voice line fading out where it was).
      if (pageOn) { pageOn = false; pageLine.classList.remove('is-on'); pageLine.classList.add('is-home'); }
      if (performance.now() > fadeUntil) { pageLine.style.transform = voiceLine.style.transform; pageLine.style.width = voiceLine.style.width; pageY = voiceY; }
      return;
    }
    const ref = scroller.getBoundingClientRect().top + scroller.clientHeight * HEAD_AT + 2;
    const top = (k: number) => (sectionEls[k] ??= article.querySelector<HTMLElement>(`[data-block="${CSS.escape(items[k].entry.blockId)}"]`))?.getBoundingClientRect().top ?? Infinity;
    let i = -1;
    while (i + 1 < items.length && top(i + 1) <= ref) i++;
    const a = i < 0 ? article.getBoundingClientRect().top : top(i), b = i + 1 < items.length ? top(i + 1) : article.getBoundingClientRect().bottom;
    if (!pageOn) { // it leaves from the voice's line
      pageLine.style.transition = 'none'; pageLine.style.transform = voiceLine.style.transform; void pageLine.offsetWidth; pageLine.style.transition = '';
      pageOn = true; pageLine.classList.remove('is-home'); pageLine.classList.add('is-on');
    }
    pageY = place(pageLine, i, b > a ? (ref - a) / (b - a) : 0, PAGE_GROW); // fainter, so longer: it reaches out to the left of the ticks
  }
  let pageTick = 0, unwatch = () => {}, lastHand = -1e9, scrolledOff = false;
  const byHand = () => { lastHand = performance.now(); };
  const pageSoon = () => { if (!pageTick) pageTick = requestAnimationFrame(() => { pageTick = 0; drawPage(); }); };
  /** Follow the page showing: its scrolling, and its being (or no longer being) away from the voice. */
  function watchPage(): void {
    unwatch();
    if (!page) return;
    const { scroller } = page.view, root = scroller.parentElement;
    scroller.addEventListener('scroll', pageSoon, { passive: true });
    const hand = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;
    for (const t of hand) scroller.addEventListener(t, byHand, { passive: true });
    const mo = new MutationObserver(pageSoon);
    if (root) mo.observe(root, { attributes: true, attributeFilter: ['class'] });
    unwatch = () => { scroller.removeEventListener('scroll', pageSoon); for (const t of hand) scroller.removeEventListener(t, byHand); mo.disconnect(); };
  }

  function markNow(wordIndex: number): void {
    let i = -1;
    while (i + 1 < items.length && items[i + 1].word <= wordIndex) i++;
    drawMark(i, wordIndex);
    if (i === now) return;
    if (now >= 0 && items[now]) { items[now].tick.classList.remove('is-now'); items[now].row.classList.remove('is-now'); }
    now = i;
    if (i >= 0) { items[i].tick.classList.add('is-now'); items[i].row.classList.add('is-now'); }
    items.forEach((it, k) => it.tick.classList.toggle('is-done', k <= i));
  }

  /** Bring a section's first line to its place near the top of the page. */
  function showSection(i: number): void {
    if (!page || !items[i]) return;
    const { scroller, article } = page.view;
    const el = article.querySelector<HTMLElement>(`[data-block="${CSS.escape(items[i].entry.blockId)}"]`);
    if (el) scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * HEAD_AT;
  }

  /** A title in the open card was chosen. Lab "look freely": only the page goes there. */
  function choose(i: number, close: boolean): void {
    if (lab.get().peek === 'look' && page) {
      page.view.setInteractionMode('scrubbing');
      showSection(i);
      if (page.view.stay) page.view.stay(); else page.view.setInteractionMode('idle');
      levels?.stay?.();
    } else go(i);
    if (close && sticky) { sticky = false; setOpen(false); }
  }

  function setActive(t: Target): void {
    if (same(t, active)) return;
    if (active?.kind === 'row' && items[active.i]) { items[active.i].tick.classList.remove('is-active'); items[active.i].row.classList.remove('is-active'); }
    active = t;
    placePill(); // the pill goes with the finger at once, even to a length still being written
    nav.dataset.on = t?.kind ?? ''; // which half of the card the finger is on (the other steps aside on narrow screens)
    if (t?.kind === 'row') {
      const it = items[t.i];
      it.tick.classList.add('is-active');
      it.row.classList.add('is-active');
      const r = it.tick.getBoundingClientRect();
      chip.textContent = it.entry.title;
      chip.style.top = `${r.top + r.height / 2 - nav.getBoundingClientRect().top}px`;
      if (!noPeek()) showSection(t.i);
    } else if (t?.kind === 'level' && levels && !noPeek()) {
      if (drag) drag.peeked = true;
      levels.peek(t.i); // rebuilds the list for that level (or starts writing it)
    }
    drawLevels();
  }

  /** What a viewport point is on: a level button, a title (or the nearest tick by height), or nothing (off the card). */
  function hit(x: number, y: number): Target {
    const el = document.elementFromPoint(x, y) as Element | null;
    const b = el?.closest?.<HTMLElement>('.ol-levels button[data-level]');
    if (b) return { kind: 'level', i: Number(b.dataset.level) };
    const row = el?.closest?.('.ol-row');
    if (row) { const i = items.findIndex((it) => it.row === row); if (i >= 0) return { kind: 'row', i }; }
    if (open && x < panel.getBoundingClientRect().left - OFF_CARD) return null;
    if (!open && x < ticks.getBoundingClientRect().left - OFF_TICKS) return null;
    if (levels && open && bar.children.length) {
      const r = bar.getBoundingClientRect();
      if (y < r.bottom) { // above the titles: the nearest button sideways
        let best = 0, bestD = Infinity;
        [...bar.children].forEach((c, i) => { const cr = c.getBoundingClientRect(); const d = Math.abs((cr.left + cr.right) / 2 - x); if (d < bestD) { bestD = d; best = i; } });
        return { kind: 'level', i: best };
      }
    }
    if (!items.length) return null;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < items.length; i++) {
      const r = (open ? items[i].row : items[i].tick).getBoundingClientRect();
      const d = Math.abs((r.top + r.bottom) / 2 - y);
      if (d < bestD) { bestD = d; best = i; }
    }
    return { kind: 'row', i: best };
  }

  /* ── press / slide / release ── */
  let drag: { id: number; x: number; y: number; touch: boolean; live: boolean; peeked: boolean; startScroll: number; timer: number; resume: boolean } | null = null;

  /** Lab: "no look" — holding the ticks shows nothing on the page; letting go chooses. */
  const noPeek = () => lab.get().peek === 'off';

  function begin(): void {
    if (!drag || drag.live) return;
    drag.live = true;
    nav.classList.add('is-scrubbing', 'is-held');
    if (noPeek()) return; // the page keeps following the voice; the hold only chooses
    page?.view.setInteractionMode('scrubbing'); // the page stops following the voice while it is being looked around
    const st = player.getState().status;
    if (lab.get().peekPause && (st === 'playing' || st === 'loading')) { drag.resume = true; player.pause(); }
  }

  function go(i: number): void {
    if (i < 0 || i >= items.length) return;
    player.seekToWord(items[i].word);
    markNow(items[i].word);
  }

  function finish(commit: boolean): Target {
    const d = drag;
    if (!d) return null;
    drag = null;
    clearTimeout(d.timer);
    nav.classList.remove('is-scrubbing', 'is-held');
    const target = commit ? active : null;
    if (active?.kind === 'row' && items[active.i]) { items[active.i].tick.classList.remove('is-active'); items[active.i].row.classList.remove('is-active'); }
    active = null;
    nav.dataset.on = '';
    if (!d.live) return null;
    if (target && lab.get().peek === 'look') {
      // Look freely: the page stays where it was put; the voice is moved from the page ("Read from here"), not from here.
      if (page?.view.stay) page.view.stay(); else page?.view.setInteractionMode('idle');
      levels?.stay?.();
    } else {
      if (!noPeek()) page?.view.setInteractionMode('idle');
      if (target?.kind === 'row') go(target.i);
      else if (target?.kind === 'level' && levels) levels.pick(target.i);
      else if (d.peeked && levels) levels.cancel();
      else if (page && !noPeek()) page.view.scroller.scrollTop = d.startScroll;
    }
    if (d.resume) player.play();
    pageSoon();
    drawLevels();
    return target;
  }

  function onDown(e: PointerEvent): void {
    if (drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const touch = e.pointerType !== 'mouse';
    // The open card is plain buttons (clicks choose, a long list scrolls); a mouse has it open as soon as it is over
    // the ticks. Only a finger on the bare ticks starts anything here: a tap opens the card, a hold slides along them.
    if (open || !touch) return;
    if (!items.length) { sticky = true; setOpen(true); return; } // nothing to slide along: a tap shows the card
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, touch, live: false, peeked: false, startScroll: page?.view.scroller.scrollTop ?? 0, timer: 0, resume: false };
    try { nav.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    // Wait to see whether it is a tap (open the card) or the start of a slide.
    drag.timer = window.setTimeout(() => { if (drag) { begin(); setActive(hit(drag.x, drag.y)); } }, TAP_MS);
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
    const { live } = drag;
    finish(true);
    if (!live) { sticky = true; setOpen(true); } // a tap on the ticks opens the card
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
  const onBarClick = (e: MouseEvent) => { // a level button: the voice moves to that level (Lab "look freely": only the page)
    const b = (e.target as Element).closest<HTMLElement>('button[data-level]');
    if (!b || !levels) return;
    const i = Number(b.dataset.level);
    if (lab.get().peek === 'look' && e.detail !== 0 && i < levels.get().labels.length) { levels.peek(i); levels.stay?.(); }
    else levels.pick(i);
  };

  // Keyboard: O opens the card on the section being read; up / down walk the titles; Escape closes it.
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const inField = !!(e.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]');
    if (e.key === 'Escape' && open) { const v = levels?.get(); if (levels && v && v.at !== v.voice) levels.cancel(); sticky = false; setOpen(false); if (nav.contains(document.activeElement)) (document.activeElement as HTMLElement).blur(); return; }
    if (e.key === 'o' && !inField) {
      sticky = !open; setOpen(sticky);
      if (sticky) setTimeout(() => (items[Math.max(0, now)]?.row ?? bar.querySelector<HTMLElement>('button'))?.focus(), 60); // once it is visible
      else (document.activeElement as HTMLElement | null)?.blur?.();
      return;
    }
    // While the card is open, h / l walk the lengths: the card and the page show that length (a look, the voice stays);
    // Enter on the button moves the voice to it, Enter on one of its titles moves the voice there, Escape puts it back.
    if (open && levels && !inField && !e.shiftKey && (e.code === 'KeyH' || e.code === 'KeyL')) {
      const v = levels.get();
      const to = Math.min(v.labels.length - (v.more ? 0 : 1), Math.max(0, v.at + (e.code === 'KeyL' ? 1 : -1)));
      e.preventDefault();
      if (to !== v.at && !e.repeat) levels.peek(to);
      (bar.children[to] as HTMLElement | undefined)?.focus();
      return;
    }
    // While the card is open, j / k walk its titles like down / up (elsewhere they step the voice by sentence).
    const down = e.key === 'ArrowDown' || (e.code === 'KeyJ' && !e.shiftKey), up = e.key === 'ArrowUp' || (e.code === 'KeyK' && !e.shiftKey);
    const letter = e.code === 'KeyJ' || e.code === 'KeyK';
    if ((down || up) && open && !inField && (letter || nav.contains(document.activeElement))) {
      let i = items.findIndex((it) => it.row === document.activeElement);
      if (i < 0) i = now + (down ? -1 : 1); // nothing focused yet: start from the section being read
      const next = items[down ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1)];
      if (next) { e.preventDefault(); next.row.focus(); next.row.scrollIntoView({ block: 'nearest' }); }
    }
  };
  document.addEventListener('keydown', onKey);
  nav.addEventListener('pointerdown', onDown);
  nav.addEventListener('pointermove', onMove);
  nav.addEventListener('pointerup', onUp);
  nav.addEventListener('pointercancel', onCancel);
  nav.addEventListener('pointerenter', onEnter);
  nav.addEventListener('pointerleave', onLeave);
  nav.addEventListener('touchmove', noScroll, { passive: false });
  bar.addEventListener('click', onBarClick);
  document.addEventListener('pointerdown', onOutside, true);

  const unsubscribe = player.subscribe((s) => markNow(s.wordIndex));
  const offLab = lab.subscribe(() => markNow(player.getState().wordIndex));
  drawLevels();

  return {
    setPage,
    destroy() {
      ctl?.abort();
      clearTimeout(leaveTimer);
      unsubscribe();
      offLevels();
      pillWatch?.disconnect();
      finish(false);
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', setLine);
      unwatch(); cancelAnimationFrame(pageTick);
      offLab();
      nav.remove();
    },
  };
}
