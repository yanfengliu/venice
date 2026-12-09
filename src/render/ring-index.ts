// Exact point-in-polygon acceleration for the static world builders.
//
// Every query here returns precisely what a brute-force `pointInFlatRing` scan would: the per-edge
// crossing arithmetic is the same expression on the same doubles, and an index only skips edges
// (or whole polygons) that cannot change the answer. That keeps generated geometry bit-identical
// while island outlines with thousands of vertices stop costing a full scan per query.

import { pointInFlatRing } from '../shared/geo.ts';

export interface IndexedRing {
  readonly ring: readonly number[];
  readonly minY: number;
  readonly maxY: number;
  readonly invSlabH: number;
  /** Per horizontal slab: [xi, yi, xj, yj] of every non-horizontal edge whose y-span touches it. */
  readonly slabs: readonly Float64Array[] | null;
}

/** Rings at or below this vertex count are scanned directly; an index would not pay for itself. */
const DIRECT_SCAN_VERTICES = 24;

export function indexRing(ring: readonly number[]): IndexedRing {
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 1; i < ring.length; i += 2) {
    const y = ring[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const vertices = ring.length / 2;
  if (vertices <= DIRECT_SCAN_VERTICES || !Number.isFinite(minY) || !(maxY > minY)) {
    return { ring, minY, maxY, invSlabH: 0, slabs: null };
  }
  // About four edges per slab for an outline that is not pathologically vertical.
  const count = Math.max(1, Math.min(4096, Math.ceil(vertices / 4)));
  const invSlabH = count / (maxY - minY);
  const sizes = new Uint32Array(count);
  const slabOf = (y: number): number => {
    const s = Math.floor((y - minY) * invSlabH);
    return s < 0 ? 0 : s >= count ? count - 1 : s;
  };
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const yi = ring[i + 1];
    const yj = ring[j + 1];
    if (yi === yj) continue;
    const s1 = slabOf(yi > yj ? yi : yj);
    for (let s = slabOf(yi < yj ? yi : yj); s <= s1; s += 1) sizes[s] += 1;
  }
  const slabs: Float64Array[] = [];
  for (let s = 0; s < count; s += 1) slabs.push(new Float64Array(sizes[s] * 4));
  sizes.fill(0);
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i];
    const yi = ring[i + 1];
    const xj = ring[j];
    const yj = ring[j + 1];
    if (yi === yj) continue;
    const s1 = slabOf(yi > yj ? yi : yj);
    for (let s = slabOf(yi < yj ? yi : yj); s <= s1; s += 1) {
      const slab = slabs[s];
      const k = sizes[s] * 4;
      slab[k] = xi;
      slab[k + 1] = yi;
      slab[k + 2] = xj;
      slab[k + 3] = yj;
      sizes[s] += 1;
    }
  }
  return { ring, minY, maxY, invSlabH, slabs };
}

/** Same answer as `pointInFlatRing(x, y, ir.ring)`. */
export function pointInIndexedRing(x: number, y: number, ir: IndexedRing): boolean {
  const slabs = ir.slabs;
  if (!slabs) return pointInFlatRing(x, y, ir.ring);
  // Outside the y-span no edge satisfies (yi > y) !== (yj > y), so the scan would report "outside".
  if (!(y >= ir.minY && y < ir.maxY)) return false;
  let s = Math.floor((y - ir.minY) * ir.invSlabH);
  if (s >= slabs.length) s = slabs.length - 1;
  const edges = slabs[s];
  let inside = false;
  for (let k = 0; k < edges.length; k += 4) {
    const xi = edges[k];
    const yi = edges[k + 1];
    const yj = edges[k + 3];
    if (yi > y !== yj > y && x < xi + ((y - yi) / (yj - yi)) * (edges[k + 2] - xi)) inside = !inside;
  }
  return inside;
}

export interface PolygonLike {
  readonly outer: readonly number[];
  readonly holes?: readonly (readonly number[])[];
}

interface IndexedPolygon {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly outer: IndexedRing;
  readonly holes: readonly IndexedRing[];
}

/**
 * A set of polygons (outer ring minus holes) answering "is this point inside any of them?".
 * Equivalent to testing each polygon in order with an inclusive bounding-box prefilter followed by
 * `pointInFlatRing` on the outer ring and on every hole.
 */
export class PolygonSet {
  private readonly polys: IndexedPolygon[] = [];
  private readonly cell: number;
  private readonly gx0: number;
  private readonly gy0: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly cellStart: Uint32Array;
  private readonly cellItems: Uint32Array;

  constructor(polygons: readonly PolygonLike[], cell = 32) {
    this.cell = cell;
    let gx0 = Infinity;
    let gy0 = Infinity;
    let gx1 = -Infinity;
    let gy1 = -Infinity;
    for (const p of polygons) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let k = 0; k < p.outer.length; k += 2) {
        const x = p.outer[k];
        const y = p.outer[k + 1];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      this.polys.push({ x0, y0, x1, y1, outer: indexRing(p.outer), holes: (p.holes ?? []).map(indexRing) });
      if (x0 < gx0) gx0 = x0;
      if (y0 < gy0) gy0 = y0;
      if (x1 > gx1) gx1 = x1;
      if (y1 > gy1) gy1 = y1;
    }
    if (!(gx1 >= gx0) || !(gy1 >= gy0)) {
      this.gx0 = 0;
      this.gy0 = 0;
      this.cols = 0;
      this.rows = 0;
      this.cellStart = new Uint32Array(1);
      this.cellItems = new Uint32Array(0);
      return;
    }
    this.gx0 = gx0;
    this.gy0 = gy0;
    this.cols = Math.floor((gx1 - gx0) / cell) + 1;
    this.rows = Math.floor((gy1 - gy0) / cell) + 1;
    // Counting sort of (cell, polygon) pairs keeps polygons in ascending order inside every cell.
    const counts = new Uint32Array(this.cols * this.rows + 1);
    const span = (p: IndexedPolygon): [number, number, number, number] => [
      Math.floor((p.x0 - gx0) / cell),
      Math.floor((p.y0 - gy0) / cell),
      Math.floor((p.x1 - gx0) / cell),
      Math.floor((p.y1 - gy0) / cell),
    ];
    for (const p of this.polys) {
      const [cx0, cy0, cx1, cy1] = span(p);
      for (let cy = cy0; cy <= cy1; cy += 1) for (let cx = cx0; cx <= cx1; cx += 1) counts[cy * this.cols + cx + 1] += 1;
    }
    for (let i = 1; i < counts.length; i += 1) counts[i] += counts[i - 1];
    this.cellStart = counts;
    this.cellItems = new Uint32Array(counts[counts.length - 1]);
    const fill = new Uint32Array(this.cols * this.rows);
    for (let i = 0; i < this.polys.length; i += 1) {
      const [cx0, cy0, cx1, cy1] = span(this.polys[i]);
      for (let cy = cy0; cy <= cy1; cy += 1) {
        for (let cx = cx0; cx <= cx1; cx += 1) {
          const c = cy * this.cols + cx;
          this.cellItems[counts[c] + fill[c]] = i;
          fill[c] += 1;
        }
      }
    }
  }

  /** Index of the first polygon containing (x, y), or -1. */
  indexOf(x: number, y: number): number {
    const cx = Math.floor((x - this.gx0) / this.cell);
    const cy = Math.floor((y - this.gy0) / this.cell);
    if (cx < 0 || cy < 0 || cx >= this.cols || cy >= this.rows) return -1;
    const c = cy * this.cols + cx;
    const end = this.cellStart[c + 1];
    for (let k = this.cellStart[c]; k < end; k += 1) {
      const p = this.polys[this.cellItems[k]];
      if (x < p.x0 || x > p.x1 || y < p.y0 || y > p.y1) continue;
      if (!pointInIndexedRing(x, y, p.outer)) continue;
      let inHole = false;
      for (let h = 0; h < p.holes.length; h += 1) {
        if (pointInIndexedRing(x, y, p.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) return this.cellItems[k];
    }
    return -1;
  }

  contains(x: number, y: number): boolean {
    return this.indexOf(x, y) >= 0;
  }
}
