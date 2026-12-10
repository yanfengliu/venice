// PeopleLayer golden equivalence: with no camera view, `update` must write byte-identical instance buffers
// (every crowd mesh's matrices, aStride, aIdle, aClip, colours and person ids, the contact shadows, the handcarts,
// renderedCount and renderedPositionOf) to the ones pinned below. They were first pinned from the layer at revision
// 107b3ce, before its CPU work was restructured, and re-pinned on 2026-12-09 for Work Unit 3, which changed on purpose
// how people walk and stand (simulation) and what is drawn (each person's own stature, the lane offset taken from the
// simulation, nobody indoors); test/people-layer-view.test.ts and test/crowd.test.ts check those changes themselves.
// Re-pinned again within that milestone for its later changes on purpose: Venice's real tide (the flood scenarios),
// lanes kept off bridge feet and boarding ramps, handcarts seated on their wheels and a gait that follows each
// walker's own pace (test/crowd.test.ts, test/handcarts.test.ts, test/gait.test.ts). The same table came out, byte for
// byte, of the milestone's tree before and after it merged Work Unit 2's move of the full pose into `solveFull`.
// Re-pinned once more for that milestone's two boat rules: San Zaccaria's berth taken on the approach, and the
// rio-mouth hand-over. Only the two peak scenarios changed, and their simulation checksums changed with their digests.
// The scenarios are in test/helpers/people-harness.ts.
//
// A failure whose message names the simulation means the simulation, the layout or the models changed, not the
// layer: re-pin with `node test/helpers/people-pin.ts` from a layer that is known to be correct. A digest failure
// with an unchanged simulation checksum is a real change in what the layer draws.

import { describe, expect, it } from 'vitest';
import { loadHarnessAssets, runScenarios } from './helpers/people-harness.ts';

const PINNED = [
  { name: 'clear-1130-1x', frames: 2400, instances: 2471568, simChecksum: 887367607, digest: 'fba862323d5e1824c7ddfaa5da8b918a47afb9f1b73395a404651a01fce67e63' },
  { name: 'clear-pause-reset-jump', frames: 105, instances: 105577, simChecksum: 3627119266, digest: 'a53ba333836d81e75de10c3c564df5552a81a313405054ffb22da81028edc459' },
  { name: 'clear-no-atlas-no-layout', frames: 56, instances: 55316, simChecksum: 317596220, digest: 'e64ae63fa924330d116484ff3495356885af781f7328207af2ca3ebc4fd41fa9' },
  { name: 'peak-1330-1x', frames: 1201, instances: 1244863, simChecksum: 316187271, digest: '8bdfd7210f59611a0e98179e122117cbb3a15f89c9dd5a86f36d36687b0a0659' },
  { name: 'peak-60x', frames: 100, instances: 103800, simChecksum: 2786638274, digest: 'e4d976b1d2ed299981765e973e9d679d4c9a1bac1a76c95f79d1385bf05a22d2' },
  { name: 'dawn-60x', frames: 240, instances: 186262, simChecksum: 1911073420, digest: '3b11e7745696c42cb3c485483a8fb3cc4aa2e814a414faceafacea01f7552095' },
  { name: 'dawn-1x', frames: 180, instances: 131040, simChecksum: 1979245503, digest: 'd208dcf1d2a58782fa70160dcd096bb4080c552e113eba8ccadd10c54bf76f31' },
  { name: 'flood-1x', frames: 1200, instances: 1485264, simChecksum: 3247520455, digest: '89d28a8f2a7374c4be5de588d7481c579287343244295033ee68b74f88ee76f2' },
  { name: 'flood-flag-flip', frames: 72, instances: 88056, simChecksum: 2999789430, digest: '0c843b41d208a8389b0b6b960fb127848d61e235e36bbcc10a8744453816cb0f' },
  { name: 'flood-60x', frames: 40, instances: 48792, simChecksum: 134662086, digest: '2e8d0438361df064b395cb7525f0034bacacd60a5c719edd597f692cf894d869' },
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
