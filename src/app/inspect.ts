// Screen-space picking for Venetian vessels, pedestrians/porters and businesses.

import * as THREE from 'three';
import { evaluateSkinnedVertex, type HumanoidMotionAtlas } from '../render/models/motions.ts';
import { pointInFlatRing } from '../shared/geo.ts';
import type { Land, Layout } from '../shared/layout.ts';
import { elevationAt } from '../shared/sestieri.ts';
import { CONFIG } from '../sim/config.ts';
import type { Sim } from '../sim/sim.ts';

export type Selection =
  | { kind: 'vessel'; id: number }
  | { kind: 'person'; id: number }
  | { kind: 'business'; id: string };

const proj = new THREE.Vector3();
const raycaster = new THREE.Raycaster();
const losRaycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const worldPt = new THREE.Vector3();
const losDir = new THREE.Vector3();
const clickOrigin = new THREE.Vector3();
const clickDir = new THREE.Vector3();

export function screenOf(
  camera: THREE.PerspectiveCamera,
  x: number,
  y: number,
  h: number,
  w: number,
  vh: number,
): { sx: number; sy: number; onScreen: boolean } {
  proj.set(x, h, -y).project(camera);
  const onScreen = proj.z >= -1 && proj.z <= 1 && proj.x >= -1.05 && proj.x <= 1.05 && proj.y >= -1.05 && proj.y <= 1.05;
  return {
    sx: (proj.x * 0.5 + 0.5) * w,
    sy: (-proj.y * 0.5 + 0.5) * vh,
    onScreen,
  };
}

interface CutoutBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  outer: readonly number[];
  holes: readonly (readonly number[])[];
}

const CUTOUT_CACHE = new WeakMap<Land, readonly CutoutBox[]>();

function cutoutBoxesFor(land: Land): readonly CutoutBox[] {
  let cached = CUTOUT_CACHE.get(land);
  if (!cached) {
    cached = land.canalCutouts.map((c) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < c.outer.length; i += 2) {
        if (c.outer[i] < x0) x0 = c.outer[i];
        if (c.outer[i] > x1) x1 = c.outer[i];
        if (c.outer[i + 1] < y0) y0 = c.outer[i + 1];
        if (c.outer[i + 1] > y1) y1 = c.outer[i + 1];
      }
      return { x0, y0, x1, y1, outer: c.outer, holes: c.holes ?? [] };
    });
    CUTOUT_CACHE.set(land, cached);
  }
  return cached;
}

function isInsideCanalCutout(x: number, y: number, land: Land): boolean {
  const boxes = cutoutBoxesFor(land);
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i];
    if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
    if (!pointInFlatRing(x, y, b.outer)) continue;
    if (b.holes.some((h) => pointInFlatRing(x, y, h))) continue;
    return true;
  }
  return false;
}

function isObjectVisible(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

function isCanalStencilledMesh(obj: THREE.Object3D): boolean {
  if (!(obj instanceof THREE.Mesh)) return false;
  const mat = obj.material;
  if (Array.isArray(mat)) return mat.some((m) => m.stencilFunc === THREE.EqualStencilFunc);
  return mat.stencilFunc === THREE.EqualStencilFunc;
}

/** Exact foreground opaque occluder hit distance along `rc`, respecting hidden meshes (e.g. stowed passerelle),
 *  InstancedMesh bounding spheres (e.g. café parasols / stalls), and GPU canal-cutout stencils on island slabs (F22). */
export function firstOpaqueOccluderDist(
  rc: THREE.Raycaster,
  occluders: readonly THREE.Object3D[],
  layout?: Layout,
  includeWater = true,
): number {
  if (occluders.length === 0) return Infinity;
  for (let i = 0; i < occluders.length; i += 1) {
    occluders[i].updateMatrixWorld();
    occluders[i].traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh && obj.count > 0 && !obj.boundingSphere) {
        obj.computeBoundingSphere();
      }
    });
  }
  const hits = rc.intersectObjects(occluders as THREE.Object3D[], true);
  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    if (!isObjectVisible(hit.object)) continue;
    if (!includeWater && hit.object.name === 'venice-lagoon-water') continue;
    if (layout && isCanalStencilledMesh(hit.object)) {
      if (isInsideCanalCutout(hit.point.x, -hit.point.z, layout.land)) continue;
    }
    return hit.distance;
  }
  return Infinity;
}

function isOccluded(
  camera: THREE.PerspectiveCamera,
  tx: number,
  ty: number,
  th: number,
  occluders: THREE.Object3D[],
  marginM: number,
  layout?: Layout,
): boolean {
  if (occluders.length === 0) return false;
  worldPt.set(tx, th, -ty);
  losDir.subVectors(worldPt, camera.position);
  const dist = losDir.length();
  if (dist <= marginM) return false;
  losDir.multiplyScalar(1 / dist);
  losRaycaster.set(camera.position, losDir);
  losRaycaster.near = 0.5;
  losRaycaster.far = dist - marginM;
  return firstOpaqueOccluderDist(losRaycaster, occluders, layout) < Infinity;
}

export function pickEntity(
  sim: Sim,
  camera: THREE.PerspectiveCamera,
  clientX: number,
  clientY: number,
  w: number,
  vh: number,
  occluders: THREE.Object3D[] = [],
  vesselGroup?: THREE.Object3D,
  peopleGroup?: THREE.Object3D,
): Selection | null {
  camera.updateMatrixWorld();
  // Always construct the exact click ray first so occlusion, vessels, pedestrians and businesses share one unmutated ray (F22)
  ndc.set((clientX / Math.max(1, w)) * 2 - 1, -(clientY / Math.max(1, vh)) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  raycaster.near = 0.5;
  raycaster.far = 20_000;
  clickOrigin.copy(raycaster.ray.origin);
  clickDir.copy(raycaster.ray.direction);
  // Measure exact foreground opaque occlusion along the click ray (buildings, bridges, pontoons,
  // dry island paving outside canal stencils, trees, street furniture, and opaque floodwater, F22!)
  const rayOccluderDist = firstOpaqueOccluderDist(raycaster, occluders, sim.layout, true);
  const raySolidOccluderDist = firstOpaqueOccluderDist(raycaster, occluders, sim.layout, false);

  let best: Selection | null = null;
  let bestDist = 30;
  let bestCamDist = Infinity;

  // 1. Direct 3D per-instance mesh raycast across BOTH vessels AND pedestrians/carts FIRST (F22):
  //    NEVER allow an off-ray screen-space vessel proximity fallback to steal a direct unobstructed pedestrian hit!
  const exactHitDistByVessel = new Map<number, number>();
  let directVesselPick: { id: number; dist: number } | null = null;
  if (vesselGroup && w > 0 && vh > 0) {
    const vHits = raycaster.intersectObject(vesselGroup, true);
    for (const hit of vHits) {
      const ids = hit.object.userData?.vesselIds as number[] | undefined;
      const vid = hit.instanceId !== undefined && ids ? ids[hit.instanceId] : undefined;
      if (vid === undefined) continue;
      if (!exactHitDistByVessel.has(vid)) exactHitDistByVessel.set(vid, hit.distance);
      if (!directVesselPick && hit.distance < rayOccluderDist - 0.005) {
        directVesselPick = { id: vid, dist: hit.distance };
      }
    }
  }
  let directPersonPick: { id: number; dist: number } | null = null;
  if (peopleGroup && w > 0 && vh > 0) {
    // Refresh InstancedMesh boundingSphere lazily on click (zero per-frame overhead, never misses moved crowds)
    peopleGroup.updateMatrixWorld(true);
    const crowdMeshes: THREE.InstancedMesh[] = [];
    peopleGroup.traverse((obj) => {
      if (!(obj instanceof THREE.InstancedMesh)) return;
      if (obj.userData?.isCrowd === true || obj.name === 'venice-crowd') {
        if (obj.count > 0) crowdMeshes.push(obj);
        return;
      }
      if (obj.count > 0) obj.computeBoundingSphere();
      else obj.boundingSphere = null;
      const hits = raycaster.intersectObject(obj, false);
      for (const hit of hits) {
        const ids = hit.object.userData?.personIds as number[] | undefined;
        const pid = hit.instanceId !== undefined && ids ? ids[hit.instanceId] : undefined;
        if (pid === undefined) continue;
        if (hit.distance < rayOccluderDist - 0.005 && (!directPersonPick || hit.distance < directPersonPick.dist)) {
          directPersonPick = { id: pid, dist: hit.distance };
        }
        break;
      }
    });
    // Exact CPU-evaluated triangle raycast of every live GPU-skinned/gait-posed crowd mesh (matches library.ts
    // vertex shader bit-for-bit across all 15 character silhouettes without AABB over-stealing, F22).
    const ro = raycaster.ray.origin;
    const rd = raycaster.ray.direction;
    const tmpCenter = new THREE.Vector3();
    const tmpInstM = new THREE.Matrix4();
    const tmpWorldM = new THREE.Matrix4();
    const tmpInvM = new THREE.Matrix4();
    const localRay = new THREE.Ray();
    const va = new THREE.Vector3();
    const vb = new THREE.Vector3();
    const vc = new THREE.Vector3();
    const hitLocal = new THREE.Vector3();
    const hitWorld = new THREE.Vector3();
    for (const crowdObj of crowdMeshes) {
      const ids = crowdObj.userData?.personIds as number[] | undefined;
      const atlas = (crowdObj.userData?.motionAtlas ?? null) as HumanoidMotionAtlas | null;
      const posAttr = crowdObj.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      const idxAttr = crowdObj.geometry.getIndex();
      const strideAttr = crowdObj.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute | undefined;
      const idleAttr = crowdObj.geometry.getAttribute('aIdle') as THREE.InstancedBufferAttribute | undefined;
      const clipAttr = crowdObj.geometry.getAttribute('aClip') as THREE.InstancedBufferAttribute | undefined;
      const skinIdxAttr = crowdObj.geometry.getAttribute('aSkinIndex') as THREE.BufferAttribute | undefined;
      const skinWAttr = crowdObj.geometry.getAttribute('aSkinWeight') as THREE.BufferAttribute | undefined;
      const useSkin = Boolean(atlas && skinIdxAttr && skinWAttr);
      if (!posAttr || posAttr.count === 0) continue;
      const arr = crowdObj.instanceMatrix.array;
      const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(posAttr.count / 3);
      const evalGaitVert = (
        vi: number,
        clipIdx: number,
        skinPhase: number,
        skinAmp: number,
        gSin: number,
        gSwing: number,
        out: THREE.Vector3,
      ): void => {
        const x = posAttr.getX(vi);
        const origY = posAttr.getY(vi);
        const z0 = posAttr.getZ(vi);
        if (useSkin && atlas && skinIdxAttr && skinWAttr) {
          evaluateSkinnedVertex(
            atlas,
            clipIdx,
            skinPhase,
            skinAmp,
            x,
            origY,
            z0,
            skinIdxAttr.getX(vi),
            skinIdxAttr.getY(vi),
            skinWAttr.getX(vi),
            skinWAttr.getY(vi),
            out,
          );
          return;
        }
        let y = origY;
        let z = z0;
        if (skinAmp > 0.0001) {
          if (origY < 0.80 && Math.abs(x) > 0.02) {
            const cL = Math.cos(gSwing);
            const sL = x < 0 ? Math.sin(gSwing) : -Math.sin(gSwing);
            const dy = origY - 0.80;
            const dz = z;
            y = Math.max(0.0, 0.80 + dy * cL - dz * sL);
            z = dy * sL + dz * cL;
          } else if (origY >= 0.74 && origY <= 1.32 && Math.abs(x) > 0.20) {
            const armA = gSwing * 0.72;
            const cA = Math.cos(armA);
            const sA = x < 0 ? -Math.sin(armA) : Math.sin(armA);
            const dy = origY - 1.30;
            const dz = z;
            y = 1.30 + dy * cA - dz * sA;
            z = dy * sA + dz * cA;
          }
          if (origY >= 0.80) {
            y += Math.abs(gSin) * 0.032 * skinAmp;
          }
        }
        out.set(x, y, z);
      };
      for (let i = 0; i < crowdObj.count; i += 1) {
        const pid = ids?.[i];
        if (pid === undefined) continue;
        const off = i * 16;
        const s = Math.max(0.5, arr[off + 5]);
        const cx = arr[off + 12];
        const cy = arr[off + 13] + 0.92 * s;
        const cz = arr[off + 14];
        const rad = 1.2 * s;
        const dx = cx - ro.x;
        const dy = cy - ro.y;
        const dz = cz - ro.z;
        const proj = dx * rd.x + dy * rd.y + dz * rd.z;
        if (proj < -rad || proj - rad > rayOccluderDist) continue;
        tmpCenter.set(cx, cy, cz);
        if (raycaster.ray.distanceSqToPoint(tmpCenter) > rad * rad) continue;

        crowdObj.getMatrixAt(i, tmpInstM);
        tmpWorldM.multiplyMatrices(crowdObj.matrixWorld, tmpInstM);
        tmpInvM.copy(tmpWorldM).invert();
        localRay.copy(raycaster.ray).applyMatrix4(tmpInvM);
        const gPhase = strideAttr ? strideAttr.getX(i) : 0;
        const gAmp = strideAttr ? strideAttr.getY(i) : 0;
        const iPhase = idleAttr ? idleAttr.getX(i) : 0;
        const iAmp = idleAttr ? idleAttr.getY(i) : 0;
        const skinAmp = gAmp > 0.0001 ? gAmp : useSkin ? iAmp : 0;
        const skinPhase = gAmp > 0.0001 ? gPhase : iPhase;
        const clipIdx = clipAttr ? clipAttr.getX(i) : 0;
        const gSin = skinAmp > 0.0001 ? Math.sin(skinPhase) : 0;
        const gSwing = gSin * 0.44 * skinAmp;
        for (let t = 0; t < triCount; t += 1) {
          const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
          const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
          evalGaitVert(i0, clipIdx, skinPhase, skinAmp, gSin, gSwing, va);
          evalGaitVert(i1, clipIdx, skinPhase, skinAmp, gSin, gSwing, vb);
          evalGaitVert(i2, clipIdx, skinPhase, skinAmp, gSin, gSwing, vc);
          if (localRay.intersectTriangle(va, vb, vc, true, hitLocal)) {
            hitWorld.copy(hitLocal).applyMatrix4(tmpWorldM);
            const hitD = hitWorld.distanceTo(ro);
            if (hitD < rayOccluderDist - 0.005 && (!directPersonPick || hitD < directPersonPick.dist)) {
              directPersonPick = { id: pid, dist: hitD };
            }
          }
        }
      }
    }
  }
  if (directVesselPick && (!directPersonPick || directVesselPick.dist <= directPersonPick.dist)) {
    return { kind: 'vessel', id: directVesselPick.id };
  }
  if (directPersonPick) {
    return { kind: 'person', id: directPersonPick.id };
  }

  // 2. Open-water vessel proximity fallback (ONLY when neither vessel nor pedestrian mesh was directly struck!)
  const rayOrigin = clickOrigin;
  const rayDir = clickDir;
  for (const v of sim.marine.vessels) {
    const h = sim.tide.lagoonLevelM + 1.0;
    const p = screenOf(camera, v.x, v.y, h, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d >= bestDist) continue;
    const spec = CONFIG.marine.classes[v.kind];
    // Transform click ray into vessel-local space and compute exact 3D OBB entry distance when ray hits hull
    const ox = rayOrigin.x - v.x;
    const oy = rayOrigin.y - (sim.tide.lagoonLevelM + v.heaveM);
    const oz = rayOrigin.z - -v.y;
    const cH = Math.cos(v.heading);
    const sH = Math.sin(v.heading);
    // Vessel forward (+l) in Three world is (cos h, 0, -sin h); beam (+b) is (sin h, 0, cos h)
    const lo = ox * cH - oz * sH;
    const bo = ox * sH + oz * cH;
    const ld = rayDir.x * cH - rayDir.z * sH;
    const bd = rayDir.x * sH + rayDir.z * cH;
    const hl = spec.lengthM * 0.5;
    const hb = spec.beamM * 0.5;
    let tMin = 0.5;
    let tMax = 20_000;
    const slab = (o: number, dir: number, loB: number, hiB: number): boolean => {
      if (Math.abs(dir) < 1e-8) return o >= loB && o <= hiB;
      let t0 = (loB - o) / dir;
      let t1 = (hiB - o) / dir;
      if (t0 > t1) [t0, t1] = [t1, t0];
      tMin = Math.max(tMin, t0);
      tMax = Math.min(tMax, t1);
      return tMax >= tMin;
    };
    const rayHitsHull =
      slab(lo, ld, -hl, hl) &&
      slab(bo, bd, -hb, hb) &&
      slab(oy, rayDir.y, -0.5, spec.airDraftM);
    const camDist = worldPt.set(v.x, h, -v.y).distanceTo(camera.position);
    if (rayHitsHull) {
      if (vesselGroup) {
        // Exact per-vessel triangle hit: if this vessel was not hit unoccluded above, reject (occluded or empty air corner)!
        const ownHitDist = exactHitDistByVessel.get(v.id);
        if (ownHitDist === undefined || ownHitDist >= rayOccluderDist - 0.005) continue;
      } else {
        // OBB-only fallback (no vessel mesh): require BOTH entry `tMin` AND interior midpoint `(tMin + tMax) * 0.5`
        // strictly in front of the occluder so grazing an empty air corner in front of a pontoon cannot pierce it (F22)!
        if (tMin >= rayOccluderDist - 0.005) continue;
        if (tMax > rayOccluderDist && (tMin + tMax) * 0.5 >= rayOccluderDist - 0.005) continue;
      }
    } else {
      // Near-miss pixel: ONLY allow open-water near-miss picking when the click ray did NOT hit a VISIBLE
      // opaque building/bridge/pontoon/embankment above water (`raySolidOccluderDist <= rayOccluderDist`) and did
      // NOT intersect an occluded vessel behind a façade (`exactHitDistByVessel.size === 0`), and vessel LOS is clear (F22)!
      if (raySolidOccluderDist <= rayOccluderDist + 1e-4 || exactHitDistByVessel.size > 0) continue;
      if (isOccluded(camera, v.x, v.y, h, occluders, 0.08, sim.layout)) continue;
    }
    if (d < bestDist || camDist < bestCamDist) {
      bestDist = d;
      bestCamDist = camDist;
      best = { kind: 'vessel', id: v.id };
    }
  }
  if (best) return best;

  // 3. Active pedestrian proximity fallback (when peopleGroup was omitted or open-ground near-miss)
  bestDist = 20;
  bestCamDist = Infinity;
  for (const person of sim.people.people) {
    if (person.state === 'riding-vaporetto' || person.state === 'riding-taxi' || person.state === 'riding-gondola') continue;
    // When rendered crowd meshes are supplied and the click ray struck an opaque façade without hitting any
    // person/cart triangle ahead of that façade, NEVER fall back to an off-ray screen-space candidate (F22)!
    if (peopleGroup && (rayOccluderDist < Infinity || exactHitDistByVessel.size > 0)) continue;
    const h = person.z + 1.1;
    const p = screenOf(camera, person.x, person.y, h, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d >= bestDist) continue;
    // Test actual 3D ray intersection against a tight body capsule matching the decoded person/cart mesh
    const r = person.role === 'porter' ? 0.65 : 0.36;
    let pMin = 0.5;
    let pMax = 20_000;
    const pSlab = (o: number, dir: number, loB: number, hiB: number): boolean => {
      if (Math.abs(dir) < 1e-8) return o >= loB && o <= hiB;
      let t0 = (loB - o) / dir;
      let t1 = (hiB - o) / dir;
      if (t0 > t1) [t0, t1] = [t1, t0];
      pMin = Math.max(pMin, t0);
      pMax = Math.min(pMax, t1);
      return pMax >= pMin;
    };
    const rayHitsPerson =
      pSlab(rayOrigin.x - person.x, rayDir.x, -r, r) &&
      pSlab(rayOrigin.y - person.z, rayDir.y, -0.05, 1.95) &&
      pSlab(rayOrigin.z - -person.y, rayDir.z, -r, r);
    const camDist = worldPt.set(person.x, h, -person.y).distanceTo(camera.position);
    if (rayHitsPerson) {
      if (pMin >= rayOccluderDist - 0.05) continue;
    } else {
      // Never accept a distant screen-space near-miss when the click ray actually struck an opaque building/bridge façade (F22)!
      if (rayOccluderDist < Infinity || exactHitDistByVessel.size > 0) continue;
    }
    if (isOccluded(camera, person.x, person.y, h, occluders, 0.5, sim.layout)) continue;
    bestDist = d;
    bestCamDist = camDist;
    best = { kind: 'person', id: person.id };
  }
  if (best) return best;

  // 3. Real Venetian businesses (closest visible storefront/building actually struck by the click ray)
  const hitWorldX = rayOccluderDist < Infinity ? rayOrigin.x + rayDir.x * rayOccluderDist : 0;
  const hitWorldY = rayOccluderDist < Infinity ? -(rayOrigin.z + rayDir.z * rayOccluderDist) : 0;
  bestDist = 28;
  bestCamDist = Infinity;
  for (const b of sim.economy.businesses) {
    const h = elevationAt(b.site.x, b.site.y) + 5;
    const p = screenOf(camera, b.site.x, b.site.y, h, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d >= bestDist) continue;
    const camDist = worldPt.set(b.site.x, h, -b.site.y).distanceTo(camera.position);
    if (rayOccluderDist < Infinity) {
      // Only select a business if the struck façade actually belongs to that business's building (<= 20 m in 3D, F22)
      if (Math.hypot(hitWorldX - b.site.x, hitWorldY - b.site.y) > 20) continue;
    } else if (exactHitDistByVessel.size > 0) {
      continue;
    }
    if (camDist > rayOccluderDist + 24.0) continue;
    bestDist = d;
    bestCamDist = camDist;
    best = { kind: 'business', id: b.site.id };
  }
  return best;
}

export function positionOfSelection(sim: Sim, sel: Selection): { x: number; y: number; h: number } | null {
  if (sel.kind === 'vessel') {
    const v = sim.marine.vessels.find((item) => item.id === sel.id);
    return v ? { x: v.x, y: v.y, h: sim.tide.lagoonLevelM + 1.5 } : null;
  }
  if (sel.kind === 'person') {
    const p = sim.people.people.find((item) => item.id === sel.id);
    return p ? { x: p.x, y: p.y, h: p.z + 1.2 } : null;
  }
  const b = sim.economy.byId.get(sel.id);
  return b ? { x: b.site.x, y: b.site.y, h: elevationAt(b.site.x, b.site.y) + 6 } : null;
}
