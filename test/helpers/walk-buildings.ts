// How far the walkable streets of a layout run deep inside its drawn buildings. A point of a street edge (bridges
// aside) is deep when it lies inside a building's footprint more than `depthM` from every ring of that footprint
// (outer ring or courtyard): a calle whose middle line grazes the mapped outlines on either side has no deep part,
// while a link cut across a block does. Edges are sampled every `stepM` metres.
import type { Layout } from '../../src/shared/layout.ts';

export interface DeepInBuildings {
  /** Metres of walkable street that lie deep inside a building. */
  metres: number;
  /** Walkable edges with more than `edgeOverM` metres deep inside a building. */
  edges: number;
}

function inRing(x: number, y: number, r: readonly number[]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i];
    const yi = r[i + 1];
    const xj = r[j];
    const yj = r[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function ringDistance(x: number, y: number, r: readonly number[]): number {
  let best = Infinity;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const ax = r[j];
    const ay = r[j + 1];
    const dx = r[i] - ax;
    const dy = r[i + 1] - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + dx * t), y - (ay + dy * t)));
  }
  return best;
}

export function deepInBuildings(layout: Layout, depthM = 1.5, stepM = 0.25, edgeOverM = 2): DeepInBuildings {
  const cell = 20;
  const grid = new Map<string, number[]>();
  const { buildings } = layout;
  for (let i = 0; i < buildings.length; i += 1) {
    const p = buildings[i].poly;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let k = 0; k < p.length; k += 2) {
      x0 = Math.min(x0, p[k]);
      x1 = Math.max(x1, p[k]);
      y0 = Math.min(y0, p[k + 1]);
      y1 = Math.max(y1, p[k + 1]);
    }
    for (let gx = Math.floor(x0 / cell); gx <= Math.floor(x1 / cell); gx += 1) {
      for (let gy = Math.floor(y0 / cell); gy <= Math.floor(y1 / cell); gy += 1) {
        const key = `${gx},${gy}`;
        let list = grid.get(key);
        if (!list) grid.set(key, (list = []));
        list.push(i);
      }
    }
  }
  const depthAt = (x: number, y: number): number => {
    for (const i of grid.get(`${Math.floor(x / cell)},${Math.floor(y / cell)}`) ?? []) {
      const b = buildings[i];
      if (!inRing(x, y, b.poly) || (b.holes ?? []).some((h) => inRing(x, y, h))) continue;
      let d = ringDistance(x, y, b.poly);
      for (const h of b.holes ?? []) d = Math.min(d, ringDistance(x, y, h));
      return d;
    }
    return 0;
  };
  const { nodes, edges } = layout.streets;
  let metres = 0;
  let deepEdges = 0;
  for (const e of edges) {
    if (e.kind === 'bridge') continue;
    const ax = nodes[e.a * 3];
    const ay = nodes[e.a * 3 + 1];
    const bx = nodes[e.b * 3];
    const by = nodes[e.b * 3 + 1];
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len / stepM));
    let deep = 0;
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      if (depthAt(ax + (bx - ax) * t, ay + (by - ay) * t) > depthM) deep += len / steps;
    }
    metres += deep;
    if (deep > edgeOverM) deepEdges += 1;
  }
  return { metres, edges: deepEdges };
}
