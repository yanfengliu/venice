// PeopleLayer golden equivalence: with no camera view, `update` must write byte-identical instance buffers
// (every crowd mesh's matrices, aStride, aIdle, aClip, colours and person ids, the contact shadows, the handcarts,
// renderedCount and renderedPositionOf) to the ones pinned below from the layer at revision 107b3ce, before its
// CPU work was restructured. The scenarios are in test/helpers/people-harness.ts.
//
// A failure whose message names the simulation means the simulation, the layout or the models changed, not the
// layer: re-pin with `node test/helpers/people-pin.ts` from a layer that is known to be correct. A digest failure
// with an unchanged simulation checksum is a real change in what the layer draws.

import { describe, expect, it } from 'vitest';
import { loadHarnessAssets, runScenarios } from './helpers/people-harness.ts';

const PINNED = [
  { name: 'clear-1130-1x', frames: 2400, instances: 2991300, simChecksum: 2391572538, digest: 'cf3f0698aefa2dff8365f5a99c56a0b5662c4440d44ee20ef3cbb0326da5e1ca' },
  { name: 'clear-pause-reset-jump', frames: 105, instances: 127573, simChecksum: 4262693597, digest: '4f2dda8a874f592df3e7616de663354a4c2c3a43c81bb181d892aeb2f31d2755' },
  { name: 'clear-no-atlas-no-layout', frames: 56, instances: 66080, simChecksum: 2726560043, digest: '4315fe885c34eb375e5a745de0fe18ac9d915605f455fe6c7563f73f623059a8' },
  { name: 'peak-1330-1x', frames: 1201, instances: 2046504, simChecksum: 901169405, digest: '12f69aaa2011b8edc47e3669f73f4e0c5f5c462a45efb44d648206cde1650802' },
  { name: 'peak-60x', frames: 100, instances: 170370, simChecksum: 215560534, digest: '77f105bb4222340d9d0c962907a6261f4cab578bbe83c55bc6ca087c7634af2b' },
  { name: 'dawn-60x', frames: 240, instances: 222748, simChecksum: 542524967, digest: '36987092c072ba67b38d186786adb9c210d6feb2a94e92084c6b1242391a7325' },
  { name: 'dawn-1x', frames: 180, instances: 161820, simChecksum: 1080026716, digest: '230a61dcb1dfb0b8b09b90beb80ecb5c9ed7f02f06303a5371f574d476208485' },
  { name: 'flood-1x', frames: 1200, instances: 1486440, simChecksum: 3185639652, digest: '4818c6a70187dcd91b43d834f094e3cd12fe3f7470d4d83cc19296fd4b787fe2' },
  { name: 'flood-flag-flip', frames: 72, instances: 88992, simChecksum: 3186750689, digest: '737890e29c33185b45b7386c04b3d9bdc46608f939c5d1e5423f2324dc59afbd' },
  { name: 'flood-60x', frames: 40, instances: 49238, simChecksum: 2371877035, digest: '6943a9e5d463236709b547260eaea9f6e6469d9cf072006645d5a7153e65a0e3' },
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
