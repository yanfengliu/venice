// Pitched Venetian roofs, built on the straight skeleton of each footprint.
//
// Every wall of a building carries one slope of terracotta coppi rising inward at one pitch; slopes meet in
// hips, valleys and ridges, and courtyards stay open. The straight skeleton (src/shared/straight-skeleton.ts)
// supplies one planar face per wall, and its faces tile the footprint exactly. A roof built from them therefore
// starts at every wall top with no gap (F36) and never crosses a wall or covers a courtyard (F21).

import * as THREE from 'three';
import { pointInFlatRing } from '../../shared/geo.ts';
import { straightSkeleton, type RoofSkeleton } from '../../shared/straight-skeleton.ts';
import { tint, type MeshBuilder, type RGB } from '../builder.ts';

/** Coppi are laid at roughly 30 to 40 % (17 to 22 degrees): steeper and the loose tiles slide. */
export const ROOF_PITCH_MIN = 0.3;
export const ROOF_PITCH_MAX = 0.4;
/** No ridge stands higher than this above its eave (metres): a deeper block gets a lower pitch, as wide halls do. */
export const ROOF_MAX_RISE_M = 4.8;

export interface PitchedRoof {
  skeleton: RoofSkeleton;
  /** Rise in metres per metre of run, the same on every slope of the roof. */
  pitch: number;
  /** Height of the highest ridge above the eave (metres). */
  rise: number;
  /** For each skeleton face, its triangles as vertex index triples into that face's outline. */
  triangles: number[][];
}

/** Twice the signed area of triangle (a, b, c) of a flat ring; positive when it turns counter-clockwise. */
function turn(o: readonly number[], a: number, b: number, c: number): number {
  const ax = o[a * 2];
  const ay = o[a * 2 + 1];
  return (o[b * 2] - ax) * (o[c * 2 + 1] - ay) - (o[b * 2 + 1] - ay) * (o[c * 2] - ax);
}

/** Rounding noise of `turn` for outlines a few kilometres from the origin is about 1e-12 m2; a real corner is far above this. */
const FLAT = 1e-9;

/** True when cutting corner `ib` off the remaining ring leaves no other remaining vertex inside or on the cut triangle. */
function isEar(o: readonly number[], ring: readonly number[], count: number, ia: number, ib: number, ic: number): boolean {
  if (turn(o, ia, ib, ic) <= FLAT) return false;
  const ax = o[ia * 2];
  const ay = o[ia * 2 + 1];
  const bx = o[ib * 2];
  const by = o[ib * 2 + 1];
  const cx = o[ic * 2];
  const cy = o[ic * 2 + 1];
  for (let k = 0; k < count; k += 1) {
    const ip = ring[k];
    if (ip === ia || ip === ib || ip === ic) continue;
    const px = o[ip * 2];
    const py = o[ip * 2 + 1];
    // A second visit to the very point of a corner (an outline that touches itself there) does not block the cut
    if ((px === ax && py === ay) || (px === bx && py === by) || (px === cx && py === cy)) continue;
    if (
      (bx - ax) * (py - ay) - (by - ay) * (px - ax) >= -FLAT &&
      (cx - bx) * (py - by) - (cy - by) * (px - bx) >= -FLAT &&
      (ax - cx) * (py - cy) - (ay - cy) * (px - cx) >= -FLAT
    ) {
      return false;
    }
  }
  return true;
}

const scratchRing: number[] = [];

/**
 * Cuts a simple counter-clockwise polygon (flat ring) into triangles by clipping ears, appending vertex index
 * triples to `out`. A vertex on a straight run is never cut off as an empty ear and never left on the edge of
 * someone else's triangle: it stays a corner of a real triangle, so a neighbouring face that has a corner there
 * meets this one edge to edge, without a T-junction for the background to show through.
 * Returns false, leaving `out` as it was, when it cannot finish; only a broken outline does that.
 */
export function triangulateFace(o: readonly number[], out: number[]): boolean {
  const n = o.length >> 1;
  if (n < 3) return false;
  const start = out.length;
  if (n === 3) {
    if (turn(o, 0, 1, 2) <= FLAT) return false;
    out.push(0, 1, 2);
    return true;
  }
  const ring = scratchRing;
  ring.length = n;
  for (let i = 0; i < n; i += 1) ring[i] = i;
  let count = n;
  let i = 0;
  let misses = 0;
  while (count > 3) {
    const slot = i % count;
    const ia = ring[(slot + count - 1) % count];
    const ib = ring[slot];
    const ic = ring[(slot + 1) % count];
    if (isEar(o, ring, count, ia, ib, ic)) {
      out.push(ia, ib, ic);
      ring.splice(slot, 1);
      count -= 1;
      misses = 0;
      // The neighbour before the cut is the likeliest next ear, which keeps fans compact
      i = slot === 0 ? count - 1 : slot - 1;
      continue;
    }
    i = slot + 1;
    misses += 1;
    if (misses > count) {
      out.length = start;
      return false;
    }
  }
  if (turn(o, ring[0], ring[1], ring[2]) <= FLAT) {
    out.length = start;
    return false;
  }
  out.push(ring[0], ring[1], ring[2]);
  return true;
}

/** Earcut on the same outline, for the rare face ear clipping cannot finish. */
function triangulateWithEarcut(o: readonly number[], out: number[]): boolean {
  const contour: THREE.Vector2[] = [];
  for (let i = 0; i < o.length; i += 2) contour.push(new THREE.Vector2(o[i], o[i + 1]));
  const faces = THREE.ShapeUtils.triangulateShape(contour, []);
  let area2 = 0;
  const start = out.length;
  for (const [a, b, c] of faces) {
    const t = turn(o, a, b, c);
    if (t <= FLAT) continue;
    area2 += t;
    out.push(a, b, c);
  }
  let ringArea2 = 0;
  for (let i = 0, j = o.length - 2; i < o.length; j = i, i += 2) ringArea2 += o[j] * o[i + 1] - o[i] * o[j + 1];
  if (Math.abs(area2 - ringArea2) > 1e-6 * Math.max(1, ringArea2)) {
    out.length = start;
    return false;
  }
  return true;
}

/** A hall at least this wide across its narrow side (metres) is roofed in parallel bays, not under one ridge. */
export const SHED_BAY_MIN_SPAN_M = 40;
/** The width one bay is cut to, as near as the hall divides evenly (metres): the Arsenale's tese are about this wide. */
export const SHED_BAY_WIDTH_M = 22;
/** A hall is cut into bays only when it fills this share of the narrowest box around it: bays suit a plain block. */
export const SHED_BAY_MIN_FILL = 0.85;
/** A hall this many times longer than wide is one long building (a ropewalk), and its ridges run along it. */
export const SHED_LONG_HALL_ASPECT = 6;

/** Cuts a ring along the line `x * cx + y * cy = t` into the part below it and the part on or above it. */
function splitRing(ring: readonly number[], cx: number, cy: number, t: number): [number[], number[]] {
  const low: number[] = [];
  const high: number[] = [];
  const push = (out: number[], x: number, y: number): void => {
    const m = out.length;
    if (m >= 2 && out[m - 2] === x && out[m - 1] === y) return;
    out.push(x, y);
  };
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    const ax = ring[i];
    const ay = ring[i + 1];
    const bx = ring[j];
    const by = ring[j + 1];
    const ca = ax * cx + ay * cy - t;
    const cb = bx * cx + by * cy - t;
    push(ca >= 0 ? high : low, ax, ay);
    if (ca >= 0 !== cb >= 0) {
      // Both parts take the very same crossing point, so the bays meet along the cut without a gap
      const s = ca / (ca - cb);
      const px = ax + (bx - ax) * s;
      const py = ay + (by - ay) * s;
      push(low, px, py);
      push(high, px, py);
    }
  }
  for (const out of [low, high]) {
    const m = out.length;
    if (m >= 4 && out[0] === out[m - 2] && out[1] === out[m - 1]) out.length = m - 2;
  }
  return [low, high];
}

/**
 * The bays of a wide shed. The Arsenale's tese, like most large halls, are rows of long sheds side by side,
 * each under its own ridge with a valley between neighbours; mapped as one block and roofed under a single
 * ridge they would be one vast low pyramid. A plain, wide block is therefore cut into parallel bays about
 * SHED_BAY_WIDTH_M wide: across its length when it is a row of sheds, along it when it is one long hall.
 *
 * Returns the bays' outlines, which tile the footprint exactly, or null when the footprint is not such a
 * block (too narrow, not plain enough, or not cut cleanly by every line); the caller then roofs it whole.
 * `extraBays` asks for that many more (or fewer) bays than the block divides into most evenly.
 */
export function shedBays(outer: readonly number[], extraBays = 0): number[][] | null {
  const n = outer.length;
  if (n < 6) return null;
  // The narrowest box around the footprint, tried along each of its walls
  let box: { ux: number; uy: number; a0: number; a1: number; b0: number; b1: number; area: number } | null = null;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    const dx = outer[j] - outer[i];
    const dy = outer[j + 1] - outer[i + 1];
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const ux = dx / len;
    const uy = dy / len;
    let a0 = Infinity;
    let a1 = -Infinity;
    let b0 = Infinity;
    let b1 = -Infinity;
    for (let k = 0; k < n; k += 2) {
      const a = outer[k] * ux + outer[k + 1] * uy;
      const b = outer[k + 1] * ux - outer[k] * uy;
      if (a < a0) a0 = a;
      if (a > a1) a1 = a;
      if (b < b0) b0 = b;
      if (b > b1) b1 = b;
    }
    const area = (a1 - a0) * (b1 - b0);
    if (!box || area < box.area) box = { ux, uy, a0, a1, b0, b1, area };
  }
  if (!box) return null;
  let area2 = 0;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) area2 += outer[j] * outer[i + 1] - outer[i] * outer[j + 1];
  const area = Math.abs(area2) / 2;
  const along = box.a1 - box.a0;
  const across = box.b1 - box.b0;
  const short = Math.min(along, across);
  const long = Math.max(along, across);
  if (short < SHED_BAY_MIN_SPAN_M || area < SHED_BAY_MIN_FILL * box.area) return null;

  // One long hall is cut across its narrow side, so its ridges run its whole length; a row of sheds is cut
  // along its length, so each shed spans the block's narrow side
  const cutAcross = long >= SHED_LONG_HALL_ASPECT * short;
  const cutAlongU = (along >= across) !== cutAcross;
  const cx = cutAlongU ? box.ux : -box.uy;
  const cy = cutAlongU ? box.uy : box.ux;
  const lo = cutAlongU ? box.a0 : box.b0;
  const span = cutAlongU ? along : across;
  const count = Math.round(span / SHED_BAY_WIDTH_M) + extraBays;
  if (count < 2) return null;

  const bays: number[][] = [];
  let rest: number[] = Array.from(outer);
  for (let k = 1; k < count; k += 1) {
    const t = lo + (span * k) / count;
    // A line that enters and leaves the block once cuts it into two plain pieces; any other line does not
    let crossings = 0;
    for (let i = 0, m = rest.length; i < m; i += 2) {
      const j = (i + 2) % m;
      if (rest[i] * cx + rest[i + 1] * cy - t >= 0 !== rest[j] * cx + rest[j + 1] * cy - t >= 0) crossings += 1;
    }
    if (crossings !== 2) return null;
    const [low, high] = splitRing(rest, cx, cy, t);
    if (low.length < 6 || high.length < 6) return null;
    bays.push(low);
    rest = high;
  }
  bays.push(rest);
  let covered2 = 0;
  for (const bay of bays) {
    let a2 = 0;
    for (let i = 0, j = bay.length - 2; i < bay.length; j = i, i += 2) a2 += bay[j] * bay[i + 1] - bay[i] * bay[j + 1];
    // Every bay keeps the footprint's own winding and has real area
    if (!(a2 * Math.sign(area2) > 1)) return null;
    covered2 += a2;
  }
  if (Math.abs(covered2 - area2) > 1e-9 * Math.abs(area2)) return null;
  return bays;
}

/**
 * The roofs of a wide shed's bays, all laid at one pitch, or null when the shed is to be roofed whole: it is not
 * a wide plain block (see shedBays), or no way of cutting it gives every bay a roof that also keeps a vertex at
 * the wall top of every corner of the shed. (The skeleton takes a corner within a centimetre of a straight run
 * as part of that run, and a cut that lands a few metres from a shallow bend in a long wall makes such a
 * corner of it; one bay more or fewer moves the cut away.)
 */
export function shedBayRoofs(outer: readonly number[], wantedPitch: number, maxRise: number = ROOF_MAX_RISE_M): PitchedRoof[] | null {
  const key = (x: number, y: number): string => `${Math.fround(x)},${Math.fround(y)}`;
  for (const extraBays of [0, 1, -1]) {
    const bays = shedBays(outer, extraBays);
    if (!bays) continue;
    const roofs: PitchedRoof[] = [];
    const atEave = new Set<string>();
    for (const bay of bays) {
      const roof = pitchedRoof(bay, undefined, wantedPitch, maxRise);
      if (!roof) break;
      roofs.push(roof);
      for (const face of roof.skeleton.faces) {
        for (let i = 0; i < face.dist.length; i += 1) {
          if (face.dist[i] === 0) atEave.add(key(face.outline[i * 2], face.outline[i * 2 + 1]));
        }
      }
    }
    if (roofs.length !== bays.length) continue;
    let cornersKept = true;
    for (let i = 0; i < outer.length && cornersKept; i += 2) cornersKept = atEave.has(key(outer[i], outer[i + 1]));
    if (!cornersKept) continue;
    // One building, one pitch: the bay that had to be laid shallowest sets it for the rest
    const shared = Math.min(...roofs.map((r) => r.pitch));
    return roofs.map((r) => ({ ...r, pitch: shared, rise: shared * r.skeleton.maxDist }));
  }
  return null;
}

/** The pitch a tiled roof is laid at, picked between ROOF_PITCH_MIN and ROOF_PITCH_MAX by `variation` (0..1). */
export function coppiPitch(variation: number): number {
  return ROOF_PITCH_MIN + (ROOF_PITCH_MAX - ROOF_PITCH_MIN) * Math.min(1, Math.max(0, variation));
}

/**
 * The hip roof of a footprint: its straight skeleton, a pitch and the triangles of every slope.
 * The roof takes `wantedPitch` unless its ridge would then stand higher than `maxRise`, in which case the
 * pitch is lowered until the ridge is at `maxRise`. Returns null when the footprint has no usable skeleton,
 * and the caller keeps a flat roof.
 */
export function pitchedRoof(
  outer: readonly number[],
  holes: readonly (readonly number[])[] | undefined,
  wantedPitch: number,
  maxRise: number = ROOF_MAX_RISE_M,
): PitchedRoof | null {
  const skeleton = straightSkeleton(outer, holes);
  if (!skeleton || !(skeleton.maxDist > 0)) return null;
  const triangles: number[][] = [];
  for (const face of skeleton.faces) {
    const tris: number[] = [];
    if (!triangulateFace(face.outline, tris) && !triangulateWithEarcut(face.outline, tris)) return null;
    triangles.push(tris);
  }
  const pitch = Math.min(wantedPitch, maxRise / skeleton.maxDist);
  return { skeleton, pitch, rise: pitch * skeleton.maxDist, triangles };
}

/**
 * Emits the roof into `builder` with its eaves at `eaveZ`. Tile courses run along each slope's own eave:
 * u follows the eave and v climbs the slope, both in metres times `uvScale`.
 */
export function emitPitchedRoof(
  builder: MeshBuilder,
  roof: PitchedRoof,
  eaveZ: number,
  color: RGB,
  uvScale: number,
  uvOffU: number,
  uvOffV: number,
): void {
  const { skeleton, pitch, triangles } = roof;
  const slopeLen = Math.sqrt(1 + pitch * pitch) * uvScale;
  const faces = skeleton.faces;
  for (let f = 0; f < faces.length; f += 1) {
    const o = faces[f].outline;
    const d = faces[f].dist;
    const tris = triangles[f];
    const ax = o[0];
    const ay = o[1];
    let ex = o[2] - ax;
    let ey = o[3] - ay;
    const eLen = Math.hypot(ex, ey) || 1;
    ex /= eLen;
    ey /= eLen;
    // Each slope is its own run of tiles, laid and weathered a little differently from its neighbours
    const faceCol = tint(color, 0.93 + 0.08 * Math.abs(ex) + 0.05 * (((f * 0x9e3779b1) >>> 24) / 255));
    for (let t = 0; t < tris.length; t += 3) {
      const i = tris[t];
      const j = tris[t + 1];
      const k = tris[t + 2];
      const ix = o[i * 2];
      const iy = o[i * 2 + 1];
      const jx = o[j * 2];
      const jy = o[j * 2 + 1];
      const kx = o[k * 2];
      const ky = o[k * 2 + 1];
      // Two skeleton nodes a few micrometres apart are one point once stored as Float32, and the needle
      // between them has no area left (or a reversed one). It covers nothing, so it is not emitted.
      const fx = Math.fround(ix);
      const fy = Math.fround(iy);
      if ((Math.fround(jx) - fx) * (Math.fround(ky) - fy) - (Math.fround(jy) - fy) * (Math.fround(kx) - fx) <= 0) continue;
      builder.tri(
        ix,
        iy,
        eaveZ + d[i] * pitch,
        jx,
        jy,
        eaveZ + d[j] * pitch,
        kx,
        ky,
        eaveZ + d[k] * pitch,
        faceCol,
        uvOffU + ((ix - ax) * ex + (iy - ay) * ey) * uvScale,
        uvOffV + d[i] * slopeLen,
        uvOffU + ((jx - ax) * ex + (jy - ay) * ey) * uvScale,
        uvOffV + d[j] * slopeLen,
        uvOffU + ((kx - ax) * ex + (ky - ay) * ey) * uvScale,
        uvOffV + d[k] * slopeLen,
      );
    }
  }
}

/** Height above the eave of one slope's plane at a point (metres). */
function riseOnFace(o: readonly number[], pitch: number, x: number, y: number): number {
  const ex = o[2] - o[0];
  const ey = o[3] - o[1];
  const eLen = Math.hypot(ex, ey) || 1;
  return Math.max(0, ((x - o[0]) * -ey + (y - o[1]) * ex) / eLen) * pitch;
}

/**
 * Height of the roof above its eave at a point of the footprint (metres). A point that falls exactly on a
 * hip or ridge may test as inside neither slope; it then takes the nearest slope, which is one of the two
 * that meet there and so gives the same height. The same rule answers for a point outside the footprint.
 */
export function roofRiseAt(roof: PitchedRoof, x: number, y: number): number {
  const faces = roof.skeleton.faces;
  for (let f = 0; f < faces.length; f += 1) {
    if (pointInFlatRing(x, y, faces[f].outline)) return riseOnFace(faces[f].outline, roof.pitch, x, y);
  }
  let nearest = -1;
  let best = Infinity;
  for (let f = 0; f < faces.length; f += 1) {
    const o = faces[f].outline;
    for (let i = 0, j = o.length - 2; i < o.length; j = i, i += 2) {
      const dx = o[i] - o[j];
      const dy = o[i + 1] - o[j + 1];
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - o[j]) * dx + (y - o[j + 1]) * dy) / l2)) : 0;
      const px = o[j] + dx * t - x;
      const py = o[j + 1] + dy * t - y;
      const d2 = px * px + py * py;
      if (d2 < best) {
        best = d2;
        nearest = f;
      }
    }
  }
  return nearest < 0 ? 0 : riseOnFace(faces[nearest].outline, roof.pitch, x, y);
}

/** The highest the roof stands above its eave anywhere within `radius` of a point (metres). Never an underestimate. */
export function roofRiseNear(roof: PitchedRoof, x: number, y: number, radius: number): number {
  // The rise is the pitch times a distance to the walls, which changes by at most one metre per metre moved
  return Math.min(roof.rise, roofRiseAt(roof, x, y) + radius * roof.pitch);
}
