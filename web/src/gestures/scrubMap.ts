/**
 * Relative scrub mapping: finger travel (client px) -> scrollTop. Pure.
 *
 * A given drag always moves a given number of viewports: dragging the finger by one full screen
 * height scrolls `viewportsPerScreen` screens, i.e. every finger px scrolls that many article px.
 * Finger down = forward in the article. There is no jump at the start (zero travel = zero scroll),
 * and when the article's top or bottom is reached the map re-anchors there, so reversing direction
 * responds immediately instead of first "unwinding" the overshoot.
 */

export interface ScrubGeometry {
  /** Visible band the finger can travel in (kept for debugging overlays; the map itself is relative). */
  top: number;
  bottom: number;
  maxScroll: number;
}

export interface ScrubOptions {
  /** Screens scrolled per full-screen-height of finger travel (= article px per finger px). */
  viewportsPerScreen: number;
}

export const DEFAULT_SCRUB_OPTIONS: ScrubOptions = { viewportsPerScreen: 4 };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class ScrubMapper {
  private geo: ScrubGeometry;
  private gain: number;
  private lastY: number;
  /** Current target scrollTop. */
  target: number;

  constructor(geo: ScrubGeometry, y: number, scrollTop: number, _t: number, opts: Partial<ScrubOptions> = {}) {
    this.geo = { ...geo };
    const g = opts.viewportsPerScreen ?? DEFAULT_SCRUB_OPTIONS.viewportsPerScreen;
    this.gain = Number.isFinite(g) && g > 0 ? g : DEFAULT_SCRUB_OPTIONS.viewportsPerScreen;
    this.lastY = y;
    this.target = clamp(scrollTop, 0, geo.maxScroll);
  }

  /** Feed a finger position; returns the new target scrollTop. */
  update(y: number, _t: number): number {
    // Incremental, so clamping at either end is the re-anchor.
    this.target = clamp(this.target + (y - this.lastY) * this.gain, 0, this.geo.maxScroll);
    this.lastY = y;
    return this.target;
  }

  /** Viewport changed mid-scrub (rotation, URL bar, keyboard): keep finger + scroll, adopt the new limits. */
  setGeometry(geo: ScrubGeometry): void {
    this.geo = { ...geo };
    this.target = clamp(this.target, 0, geo.maxScroll);
  }
}
