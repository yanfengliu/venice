// Local planar coordinates for historic Venice: metres east (x) and north (y) of Rialto/Grand Canal.
// Tangent equirectangular projection on the sphere: accurate within 0.2% across the ~5 km lagoon box.

export const ORIGIN_LAT = 45.4375;
export const ORIGIN_LON = 12.3325;

const EARTH_RADIUS_M = 6_371_008.8;
const DEG = Math.PI / 180;
const M_PER_DEG_LAT = EARTH_RADIUS_M * DEG;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos(ORIGIN_LAT * DEG);

export type Vec2 = [number, number];

export function project(lat: number, lon: number): Vec2 {
  return [(lon - ORIGIN_LON) * M_PER_DEG_LON, (lat - ORIGIN_LAT) * M_PER_DEG_LAT];
}

export function unproject(x: number, y: number): { lat: number; lon: number } {
  return { lat: ORIGIN_LAT + y / M_PER_DEG_LAT, lon: ORIGIN_LON + x / M_PER_DEG_LON };
}

export const round1 = (v: number): number => Math.round(v * 10) / 10;

export function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Two-argument `Math.hypot` with the same bits, about three times cheaper in hot loops.
 *  V8 computes hypot as sqrt((a/max)² + (b/max)²) * max; this repeats that arithmetic step for step, and hands
 *  anything non-finite back to the builtin. `test/startup-equivalence.test.ts` checks the two agree bit for bit,
 *  so an engine whose `Math.hypot` differs fails the gate instead of drifting the simulation. */
export function hypot2(a: number, b: number): number {
  if (a < 0) a = -a;
  if (b < 0) b = -b;
  if (!(a + b < Infinity)) return Math.hypot(a, b);
  const max = a > b ? a : b;
  if (max === 0) return 0;
  const na = a / max;
  const nb = b / max;
  return Math.sqrt(na * na + nb * nb) * max;
}

export function polylineLength(points: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += dist(points[i - 1], points[i]);
  return total;
}

/** Signed area of a ring, positive when counter-clockwise (x east, y north). */
export function ringArea(ring: readonly Vec2[]): number {
  let twice = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    twice += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return twice / 2;
}

export function flatRingArea(ring: readonly number[]): number {
  let twice = 0;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    twice += ring[j] * ring[i + 1] - ring[i] * ring[j + 1];
  }
  return twice / 2;
}

export function ringCentroid(ring: readonly Vec2[]): Vec2 {
  let cx = 0;
  let cy = 0;
  let twice = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const cross = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    cx += (ring[j][0] + ring[i][0]) * cross;
    cy += (ring[j][1] + ring[i][1]) * cross;
    twice += cross;
  }
  if (Math.abs(twice) < 1e-9) {
    let sx = 0;
    let sy = 0;
    for (const p of ring) {
      sx += p[0];
      sy += p[1];
    }
    return [sx / Math.max(1, ring.length), sy / Math.max(1, ring.length)];
  }
  return [cx / (3 * twice), cy / (3 * twice)];
}

export function pointInRing(x: number, y: number, ring: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInFlatRing(x: number, y: number, ring: readonly number[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const yi = ring[i + 1];
    const yj = ring[j + 1];
    if (yi > y !== yj > y && x < ring[i] + ((y - yi) / (yj - yi)) * (ring[j] - ring[i])) inside = !inside;
  }
  return inside;
}

export function closestOnSegment(p: Vec2, a: Vec2, b: Vec2): { point: Vec2; t: number; distance: number } {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  const point: Vec2 = [a[0] + dx * t, a[1] + dy * t];
  return { point, t, distance: dist(p, point) };
}

/** `closestOnSegment([px, py], [ax, ay], [bx, by]).distance` without allocating: the same arithmetic, same bits. */
export function pointSegmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return hypot2(ax + dx * t - px, ay + dy * t - py);
}

export function distanceToPolyline(p: Vec2, points: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 1; i < points.length; i += 1) {
    best = Math.min(best, closestOnSegment(p, points[i - 1], points[i]).distance);
  }
  return points.length === 1 ? dist(p, points[0]) : best;
}

/** Douglas-Peucker simplification keeping both endpoints. */
export function simplify(points: readonly Vec2[], tolerance: number): Vec2[] {
  if (points.length <= 2) return points.map((p) => [p[0], p[1]] as Vec2);
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let worst = 0;
    let index = -1;
    for (let i = first + 1; i < last; i += 1) {
      const d = closestOnSegment(points[i], points[first], points[last]).distance;
      if (d > worst) {
        worst = d;
        index = i;
      }
    }
    if (index !== -1 && worst > tolerance) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  const out: Vec2[] = [];
  for (let i = 0; i < points.length; i += 1) if (keep[i]) out.push([points[i][0], points[i][1]]);
  return out;
}

export function simplifyRing(ring: readonly Vec2[], tolerance: number): Vec2[] {
  if (ring.length <= 4) return ring.map((p) => [p[0], p[1]] as Vec2);
  let far = 0;
  let best = -1;
  for (let i = 1; i < ring.length; i += 1) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (d > best) {
      best = d;
      far = i;
    }
  }
  const first = simplify(ring.slice(0, far + 1), tolerance);
  const second = simplify([...ring.slice(far), ring[0]], tolerance);
  return [...first.slice(0, -1), ...second.slice(0, -1)];
}

export function heading(a: Vec2, b: Vec2): number {
  return Math.atan2(b[1] - a[1], b[0] - a[0]);
}

export { angleDiff } from '../sim/behaviour/geometry.ts';

export function alongFlatPolyline(pts: readonly number[], s: number): { x: number; y: number; heading: number } {
  if (pts.length < 4) return { x: pts[0] ?? 0, y: pts[1] ?? 0, heading: 0 };
  let remaining = Math.max(0, s);
  for (let i = 2; i < pts.length; i += 2) {
    const ax = pts[i - 2];
    const ay = pts[i - 1];
    const bx = pts[i];
    const by = pts[i + 1];
    const len = Math.hypot(bx - ax, by - ay);
    if (remaining <= len || i === pts.length - 2) {
      const t = len === 0 ? 0 : Math.min(1, remaining / len);
      return { x: ax + (bx - ax) * t, y: ay + (by - ay) * t, heading: Math.atan2(by - ay, bx - ax) };
    }
    remaining -= len;
  }
  return { x: pts[0], y: pts[1], heading: 0 };
}

/** Segment lengths and headings of a flat polyline, computed once so repeated sampling skips the hypot/atan2 calls. */
export interface FlatPolylineIndex {
  readonly pts: readonly number[];
  /** `segLen[k]` and `segHeading[k]` belong to the segment ending at point k + 1. */
  readonly segLen: Float64Array;
  readonly segHeading: Float64Array;
}

export function indexFlatPolyline(pts: readonly number[]): FlatPolylineIndex {
  const count = Math.max(0, (pts.length >> 1) - 1);
  const segLen = new Float64Array(count);
  const segHeading = new Float64Array(count);
  for (let k = 0; k < count; k += 1) {
    const i = (k + 1) * 2;
    const ax = pts[i - 2];
    const ay = pts[i - 1];
    const bx = pts[i];
    const by = pts[i + 1];
    segLen[k] = Math.hypot(bx - ax, by - ay);
    segHeading[k] = Math.atan2(by - ay, bx - ax);
  }
  return { pts, segLen, segHeading };
}

/** Result slot of `alongIndexedPolyline` (overwritten by every call). */
export const POLYLINE_SAMPLE = { x: 0, y: 0, heading: 0 };

/** `alongFlatPolyline(index.pts, s)` with the same bits, written into `POLYLINE_SAMPLE` instead of a new object. */
export function alongIndexedPolyline(index: FlatPolylineIndex, s: number): void {
  const pts = index.pts;
  const out = POLYLINE_SAMPLE;
  if (pts.length < 4) {
    out.x = pts[0] ?? 0;
    out.y = pts[1] ?? 0;
    out.heading = 0;
    return;
  }
  const segLen = index.segLen;
  let remaining = Math.max(0, s);
  for (let i = 2; i < pts.length; i += 2) {
    const len = segLen[(i >> 1) - 1];
    if (remaining <= len || i === pts.length - 2) {
      const ax = pts[i - 2];
      const ay = pts[i - 1];
      const t = len === 0 ? 0 : Math.min(1, remaining / len);
      out.x = ax + (pts[i] - ax) * t;
      out.y = ay + (pts[i + 1] - ay) * t;
      out.heading = index.segHeading[(i >> 1) - 1];
      return;
    }
    remaining -= len;
  }
  out.x = pts[0];
  out.y = pts[1];
  out.heading = 0;
}

/** Shared Venetian segmental bridge arch height offset above abutment deck at span fraction t in [0, 1].
 *  Used identically by 3D bridge rendering, canal vertical clearance audit and pedestrian walking elevation. */
export function bridgeArchOffset(t: number, arch: number): number {
  const s = Math.max(0, 4 * t * (1 - t));
  return Math.pow(s, 0.72) * arch;
}
