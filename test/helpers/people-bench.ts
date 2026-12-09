// CPU timing of PeopleLayer.update at the 13:30 peak (run with `node test/helpers/people-bench.ts [sub-steps]`).
// One simulation drives three layers side by side: no view, the overview and the street-level view of
// people-harness.ts. Three cadences are timed: the app's 1x at 60 fps (one capturePrev + stepMove every sixth frame,
// alpha sweeping 1/6..1); one frame per sub-step, which is what every frame costs at 5x on a 42 fps display; and
// one frame per whole 1 s step, which is what every frame costs at 60x on any display at 60 fps or less.

import { PeopleLayer, type CrowdView } from '../../src/render/dynamic/people-layer.ts';
import { CONFIG } from '../../src/sim/config.ts';
import { Sim } from '../../src/sim/sim.ts';
import { loadHarnessAssets, overviewView, streetView } from './people-harness.ts';

const SUBSTEPS = Number(process.argv[2] ?? 150);
const WARM_SUBSTEPS = 30;

function stats(ms: number[]): string {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number): number => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return `median ${at(0.5).toFixed(2)} ms, p95 ${at(0.95).toFixed(2)} ms`;
}

interface Rig {
  readonly name: string;
  readonly layer: PeopleLayer;
  readonly view: CrowdView | undefined;
  all: number[];
  first: number[];
  rest: number[];
  solo: number[];
  whole: number[];
}

const assets = await loadHarnessAssets();
const rigs: Rig[] = [
  { name: 'no view', view: undefined },
  { name: 'overview (2,400 m, nobody culled, detail 350 m)', view: overviewView() },
  { name: 'street level (150 m from Piazza San Marco, detail 350 m)', view: streetView() },
].map((r) => ({ ...r, layer: new PeopleLayer(assets.models, assets.layout, assets.atlas), all: [], first: [], rest: [], solo: [], whole: [] }));

const t0 = performance.now();
const sim = new Sim(assets.layout, { seed: 7, startTime: 8.5 * 3600, weather: 'clear', moseMode: 'auto' });
sim.run(5 * 3600);
for (const r of rigs) {
  r.layer.resetInterpolation();
  r.layer.update(sim.people.people, 0, sim.tide.passerelleDeployed, 1, CONFIG.dtMove, r.view);
}
console.log(`peak sim ready in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${sim.people.people.length} people`);

let anim = 0;
const timed = (r: Rig, alpha: number, stepDt: number = CONFIG.dtMove): number => {
  const t = performance.now();
  r.layer.update(sim.people.people, anim, sim.tide.passerelleDeployed, alpha, stepDt, r.view);
  return performance.now() - t;
};

// 1x at 60 fps.
for (let s = 0; s < WARM_SUBSTEPS + SUBSTEPS; s += 1) {
  for (const r of rigs) r.layer.capturePrev();
  sim.stepMove();
  for (let f = 1; f <= 6; f += 1) {
    anim += 1 / 60;
    for (let k = 0; k < rigs.length; k += 1) {
      // Rotate who goes first so no layer always pays for the cold caches the sub-step left behind.
      const r = rigs[(k + s + f) % rigs.length];
      const dt = timed(r, f / 6);
      if (s < WARM_SUBSTEPS) continue;
      r.all.push(dt);
      (f === 1 ? r.first : r.rest).push(dt);
    }
  }
}
// One frame per sub-step.
for (let s = 0; s < SUBSTEPS; s += 1) {
  for (const r of rigs) r.layer.capturePrev();
  sim.stepMove();
  anim += 1 / 42;
  for (let k = 0; k < rigs.length; k += 1) {
    const r = rigs[(k + s) % rigs.length];
    r.solo.push(timed(r, 0.6));
  }
}
// One frame per whole second, as at 60x: finish the current second, then step a second at a time.
while (sim.substepIndex !== 0) sim.stepMove();
for (let s = 0; s < WARM_SUBSTEPS + SUBSTEPS; s += 1) {
  for (const r of rigs) r.layer.capturePrev();
  sim.step();
  anim += 12 / 42;
  for (let k = 0; k < rigs.length; k += 1) {
    const r = rigs[(k + s) % rigs.length];
    const dt = timed(r, 0.43, CONFIG.dt);
    if (s >= WARM_SUBSTEPS) r.whole.push(dt);
  }
}

for (const r of rigs) {
  const c = r.layer.viewCounts();
  console.log(`\n${r.name}: ${c.solved} full pose, ${c.cheap} far pose, ${c.culled} culled, ${r.layer.renderedCount().carts} carts drawn`);
  console.log(`  1x, all frames:          ${stats(r.all)}`);
  console.log(`  1x, after a sub-step:    ${stats(r.first)}`);
  console.log(`  1x, interpolated frames: ${stats(r.rest)}`);
  console.log(`  a sub-step every frame:  ${stats(r.solo)}`);
  console.log(`  a 1 s step every frame:  ${stats(r.whole)}`);
}
