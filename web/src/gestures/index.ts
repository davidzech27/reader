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
import { ScrubMapper } from './scrubMap.ts';
import type { ScrubGeometry, ScrubOptions } from './scrubMap.ts';
import { RateMapper } from './rateMap.ts';
import type { RateOptions } from './rateMap.ts';

export interface GestureDebug {
  phase: Phase;
  /** Last actions emitted, newest last. */
  actions: string[];
  scrubTarget: number | null;
  geometry: ScrubGeometry | null;
}

export interface GestureOptions {
  recognizer?: Partial<RecognizerConfig>;
  scrub?: Partial<ScrubOptions>;
  rate?: Partial<RateOptions>;
  /** Extra px inside the visual viewport + safe area where the scrub map already reads top / bottom. */
  edgeMargin?: number;
  /** Low-pass time constant (ms) for scrub scrolling. 0 = none. */
  smoothingMs?: number;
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

  const edgeMargin = options.edgeMargin ?? 28;
  const smoothingMs = options.smoothingMs ?? 45;
  const lockOverflow = options.lockOverflow ?? true;

  const machine = new GestureRecognizer(options.recognizer);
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

  // Probe for safe-area insets (notch / home indicator): env() cannot be read from JS directly.
  const probe = doc.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;'
    + 'padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
  doc.body.appendChild(probe);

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

  /* ── scrub ── */
  let mapper: ScrubMapper | null = null;
  let scrubPos = 0;
  let raf = 0;
  let rafT = 0;

  function geometry(): ScrubGeometry {
    const vv = win.visualViewport;
    // clientY is relative to the layout viewport; the visible part of it is the visual viewport.
    let top = vv ? vv.offsetTop : 0;
    let bottom = vv ? vv.offsetTop + vv.height : win.innerHeight;
    if (!isRoot) {
      const r = scroller.getBoundingClientRect();
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
    const cs = win.getComputedStyle(probe);
    const span = Math.max(1, bottom - top);
    // Margins: the centre of a fingertip cannot reach the physical edge, and the outermost strip belongs
    // to the OS (status bar, home indicator). Never let the margins eat more than 40% of the span.
    const mTop = Math.min(span * 0.2, (parseFloat(cs.paddingTop) || 0) + edgeMargin);
    const mBottom = Math.min(span * 0.2, (parseFloat(cs.paddingBottom) || 0) + edgeMargin);
    return {
      top: top + mTop,
      bottom: bottom - mBottom,
      maxScroll: Math.max(0, scroller.scrollHeight - scroller.clientHeight),
    };
  }

  function setScroll(v: number): void {
    scrubPos = v;
    // 'instant' beats any scroll-behavior:smooth the view may set.
    scroller.scrollTo({ top: v, behavior: 'instant' as ScrollBehavior });
  }

  function frame(t: number): void {
    raf = 0;
    if (!mapper) return;
    const dt = Math.max(1, t - rafT);
    rafT = t;
    const diff = mapper.target - scrubPos;
    // Exponential approach with a 2px/frame floor so the tail lands quickly.
    const step = diff * (1 - Math.exp(-dt / smoothingMs));
    if (smoothingMs <= 0 || Math.abs(diff) <= 2) setScroll(mapper.target);
    else setScroll(scrubPos + (Math.abs(step) < 2 ? Math.sign(diff) * 2 : step));
    if (scrubPos !== mapper.target) raf = win.requestAnimationFrame(frame);
  }

  function kick(): void {
    if (!raf && mapper) {
      rafT = now();
      raf = win.requestAnimationFrame(frame);
    }
  }

  /* ── rate ── */
  let rateMapper: RateMapper | null = null;
  let lastRate = 0;
  let lastDetent: number | null = null;

  function haptic(ms: number): void {
    try { win.navigator.vibrate?.(ms); } catch { /* not supported / not allowed */ }
  }

  /* ── action executor ── */
  let timer: ReturnType<typeof setTimeout> | null = null;
  const recent: string[] = [];
  let debugGeo: ScrubGeometry | null = null;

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
        case 'play': player.play(); break;
        case 'pause': player.pause(); break;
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
        case 'scrubStart':
          debugGeo = geometry();
          scrubPos = scroller.scrollTop;
          mapper = new ScrubMapper(debugGeo, a.y, scrubPos, a.t, options.scrub);
          break;
        case 'scrubMove':
          if (mapper) { mapper.update(a.y, a.t); kick(); }
          break;
        case 'scrubEnd': {
          if (raf) { win.cancelAnimationFrame(raf); raf = 0; }
          if (mapper) setScroll(mapper.target); // land exactly on the calibrated target before seeking
          mapper = null;
          if (a.seek) {
            const w = view.wordAtReadingLine();
            if (w !== null) player.seekToWord(w);
          }
          break;
        }
        case 'rateStart':
          lastRate = player.getState().rate;
          rateMapper = new RateMapper(lastRate, a.y, rateOpts);
          lastDetent = lastRate;
          view.setRatePreview(lastRate);
          break;
        case 'rateMove': {
          if (!rateMapper) break;
          const s = rateMapper.update(a.y);
          if (s.detent !== null && s.detent !== lastDetent) haptic(8);
          lastDetent = s.detent;
          if (s.rate !== lastRate) {
            lastRate = s.rate;
            player.setRate(s.rate);
            view.setRatePreview(s.rate);
          }
          break;
        }
        case 'rateEnd':
          rateMapper = null;
          view.setRatePreview(null); // the rate itself stays as last set
          break;
      }
      if (options.onDebug && a.type !== 'scrubMove' && a.type !== 'rateMove') {
        recent.push(a.type === 'mode' ? `mode:${a.mode}` : a.type);
        if (recent.length > 8) recent.shift();
      }
    }
    options.onDebug?.({ phase: machine.phase, actions: recent, scrubTarget: mapper ? mapper.target : null, geometry: debugGeo });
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
        interactive: interactive(t.target), flingCatch: caught,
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
    mouseDown = true;
    win.addEventListener('pointermove', onPointerMove);
    win.addEventListener('pointerup', onPointerUp);
    win.addEventListener('pointercancel', onPointerCancel);
    feed({
      type: 'down', id: MOUSE_ID, x: e.clientX, y: e.clientY, t: ts(e), playing: playing(),
      interactive: interactive(e.target),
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
  function onClick(e: Event): void {
    // The click synthesised after a hold / scrub / speed gesture must not reach anything.
    if (now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function abortAll(): void {
    if (machine.phase === 'idle') return;
    if (mouseDown) endMouse();
    feed({ type: 'cancel', t: now(), playing: playing() });
  }

  function onVisibility(): void {
    if (doc.visibilityState === 'hidden') abortAll();
  }

  function onViewportChange(): void {
    // Rotation, URL bar, keyboard: recalibrate the edges around the current finger + scroll position.
    if (mapper) {
      debugGeo = geometry();
      mapper.setGeometry(debugGeo);
      scrubPos = scroller.scrollTop;
      kick();
    }
  }

  const el = target as HTMLElement; // Document and HTMLElement share the listener API we use
  el.addEventListener('touchstart', onTouchStart, { passive: true });
  // Non-passive is the whole point: this is where native scrolling is blocked once we own the gesture.
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', onTouchEnd, { passive: false });
  el.addEventListener('touchcancel', onTouchCancel, { passive: true });
  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('contextmenu', onContextMenu);
  el.addEventListener('selectstart', onSelectStart);
  el.addEventListener('dragstart', onDragStart);
  win.addEventListener('click', onClick, true);
  scrollEventTarget.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('blur', abortAll);
  win.addEventListener('pagehide', abortAll);
  doc.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('resize', onViewportChange);
  win.addEventListener('orientationchange', onViewportChange);
  win.visualViewport?.addEventListener('resize', onViewportChange);
  win.visualViewport?.addEventListener('scroll', onViewportChange);

  return function detach(): void {
    abortAll();
    if (timer !== null) clearTimeout(timer);
    if (raf) win.cancelAnimationFrame(raf);
    el.removeEventListener('touchstart', onTouchStart);
    el.removeEventListener('touchmove', onTouchMove);
    el.removeEventListener('touchend', onTouchEnd);
    el.removeEventListener('touchcancel', onTouchCancel);
    el.removeEventListener('pointerdown', onPointerDown);
    el.removeEventListener('contextmenu', onContextMenu);
    el.removeEventListener('selectstart', onSelectStart);
    el.removeEventListener('dragstart', onDragStart);
    win.removeEventListener('click', onClick, true);
    scrollEventTarget.removeEventListener('scroll', onScroll);
    win.removeEventListener('blur', abortAll);
    win.removeEventListener('pagehide', abortAll);
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('resize', onViewportChange);
    win.removeEventListener('orientationchange', onViewportChange);
    win.visualViewport?.removeEventListener('resize', onViewportChange);
    win.visualViewport?.removeEventListener('scroll', onViewportChange);
    endMouse();
    view.article.removeAttribute('data-rg-article');
    scroller.removeAttribute('data-rg-scroller');
    scroller.removeAttribute('data-rg-captured');
    scroller.removeAttribute('data-rg-lock');
    if (isRoot) doc.documentElement.removeAttribute('data-rg-scroller');
    probe.remove();
  };
}
