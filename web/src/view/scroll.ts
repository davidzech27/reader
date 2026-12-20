/**
 * Teleprompter-style follower: keeps a content-y on the "reading line" with a critically damped
 * ease, and gets out of the way the moment the user scrolls by hand.
 */

export const READING_LINE = 0.36; // fraction of the viewport height, from the top

export interface FollowerOptions {
  scroller: HTMLElement;
  reducedMotion: () => boolean;
  /** Called when the user takes over (true) or the follower re-attaches (false). */
  onDetachChange: (detached: boolean) => void;
}

const USER_GRACE_MS = 1300;
const TAU_MS = 190;

export class Follower {
  private readonly el: HTMLElement;
  private target = 0;
  private pos = 0;
  private raf = 0;
  private lastT = 0;
  /** scrollTop values we wrote recently; a scroll event at any other position is the user's. */
  private expected = -1;
  private userUntil = 0;
  private touching = false;
  private _detached = false;
  private enabled = true;
  private readonly off: (() => void)[] = [];

  constructor(private readonly opts: FollowerOptions) {
    const el = (this.el = opts.scroller);
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      el.addEventListener(type, fn, { passive: true });
      this.off.push(() => el.removeEventListener(type, fn));
    };
    on('wheel', () => this.userScrolled());
    on('touchstart', () => { this.touching = true; });
    on('touchmove', () => this.userScrolled());
    const end = () => { this.touching = false; if (this._detached) this.userUntil = performance.now() + USER_GRACE_MS; };
    on('touchend', end);
    on('touchcancel', end);
    on('keydown', (e) => {
      if (/^(Arrow(Up|Down)|Page(Up|Down)|Home|End| )$/.test(e.key)) this.userScrolled();
    });
    on('scroll', () => {
      if (this.expected >= 0 && Math.abs(el.scrollTop - this.expected) <= 1.5) return;
      this.userScrolled();
    });
  }

  get detached(): boolean { return this._detached; }
  /** True while the user is (or was very recently) scrolling by hand. */
  get busy(): boolean { return this.touching || performance.now() < this.userUntil; }

  lineOffset(): number { return Math.round(this.el.clientHeight * READING_LINE); }

  /**
   * Viewport-relative y of the reading line. Near the very top it slides up towards the top edge so
   * that "scrolled to the top" means "at the first word", not "36% of a screen in".
   */
  effectiveLine(): number {
    const L = this.lineOffset();
    return L * Math.min(1, this.el.scrollTop / Math.max(1, L));
  }

  /** While a gesture owns the scroll position, the follower neither moves nor counts scrolls as "user". */
  setEnabled(enabled: boolean, reattach = false): void {
    this.enabled = enabled;
    this.stop();
    this.expected = -1;
    if (enabled && reattach) this.attach();
  }

  attach(): void {
    this.userUntil = 0;
    if (this._detached) { this._detached = false; this.opts.onDetachChange(false); }
  }

  /** Bring content-y (px from the top of the scroll content) to the reading line. */
  follow(contentY: number, instant = false): void {
    if (!this.enabled) return;
    const el = this.el;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const cur = el.scrollTop;

    if (this.opts.reducedMotion() && !instant) {
      // No continuous motion: turn the "page" only when the word leaves a comfortable band.
      const y = contentY - cur;
      const h = el.clientHeight;
      if (y > h * 0.2 && y < h * 0.62) return;
      this.jump(Math.min(max, Math.max(0, contentY - h * 0.26)));
      return;
    }

    const target = Math.min(max, Math.max(0, contentY - this.lineOffset()));
    if (instant) { this.jump(target); return; }
    if (Math.abs(target - this.target) < 1 && this.raf) return;
    this.target = target;
    if (Math.abs(target - cur) < 1) return;
    // A long hop (a seek, or the voice crossing a tall figure) cuts to within half a screen and eases in
    // from there, so arriving still reads as motion without making anyone watch the whole trip.
    const hop = target - cur;
    const near = el.clientHeight * 0.5;
    if (Math.abs(hop) > el.clientHeight * 1.25) {
      this.stop();
      this.pos = target - Math.sign(hop) * near;
      this.expected = this.pos;
      el.scrollTop = this.pos;
      this.expected = el.scrollTop;
      this.lastT = 0;
      this.raf = requestAnimationFrame(this.step);
      return;
    }
    if (!this.raf) {
      this.pos = cur;
      this.lastT = 0;
      this.raf = requestAnimationFrame(this.step);
    }
  }

  private jump(top: number): void {
    this.stop();
    this.expected = top;
    this.el.scrollTop = top;
    this.expected = this.el.scrollTop;
  }

  private readonly step = (t: number): void => {
    this.raf = 0;
    const el = this.el;
    const dt = this.lastT ? Math.min(64, t - this.lastT) : 16;
    this.lastT = t;
    const diff = this.target - this.pos;
    if (Math.abs(diff) < 0.4) {
      this.pos = this.target;
    } else {
      this.pos += diff * (1 - Math.exp(-dt / TAU_MS));
    }
    this.expected = this.pos;
    el.scrollTop = this.pos;
    this.expected = el.scrollTop; // browsers may round
    if (this.pos !== this.target) this.raf = requestAnimationFrame(this.step);
  };

  private stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** The reader went somewhere of their own accord: stop following until they come back. */
  detach(): void { this.userScrolled(); }

  private userScrolled(): void {
    if (!this.enabled) return;
    this.stop();
    this.expected = -1;
    this.userUntil = performance.now() + USER_GRACE_MS;
    if (!this._detached) { this._detached = true; this.opts.onDetachChange(true); }
  }

  destroy(): void {
    this.stop();
    for (const f of this.off) f();
  }
}
