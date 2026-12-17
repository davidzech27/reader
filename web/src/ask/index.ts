/**
 * "Ask Claude" button, bottom right.
 *   tap                      -> opens claude.ai with the article (and any selected passages) as the prompt,
 *                               then clears the selections
 *   press and drag           -> the button stays under the finger or cursor, with a caret standing above it. The word
 *                               the caret is on is underlined; pause there and it locks on, and from there
 *                               everything up to where you drag is selected.
 *                               Several drags add up.
 *   tap a selected passage   -> removes that passage from the selection
 */
import { isTextBlock, blockSpeechText, type ReaderDocument, type ReaderView, type Word } from '../../../shared/contracts.ts';
import './ask.css';

export interface AskDeps { doc: ReaderDocument; words: Word[]; view: ReaderView }
type Range = [number, number]; // inclusive word indices

const CLAUDE_URL = 'https://claude.ai/new?q=';
/** Claude's logo mark (24×24) and brand orange. */
const CLAUDE_MARK = 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z';
const CLAUDE_ORANGE = '#D97757';
/** Longest link we build. Long links are dropped by some browsers and servers, so the article is trimmed to fit. */
export const MAX_URL_CHARS = 12000;
const DRAG_SLOP = 8;
const CARET_MID = 38;    // the caret's middle sits this far above the button's centre, at full size
const SCALE_MOUSE = 0.6; // carried by a mouse the button shrinks: the cursor hides nothing
const SCALE_TOUCH = 1;   // under a finger it stays full size, so the caret clears the fingertip
const EDGE = 84;      // auto-scroll when the tip is this close to the top or bottom
const EDGE_SPEED = 14;
const DWELL_MS = 130;  // pause this long on a word to start selecting from it
const DWELL_SLOP = 10;
const FAR = 28; // travel before a press counts as a real drag (edge scrolling, swallowing the click)

/** Percent-encode the way a browser writes a link, so the length we measure is the length that is sent. */
const enc = (t: string) => encodeURIComponent(t).replace(/['()*!]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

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
  const fits = (p: string) => CLAUDE_URL.length + enc(p).length <= maxUrl;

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
  return { url: CLAUDE_URL + enc(prompt), prompt, truncated };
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
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="${CLAUDE_MARK}"/></svg>`;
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
    const text = cs.getPropertyValue('--rd-text').trim() || 'inherit';
    style.textContent = `::highlight(rd-ask){background-color:color-mix(in srgb, ${CLAUDE_ORANGE} 30%, transparent);color:${text}}`;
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
  let drag: { id: number; x0: number; y0: number; x: number; y: number; on: boolean; anchor: number | null; raf: number; ax: number; ay: number; timer: number; edging: boolean; far: boolean; scale: number } | null = null;
  let suppressClick = false;

  // The button moves exactly as far as the pointer has: it never jumps or resizes when a drag begins.
  // Nothing moves inside the click slop; from there the button eases into its carried place and size, so there is no step.
  function ease(): number {
    const d = drag!;
    return d.far ? 1 : Math.min(1, Math.max(0, (Math.hypot(d.x - d.x0, d.y - d.y0) - DRAG_SLOP) / (FAR - DRAG_SLOP)));
  }
  function centre(): { x: number; y: number; k: number } {
    const d = drag!, k = ease();
    // The button ends up centred under the pointer, wherever on it the press landed.
    return { x: home.x + (d.x - home.x) * k, y: home.y + (d.y - home.y) * k, k };
  }
  function tip(): { x: number; y: number } { const c = centre(); return { x: c.x, y: c.y - CARET_MID * drag!.scale }; }
  let aimed: number | null = null;
  function aim(w: number | null): void {
    if (w === aimed) return;
    if (aimed != null) for (const s of spansOf(aimed)) s.classList.remove('is-aim');
    if (w != null) for (const s of spansOf(w)) s.classList.add('is-aim');
    aimed = w;
  }
  function update(): void {
    if (!drag?.on) return;
    const { x, y } = tip();
    if (!drag.far && Math.hypot(drag.x - drag.x0, drag.y - drag.y0) > FAR) {
      drag.far = true;
      root.classList.add('is-asking'); // keeps the reader's own "held" look out of it
      view.setInteractionMode('held'); // stop the page following the voice while the user is selecting
    }
    const c = centre();
    btn.style.transform = `translate(${c.x - home.x}px, ${c.y - home.y}px) scale(${1 - (1 - drag.scale) * c.k})`;
    if (!drag.far) return; // still a wobbling press
    if (drag.anchor == null) {
      aim(view.wordAtPoint(x, y));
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
    aim(null);
    live = [w, w];
    render();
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
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, on: false, anchor: null, raf: 0, ax: -1e9, ay: -1e9, timer: 0, edging: false, far: false, scale: e.pointerType === 'mouse' ? SCALE_MOUSE : SCALE_TOUCH };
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
    aim(null);
    if (!d.far) { suppressClick = false; return; } // a press that only wobbled is still a click
    root.classList.remove('is-asking');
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
