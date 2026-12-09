// Pure deterministic placement of Venice's 29 floating ACTV vaporetto imbarcaderi pontoons.
// Shared single source of truth between rendering (props.ts), marine navigation/berthing (marine.ts),
// and geometry tests (geometry.test.ts) so zero vessel hulls ever intersect a floating pontoon (F0).

import {
  alongFlatPolyline,
  alongIndexedPolyline,
  hypot2,
  indexFlatPolyline,
  pointInFlatRing,
  pointSegmentDistance,
  POLYLINE_SAMPLE,
  type FlatPolylineIndex,
} from './geo.ts';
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

/** One separating-axis test of `obbOverlap` along (ux, uy): true when the boxes are apart on that axis. */
function obbSeparatedOn(
  dx: number,
  dy: number,
  ux: number,
  uy: number,
  a0x: number,
  a0y: number,
  a1x: number,
  a1y: number,
  hlA: number,
  hbA: number,
  b0x: number,
  b0y: number,
  b1x: number,
  b1y: number,
  hlB: number,
  hbB: number,
): boolean {
  const dist = Math.abs(dx * ux + dy * uy);
  const rA = Math.abs(a0x * ux + a0y * uy) * hlA + Math.abs(a1x * ux + a1y * uy) * hbA;
  const rB = Math.abs(b0x * ux + b0y * uy) * hlB + Math.abs(b1x * ux + b1y * uy) * hbB;
  return dist > rA + rB;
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
  return obbAxesOverlap(dx, dy, Math.cos(ah), Math.sin(ah), hlA, hbA, Math.cos(bh), Math.sin(bh), hlB, hbB);
}

/**
 * The four separating-axis tests of `obbOverlap` for boxes whose centres are (dx, dy) apart, given each box's
 * heading cosine and sine and its half extents (A's already grown by the margin). Callers that test one box
 * against many pass the cosines and sines they already hold; the arithmetic is the same as in `obbOverlap`.
 */
function obbAxesOverlap(
  dx: number,
  dy: number,
  ca: number,
  sa: number,
  hlA: number,
  hbA: number,
  cb: number,
  sb: number,
  hlB: number,
  hbB: number,
): boolean {
  // Box axes: a0 = (ca, sa), a1 = (-sa, ca), b0 = (cb, sb), b1 = (-sb, cb).
  return !(
    obbSeparatedOn(dx, dy, ca, sa, ca, sa, -sa, ca, hlA, hbA, cb, sb, -sb, cb, hlB, hbB) ||
    obbSeparatedOn(dx, dy, -sa, ca, ca, sa, -sa, ca, hlA, hbA, cb, sb, -sb, cb, hlB, hbB) ||
    obbSeparatedOn(dx, dy, cb, sb, ca, sa, -sa, ca, hlA, hbA, cb, sb, -sb, cb, hlB, hbB) ||
    obbSeparatedOn(dx, dy, -sb, cb, ca, sa, -sa, ca, hlA, hbA, cb, sb, -sb, cb, hlB, hbB)
  );
}

// Scratch corner buffers (x0, y0, x1, y1, ...) so the distance helpers below allocate nothing per call.
const OBB_A = new Float64Array(8);
const OBB_B = new Float64Array(8);

function writeObbCorners(out: Float64Array, cx: number, cy: number, ch: number, len: number, beam: number): void {
  writeObbCornersTrig(out, cx, cy, Math.cos(ch), Math.sin(ch), len, beam);
}

function writeObbCornersTrig(out: Float64Array, cx: number, cy: number, c: number, s: number, len: number, beam: number): void {
  const hl = len * 0.5;
  const hb = beam * 0.5;
  out[0] = cx + c * hl - s * hb;
  out[1] = cy + s * hl + c * hb;
  out[2] = cx - c * hl - s * hb;
  out[3] = cy - s * hl + c * hb;
  out[4] = cx - c * hl + s * hb;
  out[5] = cy - s * hl - c * hb;
  out[6] = cx + c * hl + s * hb;
  out[7] = cy + s * hl - c * hb;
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
  return obbEdgeDistanceTrig(ax, ay, Math.cos(ah), Math.sin(ah), aLen, aBeam, bx, by, Math.cos(bh), Math.sin(bh), bLen, bBeam);
}

/** `obbEdgeDistance` for callers that already hold each box's heading cosine and sine (same arithmetic). */
function obbEdgeDistanceTrig(
  ax: number,
  ay: number,
  ca: number,
  sa: number,
  aLen: number,
  aBeam: number,
  bx: number,
  by: number,
  cb: number,
  sb: number,
  bLen: number,
  bBeam: number,
): number {
  // obbOverlap(..., 0): half extents with a zero margin added, the reach test, then the four axes.
  const hlA = aLen * 0.5 + 0;
  const hbA = aBeam * 0.5 + 0;
  const hlB = bLen * 0.5;
  const hbB = bBeam * 0.5;
  const dx = bx - ax;
  const dy = by - ay;
  const maxR = Math.hypot(hlA, hbA) + Math.hypot(hlB, hbB);
  if (!(dx * dx + dy * dy > maxR * maxR) && obbAxesOverlap(dx, dy, ca, sa, hlA, hbA, cb, sb, hlB, hbB)) return 0;
  const cA = OBB_A;
  const cB = OBB_B;
  writeObbCornersTrig(cA, ax, ay, ca, sa, aLen, aBeam);
  writeObbCornersTrig(cB, bx, by, cb, sb, bLen, bBeam);
  let best = Infinity;
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) {
      const jn = (j + 1) & 3;
      const d1 = pointSegmentDistance(cA[i * 2], cA[i * 2 + 1], cB[j * 2], cB[j * 2 + 1], cB[jn * 2], cB[jn * 2 + 1]);
      if (d1 < best) best = d1;
      const d2 = pointSegmentDistance(cB[i * 2], cB[i * 2 + 1], cA[j * 2], cA[j * 2 + 1], cA[jn * 2], cA[jn * 2 + 1]);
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

const HULL_N = VAPORETTO_HULL_POLYGON.length;
const HULL_ALONG = Float64Array.from(VAPORETTO_HULL_POLYGON, (p) => p[0]);
const HULL_ACROSS = Float64Array.from(VAPORETTO_HULL_POLYGON, (p) => p[1]);
/** Largest |along| and |across| of the hull polygon: the hull lies inside this box around its centre. */
const HULL_HALF_LEN = Math.max(...VAPORETTO_HULL_POLYGON.map((p) => Math.abs(p[0])));
const HULL_HALF_BEAM = Math.max(...VAPORETTO_HULL_POLYGON.map((p) => Math.abs(p[1])));
// Scratch world-space outlines (x0, y0, x1, y1, ...) of the hull and the pontoon deck.
const HULL_PTS = new Float64Array(HULL_N * 2);
const RECT_PTS = new Float64Array(8);

/** True when no edge normal of the `n`-point outline `poly` separates the hull outline from the deck outline. */
function outlineSeparates(poly: Float64Array, n: number): boolean {
  for (let i = 0; i < n; i += 1) {
    const i1 = (i + 1) % n;
    const nx = -(poly[i1 * 2 + 1] - poly[i * 2 + 1]);
    const ny = poly[i1 * 2] - poly[i * 2];
    let minA = Infinity;
    let maxA = -Infinity;
    for (let k = 0; k < HULL_N; k += 1) {
      const d = HULL_PTS[k * 2] * nx + HULL_PTS[k * 2 + 1] * ny;
      if (d < minA) minA = d;
      if (d > maxA) maxA = d;
    }
    let minB = Infinity;
    let maxB = -Infinity;
    for (let k = 0; k < 4; k += 1) {
      const d = RECT_PTS[k * 2] * nx + RECT_PTS[k * 2 + 1] * ny;
      if (d < minB) minB = d;
      if (d > maxB) maxB = d;
    }
    if (maxA < minB || maxB < minA) return true;
  }
  return false;
}

/** Fill the scratch outlines for a hull at (vx, vy, vh) and a deck at (px, py, ph); true when they overlap. */
function loadHullAndDeck(
  vx: number,
  vy: number,
  vh: number,
  px: number,
  py: number,
  ph: number,
  pLen: number,
  pWidth: number,
): boolean {
  const vc = Math.cos(vh);
  const vs = Math.sin(vh);
  for (let k = 0; k < HULL_N; k += 1) {
    const l = HULL_ALONG[k];
    const b = HULL_ACROSS[k];
    HULL_PTS[k * 2] = vx + vc * l - vs * b;
    HULL_PTS[k * 2 + 1] = vy + vs * l + vc * b;
  }
  writeObbCorners(RECT_PTS, px, py, ph, pLen, pWidth);
  return !outlineSeparates(HULL_PTS, HULL_N) && !outlineSeparates(RECT_PTS, 4);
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
  if (loadHullAndDeck(vx, vy, vh, px, py, ph, pLen, pWidth)) return 0;
  const hull = HULL_PTS;
  const rect = RECT_PTS;
  let best = Infinity;
  for (let i = 0; i < HULL_N; i += 1) {
    const i1 = (i + 1) % HULL_N;
    const a0x = hull[i * 2];
    const a0y = hull[i * 2 + 1];
    const a1x = hull[i1 * 2];
    const a1y = hull[i1 * 2 + 1];
    for (let j = 0; j < 4; j += 1) {
      const j1 = (j + 1) & 3;
      const b0x = rect[j * 2];
      const b0y = rect[j * 2 + 1];
      const d1 = pointSegmentDistance(a0x, a0y, b0x, b0y, rect[j1 * 2], rect[j1 * 2 + 1]);
      if (d1 < best) best = d1;
      const d2 = pointSegmentDistance(b0x, b0y, a0x, a0y, a1x, a1y);
      if (d2 < best) best = d2;
    }
  }
  return best;
}

/**
 * Exactly `vaporettoHullPontoonDistance(...) > limitM`, usually far cheaper (a limit that is negative or not a
 * number takes the plain comparison).
 * First a bound: the hull lies inside a 23.6 m x 4.08 m box, so when that box and the deck are more than
 * `limitM` (plus a hair for rounding) apart along one of their four axes, every hull point is farther than
 * `limitM` from every deck point and the full distance cannot come out smaller. Otherwise the same point-to-edge
 * distances are computed, stopping at the first one within the limit.
 */
export function vaporettoHullPontoonGapExceeds(
  vx: number,
  vy: number,
  vh: number,
  px: number,
  py: number,
  ph: number,
  pLen: number,
  pWidth: number,
  limitM: number,
): boolean {
  if (!(limitM >= 0)) return vaporettoHullPontoonDistance(vx, vy, vh, px, py, ph, pLen, pWidth) > limitM;
  const vc = Math.cos(vh);
  const vs = Math.sin(vh);
  const pc = Math.cos(ph);
  const ps = Math.sin(ph);
  const dx = px - vx;
  const dy = py - vy;
  const hlP = pLen * 0.5;
  const hbP = pWidth * 0.5;
  const cDot = Math.abs(vc * pc + vs * ps);
  const sDot = Math.abs(vc * ps - vs * pc);
  const far = limitM + 1e-6;
  if (
    Math.abs(dx * vc + dy * vs) - (HULL_HALF_LEN + cDot * hlP + sDot * hbP) > far ||
    Math.abs(dy * vc - dx * vs) - (HULL_HALF_BEAM + sDot * hlP + cDot * hbP) > far ||
    Math.abs(dx * pc + dy * ps) - (cDot * HULL_HALF_LEN + sDot * HULL_HALF_BEAM + hlP) > far ||
    Math.abs(dy * pc - dx * ps) - (sDot * HULL_HALF_LEN + cDot * HULL_HALF_BEAM + hbP) > far
  ) {
    return true;
  }
  if (loadHullAndDeck(vx, vy, vh, px, py, ph, pLen, pWidth)) return 0 > limitM;
  const hull = HULL_PTS;
  const rect = RECT_PTS;
  for (let i = 0; i < HULL_N; i += 1) {
    const i1 = (i + 1) % HULL_N;
    const a0x = hull[i * 2];
    const a0y = hull[i * 2 + 1];
    const a1x = hull[i1 * 2];
    const a1y = hull[i1 * 2 + 1];
    for (let j = 0; j < 4; j += 1) {
      const j1 = (j + 1) & 3;
      const b0x = rect[j * 2];
      const b0y = rect[j * 2 + 1];
      if (pointSegmentDistance(a0x, a0y, b0x, b0y, rect[j1 * 2], rect[j1 * 2 + 1]) <= limitM) return false;
      if (pointSegmentDistance(b0x, b0y, a0x, a0y, a1x, a1y) <= limitM) return false;
    }
  }
  return true;
}

// Probe offsets used while placing pontoons (hoisted so the inner loops allocate nothing).
const DECK_PROBE_ACROSS: readonly number[] = [-PONTOON_WIDTH_M * 0.5, 0, PONTOON_WIDTH_M * 0.5];
const HULL_PROBE_ALONG: readonly number[] = [-12.1, -6, 0, 6, 12.1];
const HULL_PROBE_ACROSS: readonly number[] = [-2.35, 0, 2.35];
const DECK_EDGE_FRACTIONS: readonly number[] = [-0.9, -0.45, 0, 0.45, 0.9];
const BERTH_PROBE_ACROSS: readonly number[] = [4.3, 5.1, 6.2, 7.4];
const BERTH_PROBE_TURN: readonly number[] = [0, 0.10, -0.10];
const BERTH_ALONG_3: readonly number[] = [0, -24.5, 24.5, -12.5, 12.5];
const BERTH_ALONG_2: readonly number[] = [-12.5, 12.5, 0];
const BERTH_ALONG_1: readonly number[] = [0, -12.5, 12.5];
const DECK_TURNS: readonly number[] = [0, 0.08, -0.08];
const DECK_TURN_COS: readonly number[] = DECK_TURNS.map((dh) => Math.cos(dh));
const DECK_TURN_SIN: readonly number[] = DECK_TURNS.map((dh) => Math.sin(dh));
const DECK_OFFSETS: readonly number[] = [1.46, 1.38, 1.28];
/** Berth places tried per deck pose: up to 5 along the quay x 4 across x 3 hull turns. */
const BERTH_PLACES = 5 * BERTH_PROBE_ACROSS.length * BERTH_PROBE_TURN.length;
// Half extents of a berthed 23.8 m x 4.2 m hull grown by its 0.45 m clearance, and their diagonal: the terms
// `obbOverlap` derives for that box and margin.
const BERTH_HULL_HL = 23.8 * 0.5 + 0.45;
const BERTH_HULL_HB = 4.2 * 0.5 + 0.45;
const BERTH_HULL_R = Math.hypot(BERTH_HULL_HL, BERTH_HULL_HB);
// Cosine and sine of the hull headings tried at one deck pose.
const TURN_COS = new Float64Array(BERTH_PROBE_TURN.length);
const TURN_SIN = new Float64Array(BERTH_PROBE_TURN.length);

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

  // Build fast slab-indexed island/cutout/building predicates. A point's row holds every ring segment that can
  // straddle it whatever the slab height, so the height only trades build time against scan length.
  const SLAB = 4;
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
  const inAnyBoxed = (x: number, y: number, list: readonly ReturnType<typeof ringBox>[]): boolean => {
    for (let i = 0; i < list.length; i += 1) {
      if (inBoxed(x, y, list[i])) return true;
    }
    return false;
  };
  const bldgBoxes = (buildings ?? []).map((b) => ringBox(b.poly, false));

  // Solid-ground raster: 0.5 m cells in 64 m tiles, built where queries land. A cell that no island or cutout
  // ring segment passes through lies wholly on one side of every ring, so every point in it gets the answer of
  // its centre; cells a segment touches (code 3) are always asked exactly. Codes: 0 unknown, 1 open, 2 solid.
  const RASTER_INV = 2; // cells per metre
  const TILE_SHIFT = 7; // 128 cells = 64 m per tile side
  const TILE_CELLS = 1 << TILE_SHIFT;
  const TILE_MASK = TILE_CELLS - 1;
  const RASTER_PAD = 1e-6;
  const segAx: number[] = [];
  const segAy: number[] = [];
  const segBx: number[] = [];
  const segBy: number[] = [];
  let rMinX = Infinity;
  let rMinY = Infinity;
  let rMaxX = -Infinity;
  let rMaxY = -Infinity;
  let ringsFinite = true;
  const collectRing = (ring: readonly number[]): void => {
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const ax = ring[j];
      const ay = ring[j + 1];
      const bx = ring[i];
      const by = ring[i + 1];
      if (!Number.isFinite(ax + ay + bx + by)) ringsFinite = false;
      segAx.push(ax);
      segAy.push(ay);
      segBx.push(bx);
      segBy.push(by);
      if (bx < rMinX) rMinX = bx;
      if (bx > rMaxX) rMaxX = bx;
      if (by < rMinY) rMinY = by;
      if (by > rMaxY) rMaxY = by;
    }
  };
  for (const isl of islands) {
    collectRing(isl.outer.ring);
    for (const h of isl.holes) collectRing(h.ring);
  }
  for (const c of cutouts) {
    collectRing(c.outer.ring);
    for (const h of c.holes) collectRing(h.ring);
  }
  const rasterX0 = Math.floor(rMinX) - 2;
  const rasterY0 = Math.floor(rMinY) - 2;
  const rasterNx = Math.floor((rMaxX + 2 - rasterX0) * RASTER_INV) + 1;
  const rasterNy = Math.floor((rMaxY + 2 - rasterY0) * RASTER_INV) + 1;
  const tilesX = (rasterNx >> TILE_SHIFT) + 1;
  const tilesY = (rasterNy >> TILE_SHIFT) + 1;
  // Only a finite, sanely sized ring set gets a raster; anything else is always asked exactly. The size limit
  // also keeps rounding in the ring tests many orders of magnitude below the pad.
  const rasterOk =
    ringsFinite &&
    Number.isFinite(rMinX + rMaxX + rMinY + rMaxY) &&
    Math.max(Math.abs(rMinX), Math.abs(rMaxX), Math.abs(rMinY), Math.abs(rMaxY)) <= 1e6 &&
    tilesX * tilesY <= 1_000_000;
  const solidTiles: (Uint8Array | undefined)[] = rasterOk ? new Array<Uint8Array | undefined>(tilesX * tilesY).fill(undefined) : [];
  const tileSegStart = new Int32Array(rasterOk ? tilesX * tilesY + 1 : 1);
  let tileSegItems = new Int32Array(0);
  if (rasterOk) {
    for (let pass = 0; pass < 2; pass += 1) {
      // Pass 0 counts the segments per tile, pass 1 lists them (counting sort).
      const cursor = pass === 1 ? tileSegStart.slice(0, tilesX * tilesY) : null;
      for (let si = 0; si < segAx.length; si += 1) {
        const x0 = Math.min(segAx[si], segBx[si]);
        const x1 = Math.max(segAx[si], segBx[si]);
        const y0 = Math.min(segAy[si], segBy[si]);
        const y1 = Math.max(segAy[si], segBy[si]);
        const tx0 = Math.floor((x0 - RASTER_PAD - rasterX0) * RASTER_INV) >> TILE_SHIFT;
        const tx1 = Math.floor((x1 + RASTER_PAD - rasterX0) * RASTER_INV) >> TILE_SHIFT;
        const ty0 = Math.floor((y0 - RASTER_PAD - rasterY0) * RASTER_INV) >> TILE_SHIFT;
        const ty1 = Math.floor((y1 + RASTER_PAD - rasterY0) * RASTER_INV) >> TILE_SHIFT;
        for (let ty = ty0; ty <= ty1; ty += 1) {
          for (let tx = tx0; tx <= tx1; tx += 1) {
            const t = ty * tilesX + tx;
            if (cursor) {
              tileSegItems[cursor[t]] = si;
              cursor[t] += 1;
            } else {
              tileSegStart[t + 1] += 1;
            }
          }
        }
      }
      if (pass === 0) {
        for (let t = 0; t < tilesX * tilesY; t += 1) tileSegStart[t + 1] += tileSegStart[t];
        tileSegItems = new Int32Array(tileSegStart[tilesX * tilesY]);
      }
    }
  }
  // Per tile, the islands and the cutouts whose bounding box reaches into it: a point of the tile can lie inside
  // no other, so the exact test below asks only these.
  const tileRingLists = (boxes: readonly { outer: { x0: number; y0: number; x1: number; y1: number } }[]): { start: Int32Array; items: Int32Array } => {
    const start = new Int32Array(rasterOk ? tilesX * tilesY + 1 : 1);
    let items = new Int32Array(0);
    if (!rasterOk) return { start, items };
    const tileOf = (v: number, origin: number, count: number): number => {
      const t = Math.floor((v - origin) * RASTER_INV) >> TILE_SHIFT;
      return t < 0 ? 0 : t >= count ? count - 1 : t;
    };
    for (let pass = 0; pass < 2; pass += 1) {
      const cursor = pass === 1 ? start.slice(0, tilesX * tilesY) : null;
      for (let i = 0; i < boxes.length; i += 1) {
        const b = boxes[i].outer;
        if (!(b.x0 <= b.x1 && b.y0 <= b.y1)) continue; // an empty ring holds no point
        const tx0 = tileOf(b.x0, rasterX0, tilesX);
        const tx1 = tileOf(b.x1, rasterX0, tilesX);
        const ty0 = tileOf(b.y0, rasterY0, tilesY);
        const ty1 = tileOf(b.y1, rasterY0, tilesY);
        for (let ty = ty0; ty <= ty1; ty += 1) {
          for (let tx = tx0; tx <= tx1; tx += 1) {
            const t = ty * tilesX + tx;
            if (cursor) {
              items[cursor[t]] = i;
              cursor[t] += 1;
            } else {
              start[t + 1] += 1;
            }
          }
        }
      }
      if (pass === 0) {
        for (let t = 0; t < tilesX * tilesY; t += 1) start[t + 1] += start[t];
        items = new Int32Array(start[tilesX * tilesY]);
      }
    }
    return { start, items };
  };
  const tileIslands = tileRingLists(islands);
  const tileCutouts = tileRingLists(cutouts);
  /** Solid ground at a point of tile `t`, asked of every island and cutout that can hold it: on an island (inside
   *  its outline, outside its holes) and in no canal cutout. */
  const solidInTile = (x: number, y: number, t: number): boolean => {
    let onIsl = false;
    for (let k = tileIslands.start[t]; k < tileIslands.start[t + 1]; k += 1) {
      const isl = islands[tileIslands.items[k]];
      if (!inBoxed(x, y, isl.outer)) continue;
      if (inAnyBoxed(x, y, isl.holes)) continue;
      onIsl = true;
      break;
    }
    if (!onIsl) return false;
    for (let k = tileCutouts.start[t]; k < tileCutouts.start[t + 1]; k += 1) {
      const c = cutouts[tileCutouts.items[k]];
      if (!inBoxed(x, y, c.outer)) continue;
      if (inAnyBoxed(x, y, c.holes)) continue;
      return false;
    }
    return true;
  };
  /** Create tile (tx, ty) with every cell a ring segment passes through (within a hair) marked 3. */
  const buildSolidTile = (tx: number, ty: number): Uint8Array => {
    const tile = new Uint8Array(TILE_CELLS * TILE_CELLS);
    const cellX0 = tx << TILE_SHIFT;
    const cellY0 = ty << TILE_SHIFT;
    const t = ty * tilesX + tx;
    for (let k = tileSegStart[t]; k < tileSegStart[t + 1]; k += 1) {
      const si = tileSegItems[k];
      const ax = segAx[si];
      const ay = segAy[si];
      const dx = segBx[si] - ax;
      const dy = segBy[si] - ay;
      let row0 = Math.floor((Math.min(ay, segBy[si]) - RASTER_PAD - rasterY0) * RASTER_INV) - cellY0;
      let row1 = Math.floor((Math.max(ay, segBy[si]) + RASTER_PAD - rasterY0) * RASTER_INV) - cellY0;
      if (row0 < 0) row0 = 0;
      if (row1 > TILE_MASK) row1 = TILE_MASK;
      for (let row = row0; row <= row1; row += 1) {
        // Part of the segment inside this row's band of y (widened by the pad), then its span of x.
        let xLo = Math.min(ax, segBx[si]);
        let xHi = Math.max(ax, segBx[si]);
        if (dy !== 0) {
          const bandLo = rasterY0 + (cellY0 + row) / RASTER_INV - RASTER_PAD;
          const bandHi = rasterY0 + (cellY0 + row + 1) / RASTER_INV + RASTER_PAD;
          let tA = (bandLo - ay) / dy;
          let tB = (bandHi - ay) / dy;
          if (tA > tB) {
            const swap = tA;
            tA = tB;
            tB = swap;
          }
          if (tA < 0) tA = 0;
          if (tB > 1) tB = 1;
          if (tA > tB) continue;
          const xA = ax + dx * tA;
          const xB = ax + dx * tB;
          xLo = Math.min(xA, xB);
          xHi = Math.max(xA, xB);
        }
        let col0 = Math.floor((xLo - RASTER_PAD - rasterX0) * RASTER_INV) - cellX0;
        let col1 = Math.floor((xHi + RASTER_PAD - rasterX0) * RASTER_INV) - cellX0;
        if (col0 < 0) col0 = 0;
        if (col1 > TILE_MASK) col1 = TILE_MASK;
        const base = row << TILE_SHIFT;
        for (let col = col0; col <= col1; col += 1) tile[base + col] = 3;
      }
    }
    return tile;
  };

  // Adjacency for finding canal orientation and degree-1 spur terminals
  const adj: { e: CanalEdge; rev: boolean }[][] = Array.from({ length: canals.nodes.length }, () => []);
  for (const e of canals.edges) {
    adj[e.a]?.push({ e, rev: false });
    adj[e.b]?.push({ e, rev: true });
  }

  // Sample every canal travel lane (both starboard lanes AND central median band on two-way canals).
  // Each sample keeps what the box-overlap test needs of it: centre, heading cosine/sine, half extents and
  // half diagonal, plus its cell in the 40 m grid whose 3x3 neighbourhood bounds a clearance query.
  const LANE_CELL = 40;
  const rawLaneX: number[] = [];
  const rawLaneY: number[] = [];
  const rawLaneCos: number[] = [];
  const rawLaneSin: number[] = [];
  const rawLaneHl: number[] = [];
  const rawLaneHb: number[] = [];
  const pushLane = (index: FlatPolylineIndex, e: CanalEdge, reversed: boolean, s: number, starboardM: number, len: number, beam: number): void => {
    // Same arithmetic as `sampleEdgePose`, reading the pre-measured polyline.
    alongIndexedPolyline(index, reversed ? Math.max(0, e.length - s) : Math.min(e.length, s));
    const h = reversed ? POLYLINE_SAMPLE.heading + Math.PI : POLYLINE_SAMPLE.heading;
    const sinH = Math.sin(h);
    const cosH = Math.cos(h);
    rawLaneX.push(POLYLINE_SAMPLE.x + sinH * starboardM);
    rawLaneY.push(POLYLINE_SAMPLE.y - cosH * starboardM);
    rawLaneCos.push(cosH);
    rawLaneSin.push(sinH);
    rawLaneHl.push(len * 0.5);
    rawLaneHb.push(beam * 0.5);
  };
  for (const e of canals.edges) {
    const index = indexFlatPolyline(e.pts);
    const st = starboardOffsetForEdge(e);
    const len = e.width >= 18.5 ? 23.8 : 14.5;
    const beam = e.width >= 18.5 ? 4.6 : 3.4;
    for (let dir = 0; dir < 2; dir += 1) {
      const rev = dir === 1;
      for (let s = 0; s <= e.length; s += 3) pushLane(index, e, rev, s, st, len, beam);
      pushLane(index, e, rev, e.length, st, len, beam);
    }
    if (st > 0) {
      for (let s = 0; s <= e.length; s += 4) pushLane(index, e, false, s, 0, 8.0, 2 * st);
    }
  }
  // Fine spatial grid over the lane samples (flat arrays in cell order) so a clearance query visits only the
  // samples within reach. Which samples count is decided by the same tests as before; the grid only skips
  // samples that those tests would reject anyway.
  const laneCount = rawLaneX.length;
  let laneMinX = Infinity;
  let laneMinY = Infinity;
  let laneMaxX = -Infinity;
  let laneMaxY = -Infinity;
  for (let i = 0; i < laneCount; i += 1) {
    if (rawLaneX[i] < laneMinX) laneMinX = rawLaneX[i];
    if (rawLaneX[i] > laneMaxX) laneMaxX = rawLaneX[i];
    if (rawLaneY[i] < laneMinY) laneMinY = rawLaneY[i];
    if (rawLaneY[i] > laneMaxY) laneMaxY = rawLaneY[i];
  }
  const laneGridOk = laneCount > 0 && Number.isFinite(laneMinX + laneMaxX + laneMinY + laneMaxY);
  let laneFine = 16;
  while (laneGridOk && (Math.floor((laneMaxX - laneMinX) / laneFine) + 1) * (Math.floor((laneMaxY - laneMinY) / laneFine) + 1) > 4_000_000) {
    laneFine *= 2;
  }
  const laneNx = laneGridOk ? Math.floor((laneMaxX - laneMinX) / laneFine) + 1 : 0;
  const laneNy = laneGridOk ? Math.floor((laneMaxY - laneMinY) / laneFine) + 1 : 0;
  const laneCellStart = new Int32Array(laneNx * laneNy + 1);
  const laneX = new Float64Array(laneCount);
  const laneY = new Float64Array(laneCount);
  const laneCos = new Float64Array(laneCount);
  const laneSin = new Float64Array(laneCount);
  const laneHl = new Float64Array(laneCount);
  const laneHb = new Float64Array(laneCount);
  const laneR = new Float64Array(laneCount);
  const laneGx = new Float64Array(laneCount);
  const laneGy = new Float64Array(laneCount);
  let maxLaneR = 0;
  if (laneGridOk) {
    const cellOf = new Int32Array(laneCount);
    for (let i = 0; i < laneCount; i += 1) {
      // A sample with a non-finite coordinate is within 36 m of no point, so it is left out of the cells.
      if (!Number.isFinite(rawLaneX[i] + rawLaneY[i])) {
        cellOf[i] = -1;
        continue;
      }
      const c = Math.floor((rawLaneY[i] - laneMinY) / laneFine) * laneNx + Math.floor((rawLaneX[i] - laneMinX) / laneFine);
      cellOf[i] = c;
      laneCellStart[c + 1] += 1;
    }
    for (let c = 0; c < laneNx * laneNy; c += 1) laneCellStart[c + 1] += laneCellStart[c];
    const cursor = laneCellStart.slice(0, laneNx * laneNy);
    for (let i = 0; i < laneCount; i += 1) {
      if (cellOf[i] < 0) continue;
      const k = cursor[cellOf[i]];
      cursor[cellOf[i]] = k + 1;
      laneX[k] = rawLaneX[i];
      laneY[k] = rawLaneY[i];
      laneCos[k] = rawLaneCos[i];
      laneSin[k] = rawLaneSin[i];
      laneHl[k] = rawLaneHl[i];
      laneHb[k] = rawLaneHb[i];
      laneR[k] = Math.hypot(rawLaneHl[i], rawLaneHb[i]);
      laneGx[k] = Math.floor(rawLaneX[i] / LANE_CELL);
      laneGy[k] = Math.floor(rawLaneY[i] / LANE_CELL);
      if (laneR[k] > maxLaneR) maxLaneR = laneR[k];
    }
  }
  /** True when a box centred on (x, y) overlaps a lane sample whose 40 m cell is the box centre's cell or one of
   *  its 8 neighbours and whose centre is within 36 m on both axes. The box is given by its heading cosine and
   *  sine, its half extents already grown by the clearance margin (`len * 0.5 + margin`, `beam * 0.5 + margin`)
   *  and their diagonal `Math.hypot(hlA, hbA)`: the terms `obbOverlap` derives from heading, size and margin. */
  const hitsLaneTrig = (x: number, y: number, ca: number, sa: number, hlA: number, hbA: number, rA: number): boolean => {
    if (!laneGridOk) return false;
    // An overlapping sample is within rA + its own half diagonal of the centre, and within 36 m on each axis.
    const reach = Math.min(36, rA + maxLaneR) + 1e-6;
    let cx0 = Math.floor((x - reach - laneMinX) / laneFine);
    let cx1 = Math.floor((x + reach - laneMinX) / laneFine);
    let cy0 = Math.floor((y - reach - laneMinY) / laneFine);
    let cy1 = Math.floor((y + reach - laneMinY) / laneFine);
    if (!(cx1 >= 0 && cy1 >= 0 && cx0 < laneNx && cy0 < laneNy)) return false;
    if (cx0 < 0) cx0 = 0;
    if (cy0 < 0) cy0 = 0;
    if (cx1 >= laneNx) cx1 = laneNx - 1;
    if (cy1 >= laneNy) cy1 = laneNy - 1;
    const gx = Math.floor(x / LANE_CELL);
    const gy = Math.floor(y / LANE_CELL);
    for (let cy = cy0; cy <= cy1; cy += 1) {
      const row = cy * laneNx;
      const kEnd = laneCellStart[row + cx1 + 1];
      for (let k = laneCellStart[row + cx0]; k < kEnd; k += 1) {
        const lx = laneX[k];
        const ly = laneY[k];
        if (Math.abs(x - lx) > 36 || Math.abs(y - ly) > 36) continue;
        if (Math.abs(laneGx[k] - gx) > 1 || Math.abs(laneGy[k] - gy) > 1) continue;
        // obbOverlap(x, y, h, len, beam, lane..., margin) with the lane's terms read from the arrays.
        const dx = lx - x;
        const dy = ly - y;
        const maxR = rA + laneR[k];
        if (dx * dx + dy * dy > maxR * maxR) continue;
        if (obbAxesOverlap(dx, dy, ca, sa, hlA, hbA, laneCos[k], laneSin[k], laneHl[k], laneHb[k])) return true;
      }
    }
    return false;
  };

  // Flat spatial grid over building bounding boxes: a point can only be inside a building whose box holds it,
  // and that building is listed in the point's cell.
  const bldgCount = bldgBoxes.length;
  let bMinX = Infinity;
  let bMinY = Infinity;
  let bMaxX = -Infinity;
  let bMaxY = -Infinity;
  for (let i = 0; i < bldgCount; i += 1) {
    const b = bldgBoxes[i];
    if (!(b.x0 <= b.x1 && b.y0 <= b.y1) || !Number.isFinite(b.x0 + b.x1 + b.y0 + b.y1)) continue;
    if (b.x0 < bMinX) bMinX = b.x0;
    if (b.x1 > bMaxX) bMaxX = b.x1;
    if (b.y0 < bMinY) bMinY = b.y0;
    if (b.y1 > bMaxY) bMaxY = b.y1;
  }
  const bldgGridOk = bMinX <= bMaxX && bMinY <= bMaxY;
  let bldgCell = 20;
  while (bldgGridOk && (Math.floor((bMaxX - bMinX) / bldgCell) + 1) * (Math.floor((bMaxY - bMinY) / bldgCell) + 1) > 4_000_000) {
    bldgCell *= 2;
  }
  const bldgNx = bldgGridOk ? Math.floor((bMaxX - bMinX) / bldgCell) + 1 : 0;
  const bldgNy = bldgGridOk ? Math.floor((bMaxY - bMinY) / bldgCell) + 1 : 0;
  const bldgCellStart = new Int32Array(bldgNx * bldgNy + 1);
  let bldgCellItems = new Int32Array(0);
  if (bldgGridOk) {
    for (let pass = 0; pass < 2; pass += 1) {
      // Pass 0 counts the entries per cell, pass 1 fills them (counting sort).
      const cursor = pass === 1 ? bldgCellStart.slice(0, bldgNx * bldgNy) : null;
      for (let i = 0; i < bldgCount; i += 1) {
        const b = bldgBoxes[i];
        if (!(b.x0 <= b.x1 && b.y0 <= b.y1) || !Number.isFinite(b.x0 + b.x1 + b.y0 + b.y1)) continue;
        const gx0 = Math.floor((b.x0 - bMinX) / bldgCell);
        const gx1 = Math.floor((b.x1 - bMinX) / bldgCell);
        const gy0 = Math.floor((b.y0 - bMinY) / bldgCell);
        const gy1 = Math.floor((b.y1 - bMinY) / bldgCell);
        for (let gy = gy0; gy <= gy1; gy += 1) {
          for (let gx = gx0; gx <= gx1; gx += 1) {
            const c = gy * bldgNx + gx;
            if (cursor) {
              bldgCellItems[cursor[c]] = i;
              cursor[c] += 1;
            } else {
              bldgCellStart[c + 1] += 1;
            }
          }
        }
      }
      if (pass === 0) {
        for (let c = 0; c < bldgNx * bldgNy; c += 1) bldgCellStart[c + 1] += bldgCellStart[c];
        bldgCellItems = new Int32Array(bldgCellStart[bldgNx * bldgNy]);
      }
    }
  }
  const inBldgGrid = (x: number, y: number): boolean => {
    if (!bldgGridOk) return false;
    const gx = Math.floor((x - bMinX) / bldgCell);
    const gy = Math.floor((y - bMinY) / bldgCell);
    if (!(gx >= 0 && gy >= 0 && gx < bldgNx && gy < bldgNy)) return false;
    const c = gy * bldgNx + gx;
    const kEnd = bldgCellStart[c + 1];
    for (let k = bldgCellStart[c]; k < kEnd; k += 1) {
      const b = bldgBoxes[bldgCellItems[k]];
      if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
      if (pointInFlatRing(x, y, b.ring)) return true;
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
    const isSolidExact = (x: number, y: number): boolean => {
      let onIsl = false;
      for (let i = 0; i < nearIslands.length; i += 1) {
        const isl = nearIslands[i];
        if (!inBoxed(x, y, isl.outer)) continue;
        if (inAnyBoxed(x, y, isl.holes)) continue;
        onIsl = true;
        break;
      }
      if (!onIsl) return false;
      for (let i = 0; i < nearCutouts.length; i += 1) {
        const c = nearCutouts[i];
        if (!inBoxed(x, y, c.outer)) continue;
        if (inAnyBoxed(x, y, c.holes)) continue;
        return false;
      }
      return true;
    };
    // Same answer as `isSolidExact`, read from the raster where that is safe. Within 149 m of the pier on both
    // axes every island and cutout that could hold the point (or its cell's centre) is among the near ones, so
    // the per-pier answer is the answer for the whole map and one raster serves all piers.
    const isSolidLocal = (x: number, y: number): boolean => {
      if (!rasterOk || !(Math.abs(x - pier.x) <= 149 && Math.abs(y - pier.y) <= 149)) return isSolidExact(x, y);
      const gx = Math.floor((x - rasterX0) * RASTER_INV);
      const gy = Math.floor((y - rasterY0) * RASTER_INV);
      if (!(gx >= 0 && gy >= 0 && gx < rasterNx && gy < rasterNy)) return isSolidExact(x, y);
      const t = (gy >> TILE_SHIFT) * tilesX + (gx >> TILE_SHIFT);
      let tile = solidTiles[t];
      if (!tile) {
        tile = buildSolidTile(gx >> TILE_SHIFT, gy >> TILE_SHIFT);
        solidTiles[t] = tile;
      }
      const col = gx & TILE_MASK;
      const row = gy & TILE_MASK;
      const ci = (row << TILE_SHIFT) | col;
      let cell = tile[ci];
      if (cell === 3) return solidInTile(x, y, t);
      if (cell === 0) {
        // A neighbouring cell that no ring passes through either lies in the same ring-free patch, so its
        // answer is this cell's answer; otherwise ask at the cell's centre.
        let known = col > 0 ? tile[ci - 1] : 0;
        if (known !== 1 && known !== 2) known = col < TILE_MASK ? tile[ci + 1] : 0;
        if (known !== 1 && known !== 2) known = row > 0 ? tile[ci - TILE_CELLS] : 0;
        if (known !== 1 && known !== 2) known = row < TILE_MASK ? tile[ci + TILE_CELLS] : 0;
        if (known === 1 || known === 2) cell = known;
        else cell = solidInTile(rasterX0 + (gx + 0.5) / RASTER_INV, rasterY0 + (gy + 0.5) / RASTER_INV, t) ? 2 : 1;
        tile[ci] = cell;
      }
      return cell === 2;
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
        // Closest point of the segment to the pier (the arithmetic of `closestOnSegment`, without its objects).
        const len2 = dx * dx + dy * dy;
        const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((pier.x - ax) * dx + (pier.y - ay) * dy) / len2));
        const hitX = ax + dx * t;
        const hitY = ay + dy * t;
        const hitDist = hypot2(hitX - pier.x, hitY - pier.y);
        if (hitDist >= shoreDist) continue;
        const lnx = -dy / segL;
        const lny = dx / segL;
        const ls = isSolidLocal(hitX + lnx * 0.35, hitY + lny * 0.35);
        const rs = isSolidLocal(hitX - lnx * 0.35, hitY - lny * 0.35);
        if (ls !== rs) {
          shoreDist = hitDist;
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
    const poseOk = (x: number, y: number, h: number, cH: number, sH: number, pLen: number): boolean => {
      for (let li = 0; li < 5; li += 1) {
        const dl = li === 0 ? -pLen * 0.5 : li === 1 ? -pLen * 0.25 : li === 2 ? 0 : li === 3 ? pLen * 0.25 : pLen * 0.5;
        for (let wi = 0; wi < DECK_PROBE_ACROSS.length; wi += 1) {
          const dw = DECK_PROBE_ACROSS[wi];
          if (inBldgGrid(x + cH * dl - sH * dw, y + sH * dl + cH * dw)) return false;
        }
      }
      // hitsLaneGrid(x, y, h, pLen, PONTOON_WIDTH_M, 0.85) with the cosine and sine already at hand.
      const hlA = pLen * 0.5 + 0.85;
      const hbA = PONTOON_WIDTH_M * 0.5 + 0.85;
      if (hitsLaneTrig(x, y, cH, sH, hlA, hbA, Math.hypot(hlA, hbA))) return false;
      for (let i = 0; i < poses.length; i += 1) {
        const o = poses[i];
        if (Math.abs(x - o.x) > 32 || Math.abs(y - o.y) > 32) continue;
        if (obbOverlap(x, y, h, pLen, PONTOON_WIDTH_M, o.x, o.y, o.heading, o.lengthM, o.widthM, 0.5)) {
          return false;
        }
      }
      return true;
    };

    // Helper: verify a full 23.8 m x 4.2 m ACTV vaporetto hull lies in open water, clear of lanes & buildings
    // (heading given as cosine and sine). A hull fits a berth place when it also stays 0.45 m off the deck; that
    // part depends on the deck length and is asked by the caller. The lane test rejects most hulls and is the
    // cheapest, so it is asked before the 15 land and building probes; the questions are independent.
    const hullWaterClear = (vx: number, vy: number, cV: number, sV: number): boolean => {
      if (hitsLaneTrig(vx, vy, cV, sV, BERTH_HULL_HL, BERTH_HULL_HB, BERTH_HULL_R)) return false;
      for (let li = 0; li < HULL_PROBE_ALONG.length; li += 1) {
        const fl = HULL_PROBE_ALONG[li];
        for (let wi = 0; wi < HULL_PROBE_ACROSS.length; wi += 1) {
          const fb = HULL_PROBE_ACROSS[wi];
          const qx = vx + cV * fl - sV * fb;
          const qy = vy + sV * fl + cV * fb;
          if (isSolidLocal(qx, qy) || inBldgGrid(qx, qy)) return false;
        }
      }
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
    let hullClearMemo = new Uint8Array(0);
    const bestState: { strict: Cand | null; relaxed: Cand | null } = { strict: null, relaxed: null };

    const evalShorePose = (
      x: number,
      y: number,
      h: number,
      wx: number,
      wy: number,
      pLen: number,
      maxBuried: number,
      memoBase: number,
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
      for (let fi = 0; fi < DECK_EDGE_FRACTIONS.length; fi += 1) {
        const dl = halfL * DECK_EDGE_FRACTIONS[fi];
        if (isSolidLocal(x + cH * dl - wx * (PONTOON_WIDTH_M * 0.5 - 0.04), y + sH * dl - wy * (PONTOON_WIDTH_M * 0.5 - 0.04))) {
          landEdgeHits += 1;
        }
        if (!isSolidLocal(x + cH * dl + wx * (PONTOON_WIDTH_M * 0.5), y + sH * dl + wy * (PONTOON_WIDTH_M * 0.5))) {
          waterEdgeHits += 1;
        }
      }
      if (landEdgeHits < 2 || waterEdgeHits < 4) return;
      if (!poseOk(x, y, h, cH, sH, pLen)) return;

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
      const dlOrder = pier.berths >= 3 ? BERTH_ALONG_3 : pier.berths === 2 ? BERTH_ALONG_2 : BERTH_ALONG_1;
      const fitted: { vx: number; vy: number; vh: number }[] = [];
      for (let ti = 0; ti < BERTH_PROBE_TURN.length; ti += 1) {
        TURN_COS[ti] = Math.cos(h + BERTH_PROBE_TURN[ti]);
        TURN_SIN[ti] = Math.sin(h + BERTH_PROBE_TURN[ti]);
      }
      const deckHl = pLen * 0.5;
      const deckHb = PONTOON_WIDTH_M * 0.5;
      const deckReach = BERTH_HULL_R + Math.hypot(deckHl, deckHb);
      for (let di = 0; di < dlOrder.length; di += 1) {
        const dl = dlOrder[di];
        if (fitted.length >= pier.berths) break;
        for (let wi = 0; wi < BERTH_PROBE_ACROSS.length; wi += 1) {
          const dw = BERTH_PROBE_ACROSS[wi];
          const vx = x + cH * dl + wx * dw;
          const vy = y + sH * dl + wy * dw;
          if (obbEdgeDistanceTrig(vx, vy, cH, sH, 23.8, 4.2, x, y, cH, sH, pLen, PONTOON_WIDTH_M) > 7.5) continue;
          let placed = false;
          for (let ti = 0; ti < BERTH_PROBE_TURN.length; ti += 1) {
            const vh = h + BERTH_PROBE_TURN[ti];
            const cV = TURN_COS[ti];
            const sV = TURN_SIN[ti];
            // The hull must stay 0.45 m off this deck: obbOverlap(hull, deck, 0.45) with the terms at hand.
            const toDeckX = x - vx;
            const toDeckY = y - vy;
            if (
              !(toDeckX * toDeckX + toDeckY * toDeckY > deckReach * deckReach) &&
              obbAxesOverlap(toDeckX, toDeckY, cV, sV, BERTH_HULL_HL, BERTH_HULL_HB, cH, sH, deckHl, deckHb)
            ) {
              continue;
            }
            // Open water for the hull does not depend on the deck length: asked once per berth place.
            const memoAt = memoBase + (di * BERTH_PROBE_ACROSS.length + wi) * BERTH_PROBE_TURN.length + ti;
            let clear = hullClearMemo[memoAt];
            if (clear === 0) {
              clear = hullWaterClear(vx, vy, cV, sV) ? 1 : 2;
              hullClearMemo[memoAt] = clear;
            }
            if (clear === 2) continue;
            let clash = false;
            for (let fi = 0; fi < fitted.length; fi += 1) {
              const f = fitted[fi];
              if (obbOverlap(vx, vy, vh, 23.8, 4.2, f.vx, f.vy, f.vh, 23.8, 4.2, 0.7)) {
                clash = true;
                break;
              }
            }
            if (clash) continue;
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
    // One answer slot per (shore sample, deck turn, deck offset, berth place); 0 = not asked yet.
    const posesPerSample = DECK_TURNS.length * DECK_OFFSETS.length;
    hullClearMemo = new Uint8Array(shorePts.length * posesPerSample * BERTH_PLACES);
    for (const pLen of lengthOptions) {
      for (let si = 0; si < shorePts.length; si += 1) {
        const sp = shorePts[si];
        if (bestState.strict && sp.dPier - 235 >= bestState.strict.score) break;
        for (let hi = 0; hi < DECK_TURNS.length; hi += 1) {
          const h = sp.segH + DECK_TURNS[hi];
          const cD = DECK_TURN_COS[hi];
          const sD = DECK_TURN_SIN[hi];
          const rwx = sp.wx * cD - sp.wy * sD;
          const rwy = sp.wx * sD + sp.wy * cD;
          for (let oi = 0; oi < DECK_OFFSETS.length; oi += 1) {
            const off = DECK_OFFSETS[oi];
            evalShorePose(
              sp.sx + rwx * off,
              sp.sy + rwy * off,
              h,
              rwx,
              rwy,
              pLen,
              Math.max(5.5, pLen * PONTOON_WIDTH_M * 0.12),
              ((si * DECK_TURNS.length + hi) * DECK_OFFSETS.length + oi) * BERTH_PLACES,
            );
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
