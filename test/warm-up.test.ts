// Start-up warms the simulation up in short slices so the page stays responsive. The slicing must not
// change the simulation: the viewer's Venice has to be the one the tests and the determinism checksums know.

import { beforeAll, describe, expect, it } from 'vitest';
import { WARM_UP_S, warmUpInSlices } from '../src/app/warm-up.ts';
import type { Layout } from '../src/shared/layout.ts';
import { CONFIG } from '../src/sim/config.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

let layout: Layout;

beforeAll(async () => {
  layout = await loadDiskLayout();
}, 120_000);

/** The app's default start: seed 7, the clock at 11:30, the simulation begun WARM_UP_S earlier. */
const coldSim = (): Sim => new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - WARM_UP_S, weather: 'clear', moseMode: 'auto' });

/** A wall clock that jumps ahead by the next entry of `ticks` (ms) every time it is read. */
function fakeClock(ticks: readonly number[]): () => number {
  let t = 1000;
  let i = 0;
  return () => {
    t += ticks[i % ticks.length];
    i += 1;
    return t;
  };
}

describe('sliced simulation warm-up', () => {
  it('leaves exactly the simulation that one uninterrupted warm-up leaves, however the slices fall', async () => {
    const whole = coldSim();
    whole.warmUp(WARM_UP_S - 1);

    // Irregular clocks: slices of one step, of a few steps and of many, in a pattern unrelated to the step count
    const clocks: [string, readonly number[], number][] = [
      ['every step its own slice', [50], 40],
      ['irregular slices', [3, 11, 1, 29, 7, 2, 43, 5, 17, 1, 1, 61], 40],
      ['long slices', [1, 2, 1, 3], 40],
    ];
    for (const [name, ticks, sliceMs] of clocks) {
      const sliced = coldSim();
      const fractions: number[] = [];
      await warmUpInSlices(
        sliced,
        WARM_UP_S - 1,
        sliceMs,
        (done) => {
          fractions.push(done);
          return Promise.resolve();
        },
        fakeClock(ticks),
      );
      expect(sliced.steps, name).toBe(whole.steps);
      expect(sliced.time, name).toBe(whole.time);
      expect(sliced.checksum(), name).toBe(whole.checksum());
      // It really was cut up, it reported progress that only grows, and it finished
      expect(fractions.length, name).toBeGreaterThan(5);
      for (let i = 1; i < fractions.length; i += 1) expect(fractions[i], name).toBeGreaterThan(fractions[i - 1]);
      expect(fractions[fractions.length - 1], name).toBe(1);
    }
    expect(whole.steps).toBe(Math.round((WARM_UP_S - 1) / CONFIG.dt));
    // The warm-up did something: a city that has been running differs from one that has not
    expect(whole.checksum()).not.toBe(coldSim().checksum());
  }, 240_000);

  it('takes one step per slice at the least, and none when there is nothing to warm up', async () => {
    const sim = coldSim();
    let pauses = 0;
    // A clock that is always past the deadline: every slice still has to make progress
    await warmUpInSlices(sim, 5, 0, () => {
      pauses += 1;
      return Promise.resolve();
    }, fakeClock([1000]));
    expect(sim.steps).toBe(Math.round(5 / CONFIG.dt));
    expect(pauses).toBe(sim.steps);

    const idle = coldSim();
    let idlePauses = 0;
    await warmUpInSlices(idle, 0, 40, () => {
      idlePauses += 1;
      return Promise.resolve();
    });
    expect(idle.steps).toBe(0);
    expect(idlePauses).toBe(0);
  }, 240_000);
});
