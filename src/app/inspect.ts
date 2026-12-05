// Screen-space picking for Venetian vessels, pedestrians/porters and businesses.

import * as THREE from 'three';
import { elevationAt } from '../shared/sestieri.ts';
import { CONFIG } from '../sim/config.ts';
import type { Sim } from '../sim/sim.ts';

export type Selection =
  | { kind: 'vessel'; id: number }
  | { kind: 'person'; id: number }
  | { kind: 'business'; id: string };

const proj = new THREE.Vector3();
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const worldPt = new THREE.Vector3();
const losDir = new THREE.Vector3();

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

function isOccluded(
  camera: THREE.PerspectiveCamera,
  tx: number,
  ty: number,
  th: number,
  occluders: THREE.Object3D[],
  marginM: number,
): boolean {
  if (occluders.length === 0) return false;
  worldPt.set(tx, th, -ty);
  losDir.subVectors(worldPt, camera.position);
  const dist = losDir.length();
  if (dist <= marginM) return false;
  losDir.multiplyScalar(1 / dist);
  raycaster.set(camera.position, losDir);
  raycaster.near = 0.5;
  raycaster.far = dist - marginM;
  const hits = raycaster.intersectObjects(occluders, true);
  return hits.length > 0;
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
): Selection | null {
  camera.updateMatrixWorld();
  // Measure scene occlusion along the actual click ray so roofs/walls block hidden boats/people behind them
  let rayOccluderDist = Infinity;
  if (occluders.length > 0) {
    ndc.set((clientX / Math.max(1, w)) * 2 - 1, -(clientY / Math.max(1, vh)) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    raycaster.near = 0.5;
    raycaster.far = 20_000;
    const hits = raycaster.intersectObjects(occluders, true);
    if (hits.length > 0) rayOccluderDist = hits[0].distance;
  }

  let best: Selection | null = null;
  let bestDist = 30;
  let bestCamDist = Infinity;

  // 1. Vessels (strict 3D mesh/OBB ray + LOS occlusion against buildings, bridges and opaque ACTV shelters, F22)
  // When `vesselGroup` is supplied, test exact rendered hull triangles first so an empty OBB air corner
  // in front of an ACTV pontoon/bridge can NEVER select a vessel whose real hull lies behind the occluder!
  let exactMeshHitDist = Infinity;
  if (vesselGroup && w > 0 && vh > 0) {
    if (occluders.length === 0) {
      ndc.set((clientX / Math.max(1, w)) * 2 - 1, -(clientY / Math.max(1, vh)) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      raycaster.near = 0.5;
      raycaster.far = 20_000;
    }
    const vHits = raycaster.intersectObject(vesselGroup, true);
    if (vHits.length > 0) exactMeshHitDist = vHits[0].distance;
  }
  const rayOrigin = raycaster.ray.origin;
  const rayDir = raycaster.ray.direction;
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
        // Exact rendered triangle raycast: if an occluder sits closer than the rendered hull triangle, reject!
        if (exactMeshHitDist >= rayOccluderDist - 0.05) continue;
      } else {
        // OBB-only fallback (no vessel mesh): require BOTH entry `tMin` AND interior midpoint `(tMin + tMax) * 0.5`
        // strictly in front of the occluder so grazing an empty air corner in front of a pontoon cannot pierce it (F22)!
        if (tMin >= rayOccluderDist - 0.05) continue;
        if (tMax > rayOccluderDist && (tMin + tMax) * 0.5 >= rayOccluderDist - 0.05) continue;
      }
    } else {
      // Near-miss pixel: vessel center must sit strictly in front of any occluder on the click ray AND clear LOS!
      if (camDist >= rayOccluderDist - 0.05) continue;
      if (isOccluded(camera, v.x, v.y, h, occluders, 0.08)) continue;
    }
    if (d < bestDist || camDist < bestCamDist) {
      bestDist = d;
      bestCamDist = camDist;
      best = { kind: 'vessel', id: v.id };
    }
  }
  if (best) return best;

  // 2. Active pedestrians & handcart porters (also occlusion-checked)
  bestDist = 20;
  bestCamDist = Infinity;
  for (const person of sim.people.people) {
    if (person.state === 'riding-vaporetto' || person.state === 'riding-taxi' || person.state === 'riding-gondola') continue;
    const h = person.z + 1.1;
    const p = screenOf(camera, person.x, person.y, h, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d >= bestDist) continue;
    const camDist = worldPt.set(person.x, h, -person.y).distanceTo(camera.position);
    if (camDist > rayOccluderDist + 0.5) continue;
    if (isOccluded(camera, person.x, person.y, h, occluders, 0.5)) continue;
    bestDist = d;
    bestCamDist = camDist;
    best = { kind: 'person', id: person.id };
  }
  if (best) return best;

  // 3. Real Venetian businesses (closest visible storefront/building to click ray)
  bestDist = 28;
  bestCamDist = Infinity;
  for (const b of sim.economy.businesses) {
    const h = elevationAt(b.site.x, b.site.y) + 5;
    const p = screenOf(camera, b.site.x, b.site.y, h, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    const camDist = worldPt.set(b.site.x, h, -b.site.y).distanceTo(camera.position);
    if (camDist > rayOccluderDist + 24.0) continue;
    if (d < bestDist) {
      bestDist = d;
      bestCamDist = camDist;
      best = { kind: 'business', id: b.site.id };
    }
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
