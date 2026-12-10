// How many pixels the 3D view is drawn with.
//
// A high-density display has four times the pixels of a plain one, and this scene's cost is mostly per
// pixel. Drawing every one of them at 5120x2880 took the frame rate to a quarter of what the same GPU gives
// at 2560x1440. So the 3D view has its own pixel ratio, between 1 (one drawn pixel per CSS pixel) and the
// display's own, and the governor here moves it in steps to keep the GPU inside a 60 Hz frame. The page and
// its controls always stay at the display's full density; only the canvas is scaled up by the compositor.
//
// The governor is pure: it is fed frame costs and answers with a ratio, so its behaviour is tested without
// a GPU (test/resolution.test.ts).

/** The ratios the governor moves between, in drawn pixels per CSS pixel. */
export const RATIO_STEPS: readonly number[] = [1, 1.25, 1.5, 1.75, 2];

/** Most pixels the view starts with, before the first measurements: a 4K frame. */
const START_PIXELS = 3840 * 2160;

export interface GovernorOptions {
  /** The display's own pixel ratio, already capped: the view is never drawn with more pixels than it shows. */
  displayRatio: number;
  /** The view's size in CSS pixels, to choose where to start. */
  cssWidth: number;
  cssHeight: number;
  /** GPU time per frame above which a 60 Hz frame is at risk (ms). */
  ceilingMs?: number;
  /** A step up is taken only when the frame is predicted to cost less than this afterwards (ms). */
  headroomMs?: number;
}

/** Frames judged together. */
export const GOVERNOR_WINDOW = 24;
/**
 * Frames left unjudged after every change of ratio. The change resizes the canvas and every target drawn
 * into, and on the owner's GPU the first two to four frames at a new ratio cost up to twice what the rest
 * do (over San Marco, 20.6, 17.3, 14.9 and 16.8 ms before settling at 9.7): judged with them, a step up that
 * fits was taken for one that failed, stepped back down and barred from being tried again.
 */
export const SETTLE_FRAMES = 6;
/** Windows in a row that must show headroom before a step up. */
const UP_HOLD_WINDOWS = 3;
/** Windows after a step up within which a step back down counts as that step having failed. */
const UP_TRIAL_WINDOWS = 2;
/** After a failed step up, the cost at the lower step must fall to this fraction before the next try. */
const RETRY_BELOW = 0.9;
/** Share of a frame's cost taken to follow the pixel count before any measurement, and the least it can be. */
const PRIOR_SHARE = 0.7;
const MIN_SHARE = 0.1;
/**
 * How far outside 0..1 a measured share may fall and still be taken for noise, and clamped. Beyond that the windows
 * either side of a change did not see the same scene (a spike, a view that changed) and the measurement is dropped.
 * Clamped instead, a spike just before a step down read as a share of 1: every step up was then predicted to cost
 * the full pixel ratio more, and the view stayed a step softer for as long as it was open (San Marco at 60x,
 * 2026-12-09: 18.2 ms at 1.25 then 7.8 at 1 gave 2.4).
 */
const SHARE_SLACK = 0.25;
/**
 * A frame whose CPU work took longer than this (ms) kept the GPU waiting long enough to clock down, so its GPU time
 * says nothing about the ratio, and it is not judged. On the owner's GPU (2026-12-09), 100 ms of main-thread work
 * before each frame took San Marco from 8.5 to 17.5-18.6 ms of GPU time at an unchanged ratio, back to 8.5 on
 * the first frame after; 50 ms inflated the first such frame only, 30 ms none.
 */
export const CPU_STALL_MS = 40;
/**
 * A window whose slow frames take longer than this (ms) has frames missing the display: on the owner's M5
 * (2026-12-09) no frame was late while the slowest tenth stayed at or under 16.2 ms. Between the ceiling and this a
 * window is close to late, not late, and steps the view down only when the window before it at the same ratio was
 * over the ceiling too. Apple's GPUs clock down while lightly loaded, so a frame reads about the same GPU time at any
 * ratio (10 to 12 ms on a 1470x956 window at ratio 1 and at 2, 2026-12-10), and now and then a window drawn before the
 * clock comes back up reads just over the ceiling while every frame is on time. On the owner's M5, 3 of 316 windows
 * did, at 14.5 to 15 ms, never two in a row; stepping down for each took the view from 1.75 to 1 for good, because at
 * the lower ratio the frames read the same and no step up ever looked affordable.
 */
export const LATE_MS = 16.2;
/**
 * Below the step the view can return to (where it started at this size, or the highest step it has held since: on
 * time for `CLIMB_WINDOWS` windows in a row), the windows on time before trying the step above whatever the prediction
 * says: 25 (about 10 s) when that step has held, 450 (about 3 minutes) when it has not, twice as many after each try
 * that stepped back down, and never more than 1600 (about 11 minutes). A try whose step is on time for three windows is
 * followed at once by a try at the next, up to where the view can return to: one wait for the way back, not one a step.
 * A lone window (`LATE_MS`) neither counts towards these windows nor starts them again: on the owner's M5 one window in
 * 100 to 200 at peak load was lone, and a wait of 450 windows with none of them between would have lasted an hour.
 *
 * On a GPU that clocks down while lightly loaded, a lower ratio reads no cheaper than a higher one (see `LATE_MS`): on
 * the owner's M5 (2026-12-10) the slowest tenth of a window read 11 to 14 ms at every ratio from 1 to 2, on the 5K
 * window and on the MacBook Air's alike. So once a slow stretch has stepped the view down, no prediction from the lower
 * ratio ever shows the room there is above it, and only a try can: before these tries, a macOS XProtect scan beside
 * the page took the 5K window's view from 1.5 to 1, and it stayed at 1 after the scan had ended.
 *
 * A step the view was knocked down from had held, and is tried again soon. A step that fell by a hair on its own was at
 * its limit (`LIMIT_SPREAD`), and one the view started at but never held may be more than the GPU can draw at all: a
 * try at either costs about half a second of slow frames and may well fail, so they are tried only every few minutes,
 * and no try goes above a step at its limit.
 *
 * A step stays at its limit until the view holds there again, the prediction shows room above the step the view is on,
 * or whatever slowed the view shows itself gone: what the step it is on typically costs, every window counted but a
 * lone one, falls more than `LIMIT_SPREAD` below the most it has cost there. On the owner's M5 a load beside the page raised what a window read at ratio 1 from about 12 to 14.3 to 14.6 ms
 * (2026-12-10), and in a scene that does not change that cost does not move. Without this, a load that came on gradually
 * took the view down a step at a time, each step seemingly at its limit, and it stayed capped at 1.25 once the load had
 * gone (review 4).
 */
export const CLIMB_WINDOWS = 25;
export const CLIMB_WINDOWS_UNPROVEN = 450;
export const CLIMB_WINDOWS_MAX = 1600;
/**
 * A step taken down by a hair, by windows over the ceiling that missed no frame, was at its limit when they cost no more
 * than this much over what its windows on time typically cost, and was knocked down by something else when they cost
 * more. In the 600 random-scene runs of test/resolution.test.ts, whose frames vary by up to 4 %, the 11 steps that fell
 * at their limit were taken down by windows 0 to 1.9 % over their typical cost. On the owner's M5 at peak load
 * (2026-12-10) the typical window at the step a view held was 11.6 to 13.7 ms, so a window over the ceiling there is at
 * least 6 % over it, and a step there that falls is tried again soon. A step's typical cost falling by more than this
 * says the reverse: whatever slowed the view has passed (`CLIMB_WINDOWS`).
 */
export const LIMIT_SPREAD = 0.05;
/** Without GPU timing: calm windows before trying a step up, to begin with and at most. */
const PROBE_WINDOWS = 25;
const PROBE_WINDOWS_MAX = 1600;

/** The steps available on a display of the given pixel ratio, lowest first. */
export function ratioSteps(displayRatio: number): number[] {
  const top = Math.min(2, displayRatio > 0 ? displayRatio : 1);
  const steps = RATIO_STEPS.filter((r) => r < top - 1e-3);
  steps.push(top);
  return steps;
}

function percentile(samples: readonly number[], q: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

export class ResolutionGovernor {
  readonly steps: readonly number[];
  private index: number;
  private readonly ceilingMs: number;
  private readonly headroomMs: number;
  private readonly samples: number[] = [];
  private calmWindows = 0;
  /** The view's size in CSS pixels, which chose where to start. */
  private cssWidth: number;
  private cssHeight: number;
  /** Whether the last window judged at the ratio in use was over the ceiling (see `LATE_MS`). */
  private overCeiling = false;
  /**
   * How much of a frame's cost, at the ratio in use, follows the pixel count; the rest (shadow maps, the
   * mirror, vertex work) costs the same at any ratio. It starts as a guess and is measured at every change
   * of ratio, from the cost just before and just after.
   */
  private share = PRIOR_SHARE;
  private learned = false;
  private moved: { ratio: number; cost: number } | null = null;
  /** The last step up: where from, what a frame cost there, and how many windows ago. */
  private up: { index: number; cost: number; windowsAgo: number } | null = null;
  /** A step up that failed: not to be tried again from `index` until a frame there costs less than `cost`. */
  private block: { index: number; cost: number } | null = null;
  /** Frames at the ratio in use still to be left unjudged: the view's first frames, and those after a change. */
  private settling = SETTLE_FRAMES;
  /** Where the view started at this size. */
  private startIndex: number;
  /** The highest step that has held at this size, `CLIMB_WINDOWS` windows in a row on time there; -1 before any has. */
  private heldIndex = -1;
  /**
   * The lowest step that fell at its limit (`LIMIT_SPREAD`), until the view holds there again, is knocked down, steps up
   * on the prediction, or sees whatever slowed it pass (`CLIMB_WINDOWS`): no try goes above it, and it is itself tried
   * only every few minutes.
   */
  private limitIndex = Number.POSITIVE_INFINITY;
  /** Windows on time in a row at the ratio in use, since it was taken or since a window there that was not lone was over the ceiling. */
  private onTime = 0;
  /** What the last windows on time at the ratio in use cost, `CLIMB_WINDOWS` at most. */
  private readonly onTimeCosts: number[] = [];
  /** What the last windows at the ratio in use cost, on time or not but never lone (`LATE_MS`), `CLIMB_WINDOWS` at most. */
  private readonly stepCosts: number[] = [];
  /** The most the ratio in use has typically cost (the median of `stepCosts`) since it was taken. */
  private stepPeak = 0;
  /** A try at the step above (`CLIMB_WINDOWS`): under way until its step has held or the view has come back down. */
  private climb: 'trying' | null = null;
  /**
   * Each doubles the wait before the next try: a try that stepped back down, or a step that fell at its limit. Only a new
   * episode starts the count again, the view knocked down (`LIMIT_SPREAD`), a step up on the prediction, or whatever
   * slowed the view passing (`CLIMB_WINDOWS`): a step at its limit that holds for a while after a try and falls again is
   * tried less and less often.
   */
  private climbFails = 0;
  // Fallback (no GPU timing) state
  private probeWindows = PROBE_WINDOWS;
  private windowsSinceProbe = Number.POSITIVE_INFINITY;

  constructor(options: GovernorOptions) {
    this.steps = ratioSteps(options.displayRatio);
    this.ceilingMs = options.ceilingMs ?? 14.5;
    this.headroomMs = options.headroomMs ?? 12;
    this.cssWidth = options.cssWidth;
    this.cssHeight = options.cssHeight;
    this.startIndex = this.firstStep();
    this.index = this.startIndex;
  }

  /** The highest step that draws no more than a 4K frame at the view's size; measurements take it from there. */
  private firstStep(): number {
    const cssPixels = Math.max(1, this.cssWidth * this.cssHeight);
    let start = this.steps.length - 1;
    while (start > 0 && cssPixels * this.steps[start] * this.steps[start] > START_PIXELS) start -= 1;
    return start;
  }

  /**
   * The view has a new size in CSS pixels: start again as if the page had opened at it. What was measured at the old
   * size (frame costs, the share that follows the pixels, a step that failed) does not describe the new canvas, and a
   * view the old size had pushed down could not climb back on a GPU that clocks down while lightly loaded (`LATE_MS`):
   * a window moved from a 5K display to the MacBook Air's panel would have stayed as soft as it was on the 5K.
   */
  resize(cssWidth: number, cssHeight: number): void {
    if (cssWidth === this.cssWidth && cssHeight === this.cssHeight) return;
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.startIndex = this.firstStep();
    this.index = this.startIndex;
    this.heldIndex = -1;
    this.limitIndex = Number.POSITIVE_INFINITY;
    this.onTime = 0;
    this.onTimeCosts.length = 0;
    this.stepCosts.length = 0;
    this.stepPeak = 0;
    this.climb = null;
    this.climbFails = 0;
    this.samples.length = 0;
    this.calmWindows = 0;
    this.overCeiling = false;
    this.share = PRIOR_SHARE;
    this.learned = false;
    this.moved = null;
    this.up = null;
    this.block = null;
    this.settling = SETTLE_FRAMES;
    this.probeWindows = PROBE_WINDOWS;
    this.windowsSinceProbe = Number.POSITIVE_INFINITY;
  }

  /** The ratio to draw at now. */
  get ratio(): number {
    return this.steps[this.index];
  }

  /** What a frame that costs `cost` now is expected to cost at another ratio. */
  private predict(cost: number, toRatio: number): number {
    const k = (toRatio / this.ratio) ** 2;
    return cost * (1 - this.share + this.share * k);
  }

  private moveTo(index: number, costBefore: number): void {
    this.moved = { ratio: this.ratio, cost: costBefore };
    // Carry the share over to the new ratio until the next window measures it
    const k = (this.steps[index] / this.ratio) ** 2;
    this.share = (this.share * k) / (1 - this.share + this.share * k);
    this.index = index;
    this.samples.length = 0;
    this.calmWindows = 0;
    this.overCeiling = false;
    this.onTime = 0;
    this.onTimeCosts.length = 0;
    this.stepCosts.length = 0;
    this.stepPeak = 0;
    this.climb = null;
    this.settling = SETTLE_FRAMES;
  }

  /** A new episode: the steps that fell at their limit and the tries that failed are forgotten (`CLIMB_WINDOWS`). */
  private forgetLimits(): void {
    this.climbFails = 0;
    this.limitIndex = Number.POSITIVE_INFINITY;
  }

  /** Windows on time to wait at the ratio in use before trying the step above whatever the prediction (`CLIMB_WINDOWS`). */
  private climbWait(): number {
    // On a step a try took, on time for a few windows: on to the next
    if (this.climb === 'trying') return UP_TRIAL_WINDOWS + 1;
    // A step that held is tried again soon, unless it fell at its limit since
    const held = this.index + 1 <= this.heldIndex && this.index + 1 < this.limitIndex;
    return Math.min(CLIMB_WINDOWS_MAX, (held ? CLIMB_WINDOWS : CLIMB_WINDOWS_UNPROVEN) * 2 ** this.climbFails);
  }

  /**
   * Feed the GPU time of one frame, the ratio it was drawn at and the time its CPU work took; returns the ratio to
   * draw at from now on. Results arrive a few frames late, so a frame drawn before the last change is ignored, and
   * so are the first few frames drawn after it, which pay for the resize, and any frame the CPU stalled
   * (`CPU_STALL_MS`).
   */
  frame(gpuMs: number, atRatio: number, cpuMs = 0): number {
    if (atRatio !== this.ratio || !(gpuMs >= 0) || cpuMs > CPU_STALL_MS) return this.ratio;
    if (this.settling > 0) {
      this.settling -= 1;
      return this.ratio;
    }
    this.samples.push(gpuMs);
    if (this.samples.length < GOVERNOR_WINDOW) return this.ratio;
    // The slow frames decide: a mirror or shadow refresh every few frames must fit in a frame too
    const cost = percentile(this.samples, 0.9);
    this.samples.length = 0;
    this.judge(cost);
    return this.ratio;
  }

  private judge(cost: number): void {
    const ratio = this.ratio;
    // Close to late but not late, and the window before it at this ratio was not over the ceiling: a lone window, which
    // may have been drawn before a GPU that had clocked down came back up (see LATE_MS). It decides nothing, and it
    // teaches nothing either: read as the first window after a step up from 1.5 to 1.75, one took 0.86 of the cost for
    // following the pixels where 0.03 did, and the step to 2 then never looked affordable (review 2, F2).
    const lone = cost > this.ceilingMs && cost <= LATE_MS && !this.overCeiling;
    if (!lone) {
      // What the step typically costs, every window counted but a lone one: a fall of more than LIMIT_SPREAD from the
      // most it has cost here says whatever slowed the view has passed (CLIMB_WINDOWS). Counted, lone windows every other
      // window moved the median back and forth by more than that, and each time the step at its limit was forgotten
      // (review 5).
      this.stepCosts.push(cost);
      if (this.stepCosts.length > CLIMB_WINDOWS) this.stepCosts.shift();
      if (this.stepCosts.length === CLIMB_WINDOWS) {
        const stepTypical = percentile(this.stepCosts, 0.5);
        if (stepTypical < this.stepPeak * (1 - LIMIT_SPREAD)) {
          this.forgetLimits();
          this.stepPeak = stepTypical;
        } else if (stepTypical > this.stepPeak) {
          this.stepPeak = stepTypical;
        }
      }
    }
    if (this.moved && !lone) {
      // First window since a change (a lone one aside): the two costs either side of it say how much follows the pixels
      const before = this.moved;
      this.moved = null;
      const perRatio2 = (before.cost - cost) / (before.ratio * before.ratio - ratio * ratio);
      const share = (perRatio2 * ratio * ratio) / cost;
      if (Number.isFinite(share) && share > -SHARE_SLACK && share < 1 + SHARE_SLACK) {
        this.share = Math.min(1, Math.max(MIN_SHARE, share));
        this.learned = true;
      }
    }
    if (this.up) {
      this.up.windowsAgo += 1;
      // A step up that has held for a while was right: forget the failure that came before it
      if (this.up.windowsAgo > UP_TRIAL_WINDOWS && this.index > this.up.index) {
        if (this.block && this.block.index === this.up.index) this.block = null;
        this.up = null;
      }
    }

    if (cost > this.ceilingMs) {
      this.overCeiling = true;
      if (lone) {
        // Wait for the next window: over the ceiling too, it steps down. Nor does it break a run of windows on time
        // (CLIMB_WINDOWS): on the owner's M5 about one window in a hundred is lone, and a try that waits for 450
        // windows on time with none of them between would wait an hour, and a doubled wait for good
        this.calmWindows = 0;
        return;
      }
      this.onTime = 0;
      // Too slow: go straight to the highest step predicted to fit. If the prediction was too hopeful,
      // the next window steps down again.
      let next = this.index;
      while (next > 0) {
        next -= 1;
        if (this.predict(cost, this.steps[next]) <= this.ceilingMs) break;
      }
      if (next === this.index) {
        this.calmWindows = 0;
        return;
      }
      if (this.up && this.up.windowsAgo <= UP_TRIAL_WINDOWS && next <= this.up.index) {
        // The step up just taken did not hold. Do not try it again until the scene is clearly lighter.
        this.block = { index: this.up.index, cost: this.up.cost * RETRY_BELOW };
      }
      // How the view came down decides how soon it tries to go back up (CLIMB_WINDOWS)
      const typical = this.onTimeCosts.length > 0 ? percentile(this.onTimeCosts, 0.5) : Number.NaN;
      if (this.climb === 'trying') {
        // A try at the step above that did not hold: wait twice as long before the next
        this.climbFails += 1;
      } else if (cost > LATE_MS || cost > typical * (1 + LIMIT_SPREAD)) {
        // Knocked down, by frames that missed the display or by a jump in what they cost: what held is tried again soon
        this.forgetLimits();
      } else if (cost <= typical * (1 + LIMIT_SPREAD)) {
        // Down by a hair from what the step typically costs: it was at its limit, is no longer known to fit, and no step
        // above it will fit either
        this.limitIndex = Math.min(this.limitIndex, this.index);
        this.climbFails += 1;
      }
      this.up = null;
      this.moveTo(next, cost);
      return;
    }
    this.overCeiling = false;
    this.onTime += 1;
    this.onTimeCosts.push(cost);
    if (this.onTimeCosts.length > CLIMB_WINDOWS) this.onTimeCosts.shift();
    // A step on time for as long as a try waits has held: the view can come back to it, and a try that took it is over
    if (this.onTime >= CLIMB_WINDOWS) {
      if (this.index > this.heldIndex) this.heldIndex = this.index;
      // Held again where it fell at its limit: it fits once more, though the wait before the step above stays long
      if (this.index >= this.limitIndex) this.limitIndex = Number.POSITIVE_INFINITY;
      this.climb = null;
    }
    if (this.index >= this.steps.length - 1) return;
    const predicted = this.predict(cost, this.steps[this.index + 1]);
    const blocked = this.block !== null && this.block.index === this.index && cost >= this.block.cost;
    // Until a change of ratio has measured the share, the guess is tried out against the ceiling itself:
    // one try, right or wrong, replaces the guess with a measurement
    if (!blocked && predicted < (this.learned ? this.headroomMs : this.ceilingMs)) {
      this.calmWindows += 1;
      if (this.calmWindows >= UP_HOLD_WINDOWS) {
        this.up = { index: this.index, cost, windowsAgo: 0 };
        // Room measured above: a new episode, whatever limits and failed tries came before (CLIMB_WINDOWS)
        this.forgetLimits();
        this.moveTo(this.index + 1, cost);
        return;
      }
    } else {
      this.calmWindows = 0;
    }
    // Below where the view started or has held: now and then, try the step above whatever the prediction, since on a
    // GPU that clocks down a lower ratio reads no cheaper and no prediction can show the room above it (CLIMB_WINDOWS).
    // A step at its limit caps these tries only: a step up the prediction shows room for has measured that room, and
    // lifts the cap.
    const home = Math.min(Math.max(this.startIndex, this.heldIndex), this.limitIndex);
    if (this.index < home && this.onTime >= this.climbWait()) {
      this.up = { index: this.index, cost, windowsAgo: 0 };
      this.moveTo(this.index + 1, cost);
      this.climb = 'trying';
    }
  }

  /**
   * For a GPU that cannot time itself: feed the time between two frames and how much of it the CPU spent
   * preparing the frame. All this can see is whether frames arrive late, so it steps down when they do and
   * now and then tries a step up, waiting twice as long after each try that failed.
   */
  interval(intervalMs: number, cpuMs: number): number {
    return this.judgeInterval(intervalMs, cpuMs);
  }

  private stepTo(index: number): void {
    this.index = index;
    this.samples.length = 0;
    this.calmWindows = 0;
  }

  private judgeInterval(intervalMs: number, cpuMs: number): number {
    // A frame that is late because the CPU was busy is not helped by drawing fewer pixels
    if (!(intervalMs > 0) || cpuMs > intervalMs * 0.55) return this.ratio;
    this.samples.push(intervalMs);
    if (this.samples.length < GOVERNOR_WINDOW) return this.ratio;
    const typical = percentile(this.samples, 0.5);
    this.samples.length = 0;
    this.windowsSinceProbe += 1;
    // A try that has held was right: the next one need not wait as long
    if (this.windowsSinceProbe === 4) this.probeWindows = PROBE_WINDOWS;
    if (typical > 20) {
      if (this.index > 0) {
        if (this.windowsSinceProbe <= 3) this.probeWindows = Math.min(PROBE_WINDOWS_MAX, this.probeWindows * 2);
        this.windowsSinceProbe = Number.POSITIVE_INFINITY;
        this.stepTo(this.index - 1);
      }
      this.calmWindows = 0;
    } else if (typical <= 17.5 && this.index < this.steps.length - 1) {
      this.calmWindows += 1;
      if (this.calmWindows >= this.probeWindows) {
        this.stepTo(this.index + 1);
        this.windowsSinceProbe = 0;
      }
    } else {
      this.calmWindows = 0;
    }
    return this.ratio;
  }
}

/**
 * Times whole frames on the GPU with timer queries. Results come back a few frames later, each with the
 * tag it was started with and the CPU time it was ended with. `supported` is false where the browser does not
 * offer the queries.
 */
export class GpuFrameTimer {
  readonly supported: boolean;
  private readonly gl: WebGL2RenderingContext;
  private readonly ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private readonly pending: { query: WebGLQuery; tag: number; cpuMs: number }[] = [];
  private open: WebGLQuery | null = null;
  private openTag = 0;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.ext = typeof gl.createQuery === 'function' ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null;
    this.supported = this.ext !== null;
  }

  /** Start timing a frame. Skipped while too many earlier results are still outstanding. */
  begin(tag: number): void {
    if (!this.ext || this.open || this.pending.length >= 8) return;
    const query = this.gl.createQuery();
    if (!query) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, query);
    this.open = query;
    this.openTag = tag;
  }

  /** Stop timing the frame, noting how long its CPU work took (ms). */
  end(cpuMs = 0): void {
    if (!this.ext || !this.open) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push({ query: this.open, tag: this.openTag, cpuMs });
    this.open = null;
  }

  /** Hands every finished measurement to `sink` as (GPU milliseconds, tag, CPU milliseconds). */
  poll(sink: (gpuMs: number, tag: number, cpuMs: number) => void): void {
    if (!this.ext || this.pending.length === 0) return;
    const gl = this.gl;
    // After a disjoint event (the GPU was reset or throttled) the outstanding times mean nothing
    if (gl.getParameter(this.ext.GPU_DISJOINT_EXT)) {
      for (const p of this.pending) gl.deleteQuery(p.query);
      this.pending.length = 0;
      return;
    }
    while (this.pending.length > 0) {
      const first = this.pending[0];
      if (!gl.getQueryParameter(first.query, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(first.query, gl.QUERY_RESULT) as number;
      gl.deleteQuery(first.query);
      this.pending.shift();
      sink(ns / 1e6, first.tag, first.cpuMs);
    }
  }

  dispose(): void {
    if (this.open && this.ext) this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    if (this.open) this.gl.deleteQuery(this.open);
    for (const p of this.pending) this.gl.deleteQuery(p.query);
    this.pending.length = 0;
    this.open = null;
  }
}
