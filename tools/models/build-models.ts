#!/usr/bin/env node
// Compile Venetian 3D models (from ../3d-maker modular SDK + original MIT vessels) into compact
// quantized Int16 `.bin` files under public/models/, copy CC0 humanoid-motions.bin, and generate
// public/models/index.json and public/models/CREDITS.md.
//
//   node tools/models/build-models.ts

import { copyFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { buildAllOriginalModels, type AuthoredModel } from './original/vessels.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
// The 3d-maker checkout beside this repo's checkout. A linked worktree outside the fleet root (AGENTS.md) has none beside
// it, so VENICE_MAKER_ROOT may name the checkout instead.
const makerRoot = resolve(process.env.VENICE_MAKER_ROOT ?? join(root, '..', '3d-maker'));
const outDir = join(root, 'public', 'models');
mkdirSync(outDir, { recursive: true });

// Resolve `three` peer imports from ../3d-maker/dist/sdk/* to venice's installed Three.js instance
const venicePkgUrl = pathToFileURL(join(root, 'package.json')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'three' || specifier.startsWith('three/')) {
      return nextResolve(specifier, { ...context, parentURL: venicePkgUrl });
    }
    return nextResolve(specifier, context);
  },
});

export const CANONICAL_BONES = [
  'Hips',
  'Spine',
  'Chest',
  'Neck',
  'Head',
  'LeftShoulder',
  'LeftArm',
  'LeftForeArm',
  'LeftHand',
  'RightShoulder',
  'RightArm',
  'RightForeArm',
  'RightHand',
  'LeftUpLeg',
  'LeftLeg',
  'LeftFoot',
  'RightUpLeg',
  'RightLeg',
  'RightFoot',
] as const;

const BONE_INDEX = new Map<string, number>(CANONICAL_BONES.map((name, i) => [name, i]));

interface ModelEntry {
  id: string;
  name: string;
  category: 'vessel' | 'prop' | 'character';
  source: 'original' | '3d-maker';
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

interface CompiledMesh {
  positions: number[];
  slots: number[];
  indices: number[];
  palette: number[];
  glowSlots?: number[];
  skin?: Uint8Array;
  paintedSlot?: number;
}

interface CompiledModel {
  id: string;
  name: string;
  category: 'vessel' | 'prop' | 'character';
  source: 'original' | '3d-maker';
  credit: string;
  mesh: CompiledMesh;
}

interface MakerCore {
  catalog: readonly { id: string; recipe: Record<string, unknown> }[];
  registerPack: (name: string, pack: unknown) => void;
  createAsset: (recipe: Record<string, unknown>) => THREE.Group;
}

interface SceneSdk {
  simplifyGeometry: (
    geo: THREE.BufferGeometry,
    opts: { targetRatio: number },
  ) => { geometry: THREE.BufferGeometry } | THREE.BufferGeometry;
}

async function loadMakerSdk(): Promise<{ core: MakerCore; sceneSdk: SceneSdk }> {
  const corePath = join(makerRoot, 'dist', 'sdk', 'core.js');
  const scenePath = join(makerRoot, 'dist', 'sdk', 'scene.js');
  if (!existsSync(corePath) || !existsSync(scenePath)) {
    throw new Error(`Missing built 3d-maker SDK at ${corePath}; run npm run build in ../3d-maker first.`);
  }
  const core = (await import(pathToFileURL(corePath).href)) as MakerCore;
  const sceneSdk = (await import(pathToFileURL(scenePath).href)) as SceneSdk;
  const packs: readonly [string, string][] = [
    ['venice-lagoon', 'veniceLagoonPack'],
    ['hotel-people', 'hotelPeoplePack'],
    ['garden-patio', 'gardenPatioPack'],
    ['garden-flora', 'gardenFloraPack'],
    ['culinary-market', 'culinaryMarketPack'],
    ['street-civic', 'streetCivicPack'],
    ['hotel-bath-spa', 'hotelBathSpaPack'],
    ['hotel-rooms', 'hotelRoomsPack'],
  ];
  for (const [packName, exportName] of packs) {
    const mod = (await import(pathToFileURL(join(makerRoot, 'dist', 'sdk', 'packs', `${packName}.js`)).href)) as Record<
      string,
      unknown
    >;
    core.registerPack(packName, mod[exportName]);
  }
  return { core, sceneSdk };
}

function createMakerAsset(
  core: MakerCore,
  templateId: string,
  quality: 'standard' | 'hd',
  params?: Record<string, string | number | boolean>,
): THREE.Group {
  const entry = core.catalog.find((c) => c.id === templateId);
  if (!entry) throw new Error(`Unknown 3d-maker template: ${templateId}`);
  const model = core.createAsset({
    ...entry.recipe,
    quality,
    detail: true,
    ...(params ? { params } : {}),
  });
  model.updateMatrixWorld(true);
  return model;
}

function nearestBoneIndex(node: THREE.Object3D): number {
  let cur: THREE.Object3D | null = node;
  while (cur) {
    const idx = BONE_INDEX.get(cur.name);
    if (idx !== undefined) return idx;
    cur = cur.parent;
  }
  return 0;
}

interface ExtractOptions {
  targetLengthZ?: number;
  targetWidthX?: number;
  targetHeightY?: number;
  uniformScale?: number;
  yOffset?: number;
  zOffset?: number;
  clampZ?: readonly [number, number];
  centerXZ?: boolean;
  rotateY?: number;
  skinned?: boolean;
  paintedMaterialNames?: readonly string[];
  glowColorHexes?: readonly number[];
  glowMinY?: number;
  glowTolSq?: number;
  simplifyRatio?: number;
  simplifyMinGroupTris?: number;
  skipSimplifyColorAttr?: boolean;
}

const tmpV = new THREE.Vector3();
const tmpCol = new THREE.Color();

function colorDistSq(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

function extractThreeObject(root: THREE.Object3D, sceneSdk: SceneSdk, opts: ExtractOptions): CompiledMesh {
  root.updateMatrixWorld(true);

  // Measure raw bounds first so target dimensions & grounding offsets are mathematically exact
  const rawBox = new THREE.Box3().setFromObject(root);
  const rawSize = new THREE.Vector3();
  const rawCenter = new THREE.Vector3();
  rawBox.getSize(rawSize);
  rawBox.getCenter(rawCenter);

  const sx =
    opts.uniformScale ??
    (opts.targetWidthX !== undefined ? opts.targetWidthX / Math.max(1e-4, rawSize.x) : 1);
  const sy =
    opts.uniformScale ??
    (opts.targetHeightY !== undefined ? opts.targetHeightY / Math.max(1e-4, rawSize.y) : sx);
  const sz =
    opts.uniformScale ??
    (opts.targetLengthZ !== undefined ? opts.targetLengthZ / Math.max(1e-4, rawSize.z) : sx);

  const cx = opts.centerXZ !== false ? rawCenter.x : 0;
  const cz = opts.centerXZ !== false ? rawCenter.z : 0;
  const minY = rawBox.min.y;
  const yOff = opts.yOffset ?? 0;
  const zOff = opts.zOffset ?? 0;
  const clampZ = opts.clampZ;
  const rotY = opts.rotateY ?? 0;
  const cRot = Math.cos(rotY);
  const sRot = Math.sin(rotY);

  const xform = (v: THREE.Vector3): [number, number, number] => {
    const px = (v.x - cx) * sx;
    const py = (v.y - minY) * sy + yOff;
    let pz = (v.z - cz) * sz + zOff;
    if (clampZ) pz = Math.max(clampZ[0], Math.min(clampZ[1], pz));
    if (rotY === 0) return [px, py, pz];
    return [px * cRot + pz * sRot, py, -px * sRot + pz * cRot];
  };

  // Palette quantization table (up to 255 entries, with slot 2 reserved if paintedMaterialNames is provided)
  const palette: number[] = [];
  const paletteMap = new Map<string, number>();
  const glowSlots = new Set<number>();
  const paintedSet = new Set(opts.paintedMaterialNames ?? []);
  const hasPainted = paintedSet.size > 0;
  const glowTargets = (opts.glowColorHexes ?? []).map((hex) => new THREE.Color(hex));

  if (hasPainted) {
    // Pre-seed slots 0, 1, 2 so slot 2 is deterministically the painted garment slot
    palette.push(0.5, 0.5, 0.5, 0.2, 0.2, 0.2, 0.65, 0.35, 0.22);
  }

  const slotForColor = (r: number, g: number, b: number, isPainted: boolean, isGlow: boolean): number => {
    if (isPainted && hasPainted) return 2;
    // Quantize to 5-bit per channel so matte vertex-color tone variations stay within <= 250 slots
    const qr = Math.min(31, Math.max(0, Math.round(r * 31)));
    const qg = Math.min(31, Math.max(0, Math.round(g * 31)));
    const qb = Math.min(31, Math.max(0, Math.round(b * 31)));
    const key = `${qr},${qg},${qb},${isGlow ? 1 : 0}`;
    const existing = paletteMap.get(key);
    if (existing !== undefined) return existing;
    if (palette.length / 3 < 254) {
      const slot = palette.length / 3;
      palette.push(r, g, b);
      paletteMap.set(key, slot);
      if (isGlow) glowSlots.add(slot);
      return slot;
    }
    // Nearest existing non-painted slot fallback
    let bestSlot = 0;
    let bestDist = Infinity;
    for (let s = 0; s < palette.length / 3; s += 1) {
      if (hasPainted && s === 2) continue;
      if (isGlow !== glowSlots.has(s)) continue;
      const d = colorDistSq(r, g, b, palette[s * 3], palette[s * 3 + 1], palette[s * 3 + 2]);
      if (d < bestDist) {
        bestDist = d;
        bestSlot = s;
      }
    }
    return bestSlot;
  };

  const positions: number[] = [];
  const slots: number[] = [];
  const skinList: number[] = [];
  const indices: number[] = [];
  const vertMap = new Map<string, number>();

  const pushVertex = (
    x: number,
    y: number,
    z: number,
    slot: number,
    b0: number,
    b1: number,
    w0: number,
    w1: number,
  ): number => {
    const key = opts.skinned
      ? `${Math.round(x * 2000)},${Math.round(y * 2000)},${Math.round(z * 2000)},${slot},${b0},${b1},${w0}`
      : `${Math.round(x * 2000)},${Math.round(y * 2000)},${Math.round(z * 2000)},${slot}`;
    const found = vertMap.get(key);
    if (found !== undefined) return found;
    const id = positions.length / 3;
    positions.push(x, y, z);
    slots.push(slot);
    if (opts.skinned) skinList.push(b0, b1, w0, w1);
    vertMap.set(key, id);
    return id;
  };

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const geo = obj.geometry as THREE.BufferGeometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr || posAttr.count === 0) return;

    const isSkinnedMesh = obj instanceof THREE.SkinnedMesh;
    const skinIdxAttr = isSkinnedMesh ? geo.getAttribute('skinIndex') : null;
    const skinWAttr = isSkinnedMesh ? geo.getAttribute('skinWeight') : null;
    const skeletonBones = isSkinnedMesh ? obj.skeleton.bones : null;
    const fallbackBone = opts.skinned ? nearestBoneIndex(obj) : 0;

    const extractSkin = (vi: number): [number, number, number, number] => {
      if (!opts.skinned) return [0, 0, 255, 0];
      if (!isSkinnedMesh || !skinIdxAttr || !skinWAttr || !skeletonBones) {
        return [fallbackBone, 0, 255, 0];
      }
      const pairs: [number, number][] = [];
      const bIds = [skinIdxAttr.getX(vi), skinIdxAttr.getY(vi), skinIdxAttr.getZ(vi), skinIdxAttr.getW(vi)];
      const bWs = [skinWAttr.getX(vi), skinWAttr.getY(vi), skinWAttr.getZ(vi), skinWAttr.getW(vi)];
      for (let k = 0; k < 4; k += 1) {
        if (bWs[k] <= 1e-4) continue;
        const bone = skeletonBones[bIds[k]];
        const canon = bone ? (BONE_INDEX.get(bone.name) ?? 0) : 0;
        const prev = pairs.find((p) => p[0] === canon);
        if (prev) prev[1] += bWs[k];
        else pairs.push([canon, bWs[k]]);
      }
      if (pairs.length === 0) return [fallbackBone, 0, 255, 0];
      pairs.sort((a, b) => b[1] - a[1]);
      const b0 = pairs[0][0];
      const w0f = pairs[0][1];
      const b1 = pairs[1]?.[0] ?? 0;
      const w1f = pairs[1]?.[1] ?? 0;
      const sum = w0f + w1f;
      if (sum <= 1e-5) return [b0, 0, 255, 0];
      const w0 = Math.min(255, Math.max(0, Math.round((w0f / sum) * 255)));
      return [b0, b1, w0, 255 - w0];
    };

    const colAttr = geo.getAttribute('color');
    const idxAttr = geo.index;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const groups =
      geo.groups.length > 0
        ? geo.groups
        : [{ start: 0, count: idxAttr ? idxAttr.count : posAttr.count, materialIndex: 0 }];

    for (const gr of groups) {
      const mat = mats[gr.materialIndex ?? 0] as THREE.MeshStandardMaterial | undefined;
      const matColor = mat?.color ? mat.color : tmpCol.setHex(0xcccccc);
      const matName = mat?.name ?? '';
      const isPainted = paintedSet.has(matName);

      // Build world-space vertices of this material group
      const rawVerts: {
        x: number;
        y: number;
        z: number;
        r: number;
        g: number;
        b: number;
        skin: [number, number, number, number];
      }[] = [];
      const triCount = Math.floor(gr.count / 3);
      for (let k = gr.start; k < gr.start + triCount * 3; k += 1) {
        const vi = idxAttr ? idxAttr.getX(k) : k;
        tmpV.fromBufferAttribute(posAttr, vi).applyMatrix4(obj.matrixWorld);
        const [wx, wy, wz] = xform(tmpV);
        const cr = colAttr ? matColor.r * colAttr.getX(vi) : matColor.r;
        const cg = colAttr ? matColor.g * colAttr.getY(vi) : matColor.g;
        const cb = colAttr ? matColor.b * colAttr.getZ(vi) : matColor.b;
        rawVerts.push({ x: wx, y: wy, z: wz, r: cr, g: cg, b: cb, skin: extractSkin(vi) });
      }

      const canSimplify =
        opts.simplifyRatio !== undefined &&
        opts.simplifyRatio < 0.99 &&
        triCount > (opts.simplifyMinGroupTris ?? 90) &&
        !(opts.skipSimplifyColorAttr && colAttr);

      if (canSimplify) {
        const subPos = new Float32Array(rawVerts.length * 3);
        for (let i = 0; i < rawVerts.length; i += 1) {
          subPos[i * 3] = rawVerts[i].x;
          subPos[i * 3 + 1] = rawVerts[i].y;
          subPos[i * 3 + 2] = rawVerts[i].z;
        }
        const subGeo = new THREE.BufferGeometry();
        subGeo.setAttribute('position', new THREE.BufferAttribute(subPos, 3));
        const minRatio = Math.max(opts.simplifyRatio!, (opts.simplifyMinGroupTris ?? 48) / triCount);
        const res = sceneSdk.simplifyGeometry(subGeo, { targetRatio: Math.min(0.95, minRatio) });
        const sg = 'geometry' in res ? res.geometry : res;
        const sPos = sg.getAttribute('position');
        const sIdx = sg.index;
        const sCount = sIdx ? sIdx.count : sPos.count;

        // Deduplicate reference points once for nearest-original-vertex color + skin lookup
        const refPts: typeof rawVerts = [];
        const refSeen = new Set<string>();
        for (const rv of rawVerts) {
          const rk = `${Math.round(rv.x * 500)},${Math.round(rv.y * 500)},${Math.round(rv.z * 500)}`;
          if (!refSeen.has(rk)) {
            refSeen.add(rk);
            refPts.push(rv);
          }
        }
        const nearestRef = (px: number, py: number, pz: number) => {
          let best = refPts[0];
          let bestD = Infinity;
          for (let i = 0; i < refPts.length; i += 1) {
            const p = refPts[i];
            const d = (p.x - px) ** 2 + (p.y - py) ** 2 + (p.z - pz) ** 2;
            if (d < bestD) {
              bestD = d;
              best = p;
            }
          }
          return best;
        };

        for (let t = 0; t + 2 < sCount; t += 3) {
          const j0 = sIdx ? sIdx.getX(t) : t;
          const j1 = sIdx ? sIdx.getX(t + 1) : t + 1;
          const j2 = sIdx ? sIdx.getX(t + 2) : t + 2;
          const p0x = sPos.getX(j0), p0y = sPos.getY(j0), p0z = sPos.getZ(j0);
          const p1x = sPos.getX(j1), p1y = sPos.getY(j1), p1z = sPos.getZ(j1);
          const p2x = sPos.getX(j2), p2y = sPos.getY(j2), p2z = sPos.getZ(j2);
          const ux = p1x - p0x, uy = p1y - p0y, uz = p1z - p0z;
          const vx = p2x - p0x, vy = p2y - p0y, vz = p2z - p0z;
          const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
          if (area2 <= 1e-6) continue;
          const r0 = nearestRef(p0x, p0y, p0z);
          const r1 = nearestRef(p1x, p1y, p1z);
          const r2 = nearestRef(p2x, p2y, p2z);
          const checkGlow = (rv: typeof r0, py: number): boolean => {
            if (glowTargets.length === 0) return false;
            if (opts.glowMinY !== undefined && py < opts.glowMinY) return false;
            const tol = opts.glowTolSq ?? 0.0018;
            return glowTargets.some((gt) => colorDistSq(rv.r, rv.g, rv.b, gt.r, gt.g, gt.b) < tol);
          };
          const v0 = pushVertex(p0x, p0y, p0z, slotForColor(r0.r, r0.g, r0.b, isPainted, checkGlow(r0, p0y)), ...r0.skin);
          const v1 = pushVertex(p1x, p1y, p1z, slotForColor(r1.r, r1.g, r1.b, isPainted, checkGlow(r1, p1y)), ...r1.skin);
          const v2 = pushVertex(p2x, p2y, p2z, slotForColor(r2.r, r2.g, r2.b, isPainted, checkGlow(r2, p2y)), ...r2.skin);
          if (v0 !== v1 && v1 !== v2 && v2 !== v0) indices.push(v0, v1, v2);
        }
        subGeo.dispose();
        if (sg !== subGeo) sg.dispose();
      } else {
        for (let t = 0; t + 2 < rawVerts.length; t += 3) {
          const a = rawVerts[t];
          const b = rawVerts[t + 1];
          const c = rawVerts[t + 2];
          const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
          const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
          const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
          if (area2 <= 1e-6) continue;
          const checkGlow = (rv: typeof a): boolean => {
            if (glowTargets.length === 0) return false;
            if (opts.glowMinY !== undefined && rv.y < opts.glowMinY) return false;
            const tol = opts.glowTolSq ?? 0.0018;
            return glowTargets.some((gt) => colorDistSq(rv.r, rv.g, rv.b, gt.r, gt.g, gt.b) < tol);
          };
          const v0 = pushVertex(a.x, a.y, a.z, slotForColor(a.r, a.g, a.b, isPainted, checkGlow(a)), ...a.skin);
          const v1 = pushVertex(b.x, b.y, b.z, slotForColor(b.r, b.g, b.b, isPainted, checkGlow(b)), ...b.skin);
          const v2 = pushVertex(c.x, c.y, c.z, slotForColor(c.r, c.g, c.b, isPainted, checkGlow(c)), ...c.skin);
          if (v0 !== v1 && v1 !== v2 && v2 !== v0) indices.push(v0, v1, v2);
        }
      }
    }
  });

  if (positions.length / 3 > 65535) {
    throw new Error(`Vertex count ${positions.length / 3} exceeds Uint16 index limit (65535).`);
  }

  return {
    positions,
    slots,
    indices,
    palette,
    ...(glowSlots.size > 0 ? { glowSlots: [...glowSlots].sort((a, b) => a - b) } : {}),
    ...(opts.skinned ? { skin: Uint8Array.from(skinList) } : {}),
    ...(hasPainted ? { paintedSlot: 2 } : {}),
  };
}

function buildVeniceCafeSetGroup(core: MakerCore): THREE.Group {
  const root = new THREE.Group();
  // 3d-maker rattan bistro table + 4 curved chairs (1.90 x 0.97 x 1.90 m)
  const set = createMakerAsset(core, 'rattan-bistro-table-set', 'standard');
  root.add(set);

  // Peaked cream Venetian parasol centered above the bistro table with slender iron pole + brass finial
  const poleMat = new THREE.MeshStandardMaterial({ color: '#34383d' });
  const canopyMat = new THREE.MeshStandardMaterial({ color: '#efe6d4' });
  const trimMat = new THREE.MeshStandardMaterial({ color: '#8e332c' });
  const brassMat = new THREE.MeshStandardMaterial({ color: '#c9a24c' });

  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.03, 2.38, 8), poleMat);
  pole.position.set(0, 1.19, 0);
  root.add(pole);

  const canopy = new THREE.Mesh(new THREE.ConeGeometry(1.06, 0.44, 8), canopyMat);
  canopy.position.set(0, 2.26, 0);
  root.add(canopy);

  const valance = new THREE.Mesh(new THREE.CylinderGeometry(1.06, 1.07, 0.11, 8, 1, true), trimMat);
  valance.position.set(0, 1.99, 0);
  root.add(valance);
  const valanceIn = new THREE.Mesh(new THREE.CylinderGeometry(1.05, 1.05, 0.11, 8, 1, true), trimMat);
  valanceIn.scale.set(-1, 1, 1);
  valanceIn.position.set(0, 1.99, 0);
  root.add(valanceIn);

  const finial = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), brassMat);
  finial.position.set(0, 2.50, 0);
  root.add(finial);

  root.updateMatrixWorld(true);
  return root;
}

function encodeModel(model: CompiledModel): { entry: ModelEntry; bytes: Uint8Array } {
  const { positions, slots, indices, palette, glowSlots, skin, paintedSlot } = model.mesh;
  const n = positions.length / 3;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const dx = Math.max(1e-4, maxX - minX);
  const dy = Math.max(1e-4, maxY - minY);
  const dz = Math.max(1e-4, maxZ - minZ);

  const posBytes = n * 6;
  const slotBytes = n;
  const idxOffset = Math.ceil((posBytes + slotBytes) / 4) * 4;
  const idxBytes = indices.length * 2;
  const skinOffset = Math.ceil((idxOffset + idxBytes) / 4) * 4;
  const skinBytes = skin ? n * 4 : 0;
  const buf = new ArrayBuffer(skin ? skinOffset + skinBytes : idxOffset + idxBytes);
  const q = new Int16Array(buf, 0, n * 3);
  for (let i = 0; i < n; i += 1) {
    q[i * 3] = Math.round(((positions[i * 3] - minX) / dx) * 65535 - 32768);
    q[i * 3 + 1] = Math.round(((positions[i * 3 + 1] - minY) / dy) * 65535 - 32768);
    q[i * 3 + 2] = Math.round(((positions[i * 3 + 2] - minZ) / dz) * 65535 - 32768);
  }
  new Uint8Array(buf, posBytes, n).set(slots);
  new Uint16Array(buf, idxOffset, indices.length).set(indices);
  if (skin) new Uint8Array(buf, skinOffset, skinBytes).set(skin);

  const file = `${model.id}.bin`;
  const entry: ModelEntry = {
    id: model.id,
    name: model.name,
    category: model.category,
    source: model.source,
    credit: model.credit,
    file,
    vertices: n,
    triangles: indices.length / 3,
    box: [minX, minY, minZ, dx, dy, dz].map((v) => Math.round(v * 100_000) / 100_000) as ModelEntry['box'],
    palette: palette.map((v) => Math.round(v * 10_000) / 10_000),
    ...(glowSlots?.length ? { glowSlots } : {}),
    ...(skin ? { skinned: true } : {}),
    ...(paintedSlot !== undefined ? { paintedSlot } : {}),
  };
  return { entry, bytes: new Uint8Array(buf) };
}

function wrapOriginal(orig: AuthoredModel): CompiledModel {
  return {
    id: orig.id,
    name: orig.name,
    category: orig.category,
    source: 'original',
    credit: orig.credit,
    mesh: {
      positions: orig.mesh.positions,
      slots: orig.mesh.slots,
      indices: orig.mesh.indices,
      palette: orig.palette,
      ...(orig.glowSlots ? { glowSlots: orig.glowSlots } : {}),
    },
  };
}

async function main(): Promise<void> {
  const { core, sceneSdk } = await loadMakerSdk();
  const originals = new Map(buildAllOriginalModels().map((m) => [m.id, m]));

  // Clean old .bin files before regenerating so stale binaries never linger
  for (const f of readdirSync(outDir)) {
    if (f.endsWith('.bin')) unlinkSync(join(outDir, f));
  }

  const models: CompiledModel[] = [];

  // ---- 1. Seven Venetian Vessel Classes (strict CONFIG.marine.classes OBB & airDraftM!) ----
  models.push(
    {
      id: 'venice-vaporetto',
      name: 'ACTV Vaporetto (3d-maker venetian-vaporetto)',
      category: 'vessel',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-vaporetto (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-vaporetto', 'hd'), sceneSdk, {
        targetWidthX: 4.19,
        targetLengthZ: 24.45,
        targetHeightY: 3.52,
        yOffset: -0.49, // maxY = 3.03 <= 3.10 airDraftM, dark antifouling at waterline
        zOffset: -0.25, // true 23.5 m hull body centered inside [-11.89, 11.89], rudder tip tucked flush inside OBB
        clampZ: [-11.89, 11.89],
        glowColorHexes: [0x2c4150, 0x314756, 0x344958],
        glowMinY: 0.95,
        glowTolSq: 0.0012,
        simplifyRatio: 0.48,
        simplifyMinGroupTris: 120,
      }),
    },
    wrapOriginal(originals.get('venice-gondola')!),
    wrapOriginal(originals.get('venice-traghetto')!),
    {
      id: 'venice-water-taxi',
      name: 'Venetian Mahogany Water Taxi (3d-maker venetian-water-taxi)',
      category: 'vessel',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-water-taxi (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-water-taxi', 'hd'), sceneSdk, {
        targetWidthX: 2.24,
        targetLengthZ: 9.05,
        targetHeightY: 2.18,
        yOffset: -0.37, // maxY = 1.81 <= 1.85 airDraftM
        glowColorHexes: [0x2c4150, 0x314756, 0x344958],
        glowMinY: 0.58,
        glowTolSq: 0.0012,
        simplifyRatio: 0.52,
        simplifyMinGroupTris: 100,
      }),
    },
    wrapOriginal(originals.get('venice-cargo-barge')!),
    {
      id: 'venice-waste-barge',
      name: 'Veritas Refuse Barge (3d-maker venetian-refuse-barge)',
      category: 'vessel',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-refuse-barge (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-refuse-barge', 'standard'), sceneSdk, {
        targetWidthX: 3.14,
        targetLengthZ: 13.3,
        targetHeightY: 2.70,
        yOffset: -0.44, // maxY = 2.26 <= 2.30 airDraftM
        glowColorHexes: [0x2c4150, 0x314756, 0x344958],
        glowMinY: 0.85,
        glowTolSq: 0.0012,
      }),
    },
    wrapOriginal(originals.get('venice-emergency')!),
  );

  // ---- 2. 15 Diverse Realistic Articulated Human Silhouettes (19-bone CC0 rig, ZERO robots!) ----
  const castDefs: readonly {
    id: string;
    name: string;
    outfit: string;
    hair: string;
    complexion: string;
    tintGarment: boolean;
  }[] = [
    { id: 'venice-person', name: 'Venetian Local Resident (Casual)', outfit: 'leisure', hair: 'crop', complexion: 'olive', tintGarment: true },
    { id: 'venice-person-tourist-hat', name: 'Venice Sunhat Tourist', outfit: 'resort', hair: 'bob', complexion: 'peach', tintGarment: true },
    { id: 'venice-person-backpacker', name: 'Venice Day-Tripper Backpacker', outfit: 'travel', hair: 'curls', complexion: 'sienna', tintGarment: true },
    { id: 'venice-person-evening', name: 'Venetian Evening Stroller', outfit: 'evening', hair: 'bun', complexion: 'olive', tintGarment: true },
    { id: 'venice-person-business', name: 'Venetian Blazer Commuter', outfit: 'business', hair: 'crop', complexion: 'olive', tintGarment: true },
    { id: 'venice-person-senior', name: 'Venetian Senior Resident', outfit: 'leisure', hair: 'silver', complexion: 'peach', tintGarment: true },
    { id: 'venice-person-student', name: 'Venetian Student Traveller', outfit: 'travel', hair: 'bob', complexion: 'umber', tintGarment: true },
    { id: 'venice-person-traveller', name: 'Mediterranean Resort Visitor', outfit: 'resort', hair: 'curls', complexion: 'ebony', tintGarment: true },
    { id: 'venice-person-reception', name: 'Venetian Hotel Concierge', outfit: 'reception', hair: 'bun', complexion: 'peach', tintGarment: false },
    { id: 'venice-person-waiter', name: 'Piazza San Marco Café Waiter', outfit: 'dining', hair: 'crop', complexion: 'olive', tintGarment: false },
    { id: 'venice-person-barista', name: 'Venetian Bacaro Bartender', outfit: 'bar', hair: 'curls', complexion: 'sienna', tintGarment: false },
    { id: 'venice-person-chef', name: 'Venetian Trattoria Chef', outfit: 'chef', hair: 'crop', complexion: 'olive', tintGarment: false },
    { id: 'venice-person-porter', name: 'Venetian Facchino Porter', outfit: 'porter', hair: 'crop', complexion: 'sienna', tintGarment: false },
    { id: 'venice-person-worker', name: 'Municipal & ACTV Worker', outfit: 'maintenance', hair: 'crop', complexion: 'umber', tintGarment: false },
  ];

  for (const c of castDefs) {
    models.push({
      id: c.id,
      name: `${c.name} (3d-maker hospitality-person/${c.outfit})`,
      category: 'character',
      source: '3d-maker',
      credit: `3d-maker hotel-people/hospitality-person [${c.outfit}, ${c.hair}, ${c.complexion}] (MIT License)`,
      mesh: extractThreeObject(
        createMakerAsset(core, 'hospitality-person', 'standard', {
          outfit: c.outfit,
          hair: c.hair,
          complexion: c.complexion,
        }),
        sceneSdk,
        {
          uniformScale: 1.0,
          centerXZ: false,
          skinned: true,
          ...(c.tintGarment ? { paintedMaterialNames: ['Outer cloth'] } : {}),
          simplifyRatio: 0.28,
          simplifyMinGroupTris: 36,
          skipSimplifyColorAttr: true,
        },
      ),
    });
  }

  models.push({
    id: 'venice-gondolier',
    name: 'Venetian Gondolier (3d-maker venetian-gondolier)',
    category: 'character',
    source: '3d-maker',
    credit: '3d-maker venice-lagoon/venetian-gondolier (MIT License)',
    mesh: extractThreeObject(
      createMakerAsset(core, 'venetian-gondolier', 'standard', {
        stripeStyle: 'classic',
        complexion: 'olive',
        hair: 'short',
      }),
      sceneSdk,
      {
        uniformScale: 1.0,
        centerXZ: false,
        skinned: true,
        simplifyRatio: 0.45,
        simplifyMinGroupTris: 48,
        skipSimplifyColorAttr: true,
      },
    ),
  });

  // ---- 3. Authentic Venetian Street, Café, Market & Lagoon Props (3d-maker) ---------------
  models.push(
    {
      id: 'venice-handcart',
      name: 'Venetian Porter Handcart (3d-maker venetian-handcart-porter)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-handcart-porter (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-handcart-porter', 'standard'), sceneSdk, {
        uniformScale: 1.05,
      }),
    },
    {
      id: 'venice-cafe-set',
      name: 'Venetian Campo Café Table & Parasol (3d-maker rattan-bistro-table-set)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker hotel-rooms/rattan-bistro-table-set + Venetian canopy parasol (MIT License)',
      mesh: extractThreeObject(buildVeniceCafeSetGroup(core), sceneSdk, {
        uniformScale: 1.0,
      }),
    },
    {
      id: 'venice-market-stall',
      name: 'Rialto Erberia Spice & Produce Stall (3d-maker tiered-spice-stall)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker culinary-market/tiered-spice-stall (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'tiered-spice-stall', 'standard'), sceneSdk, {
        uniformScale: 1.25,
      }),
    },
    {
      id: 'venice-fish-stall',
      name: 'Rialto Pescheria Fishmonger Stall (3d-maker fishmonger-ice-table)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker culinary-market/fishmonger-ice-table (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'fishmonger-ice-table', 'standard'), sceneSdk, {
        uniformScale: 1.25,
      }),
    },
    {
      id: 'venice-flower-stall',
      name: 'Rialto Floral Kiosk (3d-maker tiered-flower-stall)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker culinary-market/tiered-flower-stall (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'tiered-flower-stall', 'standard'), sceneSdk, {
        uniformScale: 1.22,
        simplifyRatio: 0.65,
        simplifyMinGroupTris: 80,
      }),
    },
    {
      id: 'venice-gelato-cart',
      name: 'Venetian Gelato Umbrella Cart (3d-maker gelato-umbrella-cart)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker culinary-market/gelato-umbrella-cart (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'gelato-umbrella-cart', 'standard'), sceneSdk, {
        uniformScale: 1.05,
        simplifyRatio: 0.65,
        simplifyMinGroupTris: 80,
      }),
    },
    {
      id: 'venice-wine-barrels',
      name: 'Riva del Vin Oak Barrel Rack (3d-maker oak-wine-barrel-rack)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker culinary-market/oak-wine-barrel-rack (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'oak-wine-barrel-rack', 'standard'), sceneSdk, {
        uniformScale: 0.92,
        simplifyRatio: 0.6,
        simplifyMinGroupTris: 80,
      }),
    },
    {
      id: 'venice-street-lantern',
      name: 'Venetian Ferale Street Lantern (3d-maker venetian-street-lantern)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-street-lantern (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-street-lantern', 'standard'), sceneSdk, {
        uniformScale: 1.28, // ~4.29 m Venetian ferale height
        glowColorHexes: [0xe4bc6c, 0xd9a84e, 0xe8c474],
        glowMinY: 2.9,
        glowTolSq: 0.015,
      }),
    },
    {
      id: 'venice-wellhead',
      name: 'Venetian Istrian Wellhead (3d-maker venetian-wellhead)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-wellhead (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-wellhead', 'standard'), sceneSdk, {
        uniformScale: 1.32, // ~2.44 m wide x 1.83 m tall campo vera da pozzo
        simplifyRatio: 0.6,
        simplifyMinGroupTris: 80,
      }),
    },
    {
      id: 'venice-bricola',
      name: 'Venetian Lagoon Bricola (3d-maker venetian-bricola)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker venice-lagoon/venetian-bricola (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'venetian-bricola', 'standard'), sceneSdk, {
        uniformScale: 1.30, // ~4.29 m total height, -0.85 m underwater embed
        yOffset: -0.85,
        skipSimplifyColorAttr: true,
      }),
    },
    {
      id: 'venice-bollard',
      name: 'Quay Mooring Bollard (3d-maker harbor-mooring-bollard)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker street-civic/harbor-mooring-bollard (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'harbor-mooring-bollard', 'standard'), sceneSdk, {
        uniformScale: 0.78,
        simplifyRatio: 0.55,
        simplifyMinGroupTris: 60,
      }),
    },
    {
      id: 'venice-olive-urn',
      name: 'Mediterranean Olive Urn (3d-maker mediterranean-olive-urn)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker garden-flora/mediterranean-olive-urn (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'mediterranean-olive-urn', 'standard'), sceneSdk, {
        uniformScale: 0.92,
        simplifyRatio: 0.6,
        simplifyMinGroupTris: 60,
      }),
    },
    {
      id: 'venice-bench-stone',
      name: 'Istrian Stone Campo Bench (3d-maker curved-stone-garden-bench)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker garden-patio/curved-stone-garden-bench (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'curved-stone-garden-bench', 'standard'), sceneSdk, {
        uniformScale: 1.15,
      }),
    },
    {
      id: 'venice-bench-teak',
      name: 'Giardinetti Teak Bench (3d-maker slatted-teak-garden-bench)',
      category: 'prop',
      source: '3d-maker',
      credit: '3d-maker garden-patio/slatted-teak-garden-bench (MIT License)',
      mesh: extractThreeObject(createMakerAsset(core, 'slatted-teak-garden-bench', 'standard'), sceneSdk, {
        uniformScale: 1.12,
      }),
    },
  );

  // Copy 3d-maker CC0 1.0 humanoid motion library (288 KiB < 512 KiB)
  const motionSrc = join(makerRoot, 'dist', 'motions', 'humanoid-motions.bin');
  const motionDst = join(outDir, 'humanoid-motions.bin');
  copyFileSync(motionSrc, motionDst);

  const entries: ModelEntry[] = [];
  const creditLines: string[] = [
    '# Model & Animation Credits — venice',
    '',
    'Compact quantized `.bin` 3D assets generated by `tools/models/build-models.ts`.',
    'All binaries stay strictly under the 512 KiB tracked-binary limit.',
    '',
    '## Humanoid Motion Library (CC0 1.0 Universal)',
    '',
    '- **`humanoid-motions.bin`** (`288 KiB`, 85 humanoid motion clips) — copied from `../3d-maker/dist/motions/humanoid-motions.bin` (CC0 1.0 Universal; retargeted onto the 19-bone studio humanoid rig).',
    '',
    '## 3D Models (MIT License — `../3d-maker` & `venice`)',
    '',
  ];

  let totalBytes = 0;
  for (const m of models) {
    const { entry, bytes } = encodeModel(m);
    if (bytes.byteLength >= 512 * 1024) {
      throw new Error(`Model ${entry.file} exceeds 512 KiB limit: ${(bytes.byteLength / 1024).toFixed(1)} KiB`);
    }
    writeFileSync(join(outDir, entry.file), bytes);
    entries.push(entry);
    totalBytes += bytes.byteLength;
    const tag = `${entry.skinned ? ' [skinned]' : ''}${entry.glowSlots?.length ? ` [glow:${entry.glowSlots.join(',')}]` : ''}`;
    creditLines.push(
      `- **${entry.name}** (\`${entry.id}\`): ${entry.triangles} triangles, ${(bytes.byteLength / 1024).toFixed(1)} KiB — ${entry.credit}`,
    );
    console.log(
      `[models] ${entry.file.padEnd(32)} ${String(entry.vertices).padStart(5)} verts, ${String(entry.triangles).padStart(5)} tris, ${(bytes.byteLength / 1024).toFixed(1).padStart(5)} KiB${tag}`,
    );
  }

  writeFileSync(join(outDir, 'index.json'), `${JSON.stringify({ models: entries }, null, 2)}\n`);
  writeFileSync(join(outDir, 'CREDITS.md'), `${creditLines.join('\n')}\n`);
  console.log(
    `[models] wrote ${entries.length} models (${(totalBytes / 1024).toFixed(1)} KiB) + humanoid-motions.bin + index.json + CREDITS.md`,
  );
}

await main();
