// The governor that picks the 3D view's pixel ratio (src/render/resolution.ts) is pure, so its behaviour is
// pinned here against simulated GPUs: it must find the sharpest picture that fits a frame, stay there, and
// follow the scene when the scene's cost changes.

import { describe, expect, it } from 'vitest';
import {
  CLIMB_WINDOWS,
  CLIMB_WINDOWS_MAX,
  CLIMB_WINDOWS_UNPROVEN,
  CPU_STALL_MS,
  GOVERNOR_WINDOW,
  LATE_MS,
  LIMIT_SPREAD,
  RATIO_STEPS,
  ResolutionGovernor,
  SETTLE_FRAMES,
  ratioSteps,
} from '../src/render/resolution.ts';

const CEILING = 14.5;
const HEADROOM = 12;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A GPU whose frame costs `fixed + perPixel * ratio^2` ms, a little noisy, with every fourth frame heavier. */
interface FakeGpu {
  fixed: number;
  perPixel: number;
  noise: number;
  heavyEvery: number;
  heavyExtra: number;
}

const steady = (fixed: number, perPixel: number): FakeGpu => ({ fixed, perPixel, noise: 0, heavyEvery: 0, heavyExtra: 0 });

/** What a frame costs at `ratio`, at worst (the heavy frames included): what the governor has to fit. */
const worstCost = (gpu: FakeGpu, ratio: number): number => (gpu.fixed + gpu.perPixel * ratio * ratio) * (1 + gpu.noise) + gpu.heavyExtra;

/**
 * Runs the governor against a GPU for `frames` frames, with results arriving `latency` frames late, as timer
 * queries do, and the first frames after each change of ratio costing `resize` more. `cpuAt` gives each frame's
 * CPU time (2 ms if omitted). Returns the ratio drawn at on each frame.
 */
function run(
  governor: ResolutionGovernor,
  gpuAt: (frame: number) => FakeGpu,
  frames: number,
  random: () => number,
  latency = 4,
  resize: readonly number[] = [],
  cpuAt: (frame: number) => number = () => 2,
): number[] {
  const drawn: number[] = [];
  const inFlight: { ms: number; ratio: number; cpu: number }[] = [];
  let ratio = governor.ratio;
  // Frames drawn since the ratio last changed (the view's first frames count as after a change)
  let sinceChange = 0;
  for (let f = 0; f < frames; f += 1) {
    const gpu = gpuAt(f);
    if (f > 0 && ratio !== drawn[f - 1]) sinceChange = 0;
    drawn.push(ratio);
    const jitter = 1 + (random() * 2 - 1) * gpu.noise;
    const heavy = gpu.heavyEvery > 0 && f % gpu.heavyEvery === 0 ? gpu.heavyExtra : 0;
    const resizing = resize[sinceChange] ?? 0;
    sinceChange += 1;
    inFlight.push({ ms: (gpu.fixed + gpu.perPixel * ratio * ratio) * jitter + heavy + resizing, ratio, cpu: cpuAt(f) });
    if (inFlight.length > latency) {
      const done = inFlight.shift()!;
      ratio = governor.frame(done.ms, done.ratio, done.cpu);
    }
  }
  return drawn;
}

const changes = (drawn: readonly number[]): number => drawn.reduce((n, r, i) => (i > 0 && r !== drawn[i - 1] ? n + 1 : n), 0);

/** How often the ratio turned round: went up after going down, or down after going up. */
function reversals(drawn: readonly number[]): number {
  let turns = 0;
  let last = 0;
  for (let i = 1; i < drawn.length; i += 1) {
    const dir = Math.sign(drawn[i] - drawn[i - 1]);
    if (dir === 0) continue;
    if (last !== 0 && dir !== last) turns += 1;
    last = dir;
  }
  return turns;
}

describe('pixel-ratio steps', () => {
  it('offers only ratios the display can show, always ending at the display own ratio', () => {
    expect(ratioSteps(2)).toEqual([1, 1.25, 1.5, 1.75, 2]);
    expect(ratioSteps(1)).toEqual([1]);
    expect(ratioSteps(1.5)).toEqual([1, 1.25, 1.5]);
    expect(ratioSteps(1.1)).toEqual([1, 1.1]);
    expect(ratioSteps(3)).toEqual([1, 1.25, 1.5, 1.75, 2]);
    expect(ratioSteps(0.8)).toEqual([0.8]);
    expect(ratioSteps(Number.NaN)).toEqual([1]);
    expect([...RATIO_STEPS]).toEqual([...RATIO_STEPS].sort((a, b) => a - b));
  });

  it('starts no higher than a 4K frame', () => {
    const start = (displayRatio: number, cssWidth: number, cssHeight: number): number => new ResolutionGovernor({ displayRatio, cssWidth, cssHeight }).ratio;
    expect(start(2, 2560, 1440)).toBe(1.5); // 5K display: 3840x2160 drawn
    expect(start(2, 1470, 956)).toBe(2); // MacBook Air panel: all of its pixels
    expect(start(2, 3840, 2160)).toBe(1);
    expect(start(1, 1920, 1080)).toBe(1);
    expect(start(1, 5120, 2880)).toBe(1); // never below the lowest step
  });
});

describe('resolution governor with GPU timing', () => {
  it('settles on the sharpest step that fits a frame and stays there', () => {
    const random = rng(11);
    let scenes = 0;
    for (let k = 0; k < 400; k += 1) {
      // Every mix of fixed and per-pixel cost, from a GPU that is idle at full density to one that cannot keep up at the lowest
      const gpu: FakeGpu = {
        fixed: random() * 9,
        perPixel: 0.4 + random() * 9,
        noise: random() * 0.04,
        heavyEvery: random() < 0.5 ? 4 : 0,
        heavyExtra: random() * 2.5,
      };
      const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470 + Math.floor(random() * 1100), cssHeight: 956 });
      const drawn = run(governor, () => gpu, 6000, random);
      const settled = drawn[drawn.length - 1];
      const label = `scene ${k}: fixed ${gpu.fixed.toFixed(2)} per-pixel ${gpu.perPixel.toFixed(2)} heavy ${gpu.heavyEvery ? gpu.heavyExtra.toFixed(2) : 'none'}`;

      // Stays put once settled. A step whose cost sits right at the threshold may be taken late, once;
      // what must never happen is going back and forth.
      expect(changes(drawn.slice(2000)), label).toBeLessThanOrEqual(1);
      expect(reversals(drawn.slice(1000)), label).toBe(0);
      // Gets there in a handful of moves: down to what fits, up to what is spare, and at most one try that fails
      expect(changes(drawn), label).toBeLessThanOrEqual(8);
      expect(reversals(drawn), label).toBeLessThanOrEqual(2);

      const steps = governor.steps;
      const at = steps.indexOf(settled);
      const typicalWorst = (ratio: number): number => (gpu.fixed + gpu.perPixel * ratio * ratio) * (1 + gpu.noise) + (gpu.heavyEvery ? gpu.heavyExtra : 0);
      // Fits a frame, unless even the lowest step cannot
      if (at > 0) expect(typicalWorst(settled) * (1 - 2 * gpu.noise), label).toBeLessThanOrEqual(CEILING);
      // And is not needlessly soft: it never leaves unused a step that would fit with room to spare
      if (at < steps.length - 1) expect(typicalWorst(steps[at + 1]), label).toBeGreaterThanOrEqual(HEADROOM * 0.85);
      scenes += 1;
    }
    expect(scenes).toBe(400);
  });

  it('reaches both ends: full density on a fast GPU, the lowest step on one that cannot keep up', () => {
    const fast = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    const fastRun = run(fast, () => steady(1, 2), 2000, rng(1));
    expect(fastRun[0]).toBe(1.5);
    expect(fastRun[fastRun.length - 1]).toBe(2);

    const slow = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const slowRun = run(slow, () => steady(4, 14), 2000, rng(2));
    expect(slowRun[0]).toBe(2);
    expect(slowRun[slowRun.length - 1]).toBe(1);
    // It went straight down rather than a step per second: at the lowest step within three windows
    expect(slowRun.indexOf(1)).toBeLessThanOrEqual(GOVERNOR_WINDOW * 3 + 8);
  });

  it('follows the scene: softer within a second of the view getting heavy, sharp again a few seconds after it clears', () => {
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const light = steady(2, 2.4); // 11.6 ms at full density
    const heavy = steady(2, 5.5); // 24 ms at full density, 14.4 ms at 1.5
    const drawn = run(governor, (f) => (f >= 1000 && f < 2000 ? heavy : light), 3200, rng(5));
    expect(drawn[999]).toBe(2);
    // Down within 60 frames of the heavy view arriving
    const down = drawn.findIndex((r, f) => f >= 1000 && r < 2);
    expect(down).toBeGreaterThanOrEqual(1000);
    expect(down).toBeLessThanOrEqual(1060);
    expect(worstCost(heavy, drawn[1999])).toBeLessThanOrEqual(CEILING);
    // Back at full density within about four seconds of it leaving
    const up = drawn.findIndex((r, f) => f >= 2000 && r === 2);
    expect(up).toBeGreaterThanOrEqual(2000);
    expect(up).toBeLessThanOrEqual(2000 + 300);
    expect(drawn[drawn.length - 1]).toBe(2);
  });

  it('measures how much of the cost follows the pixels, so a mostly fixed cost does not hold the picture soft', () => {
    // Shadow maps, the mirror and vertex work cost the same at any ratio. Here they are nearly all of the
    // frame: 10.1 ms at 1.5 and only 11 ms at full density, which fits. Assuming the cost follows the pixel
    // count would predict 13 ms for the last step and stop one short of it.
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    const drawn = run(governor, () => steady(9, 0.5), 3000, rng(21));
    expect(drawn[0]).toBe(1.5);
    expect(drawn[drawn.length - 1]).toBe(2);
    expect(reversals(drawn)).toBe(0);
  });

  it('does not keep retrying a step that failed', () => {
    // A cliff: above 1.5 every frame costs 80% more (a target that no longer fits a cache, say). Everything
    // measured below the cliff says the next step will fit, and it does not.
    const cliff = (ratio: number): number => (3 + 2.2 * ratio * ratio) * (ratio > 1.5 ? 1.8 : 1);
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    const random = rng(31);
    const drawn: number[] = [];
    const inFlight: { ms: number; ratio: number }[] = [];
    let ratio = governor.ratio;
    for (let f = 0; f < 20_000; f += 1) {
      drawn.push(ratio);
      inFlight.push({ ms: cliff(ratio) * (1 + (random() * 2 - 1) * 0.03), ratio });
      if (inFlight.length > 4) {
        const done = inFlight.shift()!;
        ratio = governor.frame(done.ms, done.ratio);
      }
    }
    expect(cliff(1.5)).toBeLessThan(HEADROOM);
    expect(cliff(1.75)).toBeGreaterThan(CEILING);
    expect(drawn[drawn.length - 1]).toBe(1.5);
    // One try over the cliff, at most two: never a habit
    expect(drawn.filter((r) => r > 1.5).length).toBeLessThanOrEqual(2 * (GOVERNOR_WINDOW + 8));
    expect(changes(drawn)).toBeLessThanOrEqual(4);
  });

  it('does not chase a view that flickers between light and heavy', () => {
    // Heavy for 40 frames, light for 40: no lull is long enough to be worth a sharper picture that the
    // next heavy stretch would take away again
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const light = steady(2, 1.6);
    const heavy = steady(2, 5.5);
    const drawn = run(governor, (f) => (Math.floor(f / 40) % 2 === 0 ? heavy : light), 8000, rng(41));
    expect(changes(drawn)).toBeLessThanOrEqual(3);
    expect(changes(drawn.slice(1000))).toBe(0);
    expect(worstCost(heavy, drawn[drawn.length - 1])).toBeLessThanOrEqual(CEILING);
  });

  it('ignores results for frames drawn before the last change, and nonsense', () => {
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    expect(governor.ratio).toBe(2);
    // A flood of terrible timings, but for another ratio: nothing to do with what is drawn now
    for (let i = 0; i < 500; i += 1) expect(governor.frame(80, 1.5)).toBe(2);
    for (let i = 0; i < 500; i += 1) expect(governor.frame(Number.NaN, 2)).toBe(2);
    // The same timings for the ratio in use do count, once the view's first frames have passed
    let ratio = 2;
    for (let i = 0; i < SETTLE_FRAMES + GOVERNOR_WINDOW - 1; i += 1) ratio = governor.frame(80, 2);
    expect(ratio).toBe(2);
    ratio = governor.frame(80, 2);
    expect(ratio).toBe(1);
  });

  it('judges a new ratio by the frames after the resize, not by the resize', () => {
    // On the owner's GPU the first frames at a new ratio pay for resizing the canvas and every target: over
    // San Marco 20.6, 17.3, 14.9 and 16.8 ms before settling at 9.7 (11.7 on the frames that refresh the
    // mirror). Judged with them, the step to 1.25 that fits was taken for one that failed and barred.
    const RESIZE = [11, 7.6, 5.2, 7.1];
    const sanMarco: FakeGpu = { fixed: 2, perPixel: 6.1, noise: 0.01, heavyEvery: 4, heavyExtra: 2 };
    expect(worstCost(sanMarco, 1.25)).toBeLessThan(CEILING);
    expect(worstCost(sanMarco, 1.5)).toBeGreaterThan(CEILING);
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    const drawn = run(governor, () => sanMarco, 3000, rng(5), 4, RESIZE);
    expect(drawn[drawn.length - 1]).toBe(1.25);
    expect(drawn.slice(300).every((r) => r === 1.25), 'never softer than what fits once settled').toBe(true);

    // And across every kind of scene, the resize changes nothing about where the governor settles
    const random = rng(17);
    for (let k = 0; k < 200; k += 1) {
      const gpu: FakeGpu = {
        fixed: random() * 9,
        perPixel: 0.4 + random() * 9,
        noise: random() * 0.04,
        heavyEvery: random() < 0.5 ? 4 : 0,
        heavyExtra: random() * 2.5,
      };
      const cssWidth = 1470 + Math.floor(random() * 1100);
      const seed = Math.floor(random() * 1e9);
      const calm = run(new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight: 956 }), () => gpu, 6000, rng(seed));
      const resized = run(new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight: 956 }), () => gpu, 6000, rng(seed), 4, RESIZE);
      const label = `scene ${k}: fixed ${gpu.fixed.toFixed(2)} per-pixel ${gpu.perPixel.toFixed(2)}`;
      expect(resized[resized.length - 1], label).toBe(calm[calm.length - 1]);
      expect(reversals(resized), label).toBeLessThanOrEqual(2);
      expect(reversals(resized.slice(1000)), label).toBe(0);
    }
  });

  // San Marco at 60x on a 2560x1440 window at DPR 2: 11.5 ms at 1.25, 14.8 at 1.5, which does not fit
  const sanMarcoFast = steady(4, 4.8);
  /** The same scene with every frame's GPU time doubled, from frame `from` for `frames` frames. */
  const doubled =
    (from: number, frames: number) =>
    (f: number): FakeGpu =>
      f >= from && f < from + frames ? { ...sanMarcoFast, fixed: 8, perPixel: 9.6 } : sanMarcoFast;

  it('does not take a stall on the CPU for the cost of the picture', () => {
    // A second of 100 ms frames, as a deoptimised crowd update gave over San Marco at 60x (2026-12-09): the GPU,
    // idle while it waited, clocks down and each of those frames costs it twice its usual time
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    const stalled = (f: number): boolean => f >= 2000 && f < 2010;
    const drawn = run(governor, doubled(2000, 10), 4000, rng(8), 4, [], (f) => (stalled(f) ? 100 : 2));
    expect(drawn[1999]).toBe(1.25);
    expect(drawn.slice(1999).every((r) => r === 1.25)).toBe(true);
    // The same frames with an ordinary CPU time are judged: that is what makes this test bite
    const judged = run(new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 }), doubled(2000, 10), 4000, rng(8));
    expect(Math.min(...judged.slice(2000, 2200))).toBe(1);
    expect(100).toBeGreaterThan(CPU_STALL_MS);
  });

  it('comes back after a spike it cannot explain, instead of learning that all of the cost follows the pixels', () => {
    // Ten frames at twice the cost with nothing to show why (another program on the GPU, say). Stepping down
    // for them is fair; staying down once they have passed is not.
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    const drawn = run(governor, doubled(2000, 10), 4000, rng(9));
    expect(drawn[1999]).toBe(1.25);
    expect(Math.min(...drawn.slice(2000, 2200))).toBe(1);
    const back = drawn.findIndex((r, f) => f > 2010 && r === 1.25 && drawn[f - 1] === 1);
    expect(back).toBeGreaterThan(2010);
    expect(back).toBeLessThanOrEqual(2010 + 360);
    expect(drawn.slice(back).every((r) => r === 1.25)).toBe(true);
  });

  it('judges by the slow frames, so a refresh every fourth frame has to fit too', () => {
    // 9 ms most frames, 16 ms every fourth: the average fits a frame, the heavy frames do not
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const gpu: FakeGpu = { fixed: 1, perPixel: 2, noise: 0, heavyEvery: 4, heavyExtra: 7 };
    const drawn = run(governor, () => gpu, 1500, rng(3));
    expect(drawn[drawn.length - 1]).toBeLessThan(2);
  });

  // A GPU that clocks down while lightly loaded, as Apple's do: a frame reads about the same time at any ratio (on the
  // owner's M5, 10 to 12 ms on a 1470x956 window at ratio 1 and at 2, 2026-12-10), so a step down buys nothing the
  // governor can see, and no step up ever looks affordable.
  const clockedDown: FakeGpu = { fixed: 11.2, perPixel: 0.2, noise: 0.03, heavyEvery: 0, heavyExtra: 0 };
  /** Frames drawn before the clock comes back up: over the ceiling, but on time. */
  const clockLag: FakeGpu = { ...clockedDown, fixed: 14.8 };
  /** Five slow frames every 20 s: enough to take one window, and only one, just over the ceiling. */
  const lagging = (f: number): FakeGpu => (f % 1200 >= 600 && f % 1200 < 605 ? clockLag : clockedDown);

  it('holds the picture on a GPU that clocks down: a lone window just over the ceiling, every frame on time, does not soften it', () => {
    // On the owner's M5, 3 of 316 windows of the frame-rate gate read 14.5 to 15 ms, never two in a row, and every
    // frame was on time; each stepped the view down for good, from 1.75 on the 5K window to 1 on the MacBook Air's
    expect(worstCost(clockLag, 2)).toBeGreaterThan(CEILING);
    expect(worstCost(clockLag, 2)).toBeLessThan(LATE_MS);
    for (const [cssWidth, cssHeight, start] of [
      [1470, 956, 2],
      [2560, 1440, 1.5],
    ]) {
      const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight });
      const drawn = run(governor, lagging, 12_000, rng(61));
      expect(drawn.filter((r) => r !== start).length, `${cssWidth}x${cssHeight}`).toBe(0);
    }

    // Two such windows in a row are a scene that has got heavier: that still steps down, within three windows
    const heavier = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const drawn = run(heavier, (f) => (f >= 3000 ? clockLag : clockedDown), 3400, rng(62));
    expect(drawn[2999]).toBe(2);
    const down = drawn.findIndex((r, f) => f >= 3000 && r < 2);
    expect(down).toBeGreaterThan(3000);
    expect(down).toBeLessThanOrEqual(3000 + 3 * GOVERNOR_WINDOW + 8);
    // And slow frames that would miss the display step down at once, alone or not
    const late: FakeGpu = { ...clockedDown, fixed: 17 };
    expect(worstCost(late, 1)).toBeGreaterThan(LATE_MS);
    const once = run(new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 }), (f) => (f >= 3000 && f < 3005 ? late : clockedDown), 3400, rng(63));
    expect(Math.min(...once.slice(3000))).toBeLessThan(2);
  });

  it('learns nothing from a lone window just over the ceiling, wherever it falls after a step up', () => {
    // Review 2, F2: read as the first window after a step up from 1.5 to 1.75, such a window measured 0.86 of the cost
    // as following the pixels where 0.03 does. Ratio 2, at 11.6 ms, then looked like 14.5 ms, past the headroom, and the
    // view stayed at 1.75 for good. Five slow frames, every frame on time, slid across the three windows after the step.
    const cost = (r: number): number => 11.2 + 0.1 * r * r;
    const lag = 14.8;
    expect(lag).toBeGreaterThan(CEILING);
    expect(lag).toBeLessThan(LATE_MS);
    for (let offset = 0; offset <= 3 * GOVERNOR_WINDOW; offset += 1) {
      const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
      let ratio = governor.ratio;
      let stepped = -1;
      for (let f = 0; f < 3000; f += 1) {
        if (stepped < 0 && ratio === 1.75) stepped = f;
        const slow = stepped >= 0 && f >= stepped + offset && f < stepped + offset + 5;
        ratio = governor.frame(slow ? lag : cost(ratio), ratio);
      }
      expect(stepped, `offset ${offset}`).toBeGreaterThan(0);
      expect(ratio, `offset ${offset}`).toBe(2);
    }
  });

  /** How a slow stretch can read on such a GPU: the stretch's frame cost, and what it is. */
  const stretches: [string, FakeGpu][] = [
    ['twice the cost at every ratio', { ...clockedDown, fixed: 22.4, perPixel: 0.4 }],
    ['a cost no ratio changes', { ...clockedDown, fixed: 20, perPixel: 0 }],
    // The view finds a lower ratio on time while it lasts, and every try at the ratio above fails until it ends
    ['a cost that follows the pixels', { ...clockedDown, fixed: 6, perPixel: 4 }],
    // Every frame still on time, but each window a quarter over what the step typically cost: knocked down, not at its limit
    ['a few milliseconds more', { ...clockedDown, fixed: 14.2 }],
  ];
  const SECOND = 60;
  const MINUTE = 60 * SECOND;

  /** Every step up from frame `from` on: the frame it came, how many frames the view stayed above where it came from. */
  function stepsUp(drawn: readonly number[], from: number): { at: number; frames: number }[] {
    const out: { at: number; frames: number }[] = [];
    for (let f = Math.max(1, from); f < drawn.length; f += 1) {
      if (drawn[f] <= drawn[f - 1]) continue;
      let g = f;
      while (g < drawn.length && drawn[g] > drawn[f - 1]) g += 1;
      out.push({ at: f, frames: g - f });
    }
    return out;
  }

  it('climbs back after a slow stretch to where a fresh page holds, though a lower ratio reads no cheaper', () => {
    // 2026-12-10, the frame-rate gate: a macOS XProtect scan beside the page stepped the 5K window's view from 1.5 to 1
    // in each of three loads, and it stayed at 1. On a GPU that clocks down the frames read the same at 1 as at 1.5, so
    // no prediction from 1 ever showed room to climb, and the view stayed soft for as long as the page was open. Outside
    // the stretch, a lone window every 20 s, as such a GPU reads now and then (on the owner's M5, one window in 100 to 200).
    for (const [cssWidth, cssHeight, home] of [
      [1470, 956, 2],
      [2560, 1440, 1.5],
    ]) {
      for (const [kind, stretch] of stretches) {
        for (const seconds of [1, 10, 120]) {
          const from = 60 * SECOND;
          const to = from + seconds * SECOND;
          const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight });
          const drawn = run(governor, (f) => (f >= from && f < to ? stretch : lagging(f)), to + (seconds + 60) * SECOND, rng(81));
          const label = `${cssWidth}x${cssHeight}, ${seconds} s of ${kind}`;
          expect(drawn[from - 1], label).toBe(home);
          // The stretch stepped the view down, as it should
          expect(Math.min(...drawn.slice(from, to + SECOND)), label).toBeLessThan(home);
          // And once it has passed, the view is back where it was within the stretch's own length and 20 s, and stays
          let lastAway = drawn.length - 1;
          while (lastAway >= 0 && drawn[lastAway] === home) lastAway -= 1;
          expect(lastAway + 1, label).toBeGreaterThan(to);
          expect(lastAway + 1, label).toBeLessThanOrEqual(to + (seconds + 20) * SECOND);
        }
      }
    }
  });

  it('climbs to where a fresh page starts once a slow stretch it opened in has passed, trying that only every few minutes', () => {
    // A page that opens during a slow stretch never holds the step it starts at, which may be more than the GPU can draw
    // at all, so that step is tried only after CLIMB_WINDOWS_UNPROVEN windows on time; once a try holds, the next follows.
    // A lone window every 20 s after the stretch neither counts towards that wait nor starts it again.
    for (const [cssWidth, cssHeight, start] of [
      [1470, 956, 2],
      [2560, 1440, 1.5],
    ]) {
      for (const [kind, stretch] of stretches) {
        for (const seconds of [10, 120]) {
          const to = seconds * SECOND;
          const drawn = run(new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight }), (f) => (f < to ? stretch : lagging(f)), to + 10 * MINUTE, rng(91));
          const label = `${cssWidth}x${cssHeight}, opened in ${seconds} s of ${kind}`;
          const down = drawn.findIndex((r) => r < start);
          expect(down, label).toBeGreaterThan(0);
          // Not tried before the wait for a step that never held: a GPU that cannot draw it is spared a try every 10 s
          const first = stepsUp(drawn, down)[0];
          expect(first.at - down, label).toBeGreaterThanOrEqual(CLIMB_WINDOWS_UNPROVEN * GOVERNOR_WINDOW);
          // And back where it started within that wait of the stretch's end, its steps one after another, and there it stays
          let lastAway = drawn.length - 1;
          while (lastAway >= 0 && drawn[lastAway] === start) lastAway -= 1;
          expect(lastAway + 1, label).toBeLessThanOrEqual(to + CLIMB_WINDOWS_UNPROVEN * GOVERNOR_WINDOW + 20 * SECOND);
          expect(lastAway + 1 - first.at, label).toBeLessThanOrEqual(10 * SECOND);
        }
      }
    }
  });

  it('tries a step that does not fit less and less often, and briefly', () => {
    // A step the view started at that the GPU cannot hold (1.5 on the 5K window at 14.8 ms, over the ceiling but on time):
    // tried every few minutes at first, then every eleven
    const never = run(new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 }), () => steady(4, 4.8), 60 * MINUTE, rng(92));
    expect(never[never.length - 1]).toBe(1.25);
    const settled = never.indexOf(1.25);
    const tries = stepsUp(never, settled);
    expect(tries.length).toBeGreaterThanOrEqual(4);
    expect(tries.length).toBeLessThanOrEqual(7);
    expect(tries[0].at - settled).toBeGreaterThanOrEqual(CLIMB_WINDOWS_UNPROVEN * GOVERNOR_WINDOW);
    const gaps = tries.slice(1).map((t, i) => t.at - tries[i].at);
    for (let i = 1; i < gaps.length; i += 1) expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1] - GOVERNOR_WINDOW);
    expect(gaps[gaps.length - 1]).toBeGreaterThanOrEqual(CLIMB_WINDOWS_MAX * GOVERNOR_WINDOW);
    // Each try lasts as long as two windows take to judge it, and all of them a fraction of a percent of the hour
    for (const t of tries) expect(t.frames).toBeLessThanOrEqual(SETTLE_FRAMES + 2 * GOVERNOR_WINDOW + 8);
    expect(tries.reduce((n, t) => n + t.frames, 0) / (never.length - settled)).toBeLessThan(0.002);

    // A step that held, in a scene that then stays heavier: tried again after about 10 s, then twice as long after each
    // try that fails, up to the same eleven minutes
    const from = MINUTE;
    const heavier = run(new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 }), (f) => (f < from ? steady(2, 2.4) : steady(2, 5.5)), 60 * MINUTE, rng(94));
    expect(heavier[from - 1]).toBe(2);
    expect(worstCost(steady(2, 5.5), heavier[heavier.length - 1])).toBeLessThanOrEqual(CEILING);
    // The first try comes about 10 s after the fall (here it finds 1.5, which the prediction had passed over, and stays)
    const ups = stepsUp(heavier, from);
    expect(ups[0].at - from).toBeLessThanOrEqual((CLIMB_WINDOWS + 4) * GOVERNOR_WINDOW);
    const failed = ups.filter((t) => t.at + t.frames < heavier.length);
    expect(failed.length).toBeGreaterThanOrEqual(8);
    expect(failed.length).toBeLessThanOrEqual(12);
    const waits = failed.slice(1).map((t, i) => t.at - failed[i].at);
    for (let i = 1; i < waits.length; i += 1) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1] - GOVERNOR_WINDOW);
    expect(waits[waits.length - 1]).toBeGreaterThanOrEqual(CLIMB_WINDOWS_MAX * GOVERNOR_WINDOW);
    for (const t of failed) expect(t.frames).toBeLessThanOrEqual(SETTLE_FRAMES + GOVERNOR_WINDOW + 8);
    expect(failed.reduce((n, t) => n + t.frames, 0) / (heavier.length - from)).toBeLessThan(0.005);
  });

  it('tries a step that fell at its limit only every few minutes, and nothing above it', () => {
    // A step whose slowest frames sit at the ceiling (1.5 at 13.8 ms, 3.3 % noise, 0.38 ms more every fourth frame) falls
    // now and then by a hair, its frames on time: the random scene 308 of the first test. Tried again every 10 s, it went
    // back and forth; tried with the step above it, that one missed frames each time.
    const atLimit: FakeGpu = { fixed: 8.05, perPixel: 2.56, noise: 0.0326, heavyEvery: 4, heavyExtra: 0.38 };
    expect(worstCost(atLimit, 1.5)).toBeGreaterThan(CEILING);
    expect(worstCost(atLimit, 1.5)).toBeLessThan(CEILING * (1 + LIMIT_SPREAD));
    expect(worstCost(atLimit, 1.75)).toBeGreaterThan(LATE_MS);
    // On the 5K window the view starts at 1.5 and never goes above it. On a 1530x956 window it starts at 2: 1.75 is then
    // a step towards a start that never held, tried once after a few minutes like any such (the test before this one),
    // and once 1.5 has fallen at its limit nothing above it is tried: when 1.5 holds again the step above waits as long
    // as one never held, and here 1.5 falls again within minutes
    for (const [cssWidth, cssHeight, start] of [
      [2560, 1440, 1.5],
      [1530, 956, 2],
    ]) {
      for (const seed of [95, 96, 97]) {
        const drawn = run(new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight }), () => atLimit, 60 * MINUTE, rng(seed));
        const label = `${cssWidth}x${cssHeight}, seed ${seed}`;
        expect(drawn[0], label).toBe(start);
        const falls: number[] = [];
        for (let f = 1; f < drawn.length; f += 1) if (drawn[f - 1] === 1.5 && drawn[f] < 1.5) falls.push(f);
        expect(falls.length, label).toBeGreaterThan(0);
        const above = (from: number): number => drawn.slice(from).reduce((top, r) => Math.max(top, r), 0);
        expect(above(start === 1.5 ? 0 : falls[0]), label).toBe(1.5);
        expect(changes(drawn.slice(drawn.indexOf(1.5))), label).toBeLessThanOrEqual(12);
        // Every fall at the limit waits a few minutes before the step is tried again
        for (const f of falls) {
          const back = drawn.indexOf(1.5, f);
          if (back > 0) expect(back - f, `${label}, fall at ${(f / MINUTE).toFixed(1)} min`).toBeGreaterThanOrEqual(CLIMB_WINDOWS_UNPROVEN * GOVERNOR_WINDOW);
        }
      }
    }
  });

  it('climbs back after a load that came on gradually, though each step it left seemed at its limit', () => {
    // Review 4: a load beside the page that rose over a minute, every frame on time, took the view down a step at a time,
    // each fall by a hair from what that step had come to cost: at its limit, as far as the governor could tell. Once the
    // load had gone the view stayed at 1.25, the lowest step that had so fallen, for as long as the page was open.
    const from = MINUTE;
    for (const [cssWidth, cssHeight, home] of [
      [1470, 956, 2],
      [2560, 1440, 1.5],
    ]) {
      // Each frame longer by `extra` ms, rising over `rise` s, held for `hold` s, and gone over `fall` s or at once
      for (const [extra, rise, hold, fall] of [
        [3.5, 60, 120, 60],
        [3.5, 60, 0, 0],
        [3, 120, 300, 120],
      ]) {
        const loaded = (f: number): number => {
          const t = (f - from) / SECOND;
          if (t < rise) return t < 0 ? 0 : (extra * t) / rise;
          if (t < rise + hold) return extra;
          return t < rise + hold + fall ? extra * (1 - (t - rise - hold) / fall) : 0;
        };
        expect(worstCost({ ...clockedDown, fixed: clockedDown.fixed + extra }, 2)).toBeLessThan(LATE_MS);
        const end = from + (rise + hold + fall) * SECOND;
        // Under the load the GPU stays clocked up, and no window lags
        const gpuAt = (f: number): FakeGpu => (loaded(f) > 0 ? { ...clockedDown, fixed: clockedDown.fixed + loaded(f) } : lagging(f));
        const drawn = run(new ResolutionGovernor({ displayRatio: 2, cssWidth, cssHeight }), gpuAt, end + 10 * MINUTE, rng(101));
        const label = `${cssWidth}x${cssHeight}, ${extra} ms more over ${rise} s, for ${hold} s, gone over ${fall} s`;
        expect(drawn[from - 1], label).toBe(home);
        expect(drawn.slice(from, end).reduce((low, r) => Math.min(low, r), 2), label).toBeLessThanOrEqual(1.25);
        // Back within 30 s of the load's end, and there it stays
        let lastAway = drawn.length - 1;
        while (lastAway >= 0 && drawn[lastAway] === home) lastAway -= 1;
        expect(lastAway + 1, label).toBeLessThanOrEqual(end + 30 * SECOND);
      }
    }
  });

  it('lifts a step at its limit once the scene is lighter', () => {
    // Review 4: a step that fell at its limit capped the tries until the view was knocked down, which in a scene that then
    // got lighter nothing did. On the 1530x956 window of the test before the last, the view stayed at 1.5 or 1.75 and
    // never came back to 2, where a page opened at that size starts.
    const atLimit: FakeGpu = { fixed: 8.05, perPixel: 2.56, noise: 0.0326, heavyEvery: 4, heavyExtra: 0.38 };
    const from = 10 * MINUTE;
    const lighter: [string, FakeGpu, number][] = [
      // The prediction sees room and takes the view up, a new episode; 2, never held at this size, is tried after its wait
      ['a cost that follows the pixels', { fixed: 6, perPixel: 1.5, noise: 0.03, heavyEvery: 0, heavyExtra: 0 }, CLIMB_WINDOWS_UNPROVEN * GOVERNOR_WINDOW + MINUTE],
      // Nothing shows it: 1.5 holds again when next tried, which lifts its limit, and 2 follows after the long wait
      ['the same cost at every ratio', { fixed: 12.3, perPixel: 0.1, noise: 0.03, heavyEvery: 0, heavyExtra: 0 }, 2 * CLIMB_WINDOWS_MAX * GOVERNOR_WINDOW + 4 * MINUTE],
    ];
    for (const [kind, gpu, within] of lighter) {
      expect(worstCost(gpu, 2), kind).toBeLessThan(HEADROOM * 1.1);
      for (const seed of [95, 96, 97]) {
        const drawn = run(new ResolutionGovernor({ displayRatio: 2, cssWidth: 1530, cssHeight: 956 }), (f) => (f < from ? atLimit : gpu), from + 30 * MINUTE, rng(seed));
        const label = `${kind}, seed ${seed}`;
        // Below 2 when the scene changed, 1.5 having fallen at its limit
        expect(drawn[from - 1], label).toBeLessThanOrEqual(1.5);
        let lastAway = drawn.length - 1;
        while (lastAway >= 0 && drawn[lastAway] === 2) lastAway -= 1;
        expect(lastAway + 1 - from, label).toBeLessThanOrEqual(within);
      }
    }
  });

  it('takes no lone window for a sign that whatever slowed the view has passed', () => {
    // Review 5: what a step typically costs counted every window, lone ones too. Below a step at its limit, windows that
    // went lone (just over the ceiling, every frame on time) every other window moved that median back and forth by more
    // than LIMIT_SPREAD, and each time the limit and the failed tries were forgotten: the step at its limit was tried
    // every few seconds, where it should wait minutes. Fed window by window, so that each is lone or on time throughout.
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    let ratio = governor.ratio;
    expect(ratio).toBe(1.5);
    let sinceChange = 0;
    let fell = -1;
    const tries: number[] = [];
    const cost = (window: number): number => {
      // Held at 1.5, typically 14.2 ms, until two windows of 14.6 ms take it down by a hair: at its limit
      if (fell < 0) return window < 40 ? 14.2 : 14.6;
      // Tried again, 1.5 falls again the same way; below it, every other window is lone
      if (ratio >= 1.5) return 14.6;
      return window % 2 === 0 ? 12 : 14.8;
    };
    const frames = 2100 * GOVERNOR_WINDOW;
    for (let f = 0; f < frames; f += 1) {
      const next = governor.frame(cost(Math.floor((sinceChange - SETTLE_FRAMES) / GOVERNOR_WINDOW)), ratio);
      sinceChange += 1;
      if (next === ratio) continue;
      if (fell < 0) fell = f;
      else if (next > ratio) tries.push(f);
      ratio = next;
      sinceChange = 0;
    }
    expect(fell).toBeGreaterThan(0);
    // The first try after the long wait, and the next after twice as long, beyond these 2000 windows
    expect(tries.length).toBeGreaterThan(0);
    expect(tries.length).toBeLessThanOrEqual(2);
    expect(tries[0] - fell).toBeGreaterThanOrEqual(CLIMB_WINDOWS_UNPROVEN * GOVERNOR_WINDOW);
  });

  it('starts again at a new view size, as if the page had opened at it', () => {
    // On a 5K window the view settles where that window's cost allows; moved to the MacBook Air's panel it starts at
    // full density, and on a GPU that clocks down it stays there, where carried over it stayed as soft as on the 5K
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 2560, cssHeight: 1440 });
    run(governor, () => steady(4, 14), 600, rng(71));
    expect(governor.ratio).toBe(1);
    governor.resize(1470, 956);
    expect(governor.ratio).toBe(2);
    const drawn = run(governor, lagging, 6000, rng(72));
    expect(drawn.every((r) => r === 2)).toBe(true);
    // The same size again changes nothing: the window was not resized
    run(governor, () => steady(4, 14), 600, rng(73));
    expect(governor.ratio).toBe(1);
    governor.resize(1470, 956);
    expect(governor.ratio).toBe(1);
  });
});

describe('resolution governor without GPU timing', () => {
  /** Frames arrive every 16.7 ms while the GPU keeps up, every 33.3 ms once the cost passes a frame. */
  const intervalAt = (gpu: FakeGpu, ratio: number): number => (gpu.fixed + gpu.perPixel * ratio * ratio <= 15.5 ? 16.7 : 33.3);

  it('steps down while frames arrive late, and does not for a busy CPU', () => {
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const gpu = steady(2, 5.5); // fits at 1.5 and below
    let ratio = governor.ratio;
    for (let f = 0; f < 600; f += 1) ratio = governor.interval(intervalAt(gpu, ratio), 3);
    expect(ratio).toBe(1.5);

    // The same late frames, but the CPU took most of each: fewer pixels would not help, so nothing moves
    const busy = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    for (let f = 0; f < 5000; f += 1) expect(busy.interval(33.3, 25)).toBe(2);
    for (let f = 0; f < 100; f += 1) expect(busy.interval(Number.NaN, 0)).toBe(2);
  });

  it('tries a step up now and then, and waits twice as long after each try that failed', () => {
    const governor = new ResolutionGovernor({ displayRatio: 2, cssWidth: 1470, cssHeight: 956 });
    const gpu = steady(2, 5.5);
    let ratio = governor.ratio;
    const tries: number[] = [];
    let above = 0;
    const frames = 400_000;
    for (let f = 0; f < frames; f += 1) {
      const next = governor.interval(intervalAt(gpu, ratio), 3);
      if (next > ratio) tries.push(f);
      if (ratio > 1.5) above += 1;
      ratio = next;
    }
    expect(ratio).toBe(1.5);
    // It keeps trying, but the tries thin out: each gap at least as long as the one before, the last many times the first
    expect(tries.length).toBeGreaterThanOrEqual(4);
    expect(tries.length).toBeLessThanOrEqual(16);
    const gaps = tries.slice(1).map((t, i) => t - tries[i]);
    for (let i = 1; i < gaps.length; i += 1) expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1]);
    expect(gaps[gaps.length - 1]).toBeGreaterThanOrEqual(gaps[0] * 4);
    // Almost none of the time is spent at a ratio the GPU cannot hold
    expect(above / frames).toBeLessThan(0.01);

    // When the scene really did get lighter, the try sticks
    const light = steady(2, 2.4);
    for (let f = 0; f < 60_000; f += 1) ratio = governor.interval(intervalAt(light, ratio), 3);
    expect(ratio).toBe(2);
  });
});
