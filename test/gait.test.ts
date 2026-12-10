// Walkers walk. The crowd layer drew anyone moving faster than 1.55 m/s with the jog clip; once every walker had their
// own pace (up to 1.66 m/s), brisk residents jogged along the fondamenta and dropped to a walk between one tick and the
// next whenever a crowd or a bridge's steps slowed them (found 2026-12-09 by the geometry test's tick-boundary check).
// A walker's gait now follows their own pace, and people walk up to about 2 m/s before they run. This draws the 11:30
// crowd every second for two minutes and checks every walker drawn.

import { beforeAll, describe, expect, it } from 'vitest';
import { PeopleLayer } from '../src/render/dynamic/people-layer.ts';
import { CLIP_JOG, CLIP_WALK, CLIP_WALK_CARRYING, CLIP_WALK_FORMAL } from '../src/render/models/motions.ts';
import type { Person } from '../src/sim/people/people.ts';
import { simAt } from '../src/sim/start.ts';
import { loadHarnessAssets } from './helpers/people-harness.ts';

/** The clips of someone on the move on foot. */
const MOVING_CLIPS = new Set([CLIP_WALK, CLIP_WALK_FORMAL, CLIP_WALK_CARRYING, CLIP_JOG]);

describe('walkers in the 11:30 crowd (seed 7), drawn every second for two minutes', () => {
  let walkersDrawn = 0;
  let briskDrawn = 0;
  let running = 0;
  let firstRunner = '';
  let gaitChanges = 0;
  let firstChange = '';

  beforeAll(async () => {
    const { layout, models } = await loadHarnessAssets();
    const sim = simAt(layout, { seed: 7, clockS: 11.5 * 3600 });
    const layer = new PeopleLayer(models, layout);
    const byId = new Map<number, Person>();
    const lastClip = new Map<number, number>();
    for (let s = 0; s < 120; s += 1) {
      layer.capturePrev();
      sim.step();
      layer.update(sim.people.people, s + 1, sim.tide.passerelleDeployed, 1);
      byId.clear();
      for (const p of sim.people.people) byId.set(p.id, p);
      const seen = new Set<number>();
      for (const mesh of layer.crowdMeshes) {
        const ids = mesh.userData.personIds as number[];
        const clips = mesh.geometry.getAttribute('aClip');
        for (let i = 0; i < mesh.count; i += 1) {
          const clip = clips.getX(i);
          if (!MOVING_CLIPS.has(clip)) continue;
          const p = byId.get(ids[i]);
          if (!p) continue;
          walkersDrawn += 1;
          if (p.paceMs > 1.55) briskDrawn += 1;
          if (clip === CLIP_JOG) {
            running += 1;
            if (!firstRunner) firstRunner = `person ${p.id} (pace ${p.paceMs.toFixed(2)} m/s) at second ${s + 1}`;
          }
          const was = lastClip.get(p.id);
          if (was !== undefined && was !== clip) {
            gaitChanges += 1;
            if (!firstChange) firstChange = `person ${p.id} from clip ${was} to ${clip} at second ${s + 1}`;
          }
          seen.add(p.id);
          lastClip.set(p.id, clip);
        }
      }
      for (const id of [...lastClip.keys()]) if (!seen.has(id)) lastClip.delete(id);
    }
  }, 300_000);

  it('the crowd was out, brisk walkers among them', () => {
    expect(walkersDrawn, 'walkers drawn over the two minutes').toBeGreaterThan(20_000);
    expect(briskDrawn, 'walkers drawn whose own pace is over 1.55 m/s').toBeGreaterThan(500);
  });

  it('nobody walking is drawn running, and a walker keeps one gait from one second to the next', () => {
    expect(running, `walkers drawn with the jog clip (first: ${firstRunner})`).toBe(0);
    expect(gaitChanges, `walkers whose gait changed while walking on (first: ${firstChange})`).toBe(0);
  });
});
