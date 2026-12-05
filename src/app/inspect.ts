// Screen-space picking for Venetian vessels, pedestrians/porters and businesses.

import * as THREE from 'three';
import { elevationAt } from '../shared/sestieri.ts';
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

  // 1. Vessels (must be strictly in front of occluding roofs/buildings/bridges along both click ray and LOS, F22)
  for (const v of sim.marine.vessels) {
    const h = sim.tide.lagoonLevelM + 1.0;
    const p = screenOf(camera, v.x, v.y, h, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d >= bestDist) continue;
    const camDist = worldPt.set(v.x, h, -v.y).distanceTo(camera.position);
    if (camDist > rayOccluderDist + 0.35) continue;
    if (isOccluded(camera, v.x, v.y, h, occluders, 0.5)) continue;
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
