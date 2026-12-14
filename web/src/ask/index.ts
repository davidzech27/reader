/**
 * "Ask Claude" button, bottom right.
 *   tap                      -> opens claude.ai with the article (and any selected passages) as the prompt,
 *                               then clears the selections
 *   press and drag           -> the button becomes a highlighter you carry to the text. Pause on a word and it
 *                               locks on; from there, everything up to where you drag is selected.
 *                               Several drags add up.
 *   tap a selected passage   -> removes that passage from the selection
 */
import { isTextBlock, blockSpeechText, type ReaderDocument, type ReaderView, type Word } from '../../../shared/contracts.ts';
import './ask.css';

export interface AskDeps { doc: ReaderDocument; words: Word[]; view: ReaderView }
type Range = [number, number]; // inclusive word indices

const CLAUDE_URL = 'https://claude.ai/new?q=';
/** Longest link we build. Long links are dropped by some browsers and servers, so the article is trimmed to fit. */
export const MAX_URL_CHARS = 12000;
const DRAG_SLOP = 8;
const TIP_DY = -34; // the selecting point sits just above the button, which stays under the finger
const EDGE = 84;      // auto-scroll when the tip is this close to the top or bottom
const EDGE_SPEED = 14;
const DWELL_MS = 180;  // pause this long on a word to start selecting from it
const DWELL_SLOP = 10;
const FAR = 28; // travel before a press counts as a real drag (edge scrolling, swallowing the click)

export function mergeRanges(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]); else out.push([r[0], r[1]]);
  }
  return out;
}

function rangeText(words: Word[], [a, b]: Range): string {
  let s = '';
  for (let i = a; i <= b; i++) s += (i === a ? '' : words[i].blockId !== words[i - 1].blockId ? '\n' : ' ') + words[i].text;
  return s;
}

function articleText(doc: ReaderDocument): string {
  return doc.blocks.filter(isTextBlock).map((b) => {
    const t = blockSpeechText(b);
    return b.kind === 'heading' ? `${'#'.repeat(Math.min(6, Math.max(1, b.level ?? 2)))} ${t}` : b.kind === 'listItem' ? `- ${t}` : b.kind === 'quote' ? `> ${t}` : t;
  }).filter(Boolean).join('\n\n');
}

/** The prompt, trimmed so the whole link stays under MAX_URL_CHARS. Selected passages are never trimmed away first. */
export function buildPrompt(doc: ReaderDocument, words: Word[], ranges: Range[], maxUrl = MAX_URL_CHARS): { url: string; prompt: string; truncated: boolean } {
  const head = `I'm reading this article and want to talk about it.\n\nTitle: ${doc.title}\nURL: ${doc.url}\n`;
  const picks = ranges.length
    ? `\nThe ${ranges.length === 1 ? 'passage' : 'passages'} I've highlighted:\n${ranges.map((r, i) => `${ranges.length > 1 ? `${i + 1}. ` : ''}"${rangeText(words, r)}"`).join('\n\n')}\n`
    : '';
  const full = articleText(doc);
  const make = (body: string, cut: boolean) => `${head}${picks}\nArticle text${cut ? ' (cut short to fit in a link; the rest is at the URL above)' : ''}:\n\n${body}${cut ? ' […]' : ''}\n\n`;
  const fits = (p: string) => CLAUDE_URL.length + encodeURIComponent(p).length <= maxUrl;

  let prompt = make(full, false), truncated = false;
  if (!fits(prompt)) {
    truncated = true;
    // Binary search the longest prefix of the article that fits.
    let lo = 0, hi = full.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (fits(make(full.slice(0, mid), true))) lo = mid; else hi = mid - 1;
    }
    const cutAt = full.lastIndexOf(' ', lo);
    prompt = make(full.slice(0, cutAt > lo * 0.8 ? cutAt : lo), true);
    // Extremely long selections: fall back to the essentials rather than build a broken link.
    if (!fits(prompt)) prompt = `${head}${picks}`.slice(0, Math.max(200, Math.floor(maxUrl / 3)));
  }
  return { url: CLAUDE_URL + encodeURIComponent(prompt), prompt, truncated };
}

/** Returns a detach function. */
export function attachAsk({ doc, words, view }: AskDeps): () => void {
  const root = view.scroller.parentElement ?? document.body;
  const { scroller, article } = view;

  const btn = document.createElement('a');
  btn.className = 'ask';
  btn.target = '_blank';
  btn.rel = 'noopener';
  btn.draggable = false;
  btn.setAttribute('aria-label', 'Ask Claude about this article');
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><g stroke="currentColor" stroke-width="2.2" stroke-linecap="round">'
    + [0, 45, 90, 135].map((d) => `<line x1="12" y1="3" x2="12" y2="21" transform="rotate(${d} 12 12)"/>`).join('') + '</g></svg>';
  root.appendChild(btn);

  let ranges: Range[] = [];
  let live: Range | null = null; // the range being dragged out
  // One pass over the article instead of a selector query per word (a selection can be hundreds of words).
  const spanMap = new Map<number, HTMLElement[]>();
  for (const el of article.querySelectorAll<HTMLElement>('.w[data-w]')) {
    const i = Number(el.dataset.w), list = spanMap.get(i);
    if (list) list.push(el); else spanMap.set(i, [el]);
  }
  const NONE: HTMLElement[] = [];
  const spansOf = (i: number) => spanMap.get(i) ?? NONE;

  // Paint: the Highlight API gives one continuous band (spaces included); the class is the fallback and the tap target.
  const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const HighlightCtor = (window as unknown as { Highlight?: new (...r: globalThis.Range[]) => unknown }).Highlight;
  const style = document.createElement('style');
  root.appendChild(style);
  function paintStyle(): void {
    const cs = getComputedStyle(root);
    const accent = cs.getPropertyValue('--rd-accent').trim() || '#888';
    const text = cs.getPropertyValue('--rd-text').trim() || 'inherit';
    style.textContent = `::highlight(rd-ask){background-color:color-mix(in srgb, ${accent} 26%, transparent);color:${text}}`;
  }
  paintStyle();

  let marked = new Set<number>();
  function render(): void {
    const all = mergeRanges(live ? [...ranges, live] : ranges);
    const next = new Set<number>();
    for (const [a, b] of all) for (let i = a; i <= b; i++) next.add(i);
    for (const i of marked) if (!next.has(i)) for (const s of spansOf(i)) { s.classList.remove('is-sel'); s.removeAttribute('data-gesture'); }
    for (const i of next) if (!marked.has(i)) for (const s of spansOf(i)) { s.classList.add('is-sel'); s.dataset.gesture = 'native'; }
    marked = next;
    if (highlights && HighlightCtor) {
      const rs: globalThis.Range[] = [];
      for (const [a, b] of all) {
        const first = spansOf(a)[0], lastList = spansOf(b), last = lastList[lastList.length - 1];
        if (!first || !last) continue;
        const r = document.createRange();
        r.setStartBefore(first); r.setEndAfter(last);
        rs.push(r);
      }
      if (rs.length) highlights.set('rd-ask', new HighlightCtor(...rs)); else highlights.delete('rd-ask');
      article.classList.toggle('ask-hl', true);
    }
    btn.classList.toggle('has-sel', ranges.length > 0);
    if (!drag?.on) link(); // building the link walks the whole article: never while a drag is in flight
  }
  function link(): void { btn.href = buildPrompt(doc, words, ranges).url; }

  /* ── drag to select ── */
  let drag: { id: number; x0: number; y0: number; x: number; y: number; on: boolean; anchor: number | null; raf: number; ax: number; ay: number; timer: number; edging: boolean; far: boolean } | null = null;
  let suppressClick = false;

  // The button moves exactly as far as the pointer has: it never jumps or resizes when a drag begins.
  // Nothing moves inside the click slop; from there the offset eases up to the pointer's full travel, so there is no step.
  function offset(): { x: number; y: number } {
    const dx = drag!.x - drag!.x0, dy = drag!.y - drag!.y0;
    const k = drag!.far ? 1 : Math.min(1, Math.max(0, (Math.hypot(dx, dy) - DRAG_SLOP) / (FAR - DRAG_SLOP)));
    return { x: dx * k, y: dy * k };
  }
  function centre(): { x: number; y: number } { const o = offset(); return { x: home.x + o.x, y: home.y + o.y }; }
  function tip(): { x: number; y: number } { const c = centre(); return { x: c.x, y: c.y + TIP_DY }; }
  function update(): void {
    if (!drag?.on) return;
    const { x, y } = tip();
    if (!drag.far && Math.hypot(drag.x - drag.x0, drag.y - drag.y0) > FAR) {
      drag.far = true;
      view.setInteractionMode('held'); // stop the page following the voice while the user is selecting
    }
    const o = offset();
    btn.style.transform = `translate(${o.x}px, ${o.y}px)`;
    if (!drag.far) return; // still a wobbling press
    if (drag.anchor == null) {
      // Not locked on yet: (re)start the dwell clock whenever the tip moves on.
      if (drag.edging || Math.hypot(x - drag.ax, y - drag.ay) > DWELL_SLOP) { drag.ax = x; drag.ay = y; clearTimeout(drag.timer); drag.timer = drag.edging ? 0 : window.setTimeout(lock, DWELL_MS); }
      return;
    }
    const w = view.wordAtPoint(x, y);
    if (w == null) return;
    const next: Range = [Math.min(drag.anchor, w), Math.max(drag.anchor, w)];
    if (!live || live[0] !== next[0] || live[1] !== next[1]) { live = next; render(); }
  }
  function lock(): void {
    if (!drag?.on || drag.anchor != null) return;
    const { x, y } = tip();
    const w = view.wordAtPoint(x, y);
    if (w == null) return;
    drag.anchor = w;
    btn.classList.add('is-armed');
    try { navigator.vibrate?.(8); } catch { /* unsupported */ }
    update();
  }
  function edgeScroll(): void {
    if (!drag?.on) return;
    const r = scroller.getBoundingClientRect(), y = tip().y;
    const d = y < r.top + EDGE ? -(1 - Math.max(0, y - r.top) / EDGE) : y > r.bottom - EDGE ? 1 - Math.max(0, r.bottom - y) / EDGE : 0;
    drag.edging = drag.far && d !== 0;
    if (drag.edging) { scroller.scrollTop += d * EDGE_SPEED; update(); }
    drag.raf = requestAnimationFrame(edgeScroll);
  }
  let home = { x: 0, y: 0 };

  function onDown(e: PointerEvent): void {
    if (drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const r = btn.getBoundingClientRect();
    home = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, on: false, anchor: null, raf: 0, ax: -1e9, ay: -1e9, timer: 0, edging: false, far: false };
    suppressClick = false;
    try { btn.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
  }
  let moveRaf = 0;
  function onMove(e: PointerEvent): void {
    if (!drag || e.pointerId !== drag.id) return;
    drag.x = e.clientX; drag.y = e.clientY;
    if (drag.on) { if (!moveRaf) moveRaf = requestAnimationFrame(() => { moveRaf = 0; update(); }); return; }
    if (!drag.on) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_SLOP) return;
      drag.on = true;
      suppressClick = true;
      btn.classList.add('is-dragging');
      drag.raf = requestAnimationFrame(edgeScroll);
    }
    update();
  }
  function end(commit: boolean): void {
    const d = drag;
    if (!d) return;
    drag = null;
    cancelAnimationFrame(d.raf);
    cancelAnimationFrame(moveRaf); moveRaf = 0;
    clearTimeout(d.timer);
    if (!d.on) return;
    btn.classList.remove('is-dragging', 'is-armed');
    btn.style.transform = '';
    if (!d.far) { suppressClick = false; return; } // a press that only wobbled is still a click
    if (commit && live) ranges = mergeRanges([...ranges, live]);
    live = null;
    view.setInteractionMode('idle');
    // Stay where the user was selecting: tell the auto-follow this was a manual scroll, or it would snap back to the voice.
    scroller.dispatchEvent(new WheelEvent('wheel'));
    render();
  }
  const onUp = (e: PointerEvent) => { if (drag && e.pointerId === drag.id) end(true); };
  const onCancel = (e: PointerEvent) => { if (drag && e.pointerId === drag.id) end(false); };

  function onClick(e: MouseEvent): void {
    if (suppressClick) { suppressClick = false; e.preventDefault(); return; }
    // Let the link open with the current selections, then forget them.
    setTimeout(() => { ranges = []; render(); }, 0);
  }
  /** Tapping a selected passage removes it. Capture phase, so it wins over links inside the passage. */
  function onArticleClick(e: MouseEvent): void {
    const span = (e.target as Element | null)?.closest?.('.w.is-sel') as HTMLElement | null;
    if (!span) return;
    const i = Number(span.dataset.w);
    const before = ranges.length;
    ranges = ranges.filter(([a, b]) => i < a || i > b);
    if (ranges.length === before) return;
    e.preventDefault(); e.stopPropagation();
    render();
  }
  const noScroll = (e: TouchEvent) => { if (drag?.on && e.cancelable) e.preventDefault(); };
  const noMenu = (e: Event) => e.preventDefault();

  render();

  btn.addEventListener('pointerdown', onDown);
  btn.addEventListener('pointermove', onMove);
  btn.addEventListener('pointerup', onUp);
  btn.addEventListener('pointercancel', onCancel);
  btn.addEventListener('click', onClick);
  btn.addEventListener('contextmenu', noMenu);
  btn.addEventListener('dragstart', noMenu);
  btn.addEventListener('touchmove', noScroll, { passive: false });
  article.addEventListener('click', onArticleClick, true);

  return () => {
    end(false);
    article.removeEventListener('click', onArticleClick, true);
    highlights?.delete('rd-ask');
    for (const i of marked) for (const s of spansOf(i)) { s.classList.remove('is-sel'); s.removeAttribute('data-gesture'); }
    style.remove();
    btn.remove();
  };
}
