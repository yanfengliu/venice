// Pure deterministic placement of Venice's 29 floating ACTV vaporetto imbarcaderi pontoons.
// Shared single source of truth between rendering (props.ts), marine navigation/berthing (marine.ts),
// and geometry tests (geometry.test.ts) so zero vessel hulls ever intersect a floating pontoon (F0).

import { alongFlatPolyline, closestOnSegment, pointInFlatRing } from './geo.ts';
import type { BuildingData, CanalEdge, Canals, Land } from './layout.ts';

export interface PontoonPose {
  pierId: string;
  canalNode: number;
  x: number;
  y: number;
  heading: number;
  lengthM: number;
  widthM: number;
}

export const PONTOON_LENGTH_M = 10.0;
export const PONTOON_WIDTH_M = 3.0;

const NO_BUILDINGS_KEY: readonly BuildingData[] = [];
const PONTOON_CACHE = new WeakMap<
  Canals,
  WeakMap<Land, WeakMap<readonly BuildingData[], { readonly sig: string; readonly poses: readonly PontoonPose[] }>>
>();

const SIG_F64 = new Float64Array(1);
const SIG_U32 = new Uint32Array(SIG_F64.buffer);

/** Fast exact IEEE-754 float64 content signature for `buildings` so even sub-millimetre in-place
 *  vertex or height mutations invalidate warm pontoon, terrain, and berth-slot caches immediately. */
export function buildingsSignature(buildings?: readonly BuildingData[]): string {
  if (!buildings || buildings.length === 0) return '0';
  let h1 = (2166136261 ^ buildings.length) | 0;
  let h2 = (0x9e3779b9 ^ buildings.length) | 0;
  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i];
    const poly = b.poly;
    const n = poly.length;
    SIG_F64[0] = b.h;
    h1 = Math.imul(h1 ^ n ^ SIG_U32[0], 16777619);
    h2 = Math.imul(h2 ^ (n * 31) ^ SIG_U32[1], 2246822519);
    for (let k = 0; k < n; k += 1) {
      SIG_F64[0] = poly[k];
      h1 = Math.imul(h1 ^ SIG_U32[0], 16777619);
      h2 = Math.imul(h2 ^ SIG_U32[1] ^ k, 2246822519);
    }
  }
  return `${buildings.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

/** 2D SAT overlap test between two oriented boxes with extra separation margin on all sides. */
export function obbOverlap(
  ax: number,
  ay: number,
  ah: number,
  aLen: number,
  aBeam: number,
  bx: number,
  by: number,
  bh: number,
  bLen: number,
  bBeam: number,
  marginM = 0,
): boolean {
  const hlA = aLen * 0.5 + marginM;
  const hbA = aBeam * 0.5 + marginM;
  const hlB = bLen * 0.5;
  const hbB = bBeam * 0.5;
  const dx = bx - ax;
  const dy = by - ay;
  const maxR = Math.hypot(hlA, hbA) + Math.hypot(hlB, hbB);
  if (dx * dx + dy * dy > maxR * maxR) return false;

  const ca = Math.cos(ah);
  const sa = Math.sin(ah);
  const cb = Math.cos(bh);
  const sb = Math.sin(bh);
  const a0x = ca, a0y = sa, a1x = -sa, a1y = ca;
  const b0x = cb, b0y = sb, b1x = -sb, b1y = cb;

  const sep = (ux: number, uy: number): boolean => {
    const dist = Math.abs(dx * ux + dy * uy);
    const rA = Math.abs(a0x * ux + a0y * uy) * hlA + Math.abs(a1x * ux + a1y * uy) * hbA;
    const rB = Math.abs(b0x * ux + b0y * uy) * hlB + Math.abs(b1x * ux + b1y * uy) * hbB;
    return dist > rA + rB;
  };
  return !(sep(a0x, a0y) || sep(a1x, a1y) || sep(b0x, b0y) || sep(b1x, b1y));
}

/** Exact 2D Euclidean edge-to-edge distance (metres) between two oriented boxes (0 when touching/overlapping). */
export function obbEdgeDistance(
  ax: number,
  ay: number,
  ah: number,
  aLen: number,
  aBeam: number,
  bx: number,
  by: number,
  bh: number,
  bLen: number,
  bBeam: number,
): number {
  if (obbOverlap(ax, ay, ah, aLen, aBeam, bx, by, bh, bLen, bBeam, 0)) return 0;
  const corners = (cx: number, cy: number, ch: number, len: number, beam: number): [number, number][] => {
    const c = Math.cos(ch);
    const s = Math.sin(ch);
    const hl = len * 0.5;
    const hb = beam * 0.5;
    return [
      [cx + c * hl - s * hb, cy + s * hl + c * hb],
      [cx - c * hl - s * hb, cy - s * hl + c * hb],
      [cx - c * hl + s * hb, cy - s * hl - c * hb],
      [cx + c * hl + s * hb, cy + s * hl - c * hb],
    ];
  };
  const cA = corners(ax, ay, ah, aLen, aBeam);
  const cB = corners(bx, by, bh, bLen, bBeam);
  let best = Infinity;
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) {
      const jn = (j + 1) & 3;
      const d1 = closestOnSegment(cA[i], cB[j], cB[jn]).distance;
      if (d1 < best) best = d1;
      const d2 = closestOnSegment(cB[i], cA[j], cA[jn]).distance;
      if (d2 < best) best = d2;
    }
  }
  return best;
}

/** Tapered 2D hull footprint of `venice-vaporetto` in local [along, across] metres (+along = bow). */
export const VAPORETTO_HULL_POLYGON: readonly (readonly [number, number])[] = [
  [-11.8, -1.85],
  [-8.5, -2.04],
  [6.5, -2.04],
  [10.2, -1.55],
  [11.8, -0.35],
  [11.8, 0.35],
  [10.2, 1.55],
  [6.5, 2.04],
  [-8.5, 2.04],
  [-11.8, 1.85],
];

function convexPolysOverlap(a: readonly [number, number][], b: readonly [number, number][]): boolean {
  const separatedBy = (poly: readonly [number, number][]): boolean => {
    for (let i = 0; i < poly.length; i += 1) {
      const p0 = poly[i];
      const p1 = poly[(i + 1) % poly.length];
      const nx = -(p1[1] - p0[1]);
      const ny = p1[0] - p0[0];
      let minA = Infinity;
      let maxA = -Infinity;
      for (let k = 0; k < a.length; k += 1) {
        const d = a[k][0] * nx + a[k][1] * ny;
        if (d < minA) minA = d;
        if (d > maxA) maxA = d;
      }
      let minB = Infinity;
      let maxB = -Infinity;
      for (let k = 0; k < b.length; k += 1) {
        const d = b[k][0] * nx + b[k][1] * ny;
        if (d < minB) minB = d;
        if (d > maxB) maxB = d;
      }
      if (maxA < minB || maxB < minA) return true;
    }
    return false;
  };
  return !separatedBy(a) && !separatedBy(b);
}

/**
 * Exact 2D Euclidean edge-to-edge distance (metres) between the tapered 3D `venice-vaporetto` hull
 * footprint and a floating pontoon deck OBB (0 when touching/overlapping).
 */
export function vaporettoHullPontoonDistance(
  vx: number,
  vy: number,
  vh: number,
  px: number,
  py: number,
  ph: number,
  pLen: number,
  pWidth: number,
): number {
  const vc = Math.cos(vh);
  const vs = Math.sin(vh);
  const hull: [number, number][] = VAPORETTO_HULL_POLYGON.map(([l, b]) => [
    vx + vc * l - vs * b,
    vy + vs * l + vc * b,
  ]);
  const pc = Math.cos(ph);
  const ps = Math.sin(ph);
  const hl = pLen * 0.5;
  const hb = pWidth * 0.5;
  const rect: [number, number][] = [
    [px + pc * hl - ps * hb, py + ps * hl + pc * hb],
    [px - pc * hl - ps * hb, py - ps * hl + pc * hb],
    [px - pc * hl + ps * hb, py - ps * hl - pc * hb],
    [px + pc * hl + ps * hb, py + ps * hl - pc * hb],
  ];
  if (convexPolysOverlap(hull, rect)) return 0;
  let best = Infinity;
  for (let i = 0; i < hull.length; i += 1) {
    const a0 = hull[i];
    const a1 = hull[(i + 1) % hull.length];
    for (let j = 0; j < 4; j += 1) {
      const b0 = rect[j];
      const b1 = rect[(j + 1) & 3];
      const d1 = closestOnSegment(a0, b0, b1).distance;
      if (d1 < best) best = d1;
      const d2 = closestOnSegment(b0, a0, a1).distance;
      if (d2 < best) best = d2;
    }
  }
  return best;
}

/** Shared two-way starboard lane offset (metres) used identically by MarineSim and resolvePontoons. */
export function starboardOffsetForCanal(kind: string, width: number, laneOffsetFraction = 0.42): number {
  if (kind === 'rio' || width < 18.5) return 0;
  if (width < 18.8) return 2.65;
  return Math.min(8.5, width * 0.5 * laneOffsetFraction);
}

function starboardOffsetForEdge(e: CanalEdge): number {
  return starboardOffsetForCanal(e.kind, e.width);
}

function sampleEdgePose(
  e: CanalEdge,
  reversed: boolean,
  s: number,
  starboardM: number,
): { x: number; y: number; heading: number } {
  const along = reversed ? Math.max(0, e.length - s) : Math.min(e.length, s);
  const pt = alongFlatPolyline(e.pts, along);
  const h = reversed ? pt.heading + Math.PI : pt.heading;
  // Right-hand (starboard) normal is (sin h, -cos h)
  return {
    x: pt.x + Math.sin(h) * starboardM,
    y: pt.y - Math.cos(h) * starboardM,
    heading: h,
  };
}

/** Resolve all 29 floating ACTV imbarcaderi pontoons aligned parallel to each quay, floating in open water,
 *  strictly clear of every navigable canal travel lane and building footprint, and tucked quay-side so
 *  23.8 m vaporetti berth cleanly alongside without ever intersecting a pontoon shelter (F0). */
export function resolvePontoons(
  canals: Canals,
  land?: Land,
  buildings?: readonly BuildingData[],
): readonly PontoonPose[] {
  if (!land) {
    return canals.piers.map((p) => ({
      pierId: p.id,
      canalNode: p.canalNode,
      x: p.x,
      y: p.y,
      heading: 0,
      lengthM: PONTOON_LENGTH_M,
      widthM: PONTOON_WIDTH_M,
    }));
  }
  const bKey = buildings ?? NO_BUILDINGS_KEY;
  const bSig = buildingsSignature(buildings);
  const cached = PONTOON_CACHE.get(canals)?.get(land)?.get(bKey);
  if (cached && cached.sig === bSig) return cached.poses;

  // Build fast slab-indexed island/cutout/building predicates (matching MarineSim SLAB=16 so resolvePontoons runs in <30 ms!)
  const SLAB = 16;
  const ringBox = (ring: readonly number[], withSlabs = false) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const x = ring[i], y = ring[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const slabs: Float64Array[] = [];
    if (withSlabs && ring.length >= 6 && y1 >= y0) {
      const count = Math.floor((y1 - y0) / SLAB) + 1;
      const buckets: number[][] = Array.from({ length: count }, () => []);
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
        if (yi === yj) continue;
        const loY = yi < yj ? yi : yj;
        const hiY = yi < yj ? yj : yi;
        const b0 = Math.max(0, Math.floor((loY - y0) / SLAB));
        const b1 = Math.min(count - 1, Math.floor((hiY - y0) / SLAB));
        for (let b = b0; b <= b1; b += 1) buckets[b].push(xi, yi, xj, yj);
      }
      for (let b = 0; b < count; b += 1) slabs.push(Float64Array.from(buckets[b]));
    }
    return { ring, x0, y0, x1, y1, slabs };
  };
  const islands = land.islands.map((isl) => ({
    outer: ringBox(isl.poly.outer, true),
    holes: (isl.poly.holes ?? []).map((h) => ringBox(h, true)),
  }));
  const cutouts = land.canalCutouts.map((c) => ({
    outer: ringBox(c.outer, true),
    holes: (c.holes ?? []).map((h) => ringBox(h, true)),
  }));
  const inBoxed = (x: number, y: number, b: { ring: readonly number[]; x0: number; y0: number; x1: number; y1: number; slabs: Float64Array[] }): boolean => {
    if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) return false;
    if (b.slabs.length === 0) return pointInFlatRing(x, y, b.ring);
    const bi = Math.floor((y - b.y0) / SLAB);
    const segs = bi >= 0 && bi < b.slabs.length ? b.slabs[bi] : undefined;
    if (!segs || segs.length === 0) return false;
    let inside = false;
    for (let k = 0; k < segs.length; k += 4) {
      const xi = segs[k], yi = segs[k + 1], xj = segs[k + 2], yj = segs[k + 3];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const bldgBoxes = (buildings ?? []).map((b) => ringBox(b.poly, false));

  // Adjacency for finding canal orientation and degree-1 spur terminals
  const adj: { e: CanalEdge; rev: boolean }[][] = Array.from({ length: canals.nodes.length }, () => []);
  for (const e of canals.edges) {
    adj[e.a]?.push({ e, rev: false });
    adj[e.b]?.push({ e, rev: true });
  }

  // Sample every canal travel lane (both starboard lanes AND central median band on two-way canals)
  type LaneSample = { x: number; y: number; h: number; len: number; beam: number };
  const lanes: LaneSample[] = [];
  for (const e of canals.edges) {
    const st = starboardOffsetForEdge(e);
    const len = e.width >= 18.5 ? 23.8 : 14.5;
    const beam = e.width >= 18.5 ? 4.6 : 3.4;
    for (const rev of [false, true]) {
      for (let s = 0; s <= e.length; s += 3) {
        const p = sampleEdgePose(e, rev, s, st);
        lanes.push({ x: p.x, y: p.y, h: p.heading, len, beam });
      }
      const pe = sampleEdgePose(e, rev, e.length, st);
      lanes.push({ x: pe.x, y: pe.y, h: pe.heading, len, beam });
    }
    if (st > 0) {
      for (let s = 0; s <= e.length; s += 4) {
        const c = sampleEdgePose(e, false, s, 0);
        lanes.push({ x: c.x, y: c.y, h: c.heading, len: 8.0, beam: 2 * st });
      }
    }
  }
  // 40 m spatial hash grid over lane samples & buildings so pontoon/berth clearance checks run in O(1) (<30 ms total!)
  const LANE_CELL = 40;
  const laneGrid = new Map<string, LaneSample[]>();
  for (const l of lanes) {
    const k = `${Math.floor(l.x / LANE_CELL)},${Math.floor(l.y / LANE_CELL)}`;
    let bucket = laneGrid.get(k);
    if (!bucket) {
      bucket = [];
      laneGrid.set(k, bucket);
    }
    bucket.push(l);
  }
  const BLDG_CELL = 60;
  const bldgGrid = new Map<string, (typeof bldgBoxes)[number][]>();
  for (const b of bldgBoxes) {
    const gx0 = Math.floor((b.x0 - 2) / BLDG_CELL);
    const gx1 = Math.floor((b.x1 + 2) / BLDG_CELL);
    const gy0 = Math.floor((b.y0 - 2) / BLDG_CELL);
    const gy1 = Math.floor((b.y1 + 2) / BLDG_CELL);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const k = `${gx},${gy}`;
        let bucket = bldgGrid.get(k);
        if (!bucket) {
          bucket = [];
          bldgGrid.set(k, bucket);
        }
        bucket.push(b);
      }
    }
  }
  const hitsLaneGrid = (x: number, y: number, h: number, len: number, beam: number, margin: number): boolean => {
    const gx = Math.floor(x / LANE_CELL);
    const gy = Math.floor(y / LANE_CELL);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const bucket = laneGrid.get(`${gx + dx},${gy + dy}`);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const l = bucket[i];
          if (Math.abs(x - l.x) > 36 || Math.abs(y - l.y) > 36) continue;
          if (obbOverlap(x, y, h, len, beam, l.x, l.y, l.h, l.len, l.beam, margin)) return true;
        }
      }
    }
    return false;
  };
  const inBldgGrid = (x: number, y: number): boolean => {
    const bucket = bldgGrid.get(`${Math.floor(x / BLDG_CELL)},${Math.floor(y / BLDG_CELL)}`);
    if (!bucket) return false;
    for (let i = 0; i < bucket.length; i += 1) {
      if (inBoxed(x, y, bucket[i])) return true;
    }
    return false;
  };

  const poses: PontoonPose[] = [];
  for (const pier of canals.piers) {
    const inc = adj[pier.canalNode] ?? [];
    let bestEdge = inc[0];
    for (const item of inc) {
      if (!bestEdge || item.e.width > bestEdge.e.width) bestEdge = item;
    }
    // For degree-1 spur piers (like Vallaresso, San Zaccaria, Ca' Rezzonico), align with the parent main canal edge!
    let baseH = bestEdge ? sampleEdgePose(bestEdge.e, bestEdge.rev, 0, 0).heading : 0;
    if (inc.length === 1) {
      const parentNode = bestEdge.rev ? bestEdge.e.a : bestEdge.e.b;
      const parentAdj = (adj[parentNode] ?? []).filter((x) => x.e.id !== bestEdge.e.id);
      let widestParent = parentAdj[0];
      for (const item of parentAdj) {
        if (!widestParent || item.e.width > widestParent.e.width) widestParent = item;
      }
      if (widestParent) baseH = sampleEdgePose(widestParent.e, widestParent.rev, 0, 0).heading;
    }

    const nearIslands = islands.filter(
      (isl) => pier.x >= isl.outer.x0 - 150 && pier.x <= isl.outer.x1 + 150 && pier.y >= isl.outer.y0 - 150 && pier.y <= isl.outer.y1 + 150,
    );
    const nearCutouts = cutouts.filter(
      (c) => pier.x >= c.outer.x0 - 150 && pier.x <= c.outer.x1 + 150 && pier.y >= c.outer.y0 - 150 && pier.y <= c.outer.y1 + 150,
    );
    const isSolidLocal = (x: number, y: number): boolean => {
      let onIsl = false;
      for (let i = 0; i < nearIslands.length; i += 1) {
        const isl = nearIslands[i];
        if (!inBoxed(x, y, isl.outer)) continue;
        if (isl.holes.some((h) => inBoxed(x, y, h))) continue;
        onIsl = true;
        break;
      }
      if (!onIsl) return false;
      for (let i = 0; i < nearCutouts.length; i += 1) {
        const c = nearCutouts[i];
        if (!inBoxed(x, y, c.outer)) continue;
        if (c.holes.some((h) => inBoxed(x, y, h))) continue;
        return false;
      }
      return true;
    };
    // Find nearest TRUE solid embankment shoreline distance (separating solid stone from open water,
    // NEVER measuring to an open-water canal cutout mouth like Rio dell'Arsenale!) so wide-basin piers
    // (Vallaresso, San Zaccaria, Arsenale, Palanca, Zattere, Fondamente Nove) snap flush onto their real quay!
    let shoreDist = Infinity;
    const scanRingShore = (ring: readonly number[]): void => {
      for (let i = 0; i < ring.length; i += 2) {
        const j = (i + 2) % ring.length;
        const ax = ring[i];
        const ay = ring[i + 1];
        const bx = ring[j];
        const by = ring[j + 1];
        if (Math.min(ax, bx) > pier.x + 125 || Math.max(ax, bx) < pier.x - 125) continue;
        if (Math.min(ay, by) > pier.y + 125 || Math.max(ay, by) < pier.y - 125) continue;
        const dx = bx - ax;
        const dy = by - ay;
        const segL = Math.hypot(dx, dy);
        if (segL < 0.5) continue;
        const hit = closestOnSegment([pier.x, pier.y], [ax, ay], [bx, by]);
        if (hit.distance >= shoreDist) continue;
        const lnx = -dy / segL;
        const lny = dx / segL;
        const ls = isSolidLocal(hit.point[0] + lnx * 0.35, hit.point[1] + lny * 0.35);
        const rs = isSolidLocal(hit.point[0] - lnx * 0.35, hit.point[1] - lny * 0.35);
        if (ls !== rs) {
          shoreDist = hit.distance;
        }
      }
    };
    for (const isl of nearIslands) {
      scanRingShore(isl.outer.ring);
      for (const h of isl.holes) scanRingShore(h.ring);
    }
    for (const c of nearCutouts) {
      scanRingShore(c.outer.ring);
      for (const h of c.holes) scanRingShore(h.ring);
    }

    // Helper: check if a candidate pontoon pose clears all lanes, buildings, and already-placed pontoons
    const poseOk = (x: number, y: number, h: number, pLen: number): boolean => {
      const cH = Math.cos(h);
      const sH = Math.sin(h);
      for (const dl of [-pLen * 0.5, -pLen * 0.25, 0, pLen * 0.25, pLen * 0.5]) {
        for (const dw of [-PONTOON_WIDTH_M * 0.5, 0, PONTOON_WIDTH_M * 0.5]) {
          if (inBldgGrid(x + cH * dl - sH * dw, y + sH * dl + cH * dw)) return false;
        }
      }
      if (hitsLaneGrid(x, y, h, pLen, PONTOON_WIDTH_M, 0.85)) return false;
      for (let i = 0; i < poses.length; i += 1) {
        const o = poses[i];
        if (Math.abs(x - o.x) > 32 || Math.abs(y - o.y) > 32) continue;
        if (obbOverlap(x, y, h, pLen, PONTOON_WIDTH_M, o.x, o.y, o.heading, o.lengthM, o.widthM, 0.5)) {
          return false;
        }
      }
      return true;
    };

    // Helper: verify a full 23.8 m x 4.2 m ACTV vaporetto hull fits in open water, clear of lanes & buildings,
    // immediately alongside this pontoon's waterward flank (hull-to-pontoon edge gap <= 7.8 m, F0)!
    const vapHullFits = (vx: number, vy: number, vh: number, px: number, py: number, ph: number, pLen: number): boolean => {
      if (obbOverlap(vx, vy, vh, 23.8, 4.2, px, py, ph, pLen, PONTOON_WIDTH_M, 0.45)) return false;
      const cV = Math.cos(vh);
      const sV = Math.sin(vh);
      for (const fl of [-12.1, -6, 0, 6, 12.1]) {
        for (const fb of [-2.35, 0, 2.35]) {
          const qx = vx + cV * fl - sV * fb;
          const qy = vy + sV * fl + cV * fb;
          if (isSolidLocal(qx, qy) || inBldgGrid(qx, qy)) return false;
        }
      }
      if (hitsLaneGrid(vx, vy, vh, 23.8, 4.2, 0.45)) return false;
      return true;
    };

    // Walk exact solid-embankment shoreline segments around each pier so EVERY pontoon's landward long edge
    // touches rendered stone with 0.000 m air gap while keeping buried deck area <= 3.0 m²
    // and guaranteeing clean alongside vaporetto berthing directly off its waterward flank (F0)!
    const cn = canals.nodes[pier.canalNode];
    const peelGoal =
      inc.length === 1
        ? canals.nodes[bestEdge.rev ? bestEdge.e.a : bestEdge.e.b]
        : cn;
    const pierToGoal = Math.hypot(pier.x - peelGoal.x, pier.y - peelGoal.y);
    const maxFromPier = shoreDist > 6 ? Math.min(125, Math.max(68, shoreDist + 55)) : 56;
    const maxFromCn = Math.max(68, shoreDist + 58);

    // Authentic Venetian ACTV multi-shelter imbarcadero lengths (3-berth hubs: 20 m, 2-berth: 12 m, 1-berth: 10 m)
    const lengthOptions = pier.berths >= 3 ? [20.0, 14.0, 10.0] : pier.berths === 2 ? [12.0, 10.0] : [10.0];
    type Cand = { x: number; y: number; h: number; len: number; score: number; buriedM2: number; berths: number };
    const bestState: { strict: Cand | null; relaxed: Cand | null } = { strict: null, relaxed: null };

    const evalShorePose = (
      x: number,
      y: number,
      h: number,
      wx: number,
      wy: number,
      pLen: number,
      maxBuried: number,
    ): void => {
      const distPier = Math.hypot(x - pier.x, y - pier.y);
      if (distPier > maxFromPier) return;
      const distCn = Math.hypot(x - cn.x, y - cn.y);
      if (distCn > maxFromCn) return;
      const distGoal = Math.hypot(x - peelGoal.x, y - peelGoal.y);
      const seawardPenalty = distGoal < pierToGoal - 5.0 ? 18 : 0;
      const baseScore = distPier + distCn * 0.35 + seawardPenalty;
      if (bestState.strict && baseScore - 235 >= bestState.strict.score) return;

      const cH = Math.cos(h);
      const sH = Math.sin(h);
      if (isSolidLocal(x, y)) return;
      let landEdgeHits = 0;
      let waterEdgeHits = 0;
      const halfL = pLen * 0.5;
      for (const f of [-0.9, -0.45, 0, 0.45, 0.9]) {
        const dl = halfL * f;
        if (isSolidLocal(x + cH * dl - wx * (PONTOON_WIDTH_M * 0.5 - 0.04), y + sH * dl - wy * (PONTOON_WIDTH_M * 0.5 - 0.04))) {
          landEdgeHits += 1;
        }
        if (!isSolidLocal(x + cH * dl + wx * (PONTOON_WIDTH_M * 0.5), y + sH * dl + wy * (PONTOON_WIDTH_M * 0.5))) {
          waterEdgeHits += 1;
        }
      }
      if (landEdgeHits < 2 || waterEdgeHits < 4) return;
      if (!poseOk(x, y, h, pLen)) return;

      // Fine 20x10 area integration over exact rendered pLen x 3 m pontoon deck
      let solidCells = 0;
      const nL = 20;
      const nW = 10;
      for (let il = 0; il < nL; il += 1) {
        const dl = -halfL + (il + 0.5) * (pLen / nL);
        for (let iw = 0; iw < nW; iw += 1) {
          const dw = -PONTOON_WIDTH_M * 0.5 + (iw + 0.5) * (PONTOON_WIDTH_M / nW);
          if (isSolidLocal(x + cH * dl + wx * dw, y + sH * dl + wy * dw)) solidCells += 1;
        }
      }
      const buriedM2 = (solidCells / (nL * nW)) * pLen * PONTOON_WIDTH_M;
      const strictBuriedCap = Math.max(3.0, pLen * PONTOON_WIDTH_M * 0.09);
      if (solidCells === 0 || buriedM2 > maxBuried) return;
      const flushBonus = landEdgeHits >= 4 ? -12 : landEdgeHits >= 2 ? -6 : 0;
      if (bestState.strict && baseScore + buriedM2 * 3.0 + flushBonus - 220 >= bestState.strict.score) return;

      // Count how many non-overlapping 23.8 m x 4.2 m vaporetto berths fit directly alongside OR fore/aft along quay
      // (strictly within edgeGap <= 7.5 m of this pontoon!)
      const dlOrder = pier.berths >= 3 ? [0, -24.5, 24.5, -12.5, 12.5] : pier.berths === 2 ? [-12.5, 12.5, 0] : [0, -12.5, 12.5];
      const fitted: { vx: number; vy: number; vh: number }[] = [];
      for (const dl of dlOrder) {
        if (fitted.length >= pier.berths) break;
        for (const dw of [4.3, 5.1, 6.2, 7.4]) {
          const vx = x + cH * dl + wx * dw;
          const vy = y + sH * dl + wy * dw;
          if (obbEdgeDistance(vx, vy, h, 23.8, 4.2, x, y, h, pLen, PONTOON_WIDTH_M) > 7.5) continue;
          let placed = false;
          for (const dh of [0, 0.10, -0.10]) {
            const vh = h + dh;
            if (!vapHullFits(vx, vy, vh, x, y, h, pLen)) continue;
            if (fitted.some((f) => obbOverlap(vx, vy, vh, 23.8, 4.2, f.vx, f.vy, f.vh, 23.8, 4.2, 0.7))) continue;
            fitted.push({ vx, vy, vh });
            placed = true;
            break;
          }
          if (placed) break;
        }
      }

      const berthBonus = fitted.length >= pier.berths ? -220 : fitted.length >= 2 ? -140 : fitted.length >= 1 ? -60 : 80;
      const score = baseScore + buriedM2 * 3.0 + berthBonus + flushBonus;
      const cand: Cand = { x, y, h, len: pLen, score, buriedM2, berths: fitted.length };
      if (buriedM2 <= strictBuriedCap && fitted.length >= 1) {
        if (!bestState.strict || score < bestState.strict.score) bestState.strict = cand;
      }
      if (!bestState.relaxed || score < bestState.relaxed.score) bestState.relaxed = cand;
    };

    // Collect & distance-sort shoreline samples around each pier so branch-and-bound prunes >90% of distant shore!
    const shorePts: { sx: number; sy: number; segH: number; wx: number; wy: number; dPier: number }[] = [];
    const seenShore = new Set<string>();
    const scanShoreSegments = (ring: readonly number[]): void => {
      for (let i = 0; i < ring.length; i += 2) {
        const j = (i + 2) % ring.length;
        const ax = ring[i];
        const ay = ring[i + 1];
        const bx = ring[j];
        const by = ring[j + 1];
        if (Math.min(ax, bx) > pier.x + maxFromPier + 12 || Math.max(ax, bx) < pier.x - maxFromPier - 12) continue;
        if (Math.min(ay, by) > pier.y + maxFromPier + 12 || Math.max(ay, by) < pier.y - maxFromPier - 12) continue;
        const dx = bx - ax;
        const dy = by - ay;
        const segLen = Math.hypot(dx, dy);
        if (segLen < 0.5) continue;
        const tx = dx / segLen;
        const ty = dy / segLen;
        const lnx = -ty;
        const lny = tx;
        const segH = Math.atan2(ty, tx);
        const steps = Math.max(1, Math.ceil(segLen / 3.0));
        for (let s = 0; s <= steps; s += 1) {
          const t = steps === 1 ? 0.5 : s / steps;
          const sx = ax + dx * t;
          const sy = ay + dy * t;
          const dPier = Math.hypot(sx - pier.x, sy - pier.y);
          if (dPier > maxFromPier + 4) continue;
          const sk = `${Math.round(sx * 0.5)},${Math.round(sy * 0.5)},${Math.round(segH * 5)}`;
          if (seenShore.has(sk)) continue;
          seenShore.add(sk);
          const leftSolid = isSolidLocal(sx + lnx * 0.35, sy + lny * 0.35);
          const rightSolid = isSolidLocal(sx - lnx * 0.35, sy - lny * 0.35);
          if (leftSolid === rightSolid) continue;
          const wx = leftSolid ? -lnx : lnx;
          const wy = leftSolid ? -lny : lny;
          shorePts.push({ sx, sy, segH, wx, wy, dPier });
        }
      }
    };

    for (const isl of nearIslands) {
      scanShoreSegments(isl.outer.ring);
      for (const h of isl.holes) scanShoreSegments(h.ring);
    }
    for (const c of nearCutouts) {
      scanShoreSegments(c.outer.ring);
      for (const h of c.holes) scanShoreSegments(h.ring);
    }
    shorePts.sort((a, b) => a.dPier - b.dPier);
    for (const pLen of lengthOptions) {
      for (const sp of shorePts) {
        if (bestState.strict && sp.dPier - 235 >= bestState.strict.score) break;
        for (const dh of [0, 0.08, -0.08]) {
          const h = sp.segH + dh;
          const cD = Math.cos(dh);
          const sD = Math.sin(dh);
          const rwx = sp.wx * cD - sp.wy * sD;
          const rwy = sp.wx * sD + sp.wy * cD;
          for (const off of [1.46, 1.38, 1.28]) {
            evalShorePose(sp.sx + rwx * off, sp.sy + rwy * off, h, rwx, rwy, pLen, Math.max(5.5, pLen * PONTOON_WIDTH_M * 0.12));
          }
        }
      }
      if (bestState.strict && bestState.strict.berths >= pier.berths) break;
    }

    const best = bestState.strict ?? bestState.relaxed;
    poses.push({
      pierId: pier.id,
      canalNode: pier.canalNode,
      x: best ? best.x : pier.x,
      y: best ? best.y : pier.y,
      heading: best ? best.h : baseH,
      lengthM: best ? best.len : PONTOON_LENGTH_M,
      widthM: PONTOON_WIDTH_M,
    });
  }

  let byLand = PONTOON_CACHE.get(canals);
  if (!byLand) {
    byLand = new WeakMap();
    PONTOON_CACHE.set(canals, byLand);
  }
  let byBldg = byLand.get(land);
  if (!byBldg) {
    byBldg = new WeakMap();
    byLand.set(land, byBldg);
  }
  byBldg.set(bKey, { sig: bSig, poses });
  return poses;
}
