// Print the pinned checksums for test/startup-equivalence.test.ts (run with `node test/helpers/startup-pin.ts`).
// Re-pin only after an intended change to what the simulation does, never to make a start-up speed change pass: the
// start-up indexes are held to their plain computations by that file's second half, whatever is pinned here.

import { Sim } from '../../src/sim/sim.ts';
import { simAt, WARM_UP_S } from '../../src/sim/start.ts';
import { loadDiskLayout } from './layout.ts';

const CLOCKS = [
  ['11:30', '11.5 * 3600', 11.5 * 3600],
  ['08:30', '8.5 * 3600', 8.5 * 3600],
  ['19:00', '19 * 3600', 19 * 3600],
] as const;

const layout = await loadDiskLayout();
const t0 = performance.now();
for (const seed of [7, 1, 2, 3]) {
  for (const [label, expr, clockS] of CLOCKS) {
    for (const weather of ['clear', 'acqua-alta'] as const) {
      const sim = simAt(layout, { seed, clockS, weather, moseMode: 'auto' });
      const a = sim.checksum();
      for (let k = 0; k < 3600; k += 1) sim.step();
      console.log(`  [${seed}, '${label}', ${expr}, '${weather}', ${a}, ${sim.checksum()}],`);
    }
  }
}
const constructed = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - WARM_UP_S, weather: 'clear', moseMode: 'auto' });
console.log(`const PINNED_CONSTRUCTED_CHECKSUM = ${constructed.checksum()};`);
console.error(`${((performance.now() - t0) / 1000).toFixed(1)} s`);
