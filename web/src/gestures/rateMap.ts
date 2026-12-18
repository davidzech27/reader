/**
 * Speed gesture mapping: vertical finger travel -> playback rate. Pure.
 *
 *  - Relative to the rate at grab: the finger starts wherever it lands, nothing changes until it moves.
 *  - Up = faster, down = slower (the "more is up" of every volume/brightness slider).
 *  - The rate moves in steps of `step` (0.25), one every `pxPerStep` px of travel.
 *  - A step is only taken once the finger is `stick` of the way past the midpoint to the next one, so resting
 *    between two steps does not flicker.
 *  - Hitting a limit re-anchors, so reversing responds immediately instead of "unwinding" overshoot.
 */

export interface RateOptions {
  min: number;
  max: number;
  step: number;
  pxPerStep: number;
  /** 0..0.5: how far past the midpoint between two steps the finger must be before the rate changes. */
  stick: number;
}

export const DEFAULT_RATE_OPTIONS: RateOptions = { min: 0.5, max: 4, step: 0.25, pxPerStep: 30, stick: 0.15 };

export class RateMapper {
  private o: RateOptions;
  private anchorY: number;
  /** Position at the anchor, in steps above min. */
  private anchorP: number;
  /** Current step; null until the finger first takes one (the starting rate may sit between steps). */
  private at: number | null = null;
  private rate0: number;

  constructor(rate0: number, y0: number, opts: Partial<RateOptions> = {}) {
    this.o = { ...DEFAULT_RATE_OPTIONS, ...opts };
    this.rate0 = Math.min(this.o.max, Math.max(this.o.min, rate0));
    this.anchorY = y0;
    this.anchorP = (this.rate0 - this.o.min) / this.o.step;
  }

  /** The rate for the finger at y. */
  update(y: number): number {
    const o = this.o, top = Math.round((o.max - o.min) / o.step);
    let p = this.anchorP + (this.anchorY - y) / o.pxPerStep;
    if (p > top || p < 0) {
      p = Math.min(top, Math.max(0, p));
      this.anchorP = p;
      this.anchorY = y;
    }
    const from = this.at ?? (this.rate0 - o.min) / o.step;
    if (Math.abs(p - from) >= 0.5 + o.stick || p === 0 || p === top) this.at = Math.round(p);
    return this.at === null ? this.rate0 : Math.round((o.min + this.at * o.step) * 100) / 100;
  }
}
