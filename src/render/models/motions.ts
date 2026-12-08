// CC0 1.0 humanoid motion pack decoder & 19-bone studio-rig GPU animation atlas builder.
// Decodes public/models/humanoid-motions.bin (FMBP format from ../3d-maker) using Three.js's
// bundled fflate gunzip (zero extra runtime dependencies) and bakes 8 Venetian clips x 32 frames
// x 19 bones into one 57x256 RGBAFloat DataTexture for zero-CPU GPU instanced skeletal animation.

import * as THREE from 'three';
import { gunzipSync, strFromU8 } from 'three/addons/libs/fflate.module.js';

export const BONE_COUNT = 19;
export const FRAMES_PER_CLIP = 32;

export const VENICE_CLIP_NAMES = [
  'Idle',
  'Walk',
  'Walk formal',
  'Walk carrying',
  'Pushing',
  'Talking',
  'Phone call',
  'Jog',
] as const;

export type VeniceClipName = (typeof VENICE_CLIP_NAMES)[number];

export const CLIP_IDLE = 0;
export const CLIP_WALK = 1;
export const CLIP_WALK_FORMAL = 2;
export const CLIP_WALK_CARRYING = 3;
export const CLIP_PUSHING = 4;
export const CLIP_TALKING = 5;
export const CLIP_PHONE = 6;
export const CLIP_JOG = 7;

export const CLIP_COUNT = VENICE_CLIP_NAMES.length;
export const MOTION_TEX_WIDTH = BONE_COUNT * 3; // 57 texels (3 vec4 rows per 3x4 affine bone matrix)
export const MOTION_TEX_HEIGHT = CLIP_COUNT * FRAMES_PER_CLIP; // 256 texels

interface BoneDef {
  readonly name: string;
  readonly parent: number; // -1 for Hips root
  readonly offset: readonly [number, number, number];
  readonly sources: readonly string[];
}

// Exact 19-bone studio rig hierarchy & rest offsets matching 3d-maker hospitality-person & venetian-gondolier
const STUDIO_BONES: readonly BoneDef[] = [
  { name: 'Hips', parent: -1, offset: [0, 0.925, 0], sources: ['Hips'] },
  { name: 'Spine', parent: 0, offset: [0, 0.14, 0], sources: ['Spine'] },
  { name: 'Chest', parent: 1, offset: [0, 0.266, 0], sources: ['Spine1', 'Spine2'] },
  { name: 'Neck', parent: 2, offset: [0, 0.122, 0], sources: ['Neck'] },
  { name: 'Head', parent: 3, offset: [0, 0.078, 0.003], sources: ['Head'] },
  { name: 'LeftShoulder', parent: 2, offset: [0.145, 0.06, 0], sources: ['LeftShoulder'] },
  { name: 'LeftArm', parent: 5, offset: [0.032, 0, 0], sources: ['LeftArm'] },
  { name: 'LeftForeArm', parent: 6, offset: [0, -0.285, -0.005], sources: ['LeftForeArm'] },
  { name: 'LeftHand', parent: 7, offset: [0.008, -0.247, 0.014], sources: ['LeftHand'] },
  { name: 'RightShoulder', parent: 2, offset: [-0.145, 0.06, 0], sources: ['RightShoulder'] },
  { name: 'RightArm', parent: 9, offset: [-0.032, 0, 0], sources: ['RightArm'] },
  { name: 'RightForeArm', parent: 10, offset: [0, -0.285, -0.005], sources: ['RightForeArm'] },
  { name: 'RightHand', parent: 11, offset: [-0.008, -0.247, 0.014], sources: ['RightHand'] },
  { name: 'LeftUpLeg', parent: 0, offset: [0.086, -0.044, 0], sources: ['LeftUpLeg'] },
  { name: 'LeftLeg', parent: 13, offset: [0.01, -0.414, 0.004], sources: ['LeftLeg'] },
  { name: 'LeftFoot', parent: 14, offset: [0, -0.388, -0.003], sources: ['LeftFoot'] },
  { name: 'RightUpLeg', parent: 0, offset: [-0.086, -0.044, 0], sources: ['RightUpLeg'] },
  { name: 'RightLeg', parent: 16, offset: [-0.01, -0.414, 0.004], sources: ['RightLeg'] },
  { name: 'RightFoot', parent: 17, offset: [0, -0.388, -0.003], sources: ['RightFoot'] },
];

const LEFT_FOOT_IDX = 15;
const RIGHT_FOOT_IDX = 18;
const MOTION_PACK_MAGIC = 'FMBP';
const MOTION_QUANT_SCALE = 10000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface ClipHeader {
  name: string;
  duration: number;
  frames: number;
  tracks: string[];
  byteOffset: number;
  byteLength: number;
}

interface ParsedPack {
  headers: ClipHeader[];
  payload: Uint8Array;
}

interface DecodedClip {
  name: string;
  duration: number;
  times: number[];
  hips: number[];
  tracks: Record<string, number[]>;
}

export interface HumanoidMotionAtlas {
  readonly texture: THREE.DataTexture;
  readonly data: Float32Array;
  readonly clipDurations: readonly number[];
  readonly totalPackClips: number;
  readonly width: number;
  readonly height: number;
  dispose(): void;
}

function parseMotionPack(input: ArrayBuffer | Uint8Array): ParsedPack {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 8) throw new Error('Invalid motion pack: truncated header.');
  const magic = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
  if (magic !== MOTION_PACK_MAGIC) throw new Error(`Invalid motion pack magic: ${magic}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const manifestLen = view.getUint32(4, true);
  const payloadStart = 8 + manifestLen;
  if (payloadStart > bytes.byteLength) throw new Error('Invalid motion pack: truncated manifest.');
  const raw: unknown = JSON.parse(strFromU8(bytes.subarray(8, payloadStart)));
  if (!Array.isArray(raw)) throw new Error('Invalid motion pack: manifest must be an array.');
  const payload = bytes.subarray(payloadStart);
  const headers: ClipHeader[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new Error('Invalid motion pack entry.');
    const r = item as Record<string, unknown>;
    if (
      typeof r.name !== 'string' ||
      typeof r.duration !== 'number' ||
      typeof r.frames !== 'number' ||
      !Array.isArray(r.tracks) ||
      typeof r.byteOffset !== 'number' ||
      typeof r.byteLength !== 'number' ||
      r.byteOffset < 0 ||
      r.byteLength <= 0 ||
      r.byteOffset + r.byteLength > payload.byteLength
    ) {
      throw new Error('Invalid motion pack clip header.');
    }
    const tracks = r.tracks.filter((t): t is string => typeof t === 'string' && !FORBIDDEN_KEYS.has(t));
    headers.push({
      name: r.name,
      duration: r.duration,
      frames: r.frames,
      tracks,
      byteOffset: r.byteOffset,
      byteLength: r.byteLength,
    });
  }
  return { headers, payload };
}

function decodeClip(pack: ParsedPack, header: ClipHeader): DecodedClip {
  const compressed = pack.payload.subarray(header.byteOffset, header.byteOffset + header.byteLength);
  const split = gunzipSync(compressed);
  const frames = header.frames;
  const expectedInts = (1 + 3 + header.tracks.length * 4) * frames;
  if (split.byteLength !== expectedInts * 2) {
    throw new Error(`Corrupt motion clip payload for ${header.name}`);
  }
  const invScale = 1 / MOTION_QUANT_SCALE;
  let off = 0;
  const readDelta = (): number => {
    const lo = split[off] ?? 0;
    const hi = split[expectedInts + off] ?? 0;
    off += 1;
    return ((hi << 24) >> 16) | lo;
  };

  const times = new Array<number>(frames);
  let prev = 0;
  for (let i = 0; i < frames; i += 1) {
    prev += readDelta();
    times[i] = prev * invScale;
  }

  const hips = new Array<number>(frames * 3);
  for (let c = 0; c < 3; c += 1) {
    prev = 0;
    for (let i = 0; i < frames; i += 1) {
      prev += readDelta();
      hips[i * 3 + c] = prev * invScale;
    }
  }

  const tracks = Object.create(null) as Record<string, number[]>;
  for (const trackName of header.tracks) {
    const values = new Array<number>(frames * 4);
    for (let c = 0; c < 4; c += 1) {
      prev = 0;
      for (let i = 0; i < frames; i += 1) {
        prev += readDelta();
        values[i * 4 + c] = prev * invScale;
      }
    }
    tracks[trackName] = values;
  }

  return { name: header.name, duration: header.duration, times, hips, tracks };
}

function buildRetargetBases(): {
  fromParent: THREE.Quaternion[];
  toSource: THREE.Quaternion[];
  invBindMatrices: THREE.Matrix4[];
  restFootY: number;
} {
  const identity = new THREE.Quaternion();
  const basisByName = new Map<string, THREE.Quaternion>();

  const setArmBasis = (side: 'Left' | 'Right', sign: number, armChildIdx: number, foreChildIdx: number): void => {
    const canonical = new THREE.Vector3(sign, 0, 0);
    const armDir = new THREE.Vector3(...STUDIO_BONES[armChildIdx].offset).normalize();
    const foreDir = new THREE.Vector3(...STUDIO_BONES[foreChildIdx].offset).normalize();
    const armBasis = new THREE.Quaternion().setFromUnitVectors(armDir, canonical);
    const foreBasis = new THREE.Quaternion().setFromUnitVectors(foreDir, canonical);
    basisByName.set(`${side}Arm`, armBasis);
    basisByName.set(`${side}ForeArm`, foreBasis);
    basisByName.set(`${side}Hand`, foreBasis);
  };
  setArmBasis('Left', 1, 7, 8);
  setArmBasis('Right', -1, 11, 12);

  const fromParent: THREE.Quaternion[] = [];
  const toSource: THREE.Quaternion[] = [];
  const bindWorld: THREE.Matrix4[] = [];
  const invBindMatrices: THREE.Matrix4[] = [];

  for (let i = 0; i < BONE_COUNT; i += 1) {
    const def = STUDIO_BONES[i];
    const parentName = def.parent >= 0 ? STUDIO_BONES[def.parent].name : '';
    fromParent.push((basisByName.get(parentName) ?? identity).clone().invert());
    toSource.push((basisByName.get(def.name) ?? identity).clone());

    const localM = new THREE.Matrix4().makeTranslation(def.offset[0], def.offset[1], def.offset[2]);
    const worldM = def.parent >= 0 ? bindWorld[def.parent].clone().multiply(localM) : localM;
    bindWorld.push(worldM);
    invBindMatrices.push(worldM.clone().invert());
  }

  const restFootY = Math.min(bindWorld[LEFT_FOOT_IDX].elements[13], bindWorld[RIGHT_FOOT_IDX].elements[13]);
  return { fromParent, toSource, invBindMatrices, restFootY };
}

function sampleQuatTrack(times: readonly number[], vals: readonly number[], t: number, out: THREE.Quaternion): void {
  const n = times.length;
  if (t <= times[0] || n <= 1) {
    out.set(vals[0], vals[1], vals[2], vals[3]).normalize();
    return;
  }
  if (t >= times[n - 1]) {
    const o = (n - 1) * 4;
    out.set(vals[o], vals[o + 1], vals[o + 2], vals[o + 3]).normalize();
    return;
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const dt = Math.max(1e-6, times[hi] - times[lo]);
  const f = (t - times[lo]) / dt;
  const o0 = lo * 4;
  const o1 = hi * 4;
  const qa = tmpQa.set(vals[o0], vals[o0 + 1], vals[o0 + 2], vals[o0 + 3]).normalize();
  const qb = tmpQb.set(vals[o1], vals[o1 + 1], vals[o1 + 2], vals[o1 + 3]).normalize();
  out.copy(qa).slerp(qb, f).normalize();
}

function sampleVecY(times: readonly number[], hips: readonly number[], t: number): number {
  const n = times.length;
  if (t <= times[0] || n <= 1) return hips[1] ?? 0;
  if (t >= times[n - 1]) return hips[(n - 1) * 3 + 1] ?? 0;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const dt = Math.max(1e-6, times[hi] - times[lo]);
  const f = (t - times[lo]) / dt;
  return (hips[lo * 3 + 1] ?? 0) * (1 - f) + (hips[hi * 3 + 1] ?? 0) * f;
}

const tmpQa = new THREE.Quaternion();
const tmpQb = new THREE.Quaternion();
const tmpQ = new THREE.Quaternion();
const tmpPart = new THREE.Quaternion();
const tmpPos = new THREE.Vector3();
const tmpScale = new THREE.Vector3(1, 1, 1);
const tmpLocalM = new THREE.Matrix4();
const tmpSkinM = new THREE.Matrix4();

/** Build the baked 57x256 RGBAFloat GPU animation atlas synchronously from raw `humanoid-motions.bin` bytes. */
export function buildHumanoidMotionAtlas(buffer: ArrayBuffer | Uint8Array): HumanoidMotionAtlas {
  const pack = parseMotionPack(buffer);
  const byName = new Map(pack.headers.map((h) => [h.name, h]));
  const { fromParent, toSource, invBindMatrices, restFootY } = buildRetargetBases();

  const data = new Float32Array(MOTION_TEX_WIDTH * MOTION_TEX_HEIGHT * 4);
  const clipDurations: number[] = [];
  const worldMats = Array.from({ length: BONE_COUNT }, () => new THREE.Matrix4());

  for (let c = 0; c < CLIP_COUNT; c += 1) {
    const clipName = VENICE_CLIP_NAMES[c];
    const header = byName.get(clipName);
    if (!header) throw new Error(`Missing required CC0 motion clip "${clipName}" in humanoid-motions.bin`);
    const clip = decodeClip(pack, header);
    clipDurations.push(clip.duration);
    const maxTime = clip.times[clip.times.length - 1] ?? clip.duration;

    for (let f = 0; f < FRAMES_PER_CLIP; f += 1) {
      // Sample cleanly around the loop [0, maxTime) so frame 31 wraps seamlessly back to frame 0
      const t = (f / FRAMES_PER_CLIP) * maxTime;
      const rawHipDy = sampleVecY(clip.times, clip.hips, t) * (0.925 / 0.95);
      const hipY = 0.925 + Math.max(-0.05, Math.min(0.05, rawHipDy));

      for (let b = 0; b < BONE_COUNT; b += 1) {
        const def = STUDIO_BONES[b];
        tmpQ.copy(fromParent[b]);
        let hasTrack = false;
        for (const src of def.sources) {
          const track = clip.tracks[src];
          if (!track) continue;
          sampleQuatTrack(clip.times, track, t, tmpPart);
          tmpQ.multiply(tmpPart);
          hasTrack = true;
        }
        if (hasTrack) tmpQ.multiply(toSource[b]).normalize();
        else tmpQ.identity();

        if (b === 0) tmpPos.set(0, hipY, 0);
        else tmpPos.set(def.offset[0], def.offset[1], def.offset[2]);

        tmpLocalM.compose(tmpPos, tmpQ, tmpScale);
        if (def.parent >= 0) worldMats[b].multiplyMatrices(worldMats[def.parent], tmpLocalM);
        else worldMats[b].copy(tmpLocalM);
      }

      // Ground the lowest planted foot ankle onto restFootY so crouching/pushing/walking soles ALWAYS kiss stone (0 mm float or sink!)
      const minFootY = Math.min(worldMats[LEFT_FOOT_IDX].elements[13], worldMats[RIGHT_FOOT_IDX].elements[13]);
      const liftY = Math.max(-0.18, Math.min(0.18, restFootY - minFootY));

      const row = c * FRAMES_PER_CLIP + f;
      for (let b = 0; b < BONE_COUNT; b += 1) {
        tmpSkinM.multiplyMatrices(worldMats[b], invBindMatrices[b]);
        const e = tmpSkinM.elements;
        // Store 3 rows of the 3x4 affine skinning matrix (column-major Three.js elements -> row-major texels)
        const base = (row * MOTION_TEX_WIDTH + b * 3) * 4;
        data[base] = e[0];
        data[base + 1] = e[4];
        data[base + 2] = e[8];
        data[base + 3] = e[12];

        data[base + 4] = e[1];
        data[base + 5] = e[5];
        data[base + 6] = e[9];
        data[base + 7] = e[13] + liftY;

        data[base + 8] = e[2];
        data[base + 9] = e[6];
        data[base + 10] = e[10];
        data[base + 11] = e[14];
      }
    }
  }

  const texture = new THREE.DataTexture(data, MOTION_TEX_WIDTH, MOTION_TEX_HEIGHT, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;

  return {
    texture,
    data,
    clipDurations,
    totalPackClips: pack.headers.length,
    width: MOTION_TEX_WIDTH,
    height: MOTION_TEX_HEIGHT,
    dispose(): void {
      texture.dispose();
    },
  };
}

/** Load and bake `public/models/humanoid-motions.bin` for browser runtime GPU skeletal animation. */
export async function loadHumanoidMotions(base = `${import.meta.env.BASE_URL}models/`): Promise<HumanoidMotionAtlas> {
  const res = await fetch(`${base}humanoid-motions.bin`);
  if (!res.ok) throw new Error(`Failed to load models/humanoid-motions.bin (${res.status})`);
  return buildHumanoidMotionAtlas(await res.arrayBuffer());
}

/** CPU evaluator matching the GPU skinned crowd vertex shader bit-for-bit (used by click raycasting & tests). */
export function evaluateSkinnedVertex(
  atlas: HumanoidMotionAtlas,
  clipIndex: number,
  phaseRad: number,
  blendAmp: number,
  x: number,
  y: number,
  z: number,
  b0: number,
  b1: number,
  w0: number,
  w1: number,
  out: THREE.Vector3,
): void {
  const amp = blendAmp < 0 ? 0 : blendAmp > 1 ? 1 : blendAmp;
  if (amp <= 0.0001) {
    out.set(x, y, z);
    return;
  }
  const c = Math.max(0, Math.min(CLIP_COUNT - 1, Math.round(clipIndex)));
  const tau = Math.PI * 2;
  const u = (((phaseRad % tau) + tau) % tau) / tau;
  const fFloat = u * FRAMES_PER_CLIP;
  const f0 = Math.floor(fFloat) % FRAMES_PER_CLIP;
  const f1 = (f0 + 1) % FRAMES_PER_CLIP;
  const frac = fFloat - Math.floor(fFloat);

  const row0 = c * FRAMES_PER_CLIP + f0;
  const row1 = c * FRAMES_PER_CLIP + f1;
  const d = atlas.data;

  const evalBone = (bone: number): [number, number, number] => {
    const bi = Math.max(0, Math.min(BONE_COUNT - 1, Math.round(bone)));
    const o0 = (row0 * MOTION_TEX_WIDTH + bi * 3) * 4;
    const o1 = (row1 * MOTION_TEX_WIDTH + bi * 3) * 4;
    const m00 = d[o0] + (d[o1] - d[o0]) * frac;
    const m01 = d[o0 + 1] + (d[o1 + 1] - d[o0 + 1]) * frac;
    const m02 = d[o0 + 2] + (d[o1 + 2] - d[o0 + 2]) * frac;
    const m03 = d[o0 + 3] + (d[o1 + 3] - d[o0 + 3]) * frac;

    const m10 = d[o0 + 4] + (d[o1 + 4] - d[o0 + 4]) * frac;
    const m11 = d[o0 + 5] + (d[o1 + 5] - d[o0 + 5]) * frac;
    const m12 = d[o0 + 6] + (d[o1 + 6] - d[o0 + 6]) * frac;
    const m13 = d[o0 + 7] + (d[o1 + 7] - d[o0 + 7]) * frac;

    const m20 = d[o0 + 8] + (d[o1 + 8] - d[o0 + 8]) * frac;
    const m21 = d[o0 + 9] + (d[o1 + 9] - d[o0 + 9]) * frac;
    const m22 = d[o0 + 10] + (d[o1 + 10] - d[o0 + 10]) * frac;
    const m23 = d[o0 + 11] + (d[o1 + 11] - d[o0 + 11]) * frac;

    return [
      m00 * x + m01 * y + m02 * z + m03,
      m10 * x + m11 * y + m12 * z + m13,
      m20 * x + m21 * y + m22 * z + m23,
    ];
  };

  const p0 = evalBone(b0);
  let px = p0[0];
  let py = p0[1];
  let pz = p0[2];
  if (w1 > 0.001) {
    const p1 = evalBone(b1);
    px = p0[0] * w0 + p1[0] * w1;
    py = p0[1] * w0 + p1[1] * w1;
    pz = p0[2] * w0 + p1[2] * w1;
  }

  out.set(
    x + (px - x) * amp,
    Math.max(0, y + (py - y) * amp),
    z + (pz - z) * amp,
  );
}
