// CPU timing of PeopleLayer.update at the 13:30 peak in the app's 60 fps cadence (run with `node test/helpers/people-bench.ts`).
// One capturePrev + stepMove every sixth frame, alpha sweeping 1/6..1, exactly as src/app/main.ts drives the layer at 1x.

import { PeopleLayer } from '../../src/render/dynamic/people-layer.ts';
import { CONFIG } from '../../src/sim/config.ts';
import { loadHarnessAssets, peakSim } from './people-harness.ts';

const SUBSTEPS = Number(process.argv[2] ?? 100);
const WARM_SUBSTEPS = 30;

function stats(ms: number[]): string {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number): number => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return `median ${at(0.5).toFixed(2)} ms, p95 ${at(0.95).toFixed(2)} ms, max ${s[s.length - 1].toFixed(2)} ms, mean ${mean.toFixed(2)} ms (${s.length} frames)`;
}

const assets = await loadHarnessAssets();
const layer = new PeopleLayer(assets.models, assets.layout, assets.atlas);
const t0 = performance.now();
const sim = peakSim(assets.layout, layer);
console.log(`peak sim ready in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${sim.people.people.length} people, ${layer.renderedCount().people} drawn`);

let anim = 0;
const run = (subSteps: number, all: number[] | null, first: number[] | null, rest: number[] | null): void => {
  for (let s = 0; s < subSteps; s += 1) {
    layer.capturePrev();
    sim.stepMove();
    for (let f = 1; f <= 6; f += 1) {
      anim += 1 / 60;
      const t = performance.now();
      layer.update(sim.people.people, anim, sim.tide.passerelleDeployed, f / 6, CONFIG.dtMove);
      const dt = performance.now() - t;
      all?.push(dt);
      (f === 1 ? first : rest)?.push(dt);
    }
  }
};

run(WARM_SUBSTEPS, null, null, null);
const all: number[] = [];
const first: number[] = [];
const rest: number[] = [];
run(SUBSTEPS, all, first, rest);
console.log(`drawn ${layer.renderedCount().people} people, ${layer.renderedCount().carts} carts`);
console.log(`all frames:          ${stats(all)}`);
console.log(`after a sub-step:    ${stats(first)}`);
console.log(`interpolated frames: ${stats(rest)}`);
