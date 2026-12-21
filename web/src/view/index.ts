import './reader.css';
import {
  RATE_MAX, RATE_MIN, type InteractionMode, type PlayerState, type ReaderView, type RenderReader,
} from '../../../shared/contracts.ts';
import { deriveTheme } from './theme.ts';
import { h, renderArticle } from './render.ts';
import { Follower } from './scroll.ts';

export { renderEntry } from './entry.ts';
export type { EntryOptions, EntryView } from './entry.ts';

/**
 * Events the view dispatches on the mount element (bubbling), for whoever owns the player:
 *   'reader:toggle'  — the dock's play/pause button was activated
 * Non-button chrome carries data-gesture="native" so the gesture layer does not treat taps on it as play/pause.
 */
export const TOGGLE_EVENT = 'reader:toggle';

/** Speech pace assumptions for the time-left estimate (chars incl. one space per word, at 1×). */
const CHARS_PER_SEC = 15.5;
const WPM_AT_1X = 165;

const ICON = {
  play: '<svg class="i-play" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.2 1.4v11.2a.6.6 0 0 0 .92.5l8.6-5.6a.6.6 0 0 0 0-1L4.12.9a.6.6 0 0 0-.92.5z"/></svg>',
  pause: '<svg class="i-pause" viewBox="0 0 14 14" aria-hidden="true"><rect x="2.4" y="1.5" width="3.3" height="11" rx=".9"/><rect x="8.3" y="1.5" width="3.3" height="11" rx=".9"/></svg>',
  replay: '<svg class="i-replay" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 2.2a4.9 4.9 0 1 0 4.74 6.1.75.75 0 0 0-1.45-.38A3.4 3.4 0 1 1 7 3.7v1.5a.4.4 0 0 0 .64.32l2.7-2.02a.4.4 0 0 0 0-.64L7.64.84A.4.4 0 0 0 7 1.16z"/></svg>',
  arrow: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 10V2M2.5 5.5 6 2l3.5 3.5"/></svg>',
};

export function formatRate(rate: number): string {
  return String(Math.round(rate * 100) / 100);
}

function formatLeft(seconds: number): string {
  if (seconds < 50) return '<1 min left';
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min left`;
  const hrs = Math.floor(min / 60);
  return `${hrs} h ${String(min % 60).padStart(2, '0')} min left`;
}

const gaugePos = (rate: number) =>
  Math.min(1, Math.max(0, Math.log(rate / RATE_MIN) / Math.log(RATE_MAX / RATE_MIN)));

export const renderReader: RenderReader = (doc, words, mount) => {
  const tokens = deriveTheme(doc.theme);

  /* ───────── Build ───────── */

  // Cumulative character counts → progress and time-left that don't lurch on long/short words.
  const cum = new Float64Array(words.length + 1);
  for (let i = 0; i < words.length; i++) cum[i + 1] = cum[i] + words[i].text.length + 1;
  const totalChars = cum[words.length] || 1;

  const rendered = renderArticle(doc, words, totalChars / CHARS_PER_SEC / 60);
  const { article, marker, wordSpans, wordBlock } = rendered;

  const root = h('div', { class: 'rd-root', 'data-scheme': tokens.scheme, 'data-mode': 'idle', 'data-status': 'idle', 'data-hud': 'top' });
  for (const k in tokens.vars) root.style.setProperty(k, tokens.vars[k]);
  const style = h('style');
  style.textContent = tokens.css;
  const scroller = h('div', { class: 'rd-scroller', tabindex: '-1' }, article);

  const progressFill = h('i');
  const progress = h('div', { class: 'rd-chrome rd-progress', 'data-gesture': 'native', role: 'progressbar', 'aria-label': 'Reading progress', 'aria-valuemin': '0', 'aria-valuemax': '100' }, progressFill);

  const dockBtn = h('button', { class: 'rd-dock-btn', type: 'button', 'aria-label': 'Play', 'data-rd-chrome': '' });
  dockBtn.innerHTML = ICON.play + ICON.pause + ICON.replay;
  const dockLabel = h('span', { class: 'rd-dock-label' });
  const dockRate = h('span', { class: 'rd-dock-rate' });
  const dock = h('div', { class: 'rd-chrome rd-glass rd-dock', 'data-rd-chrome': '', 'data-gesture': 'native' }, dockBtn, dockLabel, dockRate);

  const returnBtn = h('button', { class: 'rd-chrome rd-glass rd-return', type: 'button', 'data-rd-chrome': '', 'data-dir': 'up' });
  returnBtn.innerHTML = ICON.arrow + '<span>Back to the voice</span>';

  const holdFrame = h('div', { class: 'rd-chrome rd-holdframe', 'data-gesture': 'native', 'aria-hidden': 'true' });

  // HUD cards
  const heldIcon = h('div', { class: 'rd-held-icon' });
  heldIcon.innerHTML = ICON.pause.replace('class="i-pause"', '');
  const cardHeld = h('div', { class: 'rd-card rd-glass rd-card-held' }, heldIcon,
    h('div', null, h('div', { class: 'rd-held-title' }, 'Holding'), h('div', { class: 'rd-held-hint' }, 'Drag to move through the article · lift to resume')));

  const scrubPct = h('span');
  const scrubLeft = h('span');
  const scrubSection = h('div', { class: 'rd-scrub-section' });
  const scrubFill = h('i');
  const cardScrub = h('div', { class: 'rd-card rd-glass rd-card-scrub' },
    h('div', { class: 'rd-scrub-kicker' }, scrubPct, scrubLeft), scrubSection, h('div', { class: 'rd-scrub-bar' }, scrubFill));

  const speedNum = h('span');
  const speedSub = h('div', { class: 'rd-speed-sub' });
  const gaugeFill = h('div', { class: 'rd-gauge-fill' });
  const gaugeKnobWrap = h('div', null, h('div', { class: 'rd-gauge-knob' }));
  gaugeKnobWrap.style.cssText = 'position:absolute;left:0;right:0;top:0;height:14px;will-change:transform';
  const gauge = h('div', { class: 'rd-gauge' }, h('div', { class: 'rd-gauge-track' }), gaugeFill);
  for (const r of [0.5, 1, 2, 4]) {
    if (r < RATE_MIN || r > RATE_MAX) continue;
    const tick = h('div', { class: 'rd-gauge-tick' });
    const label = h('div', { class: 'rd-gauge-label' }, r === 0.5 ? '½×' : `${r}×`);
    tick.style.left = label.style.left = `${gaugePos(r) * 100}%`;
    gauge.append(tick, label);
  }
  gauge.appendChild(gaugeKnobWrap);
  const cardSpeed = h('div', { class: 'rd-card rd-glass rd-card-speed' },
    h('div', { class: 'rd-speed-num' }, speedNum, h('small', null, '×')), speedSub, gauge);
  const hud = h('div', { class: 'rd-chrome rd-hud', 'data-gesture': 'native', 'aria-hidden': 'true' }, cardHeld, cardScrub, cardSpeed);

  const live = h('div', { class: 'rd-sr', role: 'status', 'aria-live': 'polite' });

  root.append(style, scroller, h('div', { class: 'rd-chrome rd-topveil', 'data-gesture': 'native' }), progress, holdFrame, hud, returnBtn, dock, live);
  mount.appendChild(root);

  // Match the browser UI to the page while the reader is up.
  let themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const createdMeta = !themeMeta;
  const prevThemeColor = themeMeta?.content;
  if (!themeMeta) { themeMeta = h('meta', { name: 'theme-color' }); document.head.appendChild(themeMeta); }
  themeMeta.content = tokens.background;

  /* ───────── State ───────── */

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const reducedMotion = () => motionQuery.matches;

  let destroyed = false;
  let mode: InteractionMode = 'idle';
  let state: PlayerState = { status: 'idle', wordIndex: 0, wordCount: words.length, rate: 1 };
  let ratePreview: number | null = null;
  let cur: number | null = null;
  let curBlock: HTMLElement | null = null;
  let flow = false;

  // Marker geometry (article-relative), kept so we can tell "same line" from "new line".
  let mTop = -1e9;
  let lastMoveT = 0;
  let interval = 300; // smoothed ms between word advances
  let scrollerTop = 0;

  /** The reader left the page somewhere on purpose (stay()): it does not go back to the voice by itself, even if the voice is in sight. */
  let parked = false;
  const follower = new Follower({
    scroller,
    reducedMotion,
    onDetachChange: (detached) => { if (!detached) { parked = false; root.classList.remove('is-away'); } else scheduleAwayCheck(); },
  });

  /* ───────── Read-so-far tint inside the current block (CSS Custom Highlight API) ───────── */

  const highlights: HighlightRegistry | undefined = (globalThis.CSS as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const readRange = highlights && typeof Highlight !== 'undefined' ? document.createRange() : null;
  const readHighlight = readRange && highlights ? new Highlight(readRange) : null;
  if (readHighlight && highlights) highlights.set('rd-read', readHighlight);

  function updateReadRange(): void {
    if (!readRange) return;
    // Another view (a level shown over this one) may have taken the highlight's name: take it back when in use.
    if (readHighlight && highlights && (highlights as unknown as Map<string, unknown>).get('rd-read') !== readHighlight) highlights.set('rd-read', readHighlight);
    const first = cur != null ? wordSpans[cur][0] : undefined;
    if (!flow || !first || !curBlock) { readRange.collapse(true); return; }
    readRange.setStart(curBlock, 0);
    readRange.setEndBefore(first);
  }

  function updateFlow(): void {
    const next = state.status === 'playing' && (mode === 'idle' || mode === 'speed');
    if (next === flow) return;
    flow = next;
    root.classList.toggle('is-flow', flow);
    updateReadRange();
  }

  /* ───────── Geometry ───────── */

  interface Box { left: number; top: number; right: number; bottom: number }

  /** Viewport box of a word. Multi-span words are unioned; a word broken across lines uses its first fragment. */
  function wordBox(index: number): Box | null {
    const spans = wordSpans[index];
    if (!spans || spans.length === 0) return null;
    const first = spans[0].getClientRects()[0] ?? spans[0].getBoundingClientRect();
    const box: Box = { left: first.left, top: first.top, right: first.right, bottom: first.bottom };
    for (let i = 1; i < spans.length; i++) {
      const r = spans[i].getClientRects()[0];
      if (!r) continue;
      const mid = (r.top + r.bottom) / 2;
      if (mid < box.top || mid > box.bottom) break; // wrapped onto another line
      box.left = Math.min(box.left, r.left);
      box.right = Math.max(box.right, r.right);
      box.top = Math.min(box.top, r.top);
      box.bottom = Math.max(box.bottom, r.bottom);
    }
    return box;
  }

  function placeMarker(box: Box, glide: boolean): void {
    const a = article.getBoundingClientRect();
    const fs = parseFloat(markerFontSize) || 19;
    const padX = Math.max(3, fs * 0.2);
    const padY = Math.max(1, fs * 0.04);
    const x = box.left - a.left - padX;
    const y = box.top - a.top - padY;
    const sameLine = Math.abs(y - mTop) < 3;
    const ms = glide && sameLine && !reducedMotion() ? Math.round(Math.min(130, Math.max(36, interval * 0.5))) : 0;
    marker.style.setProperty('--rd-glide', `${ms}ms`);
    marker.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    marker.style.width = `${(box.right - box.left + padX * 2).toFixed(1)}px`;
    marker.style.height = `${(box.bottom - box.top + padY * 2).toFixed(1)}px`;
    mTop = y;
  }
  let markerFontSize = getComputedStyle(article).fontSize;

  function remeasure(): void {
    if (destroyed) return;
    scrollerTop = scroller.getBoundingClientRect().top;
    markerFontSize = getComputedStyle(article).fontSize;
    railDirty = true;
    if (cur != null) { const box = wordBox(cur); if (box) placeMarker(box, false); }
    if (mode === 'scrubbing') { buildRail(); updateScrub(); }
  }

  /* ───────── The word being dragged to ───────── */

  let held: HTMLElement | null = null;
  let heldChip: HTMLElement | null = null;
  let heldAt: number | null = null;
  function holdWord(index: number | null, x?: number, y?: number): void {
    if (destroyed) return;
    if (index == null) {
      heldAt = null;
      held?.remove(); heldChip?.remove();
      held = heldChip = null;
      root.classList.remove('is-holding');
      return;
    }
    if (!held) {
      held = document.createElement('div');
      held.className = 'rd-marker rd-held is-on';
      article.appendChild(held);
      heldChip = document.createElement('div');
      heldChip.className = 'rd-held-chip';
      heldChip.setAttribute('aria-hidden', 'true');
      root.appendChild(heldChip);
      root.classList.add('is-holding');
    }
    const box = wordBox(index);
    if (box) {
      const a = article.getBoundingClientRect();
      const fs = parseFloat(markerFontSize) || 19;
      const padX = Math.max(3, fs * 0.2), padY = Math.max(1, fs * 0.04);
      held.style.transform = `translate3d(${(box.left - a.left - padX).toFixed(1)}px, ${(box.top - a.top - padY).toFixed(1)}px, 0)`;
      held.style.width = `${(box.right - box.left + padX * 2).toFixed(1)}px`;
      held.style.height = `${(box.bottom - box.top + padY * 2).toFixed(1)}px`;
    }
    if (index !== heldAt && heldChip) {
      heldAt = index;
      const b = words[index].blockId;
      const near = (from: number, to: number) => words.slice(Math.max(0, from), to).filter((w) => w.blockId === b).map((w) => w.text).join(' ');
      heldChip.replaceChildren(
        Object.assign(document.createElement('span'), { textContent: near(index - 2, index) }),
        Object.assign(document.createElement('b'), { textContent: words[index].text }),
        Object.assign(document.createElement('span'), { textContent: near(index + 1, index + 4) }),
      );
    }
    if (heldChip) heldChip.hidden = x == null || y == null;
    if (heldChip && x != null && y != null) {
      const r = root.getBoundingClientRect();
      const half = heldChip.offsetWidth / 2 + 8;
      heldChip.style.left = `${Math.min(r.width - half, Math.max(half, x - r.left))}px`;
      heldChip.style.top = `${Math.max(8, y - r.top - 64)}px`;
    }
  }

  /* ───────── ReaderView: current word ───────── */

  function setCurrentWord(index: number | null): void {
    if (destroyed) return;
    if (index != null && (index < 0 || index >= wordSpans.length || !Number.isFinite(index))) index = null;
    if (index === cur) return;

    // 1) read layout (it is clean: nothing below invalidates layout, only paint)
    const box = index != null ? wordBox(index) : null;

    // 2) write
    const now = performance.now();
    const step = cur != null && index != null ? index - cur : 0;
    const sequential = step === 1;
    if (sequential) { const dt = now - lastMoveT; if (dt < 2000) interval += (dt - interval) * 0.3; }
    lastMoveT = now;

    if (cur != null) for (const s of wordSpans[cur]) s.classList.remove('is-cur');
    cur = index;

    if (index == null || !box) {
      marker.classList.remove('is-on');
      if (curBlock) { curBlock.classList.remove('is-cur'); curBlock = null; }
      updateReadRange();
      return;
    }
    for (const s of wordSpans[index]) s.classList.add('is-cur');
    const block = wordBlock[index];
    if (block !== curBlock) {
      curBlock?.classList.remove('is-cur');
      block.classList.add('is-cur');
      curBlock = block;
    }
    updateReadRange();
    const wasOn = marker.classList.contains('is-on');
    placeMarker(box, sequential && wasOn);
    if (!wasOn) marker.classList.add('is-on');

    // 3) keep it on the reading line
    if (mode === 'idle') {
      if (parked && !sequential) parked = false; // the voice was sent somewhere: follow it again
      if (follower.detached) {
        if (parked) return;
        const visible = box.bottom > scrollerTop + 8 && box.top < scrollerTop + scroller.clientHeight - 8;
        if (follower.busy || !visible) { updateAway(box); return; }
        follower.attach();
      }
      follower.follow((box.top + box.bottom) / 2 - scrollerTop + scroller.scrollTop, false);
    }
  }

  /* ───────── "Away from the voice" chip ───────── */

  let awayTimer = 0;
  function updateAway(box?: Box | null): void {
    if (cur == null || !follower.detached || mode !== 'idle') { root.classList.remove('is-away'); return; }
    const b = box ?? wordBox(cur);
    if (!b) return;
    const above = b.bottom < scrollerTop + 8;
    const below = b.top > scrollerTop + scroller.clientHeight - 8;
    root.classList.toggle('is-away', above || below || parked);
    if (above || below) returnBtn.dataset.dir = above ? 'up' : 'down';
  }
  function scheduleAwayCheck(): void {
    clearTimeout(awayTimer);
    awayTimer = window.setTimeout(() => updateAway(), 260);
  }
  const onScrollAway = () => { if (follower.detached && mode === 'idle') scheduleAwayCheck(); };
  scroller.addEventListener('scroll', onScrollAway, { passive: true });
  returnBtn.addEventListener('click', () => {
    follower.attach();
    if (cur == null) return;
    const box = wordBox(cur);
    if (box) follower.follow((box.top + box.bottom) / 2 - scrollerTop + scroller.scrollTop);
  });

  /* A link to another place in the article (a footnote mark) scrolls there; the voice stays where it is. */
  const onAnchor = (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.('a[href^="#"]');
    if (!a) return;
    const name = a.getAttribute('href')!.slice(1);
    const i = doc.blocks.findIndex((b) => b.anchors?.includes(name));
    if (i < 0) return;
    e.preventDefault();
    const el = rendered.blockEls[i];
    follower.detach();
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTo({ top: Math.max(0, top - scroller.clientHeight * 0.25), behavior: 'smooth' });
    el.classList.remove('is-target');
    void el.offsetWidth;
    el.classList.add('is-target');
  };
  rendered.article.addEventListener('click', onAnchor);

  /* ───────── Hit testing ───────── */

  const spanTop = (i: number) => wordSpans[i][0].getBoundingClientRect();

  /** First word index whose bottom edge is below viewport-y (binary search: words are in visual order). */
  function firstWordBelow(y: number): number {
    let lo = 0, hi = wordSpans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (wordSpans[mid].length && spanTop(mid).bottom > y) hi = mid; else lo = mid + 1;
    }
    return lo;
  }

  function wordAtReadingLine(): number | null {
    if (!wordSpans.length) return null;
    const i = firstWordBelow(scroller.getBoundingClientRect().top + follower.effectiveLine());
    return Math.min(i, wordSpans.length - 1);
  }

  function wordAtPoint(clientX: number, clientY: number): number | null {
    if (!wordSpans.length) return null;
    const hit = document.elementFromPoint(clientX, clientY);
    const direct = hit instanceof Element ? hit.closest<HTMLElement>('.w[data-w]') : null;
    if (direct && article.contains(direct)) return Number(direct.dataset.w);
    // Nearest word around that height.
    const pivot = Math.min(firstWordBelow(clientY), wordSpans.length - 1);
    let best: number | null = null;
    let bestD = 72 * 72; // further than this is "nothing nearby"
    for (let i = Math.max(0, pivot - 28), end = Math.min(wordSpans.length - 1, pivot + 28); i <= end; i++) {
      for (const s of wordSpans[i]) {
        for (const r of s.getClientRects()) {
          const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
          const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
          const d = dx * dx + dy * dy * 4; // prefer the right line over the right column
          if (d < bestD) { bestD = d; best = i; }
        }
      }
    }
    return best;
  }

  /* ───────── Chrome: player state ───────── */

  let shownLabel = '';
  let shownRate = '';
  let shownAria = '';
  let shownPct = -1;

  const secondsLeft = (wordIndex: number, rate: number) =>
    (totalChars - cum[Math.min(words.length, Math.max(0, wordIndex))]) / (CHARS_PER_SEC * Math.max(0.1, rate));

  function setPlayerState(next: PlayerState): void {
    if (destroyed) return;
    const prevStatus = state.status;
    state = next;
    if (next.status !== prevStatus) {
      root.dataset.status = next.status;
      updateFlow();
      const aria = next.status === 'playing' ? 'Pause' : next.status === 'ended' ? 'Play again' : next.status === 'loading' ? 'Loading audio' : 'Play';
      if (aria !== shownAria) dockBtn.setAttribute('aria-label', (shownAria = aria));
      if (next.status === 'error') live.textContent = next.error || 'Playback error';
    }
    const frac = words.length ? cum[Math.min(words.length, Math.max(0, next.wordIndex))] / totalChars : 0;
    const done = next.status === 'ended' ? 1 : frac;
    progressFill.style.transform = `scaleX(${done.toFixed(4)})`;
    const pct = Math.round(done * 100);
    if (pct !== shownPct) progress.setAttribute('aria-valuenow', String((shownPct = pct)));

    let label: string;
    if (next.status === 'error') label = next.error || 'Something went wrong';
    else if (next.status === 'ended') label = 'Finished';
    else if (next.status === 'loading') label = 'Preparing audio…';
    else if (next.status === 'idle' && next.wordIndex === 0) label = `${formatLeft(secondsLeft(0, next.rate)).replace(' left', '')} · tap to listen`;
    else label = formatLeft(secondsLeft(next.wordIndex, next.rate));
    if (label !== shownLabel) dockLabel.textContent = shownLabel = label;
    const rate = `${formatRate(next.rate)}×`;
    if (rate !== shownRate) dockRate.textContent = shownRate = rate;
    if (ratePreview == null && mode === 'speed') paintSpeed(next.rate);
  }

  dockBtn.addEventListener('click', () => {
    mount.dispatchEvent(new CustomEvent(TOGGLE_EVENT, { bubbles: true, composed: true }));
  });

  /* ───────── Interaction feedback ───────── */

  // Where the finger is, so the HUD can stay out from under it.
  let pointerX = -1;
  let pointerY = -1;
  function placeHud(force: boolean): void {
    if (pointerY < 0) return;
    const hgt = root.clientHeight;
    const wid = root.clientWidth;
    const curHud = root.dataset.hud;
    // Hysteresis: only flip when the finger actually gets close to the card.
    if (force) root.dataset.hud = pointerY < hgt * 0.42 ? 'bottom' : 'top';
    else if (curHud === 'top' && pointerY < hgt * 0.3) root.dataset.hud = 'bottom';
    else if (curHud === 'bottom' && pointerY > hgt * 0.7) root.dataset.hud = 'top';
  }
  const onPointer = (e: PointerEvent) => {
    pointerX = e.clientX; pointerY = e.clientY;
    if (mode !== 'idle' || ratePreview != null) placeHud(false);
  };
  root.addEventListener('pointerdown', onPointer, { passive: true, capture: true });
  root.addEventListener('pointermove', onPointer, { passive: true, capture: true });

  let shownSpeed = '';
  function paintSpeed(rate: number): void {
    const text = rate.toFixed(2).replace(/0$/, '');
    if (text === shownSpeed) return;
    shownSpeed = text;
    speedNum.textContent = text;
    const p = gaugePos(rate);
    gaugeFill.style.transform = `scaleX(${p.toFixed(4)})`;
    gaugeKnobWrap.style.transform = `translateX(${(p * 100).toFixed(2)}%)`;
    const left = formatLeft(secondsLeft(state.wordIndex, rate));
    speedSub.textContent = `≈ ${Math.round((WPM_AT_1X * rate) / 5) * 5} words a minute · ${left}`;
  }

  function setRatePreview(rate: number | null): void {
    if (destroyed) return;
    const was = ratePreview;
    ratePreview = rate;
    if (rate == null) { if (mode !== 'speed') root.classList.remove('has-rate'); return; }
    if (was == null && !root.classList.contains('has-rate')) placeHud(true);
    root.classList.add('has-rate');
    paintSpeed(rate);
  }

  // Page measurements a scrub needs (taken lazily)
  let scrubbed = false;
  let railDirty = true;
  let contentH = 1;
  let headingTops: number[] = [];
  function buildRail(): void {
    railDirty = false;
    const st = scroller.scrollTop;
    const top0 = scroller.getBoundingClientRect().top;
    contentH = Math.max(1, scroller.scrollHeight);
    headingTops = rendered.headings.map((hd) => hd.el.getBoundingClientRect().top - top0 + st);
  }

  let scrubRaf = 0;
  let shownScrub = '';
  function updateScrub(): void {
    scrubRaf = 0;
    if (mode !== 'scrubbing' || destroyed) return;
    const st = scroller.scrollTop;
    const max = Math.max(1, contentH - scroller.clientHeight);
    const w = wordAtReadingLine();
    const frac = Math.min(1, Math.max(0, st / max));
    const lineY = st + follower.effectiveLine();
    let section = doc.title;
    for (let i = 0; i < headingTops.length && headingTops[i] <= lineY + 4; i++) section = rendered.headings[i].text;
    const pct = `${Math.round(frac * 100)}%`;
    const left = w != null ? formatLeft(secondsLeft(w, state.rate)) : '';
    const key = `${pct}|${left}|${section}`;
    scrubFill.style.transform = `scaleX(${frac.toFixed(4)})`;
    if (key !== shownScrub) {
      shownScrub = key;
      scrubPct.textContent = pct;
      scrubLeft.textContent = left;
      scrubSection.textContent = section;
    }
  }
  const onScrollScrub = () => { if (mode === 'scrubbing' && !scrubRaf) scrubRaf = requestAnimationFrame(updateScrub); };
  scroller.addEventListener('scroll', onScrollScrub, { passive: true });

  /** Back to idle, but the page stays where the reader left it (the "back to the voice" chip shows if that is elsewhere). */
  function stay(): void {
    if (destroyed) return;
    scrubbed = false;
    setInteractionMode('idle');
    follower.detach();
    parked = true;
    root.classList.add('is-away');
  }

  function setInteractionMode(next: InteractionMode): void {
    if (destroyed || next === mode) return;
    const prev = mode;
    mode = next;
    if (prev === 'idle') placeHud(true);
    root.dataset.mode = next;
    if (next === 'scrubbing') scrubbed = true;
    if (next === 'idle') {
      // After a scrub the gesture layer has already seeked to the reading line (seek → idle → play):
      // re-attach and settle on that word. After a plain hold, leave any "user scrolled away" state alone.
      follower.setEnabled(true, scrubbed);
      if (scrubbed) {
        root.classList.remove('is-away');
        const box = cur != null ? wordBox(cur) : null;
        if (box) follower.follow((box.top + box.bottom) / 2 - scrollerTop + scroller.scrollTop);
      } else updateAway();
      scrubbed = false;
    } else follower.setEnabled(false);
    if (next === 'speed') { root.classList.add('has-rate'); paintSpeed(ratePreview ?? state.rate); }
    else if (ratePreview == null) root.classList.remove('has-rate');
    if (next === 'scrubbing') {
      if (railDirty || prev !== 'scrubbing') buildRail();
      updateScrub();
    }
    updateFlow();
  }

  /* ───────── Layout changes ───────── */

  let resizeRaf = 0;
  const onResize = () => { if (!resizeRaf) resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; remeasure(); }); };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
  ro?.observe(article);
  ro?.observe(scroller);
  window.addEventListener('resize', onResize);
  document.fonts?.addEventListener?.('loadingdone', onResize);
  void document.fonts?.ready.then(onResize);

  setPlayerState(state);
  scrollerTop = scroller.getBoundingClientRect().top;

  const view: ReaderView = {
    scroller,
    article,
    setCurrentWord,
    wordAtPoint,
    wordAtReadingLine,
    setInteractionMode,
    holdWord,
    stay,
    setRatePreview,
    setPlayerState,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      follower.destroy();
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      document.fonts?.removeEventListener?.('loadingdone', onResize);
      cancelAnimationFrame(resizeRaf);
      cancelAnimationFrame(scrubRaf);
      clearTimeout(awayTimer);
      if (highlights && (highlights as unknown as Map<string, unknown>).get('rd-read') === readHighlight) highlights.delete('rd-read');
      if (createdMeta) themeMeta?.remove();
      else if (themeMeta && prevThemeColor !== undefined) themeMeta.content = prevThemeColor;
      root.remove();
    },
  };
  return view;
};

export default renderReader;
