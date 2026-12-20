/**
 * Gesture recogniser — a pure state machine. Events + timestamps in, actions out.
 * No DOM, no timers, no globals: the wiring (attach.ts) translates DOM events into GestureEvents,
 * executes the returned actions, and owns the one timeout the machine asks for.
 *
 * Phases:
 *   idle       no finger down
 *   pending    one finger down, not yet classified (tap? hold? native scroll?)
 *   native     the browser (or an interactive element) owns this touch sequence; we wait for all-up
 *   swipe      finger moving sideways: a level change on release; we own the touch sequence
 *   speed      finger held still, then dragged: adjusting rate. Playback is never interrupted; we own the touch sequence
 *   seek       finger held still ON THE LIT WORD, then dragged: carrying it to another word; we own the touch sequence
 */

import type { InteractionMode } from '../../../shared/contracts.ts';

export type Phase = 'idle' | 'pending' | 'native' | 'swipe' | 'speed' | 'seek';

export interface RecognizerConfig {
  /** Stillness needed before a touch becomes the speed gesture. */
  holdMs: number;
  /** Max drift (px) during holdMs. Must be <= the platform scroll slop (Android 8dp, iOS 10pt). */
  holdSlop: number;
  /** Drift (px) from the hold point that counts as a deliberate drag (paused playback starts, to make the change audible). */
  dragSlop: number;
  /** Sideways travel (px) a swipe needs by the time the finger lifts. */
  swipeMin: number;
  /** A swipe is at least this many times wider than tall, when it starts and when it ends. */
  swipeRatio: number;
  /** What a hold away from the lit word becomes: the speed gesture, or nothing of ours (the browser may select text). */
  hold: 'speed' | 'native';
}

export const DEFAULT_CONFIG: RecognizerConfig = {
  holdMs: 250,
  holdSlop: 8,
  dragSlop: 10,
  swipeMin: 56,
  swipeRatio: 1.5,
  hold: 'speed',
};

interface Base {
  /** ms, monotonic (event.timeStamp / performance.now()). */
  t: number;
  /** Is playback currently wanted (status playing or loading)? Snapshot at event time. */
  playing: boolean;
}

export type GestureEvent =
  | (Base & {
      type: 'down'; id: number; x: number; y: number;
      /** Touch started on a link / control / embed: fully native, we never look at it again. */
      interactive?: boolean;
      /** Touch landed while a momentum scroll was still running (it stops the fling; not a tap, not a hold). */
      flingCatch?: boolean;
      /** This touch may not become a sideways swipe (screen edge, inside something that scrolls sideways, nothing to swipe to). */
      noSwipe?: boolean;
      /** Touch started on (or just beside) the lit word: a hold here picks the word up instead of changing speed. */
      onWord?: boolean;
      /** A mouse: it has no scrolling to mistake a drag for, so on the lit word a drag picks it up at once, without the hold. */
      mouse?: boolean;
    })
  | (Base & {
      type: 'move'; id: number; x: number; y: number;
      /** false once the browser has started its own scroll (touchmove.cancelable). Default true. */
      cancelable?: boolean;
    })
  | (Base & { type: 'up'; id: number; x: number; y: number })
  /** Touch/pointer cancelled. Without id: abort everything (blur, page hidden, detach). */
  | (Base & { type: 'cancel'; id?: number })
  /** The timeout requested by a 'timer' action fired. */
  | (Base & { type: 'timer' });

export type GestureAction =
  /** Arrange for a 'timer' event at time `at`. Replaces any previous timer. */
  | { type: 'timer'; at: number }
  | { type: 'clearTimer' }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'mode'; mode: InteractionMode }
  /** We now own the touch sequence: block native scrolling until 'release'. */
  | { type: 'capture' }
  | { type: 'release' }
  | { type: 'haptic'; kind: 'hold' | 'speed' }
  /** A sideways swipe ended. dir 1: the finger went left (next level); -1: right (previous level). */
  | { type: 'swipe'; dir: 1 | -1 }
  | { type: 'rateStart'; x: number; y: number; t: number }
  | { type: 'rateMove'; x: number; y: number; t: number }
  | { type: 'rateEnd' }
  | { type: 'seekStart'; x: number; y: number }
  | { type: 'seekMove'; x: number; y: number }
  | { type: 'seekEnd'; commit: boolean };

export interface FeedResult {
  actions: GestureAction[];
  /** The wiring should preventDefault() the DOM event (blocks native scroll / zoom / synthetic click). */
  preventDefault: boolean;
}

export class GestureRecognizer {
  private cfg: RecognizerConfig;
  private _phase: Phase = 'idle';
  private ids = new Set<number>();
  private primary: number | null = null;
  private x0 = 0;
  private y0 = 0;
  private lastX = 0;
  private lastY = 0;
  private deadline: number | null = null;
  /** Was playing before the gesture: what release goes back to. */
  private dragged = false;
  private canSwipe = false;
  private onWord = false;
  private mouse = false;
  private resume = false;
  /** Finger position when the gesture activated. */
  private holdY = 0;
  private holdX = 0;

  constructor(config: Partial<RecognizerConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
  }

  get phase(): Phase { return this._phase; }
  get activeIds(): number[] { return [...this.ids]; }
  get primaryId(): number | null { return this.primary; }
  /** True while we own the touch sequence. */
  get captured(): boolean { return this._phase === 'speed' || this._phase === 'swipe' || this._phase === 'seek'; }
  /** Change thresholds while attached (takes effect from the next touch). */
  configure(patch: Partial<RecognizerConfig>): void { this.cfg = { ...this.cfg, ...patch }; }

  feed(ev: GestureEvent): FeedResult {
    const out: GestureAction[] = [];
    let pd = false;

    // A timer that is late (busy main thread) must not lose to the event that arrives after its deadline.
    if (this._phase === 'pending' && this.deadline !== null && ev.type !== 'timer' && ev.t >= this.deadline) {
      this.activate(ev.t, ev.playing, out);
    }

    switch (ev.type) {
      case 'down': {
        this.ids.add(ev.id);
        if (this._phase === 'idle') {
          if (ev.interactive || ev.flingCatch) {
            this._phase = 'native';
            break;
          }
          this.primary = ev.id;
          this.canSwipe = !ev.noSwipe;
          this.onWord = !!ev.onWord;
          this.mouse = !!ev.mouse;
          this.x0 = this.lastX = ev.x;
          this.y0 = this.lastY = ev.y;
          this.deadline = ev.t + this.cfg.holdMs;
          out.push({ type: 'timer', at: this.deadline });
          this._phase = 'pending';
        } else if (this._phase === 'pending') {
          // Second finger before classification: pinch / two-finger scroll. Hands off.
          this.toNative(out);
        } else if (this.captured) {
          // Extra fingers during a captured gesture are ignored (a stray palm must not end it).
          pd = true;
        }
        break;
      }

      case 'move': {
        if (ev.id !== this.primary) { pd = this.captured; break; }
        const cancelable = ev.cancelable !== false;
        this.lastX = ev.x;
        this.lastY = ev.y;
        if (this._phase === 'pending') {
          if (!cancelable) this.toNative(out);
          else if (Math.hypot(ev.x - this.x0, ev.y - this.y0) > this.cfg.holdSlop) {
            if (this.onWord && this.mouse) {
              this.clearTimer(out);
              this.activate(ev.t, ev.playing, out);
              out.push({ type: 'seekMove', x: ev.x, y: ev.y });
              pd = true;
            } else if (this.canSwipe && Math.abs(ev.x - this.x0) > this.cfg.swipeRatio * Math.abs(ev.y - this.y0)) {
              // Sideways: ours from here on, so it cannot turn into a scroll halfway through.
              this.clearTimer(out);
              this._phase = 'swipe';
              out.push({ type: 'capture' });
              pd = true;
            } else this.toNative(out); // a finger moving up or down is an ordinary native scroll
          }
        } else if (this.captured) {
          if (!cancelable) {
            // The browser started scrolling anyway; we cannot take it back. Abort cleanly.
            this.finish(out, false);
            this.primary = null;
            this._phase = 'native';
            break;
          }
          pd = true;
          if (this._phase === 'swipe') break;
          if (this._phase === 'seek') { out.push({ type: 'seekMove', x: ev.x, y: ev.y }); break; }
          if (!this.dragged && Math.hypot(ev.x - this.holdX, ev.y - this.holdY) > this.cfg.dragSlop) {
            this.dragged = true;
            if (!ev.playing) out.push({ type: 'play' }); // paused: play while the speed is chosen, so it is heard
          }
          out.push({ type: 'rateMove', x: ev.x, y: ev.y, t: ev.t });
        }
        break;
      }

      case 'up': {
        this.ids.delete(ev.id);
        if (ev.id !== this.primary) {
          pd = this.captured;
          if (this._phase === 'native' && this.ids.size === 0) this._phase = 'idle';
          break;
        }
        this.lastX = ev.x; this.lastY = ev.y;
        if (this._phase === 'pending') {
          // A tap.
          this.clearTimer(out);
          out.push({ type: ev.playing ? 'pause' : 'play' });
        } else if (this.captured) {
          this.finish(out, true);
          pd = true; // swallow the synthetic click
        }
        this.primary = null;
        this._phase = this.ids.size ? 'native' : 'idle';
        break;
      }

      case 'cancel': {
        if (ev.id !== undefined) {
          this.ids.delete(ev.id);
          if (ev.id !== this.primary) {
            if (this._phase === 'native' && this.ids.size === 0) this._phase = 'idle';
            break;
          }
        } else {
          this.ids.clear();
        }
        if (this._phase === 'pending') this.clearTimer(out);
        else if (this.captured) this.finish(out, false);
        this.primary = null;
        this._phase = this.ids.size ? 'native' : 'idle';
        break;
      }

      case 'timer': {
        if (this._phase === 'pending') this.activate(ev.t, ev.playing, out);
        break;
      }
    }

    return { actions: out, preventDefault: pd };
  }

  /** The stillness deadline passed: this touch is the speed gesture. Playback carries on as it was. */
  private activate(t: number, playing: boolean, out: GestureAction[]): void {
    this.deadline = null;
    if (this.onWord) {
      this._phase = 'seek';
      out.push({ type: 'capture' });
      out.push({ type: 'seekStart', x: this.lastX, y: this.lastY });
      out.push({ type: 'haptic', kind: 'hold' });
      return;
    }
    if (this.cfg.hold === 'native') { this.primary = null; this._phase = 'native'; return; }
    this.holdX = this.lastX;
    this.holdY = this.lastY;
    this.dragged = false;
    this.resume = playing;
    this._phase = 'speed';
    out.push({ type: 'capture' });
    out.push({ type: 'mode', mode: 'speed' });
    out.push({ type: 'rateStart', x: this.lastX, y: this.lastY, t });
    out.push({ type: 'haptic', kind: 'speed' });
  }

  /** End the gesture. The speed stays; playback goes back to what it was before. */
  private finish(out: GestureAction[], released: boolean): void {
    if (this._phase === 'swipe') {
      out.push({ type: 'release' });
      const dx = this.lastX - this.x0, dy = this.lastY - this.y0;
      if (released && Math.abs(dx) >= this.cfg.swipeMin && Math.abs(dx) > this.cfg.swipeRatio * Math.abs(dy)) out.push({ type: 'swipe', dir: dx < 0 ? 1 : -1 });
      return;
    }
    if (this._phase === 'seek') {
      out.push({ type: 'seekEnd', commit: released });
      out.push({ type: 'release' });
      return;
    }
    out.push({ type: 'rateEnd' });
    out.push({ type: 'mode', mode: 'idle' });
    out.push({ type: 'release' });
    if (!this.resume && this.dragged) out.push({ type: 'pause' }); // it was playing only to make the change audible
  }

  private toNative(out: GestureAction[]): void {
    this.clearTimer(out);
    this.primary = null;
    this._phase = 'native';
  }

  private clearTimer(out: GestureAction[]): void {
    if (this.deadline !== null) {
      this.deadline = null;
      out.push({ type: 'clearTimer' });
    }
  }
}
