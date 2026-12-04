// Screen-space picking for Venetian vessels, pedestrians/porters and businesses.

import * as THREE from 'three';
import { elevationAt } from '../shared/sestieri.ts';
import type { Sim } from '../sim/sim.ts';

export type Selection =
  | { kind: 'vessel'; id: number }
  | { kind: 'person'; id: number }
  | { kind: 'business'; id: string };

const proj = new THREE.Vector3();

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

export function pickEntity(
  sim: Sim,
  camera: THREE.PerspectiveCamera,
  clientX: number,
  clientY: number,
  w: number,
  vh: number,
): Selection | null {
  let best: Selection | null = null;
  let bestDist = 30;

  // 1. Vessels (highest priority on canals)
  for (const v of sim.marine.vessels) {
    const p = screenOf(camera, v.x, v.y, sim.tide.lagoonLevelM + 1.2, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d < bestDist) {
      bestDist = d;
      best = { kind: 'vessel', id: v.id };
    }
  }
  if (best) return best;

  // 2. Active pedestrians & handcart porters
  bestDist = 20;
  for (const person of sim.people.people) {
    if (person.state === 'riding-vaporetto') continue;
    const p = screenOf(camera, person.x, person.y, person.z + 1.0, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d < bestDist) {
      bestDist = d;
      best = { kind: 'person', id: person.id };
    }
  }
  if (best) return best;

  // 3. Real Venetian businesses
  bestDist = 28;
  for (const b of sim.economy.businesses) {
    const p = screenOf(camera, b.site.x, b.site.y, elevationAt(b.site.x, b.site.y) + 5, w, vh);
    if (!p.onScreen) continue;
    const d = Math.hypot(p.sx - clientX, p.sy - clientY);
    if (d < bestDist) {
      bestDist = d;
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
