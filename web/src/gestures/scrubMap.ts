/**
 * Absolute scrub mapping: finger y (client px) -> scrollTop. Pure.
 *
 * The map is piecewise-linear through three points:
 *     (top, 0)  —  (anchorY, anchorScroll)  —  (bottom, maxScroll)
 * so the calibration guarantee holds by construction: finger at/above `top` => 0, at/below
 * `bottom` => maxScroll, and at the anchor (where the scrub began) the scroll is unchanged: no jump.
 *
 * Precision on long articles: the slope can be 50+ scroll px per finger px. When the finger moves
 * slowly we apply only part of the absolute step and RE-ANCHOR the map at (finger, scroll). The map
 * still passes through both edges, so calibration is intact; the slack is pushed into the segment
 * ahead, whose slope is capped (maxSteepen x the even slope) so the edge never becomes a cliff.
 * Slow finger = fine control, fast finger = full absolute travel.
 */

export interface ScrubGeometry {
  /** Finger y that means "very top" (visual viewport top + safe area + edge margin). */
  top: number;
  /** Finger y that means "very bottom". */
  bottom: number;
  maxScroll: number;
}

export interface ScrubOptions {
  /** Scroll px per finger px that a slow finger gets (when the absolute slope is steeper than this). */
  fineGain: number;
  /** Finger speed (px/s) at or below which control is fully fine. */
  slowSpeed: number;
  /** Finger speed (px/s) at or above which the map is fully absolute. */
  fastSpeed: number;
  /** Cap on how much steeper than the even slope (maxScroll / span) fine control may make the segment ahead. */
  maxSteepen: number;
  /** Time constant (ms) of the finger-speed estimate. */
  speedTau: number;
}

export const DEFAULT_SCRUB_OPTIONS: ScrubOptions = {
  fineGain: 3,
  slowSpeed: 40,
  fastSpeed: 450,
  maxSteepen: 3,
  speedTau: 90,
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class ScrubMapper {
  private geo: ScrubGeometry;
  private opts: ScrubOptions;
  private ay: number;
  private as: number;
  private lastY: number;
  private lastT: number;
  private speed = 0;
  /** Current target scrollTop. */
  target: number;

  constructor(geo: ScrubGeometry, y: number, scrollTop: number, t: number, opts: Partial<ScrubOptions> = {}) {
    this.geo = { ...geo };
    this.opts = { ...DEFAULT_SCRUB_OPTIONS, ...opts };
    this.ay = y;
    this.as = clamp(scrollTop, 0, geo.maxScroll);
    this.target = this.as;
    this.lastY = y;
    this.lastT = t;
  }

  /** The pure absolute map for the current anchor. */
  absolute(y: number): number {
    const { top, bottom, maxScroll } = this.geo;
    if (maxScroll <= 0) return 0;
    if (y <= top) return 0;
    if (y >= bottom) return maxScroll;
    if (y < this.ay) {
      // (top,0)..(ay,as). ay > y > top here, so the span is positive.
      return (this.as * (y - top)) / (this.ay - top);
    }
    if (y > this.ay) {
      return this.as + ((maxScroll - this.as) * (y - this.ay)) / (bottom - this.ay);
    }
    return this.as;
  }

  /** Feed a finger position; returns the new target scrollTop. */
  update(y: number, t: number): number {
    const { top, bottom, maxScroll } = this.geo;
    const dy = y - this.lastY;
    const dt = Math.max(1, t - this.lastT);
    const inst = (Math.abs(dy) / dt) * 1000;
    this.speed += (inst - this.speed) * (1 - Math.exp(-dt / this.opts.speedTau));
    this.lastY = y;
    this.lastT = t;

    const sAbs = this.absolute(y);
    let s = sAbs;

    if (dy !== 0 && y > top && y < bottom && maxScroll > 0) {
      const absGain = Math.abs(sAbs - this.target) / Math.abs(dy);
      if (absGain > this.opts.fineGain) {
        const k = clamp((this.speed - this.opts.slowSpeed) / (this.opts.fastSpeed - this.opts.slowSpeed), 0, 1);
        const blend = k * k * (3 - 2 * k); // smoothstep
        const gain = this.opts.fineGain + (absGain - this.opts.fineGain) * blend;
        s = this.target + (sAbs - this.target) * (gain / absGain);
        // Do not let the segment ahead get steeper than the cap (never beyond the absolute value though).
        const limit = (maxScroll / (bottom - top)) * this.opts.maxSteepen;
        if (dy > 0) s = Math.min(Math.max(s, maxScroll - limit * (bottom - y)), sAbs);
        else s = Math.max(Math.min(s, limit * (y - top)), sAbs);
      }
    }

    this.target = clamp(s, 0, maxScroll);
    this.ay = clamp(y, top, bottom);
    this.as = this.target;
    return this.target;
  }

  /** Viewport changed mid-scrub (rotation, URL bar, keyboard): keep finger + scroll, recalibrate the edges. */
  setGeometry(geo: ScrubGeometry): void {
    this.geo = { ...geo };
    this.target = clamp(this.target, 0, geo.maxScroll);
    this.as = this.target;
    this.ay = this.lastY;
  }
}
