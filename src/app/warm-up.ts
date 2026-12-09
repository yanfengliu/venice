// Start-up helpers that keep the page responsive: the long jobs are cut into short slices with the
// thread handed back to the browser in between, without changing what the jobs compute.

import { CONFIG } from '../sim/config.ts';
import type { Sim } from '../sim/sim.ts';

/** How long the simulation runs before the viewer sees it, so the city is already busy (s). */
export const WARM_UP_S = 12 * 60;

/**
 * Returns a function that hands the thread back to the browser for one turn, so it can paint and answer
 * input, and then resumes. A message is used rather than a frame or a timer: frames stop in a hidden tab and
 * nested timers are held to 4 ms each, and start-up should neither stall nor idle.
 */
export function createBreather(): () => Promise<void> {
  const channel = new MessageChannel();
  const waiters: (() => void)[] = [];
  channel.port1.onmessage = (): void => waiters.shift()?.();
  return () =>
    new Promise((resolve) => {
      waiters.push(resolve);
      channel.port2.postMessage(0);
    });
}

/**
 * Advances `sim` by `seconds` exactly as `sim.warmUp(seconds)` does, but in slices of at most about
 * `sliceMs` of wall time, awaiting `pause` after each slice with the fraction done so far.
 *
 * The simulation takes the same whole steps in the same order whatever the slicing, so the result is
 * identical; the wall clock only decides where the pauses fall.
 */
export async function warmUpInSlices(
  sim: Sim,
  seconds: number,
  sliceMs: number,
  pause: (fractionDone: number) => Promise<void>,
  now: () => number = () => performance.now(),
): Promise<void> {
  const total = Math.round(seconds / CONFIG.dt);
  let done = 0;
  while (done < total) {
    const sliceEnd = now() + sliceMs;
    do {
      sim.step();
      done += 1;
    } while (done < total && now() < sliceEnd);
    await pause(done / total);
  }
}
