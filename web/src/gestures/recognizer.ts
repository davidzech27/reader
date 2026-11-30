/**
 * Gesture recogniser — a pure state machine. Events + timestamps in, actions out.
 * No DOM, no timers, no globals: the wiring (attach.ts) translates DOM events into GestureEvents,
 * executes the returned actions, and owns the one timeout the machine asks for.
 *
 * Phases:
 *   idle       no finger down
 *   pending    one finger down, not yet classified (tap? hold? native scroll? speed gesture?)
 *   native     the browser (or an interactive element) owns this touch sequence; we wait for all-up
 *   held       finger held still: paused, we own the touch sequence
 *   scrubbing  held + dragged: absolute scroll scrub
 *   speed      double-tap-hold: adjusting rate while playing
 */

import type { InteractionMode } from '../../../shared/contracts.ts';

export type Phase = 'idle' | 'pending' | 'native' | 'held' | 'scrubbing' | 'speed';

export interface RecognizerConfig {
  /** Stillness needed before a touch becomes a hold. */
  holdMs: number;
  /** Max drift (px) during holdMs. Must be <= the platform scroll slop (Android 8dp, iOS 10pt). */
  holdSlop: number;
  /** Drift (px) from the hold point before a hold becomes a scrub. The map is anchored where this is crossed. */
  scrubSlop: number;
  /** Max gap between first tap's release and second touch-down for the speed gesture. */
  doubleTapMs: number;
  /** Max distance (px) between first tap and second touch-down. */
  doubleTapSlop: number;
  /** Stillness needed on the second touch before it becomes the speed gesture (shorter than holdMs:
   *  the double tap already signals intent; it only has to beat "tap, then immediately flick-scroll"). */
  speedDwellMs: number;
}

export const DEFAULT_CONFIG: RecognizerConfig = {
  holdMs: 250,
  holdSlop: 8,
  scrubSlop: 10,
  doubleTapMs: 300,
  doubleTapSlop: 40,
  speedDwellMs: 150,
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
  | { type: 'scrubStart'; x: number; y: number; t: number }
  | { type: 'scrubMove'; x: number; y: number; t: number }
  /** seek: jump reading to the reading line (false when the gesture was cancelled rather than released). */
  | { type: 'scrubEnd'; seek: boolean }
  | { type: 'rateStart'; x: number; y: number; t: number }
  | { type: 'rateMove'; x: number; y: number; t: number }
  | { type: 'rateEnd' };

export interface FeedResult {
  actions: GestureAction[];
  /** The wiring should preventDefault() the DOM event (blocks native scroll / zoom / synthetic click). */
  preventDefault: boolean;
}

interface LastTap { t: number; x: number; y: number; playingBefore: boolean }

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
  private secondTap = false;
  private lastTap: LastTap | null = null;
  /** held/scrubbing: was playing before the hold. speed: state to restore on release. */
  private resume = false;
  /** Finger y when the hold activated; scrub starts scrubSlop away from it. */
  private holdY = 0;
  private holdX = 0;

  constructor(config: Partial<RecognizerConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
  }

  get phase(): Phase { return this._phase; }
  get activeIds(): number[] { return [...this.ids]; }
  get primaryId(): number | null { return this.primary; }
  /** True while we own the touch sequence. */
  get captured(): boolean { return this._phase === 'held' || this._phase === 'scrubbing' || this._phase === 'speed'; }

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
            this.lastTap = null;
            break;
          }
          this.primary = ev.id;
          this.x0 = this.lastX = ev.x;
          this.y0 = this.lastY = ev.y;
          const lt = this.lastTap;
          this.secondTap = !!lt
            && ev.t - lt.t <= this.cfg.doubleTapMs
            && Math.hypot(ev.x - lt.x, ev.y - lt.y) <= this.cfg.doubleTapSlop;
          this.deadline = ev.t + (this.secondTap ? this.cfg.speedDwellMs : this.cfg.holdMs);
          out.push({ type: 'timer', at: this.deadline });
          this._phase = 'pending';
        } else if (this._phase === 'pending') {
          // Second finger before classification: pinch / two-finger scroll. Hands off.
          this.toNative(out);
        } else if (this.captured) {
          // Extra fingers during a captured gesture are ignored (a stray palm must not end a scrub).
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
          if (!cancelable || Math.hypot(ev.x - this.x0, ev.y - this.y0) > this.cfg.holdSlop) {
            this.toNative(out); // a moving finger is an ordinary native scroll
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
          if (this._phase === 'held') {
            if (Math.hypot(ev.x - this.holdX, ev.y - this.holdY) > this.cfg.scrubSlop) {
              this._phase = 'scrubbing';
              out.push({ type: 'mode', mode: 'scrubbing' });
              // Anchored HERE (not at the hold point) so crossing the slop does not jump.
              out.push({ type: 'scrubStart', x: ev.x, y: ev.y, t: ev.t });
            }
          } else if (this._phase === 'scrubbing') {
            out.push({ type: 'scrubMove', x: ev.x, y: ev.y, t: ev.t });
          } else {
            out.push({ type: 'rateMove', x: ev.x, y: ev.y, t: ev.t });
          }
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
        if (this._phase === 'pending') {
          // A tap. Act immediately — no double-tap wait. See activate() for how the speed gesture undoes it.
          this.clearTimer(out);
          out.push({ type: ev.playing ? 'pause' : 'play' });
          this.lastTap = { t: ev.t, x: this.x0, y: this.y0, playingBefore: ev.playing };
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
        this.lastTap = null;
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

  /** The stillness deadline passed: pending becomes a hold, or (second tap) the speed gesture. */
  private activate(t: number, playing: boolean, out: GestureAction[]): void {
    this.deadline = null;
    this.holdX = this.lastX;
    this.holdY = this.lastY;
    out.push({ type: 'capture' });
    if (this.secondTap && this.lastTap) {
      // The first tap already toggled playback. The speed gesture is net-zero on play/pause:
      // make sure we are playing while adjusting (so the change is audible) and put back whatever
      // was there before the first tap on release.
      this._phase = 'speed';
      this.resume = this.lastTap.playingBefore;
      if (!playing) out.push({ type: 'play' });
      out.push({ type: 'mode', mode: 'speed' });
      out.push({ type: 'rateStart', x: this.lastX, y: this.lastY, t });
      out.push({ type: 'haptic', kind: 'speed' });
    } else {
      this._phase = 'held';
      this.resume = playing;
      if (playing) out.push({ type: 'pause' });
      out.push({ type: 'mode', mode: 'held' });
      out.push({ type: 'haptic', kind: 'hold' });
    }
    this.lastTap = null;
  }

  /** End a captured gesture. released=false means cancelled (no seek). */
  private finish(out: GestureAction[], released: boolean): void {
    if (this._phase === 'speed') {
      out.push({ type: 'rateEnd' });
      out.push({ type: 'mode', mode: 'idle' });
      out.push({ type: 'release' });
      if (!this.resume) out.push({ type: 'pause' });
    } else {
      // Seek BEFORE going idle: the view only auto-scrolls in 'idle', so it must already know the new word.
      if (this._phase === 'scrubbing') out.push({ type: 'scrubEnd', seek: released });
      out.push({ type: 'mode', mode: 'idle' });
      out.push({ type: 'release' });
      if (this.resume) out.push({ type: 'play' });
    }
  }

  private toNative(out: GestureAction[]): void {
    this.clearTimer(out);
    this.lastTap = null;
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
