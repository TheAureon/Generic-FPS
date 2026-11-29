/**
 * Steady frame pacing.
 *
 * A screen refreshes at a fixed rate (60, 120, 144 times a second...). If
 * the game draws a new picture at every refresh, all is smooth. If it can't
 * quite keep up (say 80 pictures a second on a 120 Hz screen), some pictures
 * stay up for one refresh and some for two, and movement judders even though
 * the number looks high. A steady 60 on that screen (every picture shown for
 * exactly two refreshes) feels smoother.
 *
 * Settings → Frame rate:
 * - Max: a new picture at every refresh (the old behavior).
 * - 60 / 30: at most that many pictures a second, evenly spaced.
 * - Auto (default): like Max, but if the screen is faster than about 75 Hz
 *   and the game keeps missing refreshes, it locks to half the screen's
 *   rate (60 on a 120 Hz screen, 72 on 144 Hz), so every picture is shown
 *   for the same time. It tries the full rate again at the start of each
 *   match and when the graphics setting changes.
 *
 * Only drawing is paced: the game itself runs on a fixed clock either way,
 * so movement, aim and bots behave exactly the same.
 */
export type FrameRateSetting = 'auto' | 'max' | '60' | '30';

/** Refreshes faster than this count as a "fast screen" (Auto only acts on those). */
const FAST_SCREEN_HZ = 75;
/** Frames looked at before Auto decides. */
const WINDOW = 120;
/** Auto locks to half rate if more than this share of frames missed a refresh. */
const MISS_SHARE = 0.15;
/** About two seconds at 120 Hz. */
const GRACE = 240;

export class FramePacer {
  /** Time between screen refreshes (ms), measured. */
  private refresh = 1000 / 60;
  private measured = false;
  private intervals: number[] = [];
  private lastTick = 0;
  /** When the last picture was drawn (ms), on the paced grid. */
  private lastDraw = 0;
  /** Auto: locked to half the screen's rate. */
  private halved = false;
  private window: number[] = [];
  /** Frames to let pass before Auto starts watching (a new map's first moments can hitch). */
  private grace = GRACE;

  constructor(private setting: () => FrameRateSetting) {}

  /** Auto: try the full rate again (new match, new graphics setting). */
  reset(): void {
    this.halved = false;
    this.window.length = 0;
    this.grace = GRACE;
  }

  /** The screen's refresh rate as measured (refreshes a second). */
  get screenHz(): number {
    return 1000 / this.refresh;
  }

  /** The cap in effect now (pictures a second), or 0 for none. */
  get cap(): number {
    const s = this.setting();
    if (s === '60') return 60;
    if (s === '30') return 30;
    if (s === 'auto' && this.halved) return this.screenHz / 2;
    return 0;
  }

  /**
   * Called at every screen refresh, with its time. Returns whether to draw
   * a new picture this time.
   */
  tick(now: number): boolean {
    const dt = this.lastTick ? now - this.lastTick : 0;
    this.lastTick = now;
    this.measureRefresh(dt);

    const cap = this.cap;
    if (cap <= 0 || cap >= this.screenHz * 0.97) {
      this.lastDraw = now;
      this.watch(dt);
      return true;
    }
    // Draw on an even grid: every `step` ms, with a little slack because
    // refreshes don't arrive at exactly the same time each frame.
    const step = 1000 / cap;
    const since = now - this.lastDraw;
    if (since < step - this.refresh * 0.5) return false;
    // Stay on the grid (no slow drift), unless we fell far behind.
    this.lastDraw = since > step * 2 ? now : this.lastDraw + step;
    this.watch(since);
    return true;
  }

  /** The refresh interval is the typical gap between the shortest refreshes. */
  private measureRefresh(dt: number): void {
    if (dt <= 0 || dt > 100) return;
    this.intervals.push(dt);
    if (this.intervals.length < 60) return;
    const sorted = this.intervals.slice().sort((a, b) => a - b);
    // The 20th percentile: refreshes that weren't held up by a slow frame.
    // Only ever lowered: when the game can't keep up, the gaps are two
    // refreshes long, which would look like a slower screen. (The menus are
    // light, so the real rate is found there.)
    const typical = sorted[Math.floor(sorted.length * 0.2)];
    if (!this.measured || typical < this.refresh) this.refresh = typical;
    this.measured = true;
    this.intervals.length = 0;
  }

  /** Auto: watch for missed refreshes while running at the full rate. */
  private watch(dt: number): void {
    if (this.setting() !== 'auto' || this.halved || dt <= 0 || dt > 250) return;
    if (this.screenHz < FAST_SCREEN_HZ) return;
    if (this.grace > 0) {
      this.grace--;
      return;
    }
    this.window.push(dt);
    if (this.window.length < WINDOW) return;
    const missed = this.window.filter((d) => d > this.refresh * 1.5).length / this.window.length;
    this.window.length = 0;
    if (missed > MISS_SHARE) this.halved = true;
  }
}
