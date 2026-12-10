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
// Re-pinned again for the regenerated street network, whose bridge-landing links now keep out of buildings where a clear
// link exists: every scenario changed, as every walk did.
// The scenarios are in test/helpers/people-harness.ts.
//
// A failure whose message names the simulation means the simulation, the layout or the models changed, not the
// layer: re-pin with `node test/helpers/people-pin.ts` from a layer that is known to be correct. A digest failure
// with an unchanged simulation checksum is a real change in what the layer draws.

import { describe, expect, it } from 'vitest';
import { loadHarnessAssets, runScenarios } from './helpers/people-harness.ts';

const PINNED = [
  { name: 'clear-1130-1x', frames: 2400, instances: 2540226, simChecksum: 3067319172, digest: '5f97892c7c885a29bcbaf2d02535dcbcdb3ed9d159c23ffee6938f4a9249908a' },
  { name: 'clear-pause-reset-jump', frames: 105, instances: 109170, simChecksum: 331223333, digest: '57a11b44439d2e965f6553a40bd42227d9b553b62f2bbb92634f9c1ac4720daa' },
  { name: 'clear-no-atlas-no-layout', frames: 56, instances: 57674, simChecksum: 2021281018, digest: 'b5465664b728b759b38e1c217365f405dc8fa55b858feaef599ed69e5e0a8b21' },
  { name: 'peak-1330-1x', frames: 1201, instances: 1246691, simChecksum: 1649387161, digest: '5acf6902b0462f096d1ef1d8165d1d629a60667dbf557946945a57b1f5a57bd3' },
  { name: 'peak-60x', frames: 100, instances: 104065, simChecksum: 4208096523, digest: '6a017e88636b3454d6f172b8821ad007364ef75df46edaa14079fe89cf5f385f' },
  { name: 'dawn-60x', frames: 240, instances: 182074, simChecksum: 940746074, digest: 'f80c81782ab6b65a897a99853c214a15fb04f91004b0ca7894487cadd2368132' },
  { name: 'dawn-1x', frames: 180, instances: 126474, simChecksum: 2406926974, digest: '27ee53e680ad78293db87922ab48eac5e808b52337847980da837508f59bc4c0' },
  { name: 'flood-1x', frames: 1200, instances: 1439076, simChecksum: 3543983664, digest: '2073a8dd853869ec953a87ae7b3120a2eb355e0a594ae4de8b27a9245e253578' },
  { name: 'flood-flag-flip', frames: 72, instances: 84168, simChecksum: 2865786087, digest: '0d86daf1608118c9f401690dc3c8a4ddc1a87a36d38798ed6fc9682de9a7a46e' },
  { name: 'flood-60x', frames: 40, instances: 46728, simChecksum: 235692921, digest: '21bff3b79214663122a3e7a29112fddd47252707b103b42309fd5eee521b39dc' },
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
