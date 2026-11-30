/**
 * Speed gesture mapping: vertical finger travel -> playback rate. Pure.
 *
 *  - Relative to the rate at grab: the finger starts wherever it lands, nothing changes until it moves.
 *  - Up = faster, down = slower (the "more is up" of every volume/brightness slider).
 *  - Logarithmic: a fixed distance multiplies the rate (pxPerOctave px doubles it), so 1x->2x is the
 *    same travel as 2x->4x, matching how rate changes are perceived.
 *  - Soft detents at round values: the rate sticks for +-detentPx around each, then eases back onto
 *    the underlying curve (continuous, nothing is unreachable).
 *  - Hitting a limit re-anchors, so reversing responds immediately instead of "unwinding" overshoot.
 *  - Output is quantised to `step` so the HUD shows honest numbers and setRate is not spammed.
 */

export interface RateOptions {
  min: number;
  max: number;
  pxPerOctave: number;
  detentPx: number;
  step: number;
  detents: number[];
}

export const DEFAULT_RATE_OPTIONS: RateOptions = {
  min: 0.5,
  max: 4,
  pxPerOctave: 160,
  detentPx: 7,
  step: 0.05,
  detents: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4],
};

export interface RateSample {
  rate: number;
  /** The detent the rate is currently stuck on, if any (wiring ticks the haptic when this changes to non-null). */
  detent: number | null;
}

export class RateMapper {
  private o: RateOptions;
  /** Detent positions in px along the log axis. */
  private stops: { rate: number; p: number }[];
  private anchorY: number;
  private anchorP: number;

  constructor(rate0: number, y0: number, opts: Partial<RateOptions> = {}) {
    this.o = { ...DEFAULT_RATE_OPTIONS, ...opts };
    const o = this.o;
    const r0 = Math.min(o.max, Math.max(o.min, rate0));
    const pos = (r: number) => Math.log2(r) * o.pxPerOctave;
    this.stops = o.detents.filter((d) => d >= o.min && d <= o.max).map((d) => ({ rate: d, p: pos(d) }));
    // The starting rate is a detent too (finger jitter must not change the rate), unless one is already close.
    if (!this.stops.some((s) => Math.abs(s.p - pos(r0)) < 4 * o.detentPx)) {
      this.stops.push({ rate: r0, p: pos(r0) });
    }
    this.anchorY = y0;
    this.anchorP = pos(r0);
  }

  update(y: number): RateSample {
    const o = this.o;
    const lo = Math.log2(o.min) * o.pxPerOctave;
    const hi = Math.log2(o.max) * o.pxPerOctave;
    let p = this.anchorP + (this.anchorY - y);
    if (p > hi || p < lo) {
      p = Math.min(hi, Math.max(lo, p));
      this.anchorP = p;
      this.anchorY = y;
    }

    let detent: number | null = null;
    const w = o.detentPx;
    for (const s of this.stops) {
      const d = p - s.p;
      const a = Math.abs(d);
      if (a <= w) { p = s.p; detent = s.rate; break; }
      if (a < 2 * w) { p = s.p + Math.sign(d) * (a - w) * 2; break; }
    }

    if (detent !== null) return { rate: detent, detent };
    let rate = Math.round(Math.pow(2, p / o.pxPerOctave) / o.step) * o.step;
    rate = Math.min(o.max, Math.max(o.min, Math.round(rate * 1000) / 1000));
    return { rate, detent };
  }
}
