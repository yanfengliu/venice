// Runtime loader and shader material factories for compact quantized `.bin` models under public/models/.

import * as THREE from 'three';

export interface ModelInfo {
  id: string;
  name: string;
  category: 'vessel' | 'prop' | 'character';
  source: 'original' | 'polyfork';
  credit: string;
  file: string;
  vertices: number;
  triangles: number;
  box: [number, number, number, number, number, number];
  palette: number[];
  glowSlots?: number[];
}

export interface Model {
  info: ModelInfo;
  geometry: THREE.BufferGeometry;
}

export type Models = ReadonlyMap<string, Model>;

export function decodeModel(info: ModelInfo, data: ArrayBuffer): Model {
  const n = info.vertices;
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(info.triangles) || info.triangles <= 0) {
    throw new Error(`Invalid model header for ${info.id}: vertices=${n}, triangles=${info.triangles}`);
  }
  const offset = Math.ceil((n * 6 + n) / 4) * 4;
  const requiredBytes = offset + info.triangles * 6;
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

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('slot', new THREE.BufferAttribute(Float32Array.from(slots), 1));
  geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();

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
  return new Map(loaded);
}

export function flatModelMaterial(): THREE.MeshLambertMaterial {
  return new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
}

/** Flat-shaded material whose listed palette slots glow warmly at dusk/night. */
export function glowingModelMaterial(slots: readonly number[], emissiveHex: number): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: true,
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
  material.customProgramCacheKey = () => `venice-glow-${slots.join(',')}`;
  return material;
}

/** Flat-shaded material where slot 2 (garment/paint) takes per-instance color for crowds & boats. */
export function paintedSlotMaterial(paintedSlot: number): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float slot;')
      .replace(
        '#include <color_vertex>',
        `vColor = vec4(color.rgb, 1.0);
#ifdef USE_INSTANCING_COLOR
        if (abs(slot - ${paintedSlot.toFixed(1)}) < 0.5) vColor.rgb = instanceColor.rgb;
#endif`,
      );
  };
  material.customProgramCacheKey = () => `venice-painted-${paintedSlot}`;
  return material;
}
