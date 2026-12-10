// How deep a point lies inside drawn building footprints. The test of how far walkable streets run inside buildings
// measures with it (test/helpers/walk-buildings.ts), and the street builder's bridge-landing join is to test its links
// with it when the repair held back to R2 lands (docs/work/3_venice-life-realism/plan.md), so the two agree; it lives
// here, beside the builder, for that. The depth is the largest, over every footprint that contains the point (outside
// its courtyards), of the point's distance to the nearest ring of that footprint, and 0 outside every footprint.
// Footprints may overlap, so the deepest counts: a point 0.4 m inside one footprint and 3 m inside another lies 3 m
// inside a building (review round 1 of Work Unit 3 found the first containing footprint used).
import { pointInFlatRing } from '../../../src/shared/geo.ts';

export interface Footprint {
  readonly poly: readonly number[];
  readonly holes?: readonly (readonly number[])[];
}

function ringDistance(x: number, y: number, ring: readonly number[]): number {
  let best = Infinity;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const ax = ring[j];
    const ay = ring[j + 1];
    const dx = ring[i] - ax;
    const dy = ring[i + 1] - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + dx * t), y - (ay + dy * t)));
  }
  return best;
}

/** A function giving the depth of (x, y) inside `footprints`, found through a grid of `cellM`-metre cells. */
export function footprintDepth(footprints: readonly Footprint[], cellM = 20): (x: number, y: number) => number {
  const boxes: [number, number, number, number][] = [];
  const grid = new Map<string, number[]>();
  for (let i = 0; i < footprints.length; i += 1) {
    const p = footprints[i].poly;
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
    boxes.push([x0, y0, x1, y1]);
    for (let gx = Math.floor(x0 / cellM); gx <= Math.floor(x1 / cellM); gx += 1) {
      for (let gy = Math.floor(y0 / cellM); gy <= Math.floor(y1 / cellM); gy += 1) {
        const key = `${gx},${gy}`;
        let list = grid.get(key);
        if (!list) grid.set(key, (list = []));
        list.push(i);
      }
    }
  }
  return (x: number, y: number): number => {
    let deepest = 0;
    for (const i of grid.get(`${Math.floor(x / cellM)},${Math.floor(y / cellM)}`) ?? []) {
      const [x0, y0, x1, y1] = boxes[i];
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      const f = footprints[i];
      if (!pointInFlatRing(x, y, f.poly)) continue;
      const holes = f.holes ?? [];
      if (holes.some((h) => pointInFlatRing(x, y, h))) continue;
      let d = ringDistance(x, y, f.poly);
      for (const h of holes) d = Math.min(d, ringDistance(x, y, h));
      if (d > deepest) deepest = d;
    }
    return deepest;
  };
}
