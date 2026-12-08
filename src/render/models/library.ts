// Runtime loader and shader material factories for compact quantized `.bin` models under public/models/.

import * as THREE from 'three';
import { BONE_COUNT, CLIP_COUNT, FRAMES_PER_CLIP } from './motions.ts';

export interface ModelInfo {
  id: string;
  name: string;
  category: 'vessel' | 'prop' | 'character';
  source: 'original' | '3d-maker' | 'polyfork';
  credit: string;
  file: string;
  vertices: number;
  triangles: number;
  box: [number, number, number, number, number, number];
  palette: number[];
  glowSlots?: number[];
  skinned?: boolean;
  paintedSlot?: number;
}

export const CHARACTER_MODEL_IDS = [
  'venice-person',
  'venice-person-tourist-hat',
  'venice-person-backpacker',
  'venice-person-evening',
  'venice-person-business',
  'venice-person-senior',
  'venice-person-student',
  'venice-person-traveller',
  'venice-person-reception',
  'venice-person-waiter',
  'venice-person-barista',
  'venice-person-chef',
  'venice-person-porter',
  'venice-person-worker',
  'venice-gondolier',
] as const;

export interface Model {
  info: ModelInfo;
  geometry: THREE.BufferGeometry;
}

export type Models = ReadonlyMap<string, Model>;

export const REQUIRED_MODEL_IDS = [
  'venice-vaporetto',
  'venice-gondola',
  'venice-traghetto',
  'venice-water-taxi',
  'venice-cargo-barge',
  'venice-waste-barge',
  'venice-emergency',
  'venice-person',
  'venice-handcart',
  'venice-cafe-set',
  'venice-market-stall',
] as const;

export function assertRequiredModels(models: Models): void {
  const missing = REQUIRED_MODEL_IDS.filter((id) => !models.has(id));
  if (missing.length > 0) {
    throw new Error(`Missing required 3D models: ${missing.join(', ')}`);
  }
}

export function decodeModel(info: ModelInfo, data: ArrayBuffer): Model {
  const n = info.vertices;
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(info.triangles) || info.triangles <= 0) {
    throw new Error(`Invalid model header for ${info.id}: vertices=${n}, triangles=${info.triangles}`);
  }
  if (!(info.box[3] > 0) || !(info.box[4] > 0) || !(info.box[5] > 0)) {
    throw new Error(`Invalid model bounding box for ${info.id}: [${info.box.join(', ')}]`);
  }
  const offset = Math.ceil((n * 6 + n) / 4) * 4;
  const idxEnd = offset + info.triangles * 6;
  const skinOffset = info.skinned ? Math.ceil(idxEnd / 4) * 4 : idxEnd;
  const requiredBytes = info.skinned ? skinOffset + n * 4 : idxEnd;
  if (data.byteLength < requiredBytes) {
    throw new Error(`Truncated model binary ${info.file}: expected >=${requiredBytes} bytes, got ${data.byteLength}`);
  }
  const q = new Int16Array(data, 0, n * 3);
  const position = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < 3; k += 1) {
      position[i * 3 + k] = info.box[k] + ((q[i * 3 + k] + 32768) / 65535) * info.box[3 + k];
    }
  }
  const slots = new Uint8Array(data, n * 6, n);
  const index = new Uint16Array(data.slice(offset, offset + info.triangles * 6));
  for (let i = 0; i < index.length; i += 1) {
    if (index[i] >= n) {
      throw new Error(`Corrupt index in ${info.file}: index ${index[i]} >= vertex count ${n}`);
    }
  }

  const color = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) {
    const s = slots[i];
    color[i * 3] = info.palette[s * 3] ?? 0.8;
    color[i * 3 + 1] = info.palette[s * 3 + 1] ?? 0.8;
    color[i * 3 + 2] = info.palette[s * 3 + 2] ?? 0.8;
  }

  let nonDegenerateTris = 0;
  let totalArea = 0;
  for (let t = 0; t < info.triangles; t += 1) {
    const i0 = index[t * 3] * 3;
    const i1 = index[t * 3 + 1] * 3;
    const i2 = index[t * 3 + 2] * 3;
    const ux = position[i1] - position[i0];
    const uy = position[i1 + 1] - position[i0 + 1];
    const uz = position[i1 + 2] - position[i0 + 2];
    const vx = position[i2] - position[i0];
    const vy = position[i2 + 1] - position[i0 + 1];
    const vz = position[i2 + 2] - position[i0 + 2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    const area2 = Math.hypot(cx, cy, cz);
    if (area2 > 1e-6) {
      nonDegenerateTris += 1;
      totalArea += area2 * 0.5;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('slot', new THREE.BufferAttribute(Float32Array.from(slots), 1));
  geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  if (info.skinned) {
    const rawSkin = new Uint8Array(data, skinOffset, n * 4);
    const skinIndex = new Float32Array(n * 2);
    const skinWeight = new Float32Array(n * 2);
    for (let i = 0; i < n; i += 1) {
      const b0 = Math.min(BONE_COUNT - 1, rawSkin[i * 4]);
      const b1 = Math.min(BONE_COUNT - 1, rawSkin[i * 4 + 1]);
      const w0Raw = rawSkin[i * 4 + 2];
      const w1Raw = rawSkin[i * 4 + 3];
      const wSum = w0Raw + w1Raw;
      skinIndex[i * 2] = b0;
      skinIndex[i * 2 + 1] = b1;
      if (wSum > 0) {
        skinWeight[i * 2] = w0Raw / wSum;
        skinWeight[i * 2 + 1] = w1Raw / wSum;
      } else {
        skinWeight[i * 2] = 1;
        skinWeight[i * 2 + 1] = 0;
      }
    }
    geometry.setAttribute('aSkinIndex', new THREE.BufferAttribute(skinIndex, 2));
    geometry.setAttribute('aSkinWeight', new THREE.BufferAttribute(skinWeight, 2));
  }
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  geometry.computeBoundingBox();

  const bb = geometry.boundingBox;
  const minValidTris = Math.max(4, Math.ceil(info.triangles * 0.9));
  if (
    !geometry.boundingSphere ||
    !bb ||
    !Number.isFinite(geometry.boundingSphere.radius) ||
    geometry.boundingSphere.radius <= 1e-3 ||
    bb.max.x - bb.min.x <= 0.05 ||
    bb.max.y - bb.min.y <= 0.05 ||
    bb.max.z - bb.min.z <= 0.05 ||
    nonDegenerateTris < minValidTris ||
    totalArea <= 1e-4
  ) {
    geometry.dispose();
    throw new Error(
      `Corrupt/degenerate model geometry in ${info.file}: validTris=${nonDegenerateTris}/${info.triangles}, radius=${geometry.boundingSphere?.radius ?? 0}, area=${totalArea}`,
    );
  }

  return { info, geometry };
}

export async function loadModels(base = `${import.meta.env.BASE_URL}models/`): Promise<Models> {
  const res = await fetch(`${base}index.json`);
  if (!res.ok) throw new Error(`Failed to load models/index.json (${res.status})`);
  const index = (await res.json()) as { models: ModelInfo[] };
  const loaded = await Promise.all(
    index.models.map(async (info) => {
      const binRes = await fetch(`${base}${info.file}`);
      if (!binRes.ok) throw new Error(`Failed to load model ${info.file} (${binRes.status})`);
      return [info.id, decodeModel(info, await binRes.arrayBuffer())] as const;
    }),
  );
  const map = new Map(loaded);
  assertRequiredModels(map);
  return map;
}

export function flatModelMaterial(roughness = 0.62, metalness = 0.06): THREE.MeshStandardMaterial | THREE.MeshLambertMaterial {
  // Reserve full GGX PBR + PMREM IBL for glossy hulls/vehicles; matte props & handcarts run at 3x GPU speed on Lambert
  if (roughness > 0.55) {
    return new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  }
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness,
    metalness,
  });
}

/** PBR material whose listed palette slots glow warmly at dusk/night while catching real Venetian sky reflections. */
export function glowingModelMaterial(
  slots: readonly number[],
  emissiveHex: number,
  roughness = 0.42,
  metalness = 0.12,
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness,
    metalness,
    emissive: emissiveHex,
    emissiveIntensity: 0,
  });
  if (slots.length === 0) return material;
  const cond = slots.map((s) => `abs(slot - ${s.toFixed(1)}) < 0.5`).join(' || ');
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float slot;\nvarying float vGlow;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvGlow = (${cond}) ? 1.0 : 0.0;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlow;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= vGlow;');
  };
  material.customProgramCacheKey = () => `venice-glow-pbr-${slots.join(',')}`;
  return material;
}

/** Fast Lambert material where slot 2 (garment) takes per-instance color and optional GPU leg/arm walking gait. */
export function paintedSlotMaterial(paintedSlot: number, animatedGait = false): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: true,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float slot;${animatedGait ? '\nattribute vec2 aStride;' : ''}`,
      )
      .replace(
        '#include <color_vertex>',
        `vColor = vec4(color.rgb, 1.0);
#ifdef USE_INSTANCING_COLOR
        if (abs(slot - ${paintedSlot.toFixed(1)}) < 0.5) vColor.rgb = instanceColor.rgb;
#endif`,
      );
    if (animatedGait) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        if (aStride.y > 0.0001) {
          float gAmp = aStride.y;
          float gSin = sin(aStride.x);
          float gSwing = gSin * 0.44 * gAmp;
          float origY = transformed.y;
          // Left & right legs pivot cleanly from hip (y = 0.80)
          if (origY < 0.80 && abs(transformed.x) > 0.02) {
            float cL = cos(gSwing);
            float sL = transformed.x < 0.0 ? sin(gSwing) : -sin(gSwing);
            float dy = origY - 0.80;
            float dz = transformed.z;
            transformed.y = max(0.0, 0.80 + dy * cL - dz * sL);
            transformed.z = dy * sL + dz * cL;
          } else if (origY >= 0.74 && origY <= 1.32 && abs(transformed.x) > 0.20) {
            // Arms swing opposite to same-side legs around shoulder (y = 1.30)
            float armA = gSwing * 0.72;
            float cA = cos(armA);
            float sA = transformed.x < 0.0 ? -sin(armA) : sin(armA);
            float dy = origY - 1.30;
            float dz = transformed.z;
            transformed.y = 1.30 + dy * cA - dz * sA;
            transformed.z = dy * sA + dz * cA;
          }
          // Gentle upper-body vertical cadence lift keyed on rest origY >= 0.80 (zero hip-threshold jumps, R18!)
          if (origY >= 0.80) {
            transformed.y += abs(gSin) * 0.032 * gAmp;
          }
        }`,
      );
    }
  };
  material.customProgramCacheKey = () => `venice-painted-lambert-${paintedSlot}-${animatedGait ? 'gait' : 'static'}`;
  return material;
}

/** Fast GPU-skinned instanced Lambert material driven by the 57x256 RGBAFloat CC0 humanoid motion atlas.
 *  Chains cleanly with 3-cascade CSM in stage.ts and falls back gracefully when motionTex is null. */
export function skinnedCrowdMaterial(
  paintedSlot: number | undefined,
  motionTex: THREE.DataTexture | null,
): THREE.MeshLambertMaterial {
  if (!motionTex) {
    return paintedSlot !== undefined
      ? paintedSlotMaterial(paintedSlot, true)
      : new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  }
  const material = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: true,
  });
  const hasPaint = paintedSlot !== undefined;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uMotionTex = { value: motionTex };
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
uniform sampler2D uMotionTex;
attribute float slot;
attribute vec2 aStride;
attribute vec2 aIdle;
attribute float aClip;
attribute vec2 aSkinIndex;
attribute vec2 aSkinWeight;

void veniceSampleBone(int bi, int r0, int r1, float frac, out vec4 m0, out vec4 m1, out vec4 m2) {
  int bx = bi * 3;
  m0 = mix(texelFetch(uMotionTex, ivec2(bx, r0), 0), texelFetch(uMotionTex, ivec2(bx, r1), 0), frac);
  m1 = mix(texelFetch(uMotionTex, ivec2(bx + 1, r0), 0), texelFetch(uMotionTex, ivec2(bx + 1, r1), 0), frac);
  m2 = mix(texelFetch(uMotionTex, ivec2(bx + 2, r0), 0), texelFetch(uMotionTex, ivec2(bx + 2, r1), 0), frac);
}`,
      )
      .replace(
        '#include <color_vertex>',
        hasPaint
          ? `vColor = vec4(color.rgb, 1.0);
#ifdef USE_INSTANCING_COLOR
        if (abs(slot - ${paintedSlot.toFixed(1)}) < 0.5) vColor.rgb = instanceColor.rgb;
#endif`
          : `vColor = vec4(color.rgb, 1.0);`,
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
        float vSkinAmp = aStride.y > 0.0001 ? clamp(aStride.y, 0.0, 1.0) : clamp(aIdle.y, 0.0, 1.0);
        float vSkinPhase = aStride.y > 0.0001 ? aStride.x : aIdle.x;
        vec4 vM0 = vec4(1.0, 0.0, 0.0, 0.0);
        vec4 vM1 = vec4(0.0, 1.0, 0.0, 0.0);
        vec4 vM2 = vec4(0.0, 0.0, 1.0, 0.0);
        if (vSkinAmp > 0.0001) {
          int cIdx = clamp(int(floor(aClip + 0.5)), 0, ${CLIP_COUNT - 1});
          float uPhase = fract(vSkinPhase / 6.28318530718);
          float fFloat = uPhase * ${FRAMES_PER_CLIP.toFixed(1)};
          int f0 = int(floor(fFloat)) % ${FRAMES_PER_CLIP};
          int f1 = (f0 + 1) % ${FRAMES_PER_CLIP};
          float fFrac = fract(fFloat);
          int row0 = cIdx * ${FRAMES_PER_CLIP} + f0;
          int row1 = cIdx * ${FRAMES_PER_CLIP} + f1;
          int b0 = clamp(int(floor(aSkinIndex.x + 0.5)), 0, ${BONE_COUNT - 1});
          vec4 a0, a1, a2;
          veniceSampleBone(b0, row0, row1, fFrac, a0, a1, a2);
          if (aSkinWeight.y > 0.001) {
            int b1 = clamp(int(floor(aSkinIndex.y + 0.5)), 0, ${BONE_COUNT - 1});
            vec4 c0, c1, c2;
            veniceSampleBone(b1, row0, row1, fFrac, c0, c1, c2);
            vM0 = a0 * aSkinWeight.x + c0 * aSkinWeight.y;
            vM1 = a1 * aSkinWeight.x + c1 * aSkinWeight.y;
            vM2 = a2 * aSkinWeight.x + c2 * aSkinWeight.y;
          } else {
            vM0 = a0;
            vM1 = a1;
            vM2 = a2;
          }
          vec3 skNorm = vec3(dot(vM0.xyz, objectNormal), dot(vM1.xyz, objectNormal), dot(vM2.xyz, objectNormal));
          objectNormal = normalize(mix(objectNormal, skNorm, vSkinAmp));
        }`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        if (vSkinAmp > 0.0001) {
          vec4 p4 = vec4(transformed, 1.0);
          vec3 skPos = vec3(dot(vM0, p4), dot(vM1, p4), dot(vM2, p4));
          transformed = mix(transformed, skPos, vSkinAmp);
          transformed.y = max(0.0, transformed.y);
        }`,
      );
  };
  material.customProgramCacheKey = () => `venice-skinned-crowd-${hasPaint ? paintedSlot : 'uniform'}`;
  return material;
}
