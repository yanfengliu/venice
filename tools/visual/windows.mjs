// The displays the gates measure on, and how soft the 3D view may get on each.
//
// The owner looks at Venice on high-density displays: a 5K external display and the MacBook Air's own panel,
// both at device pixel ratio 2. The 3D view picks its own pixel ratio to hold the frame rate
// (src/render/resolution.ts), so a gate that only counted frames or milliseconds could be passed by drawing a
// blurred picture. Each window therefore names the lowest ratio that still counts as a pass, and both the
// frame-rate gate (sweep.mjs) and the load gate (load.mjs) take it from here.

import { availableParallelism, loadavg } from 'node:os';

export const DEVICE_PIXEL_RATIO = 2;

export const WINDOWS = [
  { name: '5k', width: 2560, height: 1440, minRatio: 1.25 },
  { name: 'air', width: 1470, height: 956, minRatio: 1.5 },
];

/**
 * The sharpness floor for a window of this size. A listed window has its own. Any other size takes the
 * strictest floor among the listed windows that are at least as large (a smaller window is cheaper to draw,
 * so it is held to no less), and a window larger than all of them takes the most lenient.
 */
export function minRatioFor(width, height) {
  const exact = WINDOWS.find((w) => w.width === width && w.height === height);
  if (exact) return exact.minRatio;
  const atLeastAsLarge = WINDOWS.filter((w) => w.width * w.height >= width * height);
  return atLeastAsLarge.length ? Math.max(...atLeastAsLarge.map((w) => w.minRatio)) : Math.min(...WINDOWS.map((w) => w.minRatio));
}

/** One-minute load average per core. Above BUSY the machine is doing other work and every timing is inflated. */
export const BUSY = 0.5;
export const loadPerCore = () => loadavg()[0] / availableParallelism();
