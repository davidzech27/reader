/**
 * Gestures — DOM wiring. Implements AttachGestures (shared/contracts.ts §7).
 *
 * All decisions live in the pure GestureRecognizer; this file only
 *   - turns Touch Events (touch) / Pointer Events (mouse) into GestureEvents,
 *   - executes the actions against view + player,
 *   - blocks the browser's own handling exactly while the recogniser owns the gesture.
 *
 * Why Touch Events for touch: taking over a touch sequence AFTER it started (the hold activates
 * 250ms in) is only possible by preventDefault()ing touchmove before the browser begins its pan.
 * touch-action is latched at touch-down and Pointer Events just get pointercancel, so neither can do it.
 */

import { RATE_MAX, RATE_MIN } from '../../../shared/contracts.ts';
import type { AttachGestures, GestureDeps } from '../../../shared/contracts.ts';
import { GestureRecognizer } from './recognizer.ts';
import type { GestureAction, GestureEvent, Phase, RecognizerConfig } from './recognizer.ts';
import { RateMapper } from './rateMap.ts';
import type { RateOptions } from './rateMap.ts';
import { lab, trace } from '../lab/index.ts';

export interface GestureDebug {
  phase: Phase;
  /** Last actions emitted, newest last. */
  actions: string[];
}

export interface GestureOptions {
  recognizer?: Partial<RecognizerConfig>;
  rate?: Partial<RateOptions>;
  /** Also set overflow:hidden on the scroller while captured (belt and braces next to preventDefault). */
  lockOverflow?: boolean;
  onDebug?: (d: GestureDebug) => void;
}

/**
 * Elements that keep their native tap / long-press / drag. A touch that STARTS on one is never ours.
 * View chrome can opt out with data-gesture="native".
 */
export const INTERACTIVE_SELECTOR = [
  'a[href]', 'area[href]', 'button', 'input', 'textarea', 'select', 'option', 'label', 'summary',
  'video', 'audio', 'iframe', 'embed', 'object',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]', '[role="link"]', '[role="slider"]', '[role="checkbox"]', '[role="switch"]', '[role="tab"]',
  '[data-gesture="native"]',
].join(',');

const STYLE_ID = 'reader-gestures-style';
const CSS = `
/* Long-press side effects are only suppressed on the article text itself. */
[data-rg-article]{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}
[data-rg-article] img{-webkit-user-drag:none}
/* ...and given back where native behaviour is promised. */
[data-rg-article] :is(a[href],video,audio,iframe,[data-gesture="native"]){-webkit-touch-callout:default}
[data-rg-article] :is(input,textarea,[contenteditable]:not([contenteditable="false"]),[data-gesture="native"]){-webkit-user-select:text;user-select:text}
/* No double-tap zoom and no 300ms click delay; panning and pinch stay native. */
[data-rg-scroller],[data-rg-article]{touch-action:manipulation}
[data-rg-captured]{touch-action:none!important}
[data-rg-captured][data-rg-lock]{overflow:hidden!important}
`;

const MOUSE_ID = -1;

export const attachGestures: AttachGestures = (deps) => attachGesturesWith(deps);

export function attachGesturesWith(deps: GestureDeps, options: GestureOptions = {}): () => void {
  const { view, player } = deps;
  const scroller = view.scroller;
  const doc = scroller.ownerDocument;
  const win = doc.defaultView!;
  const isRoot = scroller === doc.scrollingElement || scroller === doc.documentElement || scroller === doc.body;
  /** Root scroller: listen on the document so page margins and view chrome count too. */
  const target: Document | HTMLElement = isRoot ? doc : scroller;
  const scrollEventTarget: Window | HTMLElement = isRoot ? win : scroller;

  const lockOverflow = options.lockOverflow ?? true;

  const machine = new GestureRecognizer(options.recognizer);
  // The Lab's switches apply live (an explicit option, as tests pass, wins).
  const applyLab = () => {
    const s = lab.get();
    machine.configure({ holdMs: options.recognizer?.holdMs ?? s.holdMs, hold: options.recognizer?.hold ?? (s.select === 'all' ? 'native' : 'speed') });
  };
  applyLab();
  const offLab = lab.subscribe(applyLab);
  const rateOpts: Partial<RateOptions> = { min: RATE_MIN, max: RATE_MAX, ...options.rate };

  /* ── one-time DOM setup ── */
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.appendChild(style);
  }
  view.article.setAttribute('data-rg-article', '');
  scroller.setAttribute('data-rg-scroller', '');
  if (isRoot) doc.documentElement.setAttribute('data-rg-scroller', '');

  const now = () => win.performance.now();
  /** Event time on the performance.now() clock (guards against engines whose timeStamp is epoch-based). */
  const ts = (e: Event) => {
    const n = now();
    return Math.abs(e.timeStamp - n) < 1000 ? e.timeStamp : n;
  };
  const playing = () => {
    const s = player.getState().status;
    return s === 'playing' || s === 'loading';
  };

  /* ── rate ── */
  let rateMapper: RateMapper | null = null;
  let lastRate = 0;

  function haptic(ms: number): void {
    try { win.navigator.vibrate?.(ms); } catch { /* not supported / not allowed */ }
  }

  /* ── carrying the lit word to another word ── */
  let seek: { x: number; y: number; word: number | null; resume: boolean; raf: number; last: number } | null = null;

  /** Did this touch land on the lit word (or within reach of it)? */
  function onLitWord(x: number, y: number): boolean {
    const s = lab.get();
    if (!s.wordDrag) return false;
    const d = litDistance(x, y);
    trace(d == null ? `down ${Math.round(x)},${Math.round(y)} · no lit word on this page` : `down ${Math.round(x)},${Math.round(y)} · ${Math.round(d)}px from the lit word (reach ${s.wordGrab}) → ${d <= s.wordGrab ? 'ON it' : 'off it'}`);
    return d != null && d <= s.wordGrab;
  }
  /** How far a point is from the lit word, or from the few words it has just left (0 = on one). null: nothing is lit. */
  function litDistance(x: number, y: number): number | null {
    const lit = view.article.querySelector<HTMLElement>('.w.is-cur');
    if (!lit) return null;
    let best = Infinity;
    // The highlight moves on about three times a second: a finger aimed at it lands a word or two behind.
    // The few words it has just left count as well.
    const at = Number(lit.dataset.w);
    for (let i = Math.max(0, at - 4); i <= at + 1; i++) {
      for (const el of Array.from(view.article.querySelectorAll(`.w[data-w="${i}"]`))) {
        for (const r of Array.from(el.getClientRects())) {
          best = Math.min(best, Math.max(r.left - x, x - r.right, r.top - y, y - r.bottom, 0));
        }
      }
    }
    return best;
  }

  function seekAim(): void {
    if (!seek) return;
    const w = view.wordAtPoint(seek.x, seek.y);
    if (w != null) seek.word = w;
    // The chip is for a finger, which covers the word it is on. A mouse pointer does not.
    if (seek.word != null) { if (mouseDown) view.holdWord?.(seek.word); else view.holdWord?.(seek.word, seek.x, seek.y); }
  }

  /** Near the top or bottom edge the page scrolls under the finger, faster the nearer the edge. */
  function seekTick(t: number): void {
    if (!seek) return;
    const dt = Math.min(64, t - seek.last) / 1000;
    seek.last = t;
    const { edgeZone, edgeSpeed } = lab.get();
    const r = scroller.getBoundingClientRect();
    const top = Math.max(0, r.top), bottom = Math.min(win.innerHeight, r.bottom);
    const up = top + edgeZone - seek.y, down = seek.y - (bottom - edgeZone);
    const push = up > 0 ? -Math.min(1, up / edgeZone) : down > 0 ? Math.min(1, down / edgeZone) : 0;
    if (push) {
      const before = scroller.scrollTop;
      scroller.scrollTop = before + push * Math.abs(push) * edgeSpeed * dt; // eased: gentle at the band's inner edge
      if (scroller.scrollTop !== before) seekAim();
    }
    seek.raf = win.requestAnimationFrame(seekTick);
  }

  /* ── action executor ── */
  let speedResume = false; // the voice was stopped for the speed gesture and goes on after it
  let speedQuiet = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const recent: string[] = [];

  function run(actions: GestureAction[]): void {
    for (const a of actions) {
      switch (a.type) {
        case 'timer':
          if (timer !== null) clearTimeout(timer);
          timer = setTimeout(() => { timer = null; feed({ type: 'timer', t: now(), playing: playing() }); },
            Math.max(0, a.at - now()));
          break;
        case 'clearTimer':
          if (timer !== null) clearTimeout(timer);
          timer = null;
          break;
        case 'play': if (!speedQuiet) player.play(); break;
        case 'pause': if (!speedQuiet) player.pause(); break;
        case 'seekStart':
          trace('hold on the lit word → picked up');
          seek = { x: a.x, y: a.y, word: null, resume: false, raf: 0, last: now() };
          if (lab.get().dragVoice === 'pauses' && playing()) { seek.resume = true; player.pause(); }
          view.setInteractionMode('seeking');
          seekAim();
          seek.raf = win.requestAnimationFrame(seekTick);
          break;
        case 'seekMove':
          if (seek) { seek.x = a.x; seek.y = a.y; seekAim(); }
          break;
        case 'seekEnd': {
          const s = seek;
          seek = null;
          if (!s) break;
          win.cancelAnimationFrame(s.raf);
          view.holdWord?.(null);
          view.setInteractionMode('idle');
          trace(a.commit ? (s.word == null ? 'dropped · no word under the finger' : `dropped · read from word ${s.word}`) : 'drag cancelled (the browser took the touch)');
          if (a.commit && s.word != null) player.seekToWord(s.word);
          if (s.resume) player.play();
          break;
        }
        case 'mode': view.setInteractionMode(a.mode); break;
        case 'capture':
          scroller.setAttribute('data-rg-captured', '');
          // Touch only: with a mouse there are classic scrollbars, and hiding one would shift the layout.
          if (lockOverflow && !mouseDown) scroller.setAttribute('data-rg-lock', '');
          break;
        case 'release':
          scroller.removeAttribute('data-rg-captured');
          scroller.removeAttribute('data-rg-lock');
          break;
        case 'haptic': haptic(a.kind === 'hold' ? 12 : 18); break;
        case 'swipe': deps.onSwipe?.(a.dir); break;
        case 'rateStart':
          trace('hold → speed');
          speedQuiet = lab.get().speedPause;
          speedResume = speedQuiet && playing();
          if (speedResume) player.pause();
          lastRate = player.getState().rate;
          rateMapper = new RateMapper(lastRate, a.y, rateOpts);
          view.setRatePreview(lastRate);
          break;
        case 'rateMove': {
          if (!rateMapper) break;
          const rate = rateMapper.update(a.y);
          if (rate !== lastRate) {
            lastRate = rate;
            haptic(8);
            player.setRate(rate); // playbackRate on the running audio: it keeps playing through the change
            view.setRatePreview(rate);
          }
          break;
        }
        case 'rateEnd':
          if (speedResume) player.play();
          speedResume = false;
          // speedQuiet stays set until the gesture's last action has run (see the end of run()).
          rateMapper = null;
          view.setRatePreview(null); // the rate itself stays as last set
          break;
      }
      if (options.onDebug && a.type !== 'rateMove') {
        recent.push(a.type === 'mode' ? `mode:${a.mode}` : a.type);
        if (recent.length > 8) recent.shift();
      }
    }
    if (machine.phase !== 'speed') speedQuiet = false;
    options.onDebug?.({ phase: machine.phase, actions: recent });
  }

  /* ── double tap on a word: read from it ── */
  // A finger's two taps are slower and further apart than a mouse's two clicks.
  const PAIR_MS = 450, PAIR_PX = 44;
  let lastTap: { t: number; x: number; y: number } | null = null;
  /** Called for a finger lifting; true if it was the second tap of a pair and has been dealt with. */
  function secondTap(x: number, y: number, t: number): boolean {
    if (!lab.get().doubleTap) { lastTap = null; return false; }
    if (machine.phase !== 'pending') { trace(`up · not a tap (${machine.phase})`); lastTap = null; return false; }
    const prev = lastTap;
    lastTap = { t, x, y };
    if (prev) trace(`tap · ${Math.round(t - prev.t)}ms and ${Math.round(Math.hypot(x - prev.x, y - prev.y))}px after the last (a pair is within ${PAIR_MS}ms, ${PAIR_PX}px)`);
    else trace('tap · first');
    if (!prev || t - prev.t > PAIR_MS || Math.hypot(x - prev.x, y - prev.y) > PAIR_PX) return false;
    lastTap = null;
    const w = view.wordAtPoint(x, y);
    trace(w == null ? 'pair · no word under it' : `pair · read from word ${w}`);
    if (w == null) return false;
    feed({ type: 'cancel', t, playing: playing() }); // not another play/pause
    player.seekToWord(w);
    player.play();
    return true;
  }

  function feed(ev: GestureEvent): boolean {
    const r = machine.feed(ev);
    run(r.actions);
    return r.preventDefault;
  }

  /* ── fling detection ──
   * A touch that lands while momentum scrolling is running only stops the fling (platform behaviour);
   * it is neither a tap nor a hold-start. Momentum = scroll events that keep arriving after a finger
   * that was natively scrolling has lifted. (Plain "is it scrolling?" would misfire on the view's own
   * auto-scroll during playback.) */
  let nativeScrolled = false;
  let liftT = -1;
  let scrollsSinceLift = 0;
  let lastScrollT = -1;

  function onScroll(): void {
    lastScrollT = now();
    if (liftT >= 0) scrollsSinceLift++;
  }

  function flingCatch(): boolean {
    const t = now();
    const hit = liftT >= 0 && t - liftT < 4000 && scrollsSinceLift >= 2 && t - lastScrollT < 80;
    liftT = -1;
    scrollsSinceLift = 0;
    return hit;
  }

  /* ── touch ── */
  const interactive = (t: EventTarget | null): boolean =>
    t instanceof win.Element && t.closest(INTERACTIVE_SELECTOR) !== null;

  /** Sideways swipes are left alone at the screen edges (the browser's back gesture) and inside anything that scrolls sideways. */
  const EDGE = 24;
  function noSwipe(t: EventTarget | null, x: number): boolean {
    if (!deps.onSwipe || x < EDGE || x > win.innerWidth - EDGE) return true;
    for (let el = t instanceof win.Element ? t : null; el && el !== scroller && el !== doc.body; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(win.getComputedStyle(el).overflowX)) return true;
    }
    return false;
  }

  let suppressClickUntil = 0;

  function onTouchStart(e: TouchEvent): void {
    // A touchend can get lost (system gesture, alert). Reconcile before trusting our id set.
    const live = new Set<number>();
    for (const t of Array.from(e.touches)) live.add(t.identifier);
    for (const id of machine.activeIds) {
      if (id !== MOUSE_ID && !live.has(id)) feed({ type: 'cancel', id, t: ts(e), playing: playing() });
    }
    const first = machine.phase === 'idle';
    const caught = first ? flingCatch() : false;
    if (first) nativeScrolled = false;
    for (const t of Array.from(e.changedTouches)) {
      feed({
        type: 'down', id: t.identifier, x: t.clientX, y: t.clientY, t: ts(e), playing: playing(),
        interactive: interactive(t.target), flingCatch: caught, noSwipe: noSwipe(t.target, t.clientX),
        onWord: first && onLitWord(t.clientX, t.clientY),
      });
    }
  }

  function onTouchMove(e: TouchEvent): void {
    let pd = false;
    for (const t of Array.from(e.changedTouches)) {
      const before = machine.phase;
      const isPrimary = t.identifier === machine.primaryId;
      if (feed({
        type: 'move', id: t.identifier, x: t.clientX, y: t.clientY, t: ts(e), playing: playing(),
        cancelable: e.cancelable,
      })) pd = true;
      if (isPrimary && before === 'pending' && machine.phase === 'native') nativeScrolled = true;
    }
    if (pd && e.cancelable) e.preventDefault();
  }

  function onTouchEnd(e: TouchEvent): void {
    let pd = false;
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === machine.primaryId && secondTap(t.clientX, t.clientY, ts(e))) { pd = true; continue; }
      if (feed({ type: 'up', id: t.identifier, x: t.clientX, y: t.clientY, t: ts(e), playing: playing() })) pd = true;
    }
    if (pd) {
      if (e.cancelable) e.preventDefault();
      suppressClickUntil = now() + 350;
    }
    if (e.touches.length === 0 && nativeScrolled) {
      nativeScrolled = false;
      liftT = now();
      scrollsSinceLift = 0;
    }
  }

  function onTouchCancel(e: TouchEvent): void {
    for (const t of Array.from(e.changedTouches)) {
      feed({ type: 'cancel', id: t.identifier, t: ts(e), playing: playing() });
    }
  }

  /* ── mouse (desktop testing): same machine, Pointer Events ── */
  let mouseDown = false;

  function onPointerDown(e: PointerEvent): void {
    if (e.pointerType !== 'mouse' || e.button !== 0 || mouseDown) return;
    // The mouse selects text (Lab): presses on the article are the browser's, and a plain click still plays / pauses.
    const onWord = onLitWord(e.clientX, e.clientY);
    if (lab.get().select !== 'off' && !onWord && e.target instanceof win.Element && view.article.contains(e.target)) { mouseSelect = !interactive(e.target); return; }
    mouseDown = true;
    win.addEventListener('pointermove', onPointerMove);
    win.addEventListener('pointerup', onPointerUp);
    win.addEventListener('pointercancel', onPointerCancel);
    feed({
      type: 'down', id: MOUSE_ID, x: e.clientX, y: e.clientY, t: ts(e), playing: playing(),
      interactive: interactive(e.target), noSwipe: noSwipe(e.target, e.clientX),
      onWord, mouse: true,
    });
  }

  function onPointerMove(e: PointerEvent): void {
    if (e.pointerType !== 'mouse') return;
    if (feed({ type: 'move', id: MOUSE_ID, x: e.clientX, y: e.clientY, t: ts(e), playing: playing() })) e.preventDefault();
  }

  function endMouse(): void {
    mouseDown = false;
    win.removeEventListener('pointermove', onPointerMove);
    win.removeEventListener('pointerup', onPointerUp);
    win.removeEventListener('pointercancel', onPointerCancel);
  }

  function onPointerUp(e: PointerEvent): void {
    if (e.pointerType !== 'mouse') return;
    endMouse();
    if (secondTap(e.clientX, e.clientY, ts(e))) { suppressClickUntil = now() + 50; return; }
    if (feed({ type: 'up', id: MOUSE_ID, x: e.clientX, y: e.clientY, t: ts(e), playing: playing() })) {
      suppressClickUntil = now() + 50;
    }
  }

  function onPointerCancel(e: PointerEvent): void {
    if (e.pointerType !== 'mouse') return;
    endMouse();
    feed({ type: 'cancel', id: MOUSE_ID, t: ts(e), playing: playing() });
  }

  /* ── side-effect suppression, only while a gesture of ours is in flight ── */
  const ours = () => machine.phase === 'pending' || machine.captured;

  function onContextMenu(e: Event): void {
    // Android long-press menu / image sheet. Right-click (no gesture in flight) stays native.
    if (ours()) e.preventDefault();
  }
  function onSelectStart(e: Event): void {
    if (ours()) e.preventDefault();
  }
  function onDragStart(e: Event): void {
    if (ours()) e.preventDefault();
  }
  let mouseSelect = false;
  function onClick(e: Event): void {
    if (mouseSelect) {
      mouseSelect = false;
      if (win.getSelection()?.isCollapsed !== false) { if (playing()) player.pause(); else player.play(); }
      return;
    }
    // The click synthesised after a hold / speed gesture must not reach anything.
    if (now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  /** The mouse selects text (Lab), so its presses never reach the recogniser: a double click is caught here instead. */
  function onDblClick(e: MouseEvent): void {
    if (lab.get().select === 'off' || !lab.get().doubleTap || !(e.target instanceof win.Element) || !view.article.contains(e.target) || interactive(e.target)) return;
    const w = view.wordAtPoint(e.clientX, e.clientY);
    trace(w == null ? 'double click · no word under it' : `double click · read from word ${w}`);
    if (w == null) return;
    win.getSelection()?.removeAllRanges(); // the word the browser has just selected
    player.seekToWord(w);
    player.play();
  }

  function abortAll(): void {
    if (machine.phase === 'idle') return;
    if (mouseDown) endMouse();
    feed({ type: 'cancel', t: now(), playing: playing() });
  }

  function onVisibility(): void {
    if (doc.visibilityState === 'hidden') abortAll();
  }

  const el = target as HTMLElement; // Document and HTMLElement share the listener API we use
  el.addEventListener('touchstart', onTouchStart, { passive: true });
  // Non-passive is the whole point: this is where native scrolling is blocked once we own the gesture.
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', onTouchEnd, { passive: false });
  el.addEventListener('touchcancel', onTouchCancel, { passive: true });
  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('dblclick', onDblClick as EventListener);
  el.addEventListener('contextmenu', onContextMenu);
  el.addEventListener('selectstart', onSelectStart);
  el.addEventListener('dragstart', onDragStart);
  win.addEventListener('click', onClick, true);
  scrollEventTarget.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('blur', abortAll);
  win.addEventListener('pagehide', abortAll);
  doc.addEventListener('visibilitychange', onVisibility);

  return function detach(): void {
    abortAll();
    offLab();
    if (timer !== null) clearTimeout(timer);
    el.removeEventListener('touchstart', onTouchStart);
    el.removeEventListener('touchmove', onTouchMove);
    el.removeEventListener('touchend', onTouchEnd);
    el.removeEventListener('touchcancel', onTouchCancel);
    el.removeEventListener('pointerdown', onPointerDown);
    el.removeEventListener('dblclick', onDblClick as EventListener);
    el.removeEventListener('contextmenu', onContextMenu);
    el.removeEventListener('selectstart', onSelectStart);
    el.removeEventListener('dragstart', onDragStart);
    win.removeEventListener('click', onClick, true);
    scrollEventTarget.removeEventListener('scroll', onScroll);
    win.removeEventListener('blur', abortAll);
    win.removeEventListener('pagehide', abortAll);
    doc.removeEventListener('visibilitychange', onVisibility);
    endMouse();
    view.article.removeAttribute('data-rg-article');
    scroller.removeAttribute('data-rg-scroller');
    scroller.removeAttribute('data-rg-captured');
    scroller.removeAttribute('data-rg-lock');
    if (isRoot) doc.documentElement.removeAttribute('data-rg-scroller');
  };
}
