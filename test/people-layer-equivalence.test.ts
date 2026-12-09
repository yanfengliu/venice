// PeopleLayer golden equivalence: with no camera view, `update` must write byte-identical instance buffers
// (every crowd mesh's matrices, aStride, aIdle, aClip, colours and person ids, the contact shadows, the handcarts,
// renderedCount and renderedPositionOf) to the ones pinned below. They were first pinned from the layer at revision
// 107b3ce, before its CPU work was restructured, and re-pinned on 2026-12-09 for Work Unit 3, which changed on purpose
// how people walk and stand (simulation) and what is drawn (each person's own stature, the lane offset taken from the
// simulation, nobody indoors); test/people-layer-view.test.ts and test/crowd.test.ts check those changes themselves.
// The scenarios are in test/helpers/people-harness.ts.
//
// A failure whose message names the simulation means the simulation, the layout or the models changed, not the
// layer: re-pin with `node test/helpers/people-pin.ts` from a layer that is known to be correct. A digest failure
// with an unchanged simulation checksum is a real change in what the layer draws.

import { describe, expect, it } from 'vitest';
import { loadHarnessAssets, runScenarios } from './helpers/people-harness.ts';

const PINNED = [
  { name: 'clear-1130-1x', frames: 2400, instances: 2743782, simChecksum: 3895294369, digest: '72b9a3d913ce0dce1427c4dbe34e539d283d92a95f224dfccf8c1285764f7f01' },
  { name: 'clear-pause-reset-jump', frames: 105, instances: 116710, simChecksum: 4061432690, digest: '35fc7347bea464cfb78c9d4262de0dddb9a9286b79bd59710314815434e0f9d0' },
  { name: 'clear-no-atlas-no-layout', frames: 56, instances: 60984, simChecksum: 1963826840, digest: 'a2adcbe12e8a0025a91d6e0eb1b0b3195bbd06b42d1fe587b22a17a48ba28445' },
  { name: 'peak-1330-1x', frames: 1201, instances: 1562765, simChecksum: 559330420, digest: 'd3c7535afaaba24c710f2173dd218716d2b21d62207261d44614d15485ee5e63' },
  { name: 'peak-60x', frames: 100, instances: 129955, simChecksum: 1178185131, digest: '7937e24c27be0d5269b1481997fbd629b09b3564e775d334bf38dea2491b9be7' },
  { name: 'dawn-60x', frames: 240, instances: 200536, simChecksum: 2362167908, digest: 'e97badf12c3b09ed33b1a6efe1993c33ab10318e41d29eef91f9929e5346e109' },
  { name: 'dawn-1x', frames: 180, instances: 146118, simChecksum: 2358543473, digest: '019b94fa58a317873f4f154724e5ce0ef35d8480812144b610335f4a4a8158cd' },
  { name: 'flood-1x', frames: 1200, instances: 1324410, simChecksum: 2526673205, digest: 'bcf8393c7e8c2f8e277b2c6d47e915a8bb116d5182dd869c2029646d6aa113b1' },
  { name: 'flood-flag-flip', frames: 72, instances: 78840, simChecksum: 3454234158, digest: '451f88015a9f8946defa8fe2359e1c788d4fbeda8ea22efc549b1b77ca9dfdc9' },
  { name: 'flood-60x', frames: 40, instances: 43664, simChecksum: 147509437, digest: '380ef4155d6638becabfbbdecc1c443afd51ea759ad903523a48b576ba8561ef' },
] as const;

const GROUPS = ['clear', 'peak', 'dawn', 'flood'] as const;

describe('PeopleLayer instance buffers match the pinned seed-7 digests when no view is given', async () => {
  const assets = await loadHarnessAssets();

  it('pins at least one scenario for every harness group', () => {
    for (const group of GROUPS) expect(PINNED.some((p) => p.name.startsWith(group)), group).toBe(true);
    expect(PINNED.every((p) => GROUPS.some((g) => p.name.startsWith(g)))).toBe(true);
  });

  for (const group of GROUPS) {
    it(`${group}: every frame of every scenario is byte-identical`, () => {
      const results = runScenarios(assets, { only: [group] });
      const pinned = PINNED.filter((p) => p.name.startsWith(group));
      expect(results.map((r) => r.name)).toEqual(pinned.map((p) => p.name));
      for (let i = 0; i < pinned.length; i += 1) {
        const r = results[i];
        const p = pinned[i];
        expect(r.simChecksum, `${p.name}: the SIMULATION (or layout/models) changed, so the pinned layer digest no longer applies; see the header`).toBe(p.simChecksum);
        expect({ frames: r.frames, instances: r.instances }, `${p.name}: frame or instance count`).toEqual({ frames: p.frames, instances: p.instances });
        expect(r.digest, `${p.name}: PeopleLayer wrote different instance buffers for an unchanged simulation`).toBe(p.digest);
      }
      // The peak group simulates five hours first: about a minute alone, several on a busy machine.
    }, 900_000);
  }
});
