// Print the pinned table for test/people-layer-equivalence.test.ts (run with `node test/helpers/people-pin.ts`).
// Re-pin only after an intended change to the simulation, the layout or the models, from a layer known to be correct.

import { loadHarnessAssets, runScenarios } from './people-harness.ts';

const t0 = performance.now();
const results = runScenarios(await loadHarnessAssets());
for (const r of results) {
  console.log(`  { name: '${r.name}', frames: ${r.frames}, instances: ${r.instances}, simChecksum: ${r.simChecksum}, digest: '${r.digest}' },`);
}
console.error(`${((performance.now() - t0) / 1000).toFixed(1)} s`);
