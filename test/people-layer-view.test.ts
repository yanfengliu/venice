// PeopleLayer with a camera view (the optional sixth argument of `update`): frustum culling and the far pose.
// Every check here is against a rule worked out independently in this file from the simulation and a three.js
// camera, or against a second layer that is given no view, so a mistake in the layer cannot agree with itself.
// The last test covers the layer's private copy of the ground elevation.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  CameraCrowdView,
  CROWD_DETAIL_DISTANCE_M,
  crowdGroundElevation,
  crowdGroundElevationIsIndexed,
  PeopleLayer,
  type CrowdView,
} from '../src/render/dynamic/people-layer.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { CONFIG } from '../src/sim/config.ts';
import { isOnStreet, type Person } from '../src/sim/people/people.ts';
import {
  appWarmedSim,
  crowdViewFrom,
  EVERYTHING_VIEW,
  frameDigest,
  frustumOf,
  loadHarnessAssets,
  orbitCamera,
  simAtSeedPoint,
} from './helpers/people-harness.ts';

/** Not to be drawn: aboard a boat or indoors (test/crowd.test.ts checks who that is). */
const outOfSight = (p: Person): boolean => !isOnStreet(p);
const pushesCart = (p: Person): boolean => p.role === 'porter' && (p.state === 'porter-delivering' || p.state === 'porter-to-wharf');

interface Slot {
  readonly mesh: THREE.InstancedMesh;
  readonly index: number;
}

function slotsById(layer: PeopleLayer): Map<number, Slot> {
  const out = new Map<number, Slot>();
  for (const mesh of layer.crowdMeshes) {
    const ids = mesh.userData.personIds as number[];
    expect(ids.length, `${mesh.name} personIds`).toBe(mesh.count);
    for (let index = 0; index < mesh.count; index += 1) {
      expect(out.has(ids[index]), `person ${ids[index]} drawn twice`).toBe(false);
      out.set(ids[index], { mesh, index });
    }
  }
  return out;
}

/** Everything the layer writes for one person: matrix (16), stride (2), idle (2), clip (1). */
function instanceData(slot: Slot): number[] {
  const { mesh, index } = slot;
  const out = Array.from((mesh.instanceMatrix.array as Float32Array).subarray(index * 16, index * 16 + 16));
  for (const name of ['aStride', 'aIdle'] as const) {
    const a = mesh.geometry.getAttribute(name).array as Float32Array;
    out.push(a[index * 2], a[index * 2 + 1]);
  }
  out.push((mesh.geometry.getAttribute('aClip').array as Float32Array)[index]);
  return out;
}

const sameNumbers = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

type Xyz = readonly [number, number, number];
type Verdict = 'culled' | 'far' | 'full' | 'unsure';

/** The positions the view rule may be applied to: where the simulation has the person now and, between sub-steps,
 *  the point `alpha` of the way from where it had them at the last capturePrev. The layer uses the second when it
 *  has interpolation history for the person and the first when it has none, so a verdict counts only when both agree. */
function candidates(p: Person, prev: Xyz | undefined, alpha: number): Xyz[] {
  const out: Xyz[] = [[p.x, p.y, p.z]];
  if (prev && alpha < 1) out.push([prev[0] + (p.x - prev[0]) * alpha, prev[1] + (p.y - prev[1]) * alpha, prev[2] + (p.z - prev[2]) * alpha]);
  return out;
}

const sphere = new THREE.Sphere();

function verdict(p: Person, cands: readonly Xyz[], frustum: THREE.Frustum, camera: THREE.Camera, detail: number): Verdict {
  let out: Verdict | null = null;
  for (const [x, y, z] of cands) {
    sphere.center.set(x, z + 0.9, -y);
    const r = pushesCart(p) ? 2.2 : 1.6;
    sphere.radius = r + 0.01;
    const maybeInside = frustum.intersectsSphere(sphere);
    sphere.radius = r - 0.01;
    const surelyInside = frustum.intersectsSphere(sphere);
    const d = sphere.center.distanceTo(camera.position);
    const v: Verdict = !maybeInside ? 'culled' : !surelyInside ? 'unsure' : d > detail + 0.01 ? 'far' : d < detail - 0.01 ? 'full' : 'unsure';
    if (out === null) out = v;
    else if (out !== v) out = 'unsure';
  }
  return out ?? 'unsure';
}

function assertFinite(layer: PeopleLayer, what: string): void {
  const meshes = [...layer.crowdMeshes];
  for (const name of ['venice-crowd-shadows', 'venice-handcarts']) {
    const m = layer.group.getObjectByName(name) as THREE.InstancedMesh | undefined;
    if (m) meshes.push(m);
  }
  for (const mesh of meshes) {
    const arr = mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < mesh.count * 16; i += 1) {
      if (!Number.isFinite(arr[i])) throw new Error(`${what}: ${mesh.name} instance ${Math.floor(i / 16)} has a non-finite matrix`);
    }
  }
}

describe('PeopleLayer with a camera view', async () => {
  const assets = await loadHarnessAssets();
  const { layout, models, atlas } = assets;

  it.each([
    ['clear morning', 'clear', 'auto', 30],
    ['acqua alta with passerelle', 'acqua-alta', 'lowered', 12],
  ] as const)('a view that holds everyone at full detail changes no byte: %s', (_name, weather, mose, subSteps) => {
    const plain = new PeopleLayer(models, layout, atlas);
    const viewed = new PeopleLayer(models, layout, atlas);
    const sim = appWarmedSim(layout, [plain, viewed], 11.5 * 3600, weather, mose, [undefined, EVERYTHING_VIEW]);
    let anim = 0;
    let frames = 0;
    const frame = (alpha: number, stepDt: number): void => {
      plain.update(sim.people.people, anim, sim.tide.passerelleDeployed, alpha, stepDt);
      viewed.update(sim.people.people, anim, sim.tide.passerelleDeployed, alpha, stepDt, EVERYTHING_VIEW);
      const want = frameDigest(plain, sim.people.people);
      const got = frameDigest(viewed, sim.people.people);
      if (got.hex !== want.hex) throw new Error(`frame ${frames} (alpha ${alpha}, stepDt ${stepDt}): the all-inclusive view changed the instance buffers`);
      expect(got.instances).toBeGreaterThan(300);
      expect(viewed.viewCounts()).toEqual({ solved: got.instances, cheap: 0, culled: 0 });
      frames += 1;
    };
    for (let s = 0; s < subSteps; s += 1) {
      plain.capturePrev();
      viewed.capturePrev();
      sim.stepMove();
      for (const alpha of [0.25, 0.7, 1]) {
        anim += 1 / 60;
        frame(alpha, CONFIG.dtMove);
      }
    }
    for (let s = 0; s < 4; s += 1) {
      plain.capturePrev();
      viewed.capturePrev();
      sim.step();
      for (const alpha of [0.4, 0.9]) {
        anim += 0.2;
        frame(alpha, CONFIG.dt);
      }
    }
    expect(frames).toBe(subSteps * 3 + 8);
  });

  it.each([
    // The benchmark's street-level view, and the app's opening view with a detail radius that splits the crowd.
    ['150 m from Piazza San Marco', orbitCamera(468, -367, 4, 150, 36, 22), 350, { full: 15, far: 5, culled: 600 }],
    ['the opening view', orbitCamera(250, -150, 4, 1200, 36, 22), 1300, { full: 150, far: 100, culled: 100 }],
  ] as const)('culls by bounding sphere, gives the far pose beyond the detail distance and leaves near people alone: %s', (_name, camera, detail, atLeast) => {
    const view: CrowdView = crowdViewFrom(camera, detail);
    const frustum = frustumOf(camera);
    const plain = new PeopleLayer(models, layout, atlas);
    const viewed = new PeopleLayer(models, layout, atlas);
    const sim = simAtSeedPoint(layout, 11.5 * 3600, 'clear', 'auto');
    const people = sim.people.people;
    const prevAt = new Map<number, Xyz>();
    // People both layers have solved in full on every frame since they last appeared: their buffers must be equal.
    const untouched = new Set<number>();
    const known = new Set<number>();
    const most = { full: 0, far: 0, culled: 0, compared: 0 };
    let anim = 0;

    const frame = (alpha: number): void => {
      plain.update(people, anim, sim.tide.passerelleDeployed, alpha, CONFIG.dtMove);
      viewed.update(people, anim, sim.tide.passerelleDeployed, alpha, CONFIG.dtMove, view);
      assertFinite(viewed, 'viewed layer');
      const slotsV = slotsById(viewed);
      const slotsP = slotsById(plain);
      const seen = { full: 0, far: 0, culled: 0, unsure: 0 };
      let walkers = 0;
      let cartsDrawn = 0;
      for (const p of people) {
        if (outOfSight(p)) {
          known.delete(p.id);
          untouched.delete(p.id);
          continue;
        }
        walkers += 1;
        const cands = candidates(p, prevAt.get(p.id), alpha);
        const v = verdict(p, cands, frustum, camera, detail);
        seen[v] += 1;
        const slot = slotsV.get(p.id);
        if (slot && pushesCart(p)) cartsDrawn += 1;
        const at = viewed.renderedPositionOf(p.id);
        if (at === null) throw new Error(`person ${p.id} (${v}) has no rendered position`);
        if (v === 'culled') {
          expect(slot, `culled person ${p.id} was drawn`).toBeUndefined();
          expect(
            cands.some(([x, y, z]) => Math.abs(at.x - x) < 1e-9 && Math.abs(at.y - y) < 1e-9 && Math.abs(at.h - (z + 1.2)) < 1e-9),
            `culled person ${p.id}: rendered position is not the simulation's`,
          ).toBe(true);
        } else if (v !== 'unsure') {
          if (!slot) throw new Error(`person ${p.id} is inside the view (${v}) but was not drawn`);
          const m = slot.mesh.instanceMatrix.array as Float32Array;
          const o = slot.index * 16;
          if (v === 'far') {
            // The far pose stands exactly where the simulation has the person (float32 in the buffer).
            expect(
              cands.some(([x, y, z]) => Math.abs(m[o + 12] - x) < 1e-3 && Math.abs(m[o + 14] + y) < 1e-3 && Math.abs(m[o + 13] - z) < 1e-3),
              `far person ${p.id}: drawn at (${m[o + 12]}, ${-m[o + 14]}, ${m[o + 13]}), simulation at (${p.x}, ${p.y}, ${p.z})`,
            ).toBe(true);
          }
        }
        if (!known.has(p.id)) {
          known.add(p.id);
          if (v === 'full') untouched.add(p.id);
        } else if (v !== 'full') {
          untouched.delete(p.id);
        }
        if (untouched.has(p.id)) {
          const ref = slotsP.get(p.id);
          if (!slot || !ref) throw new Error(`person ${p.id} is missing from a layer`);
          if (slot.mesh.name === ref.mesh.name) {
            expect(sameNumbers(instanceData(slot), instanceData(ref)), `person ${p.id} is within the detail distance but differs from the layer with no view`).toBe(true);
            most.compared += 1;
          }
        }
      }
      const counts = viewed.viewCounts();
      expect(counts.solved + counts.cheap, 'drawn').toBe(slotsV.size);
      expect(viewed.renderedCount().people).toBe(slotsV.size);
      expect(counts.culled, 'culled').toBe(walkers - slotsV.size);
      expect(viewed.renderedCount().carts).toBe(cartsDrawn);
      for (const key of ['full', 'far', 'culled'] as const) {
        const got = key === 'full' ? counts.solved : key === 'far' ? counts.cheap : counts.culled;
        expect(got, `${key} count`).toBeGreaterThanOrEqual(seen[key]);
        expect(got, `${key} count`).toBeLessThanOrEqual(seen[key] + seen.unsure);
        if (seen[key] > most[key]) most[key] = seen[key];
      }
      expect(plain.viewCounts()).toEqual({ solved: slotsP.size, cheap: 0, culled: 0 });
      expect(slotsP.size).toBe(walkers);
    };

    const capture = (): void => {
      prevAt.clear();
      for (const p of people) if (!outOfSight(p)) prevAt.set(p.id, [p.x, p.y, p.z]);
      plain.capturePrev();
      viewed.capturePrev();
    };

    // Seed exactly as the app does, with the view from the first frame.
    plain.resetInterpolation();
    viewed.resetInterpolation();
    frame(1);
    for (let s = 0; s < 40; s += 1) {
      capture();
      sim.stepMove();
      for (const alpha of s % 2 === 0 ? [1 / 6, 0.5, 1] : [0, 0.62]) {
        anim += 1 / 60;
        frame(alpha);
      }
    }
    expect(most.full, 'people at full detail').toBeGreaterThanOrEqual(atLeast.full);
    expect(most.far, 'people on the far pose').toBeGreaterThanOrEqual(atLeast.far);
    expect(most.culled, 'people culled').toBeGreaterThanOrEqual(atLeast.culled);
    expect(most.compared, 'near people compared with the layer that has no view').toBeGreaterThanOrEqual(atLeast.full * 50);
  });

  it('draws everyone at their own height', () => {
    const layer = new PeopleLayer(models, layout, atlas);
    const sim = appWarmedSim(layout, layer, 11.5 * 3600, 'clear', 'auto');
    layer.update(sim.people.people, 0, sim.tide.passerelleDeployed, 1, CONFIG.dtMove);
    const byId = new Map(sim.people.people.map((p) => [p.id, p]));
    // Within one mesh (one model and pose) and role, the drawn scale over the person's stature is one number.
    const groups = new Map<string, { scale: number; stature: number }[]>();
    for (const [id, { mesh, index }] of slotsById(layer)) {
      const p = byId.get(id);
      if (!p) throw new Error(`drawn person ${id} is not in the simulation`);
      const m = mesh.instanceMatrix.array as Float32Array;
      const scale = Math.hypot(m[index * 16], m[index * 16 + 1], m[index * 16 + 2]);
      const key = `${mesh.name}|${p.role === 'porter'}`;
      const list = groups.get(key) ?? [];
      list.push({ scale, stature: p.stature });
      groups.set(key, list);
    }
    let biggest: { scale: number; stature: number }[] = [];
    for (const [key, list] of groups) {
      if (list.length > biggest.length) biggest = list;
      const ratios = list.map((e) => e.scale / e.stature);
      const mean = ratios.reduce((a, r) => a + r, 0) / ratios.length;
      expect((Math.max(...ratios) - Math.min(...ratios)) / mean, `${key}: drawn scale is not in step with stature`).toBeLessThan(1e-4);
    }
    expect(biggest.length).toBeGreaterThan(50);
    const scales = biggest.map((e) => e.scale);
    const mean = scales.reduce((a, v) => a + v, 0) / scales.length;
    expect((Math.max(...scales) - Math.min(...scales)) / mean, 'spread of drawn heights in the commonest mesh').toBeGreaterThan(0.06);
  });

  it('survives the camera moving, a zero detail distance and the view being dropped', () => {
    const plain = new PeopleLayer(models, layout, atlas);
    const viewed = new PeopleLayer(models, layout, atlas);
    const near = crowdViewFrom(orbitCamera(468, -367, 4, 150, 36, 22), 350);
    const wide = crowdViewFrom(orbitCamera(250, -150, 4, 1200, 36, 22), 1300);
    const allFar = crowdViewFrom(orbitCamera(250, -150, 4, 2400, 84, 22, 150), 0);
    const broken: CrowdView = { planes: new Array<number>(24).fill(Number.NaN), camX: 0, camY: 0, camZ: 0, detailDistance: Number.NaN };
    const sim = appWarmedSim(layout, [plain, viewed], 11.5 * 3600, 'clear', 'auto', [undefined, near]);
    const people = sim.people.people;
    const walkers = (): number => people.filter((p) => !outOfSight(p)).length;
    let anim = 0;
    const run = (view: CrowdView | undefined, subSteps: number, check: () => void): void => {
      for (let s = 0; s < subSteps; s += 1) {
        plain.capturePrev();
        viewed.capturePrev();
        sim.stepMove();
        for (const alpha of [0.3, 0.8]) {
          anim += 1 / 60;
          plain.update(people, anim, sim.tide.passerelleDeployed, alpha, CONFIG.dtMove);
          viewed.update(people, anim, sim.tide.passerelleDeployed, alpha, CONFIG.dtMove, view);
          assertFinite(viewed, 'viewed layer');
          const c = viewed.viewCounts();
          expect(c.solved + c.cheap).toBe(viewed.renderedCount().people);
          expect(c.solved + c.cheap + c.culled).toBe(walkers());
          for (const p of people) if (!outOfSight(p)) expect(viewed.renderedPositionOf(p.id), `person ${p.id}`).not.toBeNull();
          check();
        }
      }
    };
    run(near, 4, () => expect(viewed.viewCounts().culled).toBeGreaterThan(500));
    run(wide, 4, () => expect(viewed.viewCounts().solved).toBeGreaterThan(150));
    run(near, 3, () => expect(viewed.viewCounts().culled).toBeGreaterThan(500));
    // Detail distance 0 with nobody culled: everyone is drawn, all on the far pose.
    run(allFar, 3, () => expect(viewed.viewCounts()).toEqual({ solved: 0, cheap: walkers(), culled: 0 }));
    // Planes and a distance that are not numbers cull nothing and ask for no detail.
    run(broken, 2, () => expect(viewed.viewCounts()).toEqual({ solved: 0, cheap: walkers(), culled: 0 }));
    // With the view dropped everyone is solved in full again and, two sub-steps on, stands where the other layer has them.
    run(undefined, 3, () => expect(viewed.viewCounts()).toEqual({ solved: walkers(), cheap: 0, culled: 0 }));
    const slotsV = slotsById(viewed);
    const slotsP = slotsById(plain);
    expect(slotsV.size).toBe(slotsP.size);
    let same = 0;
    for (const [id, slot] of slotsV) {
      const ref = slotsP.get(id);
      if (!ref) throw new Error(`person ${id} is missing from the layer with no view`);
      const a = slot.mesh.instanceMatrix.array as Float32Array;
      const b = ref.mesh.instanceMatrix.array as Float32Array;
      if (a[slot.index * 16 + 12] === b[ref.index * 16 + 12] && a[slot.index * 16 + 14] === b[ref.index * 16 + 14]) same += 1;
    }
    expect(same / slotsV.size, 'share of people standing exactly where the layer with no view has them').toBeGreaterThan(0.98);
  });
});

describe('the camera view the app gives the crowd', () => {
  it('holds the planes and the position of the camera as it stands now', () => {
    // The rule it is checked against: a point is in view exactly when the camera projects it into the unit cube.
    // The projection is done through a second camera given the same pose, so a view read from stale matrices
    // cannot agree with it.
    const camera = new THREE.PerspectiveCamera(42, 2560 / 1440, 3.0, 20_000);
    const ref = new THREE.PerspectiveCamera();
    const view = new CameraCrowdView();
    expect(view.detailDistance).toBe(CROWD_DETAIL_DISTANCE_M);
    expect(new CameraCrowdView(120).detailDistance).toBe(120);
    let seed = 20261209;
    const next = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 4294967296;
    };
    const point = new THREE.Vector3();
    const ndc = new THREE.Vector3();
    let inside = 0;
    let outside = 0;
    for (let pose = 0; pose < 60; pose += 1) {
      // Moved the way the app's controller moves it: position and orientation set, matrices left for the reader
      const tx = -400 + next() * 800;
      const tz = -400 + next() * 800;
      camera.position.set(tx - 1200 + next() * 2400, 12 + next() * 1400, tz - 1200 + next() * 2400);
      camera.lookAt(tx, 2, tz);
      if (pose % 3 === 1) {
        camera.aspect = pose % 2 === 0 ? 1470 / 956 : 2560 / 1440;
        camera.fov = 30 + next() * 30;
        camera.updateProjectionMatrix();
      }
      expect(view.read(camera)).toBe(view);
      expect([view.camX, view.camY, view.camZ]).toEqual([camera.position.x, camera.position.y, camera.position.z]);
      ref.copy(camera);
      ref.updateMatrixWorld(true);
      for (let k = 0; k < 500; k += 1) {
        const wide = k % 2 === 0 ? 4000 : 500;
        point.set(tx - wide / 2 + next() * wide, next() * 60, tz - wide / 2 + next() * wide);
        let least = Infinity;
        for (let i = 0; i < 24; i += 4) {
          least = Math.min(least, view.planes[i] * point.x + view.planes[i + 1] * point.y + view.planes[i + 2] * point.z + view.planes[i + 3]);
        }
        ndc.copy(point).project(ref);
        const worst = Math.max(Math.abs(ndc.x), Math.abs(ndc.y), Math.abs(ndc.z));
        if (Math.abs(worst - 1) < 1e-4 || Math.abs(least) < 0.05) continue;
        if (least > 0 !== worst < 1) throw new Error(`pose ${pose}: point (${point.x}, ${point.y}, ${point.z}) is ${worst < 1 ? 'in' : 'out of'} the camera's view but ${least} m inside the planes`);
        if (worst < 1) inside += 1;
        else outside += 1;
      }
    }
    expect(inside).toBeGreaterThan(2000);
    expect(outside).toBeGreaterThan(2000);
    // A camera carried by something else is read where it really is
    const carrier = new THREE.Group();
    carrier.position.set(100, 5, -40);
    carrier.add(camera);
    carrier.updateMatrixWorld(true);
    view.read(camera);
    expect(view.camX).toBeCloseTo(camera.position.x + 100, 9);
    expect(view.camY).toBeCloseTo(camera.position.y + 5, 9);
    expect(view.camZ).toBeCloseTo(camera.position.z - 40, 9);
  });
});

describe('the crowd layer\'s ground elevation', () => {
  it('is the indexed evaluation and equals elevationAt at every sampled point', () => {
    expect(crowdGroundElevationIsIndexed()).toBe(true);
    let seed = 20261208;
    const next = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 4294967296;
    };
    let checked = 0;
    const check = (x: number, y: number): void => {
      const want = elevationAt(x, y);
      const got = crowdGroundElevation(x, y);
      if (got !== want) throw new Error(`ground elevation at (${x}, ${y}): crowd layer ${got}, elevationAt ${want}`);
      checked += 1;
    };
    // The whole lagoon frame, the box in which elevationAt consults the Piazza San Marco ring, and the Piazza itself.
    for (let k = 0; k < 200_000; k += 1) check(-4200 + next() * 8400, -3200 + next() * 6400);
    for (let k = 0; k < 400_000; k += 1) check(130 + next() * 670, -690 + next() * 640);
    for (let k = 0; k < 400_000; k += 1) check(330 + next() * 280, -480 + next() * 240);
    // A regular lattice across the Piazza box (cell corners and centres of the 4 m index), and the box edges.
    for (let x = 138; x <= 792; x += 0.5) for (let y = -682; y <= -58; y += 0.5) check(x, y);
    for (const d of [-1e-9, 0, 1e-9]) {
      for (let t = -700; t <= 800; t += 0.37) {
        check(140 + d, t);
        check(790 + d, t);
        check(t, -680 + d);
        check(t, -60 + d);
      }
    }
    expect(checked).toBeGreaterThan(2_500_000);
  });
});
