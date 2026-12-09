// Equivalence harness for PeopleLayer: drives fixed seed-7 scenarios through the layer exactly the way
// src/app/main.ts does and digests every instanced buffer the layer writes, frame by frame.
// Used by test/people-layer-equivalence.test.ts (pinned digests), test/people-layer-view.test.ts (camera views)
// and test/helpers/people-bench.ts (CPU timing).

import { createHash, type Hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { PeopleLayer, type CrowdView } from '../../src/render/dynamic/people-layer.ts';
import { decodeModel, type Model, type ModelInfo } from '../../src/render/models/library.ts';
import { buildHumanoidMotionAtlas, type HumanoidMotionAtlas } from '../../src/render/models/motions.ts';
import type { Layout } from '../../src/shared/layout.ts';
import { CONFIG } from '../../src/sim/config.ts';
import type { Person } from '../../src/sim/people/people.ts';
import { Sim } from '../../src/sim/sim.ts';
import type { MoseMode } from '../../src/sim/water/tide.ts';
import type { WeatherPresetId } from '../../src/sim/water/weather.ts';
import { loadDiskLayout, repoRoot } from './layout.ts';

export interface HarnessAssets {
  readonly layout: Layout;
  readonly models: Map<string, Model>;
  readonly atlas: HumanoidMotionAtlas;
}

export async function loadHarnessAssets(): Promise<HarnessAssets> {
  const layout = await loadDiskLayout();
  const index = JSON.parse(readFileSync(join(repoRoot, 'public/models/index.json'), 'utf8')) as { models: ModelInfo[] };
  const models = new Map<string, Model>();
  for (const info of index.models) {
    const buf = readFileSync(join(repoRoot, 'public/models', info.file));
    models.set(info.id, decodeModel(info, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
  }
  const atlas = buildHumanoidMotionAtlas(readFileSync(join(repoRoot, 'public/models/humanoid-motions.bin')));
  return { layout, models, atlas };
}

/** A camera placed the way src/render/camera.ts places the app's: looking at map `(x, y)` at height `h` from
 *  `distance` metres away, `tiltDeg` above the horizon, facing `bearingDeg` clockwise from north. */
export function orbitCamera(x: number, y: number, h: number, distance: number, tiltDeg: number, bearingDeg: number, fovDeg = 42, aspect = 16 / 9): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(fovDeg, aspect, 3.0, 20_000);
  const tilt = (tiltDeg * Math.PI) / 180;
  const bear = (bearingDeg * Math.PI) / 180;
  const horiz = distance * Math.cos(tilt);
  camera.position.set(x - Math.sin(bear) * horiz, Math.max(3, h + distance * Math.sin(tilt)), -(y - Math.cos(bear) * horiz));
  camera.lookAt(x, h, -y);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
}

export function frustumOf(camera: THREE.PerspectiveCamera): THREE.Frustum {
  return new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
}

/** The `CrowdView` a camera gives: its six frustum planes (three.js normals already point inward) and its position. */
export function crowdViewFrom(camera: THREE.PerspectiveCamera, detailDistance: number): CrowdView {
  const planes: number[] = [];
  for (const pl of frustumOf(camera).planes) planes.push(pl.normal.x, pl.normal.y, pl.normal.z, pl.constant);
  return { planes, camX: camera.position.x, camY: camera.position.y, camZ: camera.position.z, detailDistance };
}

/** A view that culls nothing and keeps everyone on the full pose: it must change nothing at all. */
export const EVERYTHING_VIEW: CrowdView = {
  planes: [1, 0, 0, 1e9, -1, 0, 0, 1e9, 0, 1, 0, 1e9, 0, -1, 0, 1e9, 0, 0, 1, 1e9, 0, 0, -1, 1e9],
  camX: 0,
  camY: 0,
  camZ: 0,
  detailDistance: Infinity,
};

/** The two benchmark views: an overview from 2,400 m with the frustum opened wide so that nobody is culled (every
 *  person drawn, all on the far pose), and the app's camera 150 m from Piazza San Marco. */
export function overviewView(detailDistance = 350): CrowdView {
  return crowdViewFrom(orbitCamera(250, -150, 4, 2400, 84, 22, 150), detailDistance);
}

export function streetView(detailDistance = 350): CrowdView {
  return crowdViewFrom(orbitCamera(468, -367, 4, 150, 36, 22), detailDistance);
}

/** `createSimAt` of src/app/main.ts up to the point where it seeds the layers: warmed up 12 minutes and advanced to
 *  one 10 Hz sub-step before the clock time. */
export function simAtSeedPoint(layout: Layout, clockS: number, weather: WeatherPresetId, mose: MoseMode): Sim {
  const WARM_UP_S = 12 * 60;
  const startAt = clockS >= WARM_UP_S ? clockS - WARM_UP_S : clockS - WARM_UP_S + CONFIG.daySeconds;
  const sim = new Sim(layout, { seed: 7, startTime: startAt, weather, moseMode: mose });
  sim.warmUp(WARM_UP_S - 1);
  for (let k = 0; k < CONFIG.moveSubsteps - 1; k += 1) sim.stepMove(false);
  return sim;
}

/** Exact copy of `createSimAt` in src/app/main.ts: warm up 12 minutes, seed the layer one sub-step before the clock.
 *  Several layers (each with its own optional view) can be seeded on the same simulation. */
export function appWarmedSim(
  layout: Layout,
  layer: PeopleLayer | readonly PeopleLayer[],
  clockS: number,
  weather: WeatherPresetId,
  mose: MoseMode,
  views: readonly (CrowdView | undefined)[] = [],
): Sim {
  const sim = simAtSeedPoint(layout, clockS, weather, mose);
  const layers = layer instanceof PeopleLayer ? [layer] : layer;
  for (let i = 0; i < layers.length; i += 1) {
    layers[i].resetInterpolation();
    layers[i].update(sim.people.people, 0, sim.tide.passerelleDeployed, 1, CONFIG.dtMove, views[i]);
    layers[i].capturePrev();
  }
  sim.stepMove();
  return sim;
}

/** The 13:30 peak: seed 7 from 08:30 advanced five hours in whole seconds, layer seeded on the final state. */
export function peakSim(layout: Layout, layer: PeopleLayer, view?: CrowdView): Sim {
  const sim = new Sim(layout, { seed: 7, startTime: 8.5 * 3600, weather: 'clear', moseMode: 'auto' });
  sim.run(5 * 3600);
  layer.resetInterpolation();
  layer.update(sim.people.people, 0, sim.tide.passerelleDeployed, 1, CONFIG.dtMove, view);
  return sim;
}

const i32 = new Int32Array(4);
const i32Bytes = new Uint8Array(i32.buffer);
let posScratch = new Float64Array(0);
let idScratch = new Int32Array(0);

function feedInts(h: Hash, a: number, b = 0, c = 0, d = 0): void {
  i32[0] = a;
  i32[1] = b;
  i32[2] = c;
  i32[3] = d;
  h.update(i32Bytes);
}

function feedFloats(h: Hash, arr: ArrayLike<number>, floats: number): void {
  const f = arr as Float32Array;
  h.update(new Uint8Array(f.buffer, f.byteOffset, floats * 4));
}

function feedIds(h: Hash, ids: readonly number[], count: number): void {
  if (ids.length !== count) throw new Error(`personIds length ${ids.length} !== instance count ${count}`);
  if (idScratch.length < count) idScratch = new Int32Array(count * 2 + 64);
  for (let i = 0; i < count; i += 1) idScratch[i] = ids[i];
  h.update(new Uint8Array(idScratch.buffer, 0, count * 4));
}

/** Every buffer must be flagged for upload on every update: `needsUpdate = true` bumps the attribute version. */
const lastVersion = new WeakMap<object, number>();

function assertFlagged(attr: { version: number }, what: string): void {
  const prev = lastVersion.get(attr);
  if (prev !== undefined && attr.version <= prev) throw new Error(`${what} was not flagged needsUpdate by the last update`);
  lastVersion.set(attr, attr.version);
}

/** Feed every live instanced buffer of `layer` (and its public read-outs) into `h`; returns the people instance count. */
export function feedLayer(h: Hash, layer: PeopleLayer, people: readonly Person[]): number {
  let instances = 0;
  for (const mesh of layer.crowdMeshes) {
    const n = mesh.count;
    instances += n;
    const stride = mesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
    const idle = mesh.geometry.getAttribute('aIdle') as THREE.InstancedBufferAttribute;
    const clip = mesh.geometry.getAttribute('aClip') as THREE.InstancedBufferAttribute;
    assertFlagged(mesh.instanceMatrix, `${mesh.name} instanceMatrix`);
    assertFlagged(stride, `${mesh.name} aStride`);
    assertFlagged(idle, `${mesh.name} aIdle`);
    assertFlagged(clip, `${mesh.name} aClip`);
    if (mesh.instanceColor) assertFlagged(mesh.instanceColor, `${mesh.name} instanceColor`);
    feedInts(h, n, mesh.instanceColor ? 1 : 0);
    feedFloats(h, mesh.instanceMatrix.array, n * 16);
    feedFloats(h, stride.array, n * 2);
    feedFloats(h, idle.array, n * 2);
    feedFloats(h, clip.array, n);
    if (mesh.instanceColor) feedFloats(h, mesh.instanceColor.array, n * 3);
    feedIds(h, mesh.userData.personIds as number[], n);
  }
  const shadow = layer.group.getObjectByName('venice-crowd-shadows') as THREE.InstancedMesh | undefined;
  if (shadow) {
    assertFlagged(shadow.instanceMatrix, 'shadow instanceMatrix');
    feedInts(h, shadow.count);
    feedFloats(h, shadow.instanceMatrix.array, shadow.count * 16);
  }
  const carts = layer.group.getObjectByName('venice-handcarts') as THREE.InstancedMesh | undefined;
  if (carts) {
    assertFlagged(carts.instanceMatrix, 'cart instanceMatrix');
    feedInts(h, carts.count);
    feedFloats(h, carts.instanceMatrix.array, carts.count * 16);
    feedIds(h, carts.userData.personIds as number[], carts.count);
  }
  const rc = layer.renderedCount();
  feedInts(h, rc.people, rc.carts, people.length);
  if (rc.people !== instances) throw new Error(`renderedCount ${rc.people} !== summed instance count ${instances}`);
  if (posScratch.length < people.length * 3) posScratch = new Float64Array(people.length * 6 + 64);
  for (let i = 0; i < people.length; i += 1) {
    const rp = layer.renderedPositionOf(people[i].id);
    posScratch[i * 3] = rp ? rp.x : -1e300;
    posScratch[i * 3 + 1] = rp ? rp.y : -1e300;
    posScratch[i * 3 + 2] = rp ? rp.h : -1e300;
  }
  h.update(new Uint8Array(posScratch.buffer, 0, people.length * 24));
  return instances;
}

export function frameDigest(layer: PeopleLayer, people: readonly Person[]): { hex: string; instances: number } {
  const h = createHash('sha256');
  const instances = feedLayer(h, layer, people);
  return { hex: h.digest('hex'), instances };
}

export interface ScenarioResult {
  readonly name: string;
  readonly frames: number;
  /** Sum of drawn people instances over all frames. */
  readonly instances: number;
  /** `Sim.checksum()` at the end of the scenario: tells a simulation change apart from a layer change. */
  readonly simChecksum: number;
  /** SHA-256 over every frame digest in order. */
  readonly digest: string;
  /** Per-frame digests (first 16 hex digits), for locating the first diverging frame. */
  readonly frameDigests: readonly string[];
}

class Recorder {
  readonly frameDigests: string[] = [];
  private readonly chain = createHash('sha256');
  instances = 0;

  frame(layer: PeopleLayer, people: readonly Person[]): string {
    const d = frameDigest(layer, people);
    this.chain.update(d.hex);
    this.frameDigests.push(d.hex.slice(0, 16));
    this.instances += d.instances;
    return d.hex;
  }

  finish(name: string, sim: Sim): ScenarioResult {
    return {
      name,
      frames: this.frameDigests.length,
      instances: this.instances,
      simChecksum: sim.checksum(),
      digest: this.chain.digest('hex'),
      frameDigests: this.frameDigests,
    };
  }
}

const SIXTHS_AFTER = [1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6, 1] as const;
const SIXTHS_BEFORE = [0, 1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6] as const;
const ODD_ALPHAS = [0.07, 0.23, 0.4, 0.58, 0.77, 0.93] as const;

interface Clock {
  anim: number;
}

/** Live 1x cadence: one 10 Hz sub-step, then one frame per alpha (60 fps), `animSeconds` advancing 1/60 s per frame. */
function live(rec: Recorder, sim: Sim, layer: PeopleLayer, clock: Clock, subSteps: number, alphas: readonly number[], deployed?: boolean): void {
  for (let s = 0; s < subSteps; s += 1) {
    layer.capturePrev();
    sim.stepMove();
    for (const a of alphas) {
      clock.anim += 1 / 60;
      layer.update(sim.people.people, clock.anim, deployed ?? sim.tide.passerelleDeployed, a, CONFIG.dtMove);
      rec.frame(layer, sim.people.people);
    }
  }
}

/** Fast-forward cadence: whole 1 s steps with `stepDt = 1.0`, `animSeconds` advancing as the app's 60x does. */
function fast(rec: Recorder, sim: Sim, layer: PeopleLayer, clock: Clock, steps: number, alphas: readonly number[]): void {
  for (let s = 0; s < steps; s += 1) {
    layer.capturePrev();
    sim.step();
    for (const a of alphas) {
      clock.anim += 12 / 60;
      layer.update(sim.people.people, clock.anim, sim.tide.passerelleDeployed, a, CONFIG.dt);
      rec.frame(layer, sim.people.people);
    }
  }
}

function assertSame(a: string, b: string, what: string): void {
  if (a !== b) throw new Error(`${what}: repeated update with unchanged inputs produced different buffers`);
}

export interface RunOptions {
  /** Only run scenarios whose name starts with one of these prefixes. */
  readonly only?: readonly string[];
  readonly log?: (line: string) => void;
}

/** Scenario groups share a simulation, so each group is run whole; `only` filters by group prefix (`clear`, `peak`, `dawn`, `flood`). */
export function runScenarios(assets: HarnessAssets, opts: RunOptions = {}): ScenarioResult[] {
  const { layout, models, atlas } = assets;
  const want = (group: string): boolean => !opts.only || opts.only.some((p) => group.startsWith(p));
  const log = opts.log ?? ((): void => {});
  const out: ScenarioResult[] = [];
  const push = (r: ScenarioResult): void => {
    out.push(r);
    log(`${r.name}: ${r.frames} frames, ${r.instances} instances, sim ${r.simChecksum}, ${r.digest.slice(0, 16)}`);
  };

  if (want('clear')) {
    // (a) 11:30 clear after the app's warm-up, 1x cadence for 40 simulated seconds at 6 frames per sub-step.
    const layer = new PeopleLayer(models, layout, atlas);
    const sim = appWarmedSim(layout, layer, 11.5 * 3600, 'clear', 'auto');
    const clock: Clock = { anim: 0 };
    let rec = new Recorder();
    live(rec, sim, layer, clock, 400, SIXTHS_AFTER);
    push(rec.finish('clear-1130-1x', sim));

    // (e) Pause: the same state, alpha and animSeconds repeated must give identical buffers; then a reset.
    rec = new Recorder();
    layer.capturePrev();
    sim.stepMove();
    let first = '';
    for (let k = 0; k < 5; k += 1) {
      layer.update(sim.people.people, clock.anim, sim.tide.passerelleDeployed, 0.5, CONFIG.dtMove);
      const d = rec.frame(layer, sim.people.people);
      if (k === 0) first = d;
      else assertSame(first, d, 'pause at alpha 0.5');
    }
    layer.resetInterpolation();
    for (let k = 0; k < 3; k += 1) {
      layer.update(sim.people.people, clock.anim, sim.tide.passerelleDeployed, 0.37, CONFIG.dtMove);
      const d = rec.frame(layer, sim.people.people);
      if (k === 0) first = d;
      else assertSame(first, d, 'pause after resetInterpolation');
    }
    live(rec, sim, layer, clock, 10, SIXTHS_BEFORE);
    // Clock jump as `advanceTime` does it: whole seconds, then a reset before the next frame.
    sim.run(60);
    clock.anim += 60;
    layer.resetInterpolation();
    layer.update(sim.people.people, clock.anim, sim.tide.passerelleDeployed, 0.3, CONFIG.dtMove);
    rec.frame(layer, sim.people.people);
    live(rec, sim, layer, clock, 6, ODD_ALPHAS);
    push(rec.finish('clear-pause-reset-jump', sim));

    // The geometry tests build the layer without a motion atlas, and one test builds it without a layout.
    rec = new Recorder();
    const bare = new PeopleLayer(models, layout);
    bare.update(sim.people.people, 0, sim.tide.passerelleDeployed, 1, CONFIG.dtMove);
    rec.frame(bare, sim.people.people);
    live(rec, sim, bare, { anim: 0 }, 6, SIXTHS_AFTER);
    const flat = new PeopleLayer(models);
    flat.update(sim.people.people, 0, sim.tide.passerelleDeployed, 1, CONFIG.dtMove);
    rec.frame(flat, sim.people.people);
    live(rec, sim, flat, { anim: 0 }, 3, ODD_ALPHAS);
    push(rec.finish('clear-no-atlas-no-layout', sim));
  }

  if (want('peak')) {
    // (b) 13:30 peak after sim.run(5 h) from 08:30, 1x cadence for 20 s.
    const layer = new PeopleLayer(models, layout, atlas);
    const sim = peakSim(layout, layer);
    const clock: Clock = { anim: 0 };
    let rec = new Recorder();
    rec.frame(layer, sim.people.people);
    live(rec, sim, layer, clock, 200, SIXTHS_BEFORE);
    push(rec.finish('peak-1330-1x', sim));

    // (d) The 60x path: whole sim.step() with stepDt = 1.0 and alpha sweeping, 20 steps.
    rec = new Recorder();
    fast(rec, sim, layer, clock, 20, [0.04, 0.25, 0.5, 0.75, 1]);
    push(rec.finish('peak-60x', sim));
  }

  if (want('dawn')) {
    // Morning deliveries: porters and handcarts crossing bridges, fast-forwarded with long one-second chords.
    const layer = new PeopleLayer(models, layout, atlas);
    const sim = appWarmedSim(layout, layer, 6.75 * 3600, 'clear', 'auto');
    const clock: Clock = { anim: 0 };
    let rec = new Recorder();
    fast(rec, sim, layer, clock, 120, [0.35, 0.8]);
    push(rec.finish('dawn-60x', sim));
    rec = new Recorder();
    live(rec, sim, layer, clock, 30, SIXTHS_BEFORE);
    push(rec.finish('dawn-1x', sim));
  }

  if (want('flood')) {
    // (c) Acqua alta with MOSE lowered: the piazza floods and the passerelle deploy, 1x cadence for 20 s.
    const layer = new PeopleLayer(models, layout, atlas);
    const sim = appWarmedSim(layout, layer, 11.5 * 3600, 'acqua-alta', 'lowered');
    if (!sim.tide.passerelleDeployed) throw new Error('flood scenario: passerelle are not deployed');
    const clock: Clock = { anim: 0 };
    let rec = new Recorder();
    live(rec, sim, layer, clock, 200, ODD_ALPHAS);
    push(rec.finish('flood-1x', sim));

    // The deployed flag flipping clears the pose cache; drive it both ways on a live crowd.
    rec = new Recorder();
    live(rec, sim, layer, clock, 6, SIXTHS_AFTER, false);
    live(rec, sim, layer, clock, 6, SIXTHS_AFTER, true);
    push(rec.finish('flood-flag-flip', sim));

    rec = new Recorder();
    fast(rec, sim, layer, clock, 20, [0.5, 0.96]);
    push(rec.finish('flood-60x', sim));
  }

  return out;
}
