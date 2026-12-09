// GPU-instanced Venetian Crowd & Handcart Porter Layer: renders up to 2,600 pedestrians across
// 15 realistic 3d-maker civilian, hospitality, worker, porter & gondolier silhouettes animated via
// 8 CC0 skeletal motion clips plus loaded handcarts (carrelli) across alleys and arched bridges.

import * as THREE from 'three';
import { bridgeArchOffset, pointInFlatRing, project } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import {
  buildPasserellaCorners,
  buildPasserellaRamps,
  PASSERELLA_DECK_H,
  PASSERELLA_HALF_W,
  rampZAtU,
  type PasserellaCorner,
  type PasserellaRamp,
} from '../../shared/passerelle.ts';
import { elevationAt, PIAZZA_SAN_MARCO_RING } from '../../shared/sestieri.ts';
import { isOnStreet, type Person } from '../../sim/people/people.ts';
import { CHARACTER_MODEL_IDS, flatModelMaterial, skinnedCrowdMaterial, type Models } from '../models/library.ts';
import {
  CLIP_IDLE,
  CLIP_JOG,
  CLIP_PHONE,
  CLIP_PUSHING,
  CLIP_TALKING,
  CLIP_WALK,
  CLIP_WALK_CARRYING,
  CLIP_WALK_FORMAL,
  type HumanoidMotionAtlas,
} from '../models/motions.ts';

interface IndexedRing {
  minY: number;
  maxY: number;
  slabH: number;
  ring: readonly number[];
  slabs: readonly Float64Array[] | null;
}

interface PolyBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  outer: IndexedRing;
  holes: readonly IndexedRing[];
}

interface CachedPose {
  px: number;
  py: number;
  pz: number;
  ph: number;
  s: number;
  moving: boolean;
  hasCart: boolean;
  rx: number;
  ry: number;
  rz: number;
  shZ: number;
  shNx: number;
  shNy: number;
  shNz: number;
  shScale: number;
  cx: number;
  cy: number;
  cz: number;
  ch: number;
  cPitch: number;
  hasPrev: boolean;
  prevPz: number;
  prevRx: number;
  prevRy: number;
  prevRz: number;
  prevShZ: number;
  prevShNx: number;
  prevShNy: number;
  prevShNz: number;
  prevShScale: number;
  prevH: number;
  prevHasCart: boolean;
  prevCx: number;
  prevCy: number;
  prevCz: number;
  prevCh: number;
  prevCPitch: number;
  onElevated: boolean;
  prevOnElevated: boolean;
  targetZ: number;
  prevTargetZ: number;
  interpMode: 'linear' | 'surface' | 'ramp' | 'curve' | 'hold';
  curveMidX: number;
  curveMidY: number;
  zK1: number;
  zK2: number;
  zK3: number;
  bridgeStep: -2 | -1 | 0 | 1 | 2;
  stepT: number;
  stepZ: number;
  bsUEdge: number;
  bsZLo: number;
  bsZHi: number;
  bsTimes: number[] | null;
  gaitScale: number;
  prevGaitScale: number;
  curGaitAmp: number;
  prevGaitAmp: number;
  gK1: number;
  gK2: number;
  gK3: number;
  prevPhase: number;
  endPhase: number;
  lastPhase: number;
  lastGaitAmp: number;
  lastX: number;
  lastY: number;
  lastZ: number;
  nearBridgeTick: boolean;
  seenTick: number;
  /** Person id, or -1 once the entry has been pruned (so a stale per-index reference is never reused). */
  id: number;
  /** Set whenever the pose or its previous pose changes; the frame loop then refreshes `canInterp` and `dH`. */
  dirty: boolean;
  /** Whether frames between sub-steps interpolate at all (everything in the test except `alpha < 1`). */
  canInterp: boolean;
  /** Shortest signed turn from `prevH` to the current heading, as `lerpAngle` derives it. */
  dH: number;
  /** Heading whose instance-matrix cosine and sine are cached below. */
  trigH: number;
  trigCos: number;
  trigSin: number;
  /** Role the preferred crowd bucket was chosen for. */
  role: string | null;
  prefBucket: number;
  /** True while this is the far pose of `solveCheap` (only ever set when `update` is given a view). */
  cheap: boolean;
  /** Simulation position at the last `capturePrev`, for the interpolated position the view tests use. */
  prevPx: number;
  prevPy: number;
}

// ---- Ground elevation -------------------------------------------------------------------------------------------
// `groundZ` returns exactly what `elevationAt` (src/shared/sestieri.ts) returns: the same operations in the same
// order on the same constants. It differs only in how it finds the distance to the Piazza San Marco ring, which is
// where `elevationAt` spends its time for anyone within 214 m of the square: a lazily classified 4 m cell says "all
// basin", "too far to matter" or names the few edges that can be nearest, and the sestiere test is done without
// strings. `groundFast` is cleared at load if a sample of points disagrees with `elevationAt`, and every call then
// goes straight to `elevationAt`, so a later change to that function cannot leave the crowd at stale heights.
const RIALTO_XY = project(45.4380, 12.3359);
const ACCADEMIA_XY = project(45.4317, 12.3289);
const SANTA_LUCIA_XY = project(45.4411, 12.3210);
const TRONCHETTO_X = project(45.440, 12.3128)[0];
const GIUDECCA_CUT_Y = project(45.4292, 12.330)[1];
const SAN_GIORGIO_XY = project(45.4292, 12.3435);
const PIAZZA_MIN_X = 363.1;
const PIAZZA_MAX_X = 574.2;
const PIAZZA_MIN_Y = -451.9;
const PIAZZA_MAX_Y = -268.4;
const PIAZZA_EDGES = ((): Float64Array => {
  const r = PIAZZA_SAN_MARCO_RING;
  const n = r.length / 2;
  const out = new Float64Array(n * 5);
  for (let idx = 0; idx < n; idx += 1) {
    const i = idx * 2;
    const j = i + 2 < r.length ? i + 2 : 0;
    const ax = r[i];
    const ay = r[i + 1];
    const dx = r[j] - ax;
    const dy = r[j + 1] - ay;
    const l2 = dx * dx + dy * dy;
    out[idx * 5] = ax;
    out[idx * 5 + 1] = ay;
    out[idx * 5 + 2] = dx;
    out[idx * 5 + 3] = dy;
    out[idx * 5 + 4] = l2 > 0 ? 1 / l2 : 0;
  }
  return out;
})();
/** 4 m cells over the box in which `elevationAt` consults the Piazza ring: x in (140, 790), y in (-680, -60). */
const PZ_CELL = 4;
const PZ_COLS = Math.ceil(650 / PZ_CELL);
const PZ_ROWS = Math.ceil(620 / PZ_CELL);
/** 0 = not classified yet, 1 = every point at least 214 m from the ring, 2 = every point within 24 m of it or
 *  inside it, 3 = decided per point from the possibly-nearest edges packed five bits each in `pzEdges`. */
const pzClass = new Uint8Array(PZ_COLS * PZ_ROWS);
const pzEdges = new Uint32Array(PZ_COLS * PZ_ROWS);
const pzEdgeCount = new Uint8Array(PZ_COLS * PZ_ROWS);
const pzScratch = new Float64Array(PIAZZA_EDGES.length / 5);
let groundFast = PIAZZA_EDGES.length / 5 <= 32;

function piazzaEdgeDistSq(x: number, y: number, i: number): number {
  const e = PIAZZA_EDGES;
  const ax = e[i];
  const ay = e[i + 1];
  const dx = e[i + 2];
  const dy = e[i + 3];
  const invL2 = e[i + 4];
  let t = invL2 > 0 ? ((x - ax) * dx + (y - ay) * dy) * invL2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const px = x - (ax + dx * t);
  const py = y - (ay + dy * t);
  return px * px + py * py;
}

function classifyPiazzaCell(ci: number): number {
  const gx = ci % PZ_COLS;
  const gy = (ci - gx) / PZ_COLS;
  const cx = 140 + (gx + 0.5) * PZ_CELL;
  const cy = -680 + (gy + 0.5) * PZ_CELL;
  // Any point of the cell is within `h` of its centre; the slack keeps rounding in these bounds from mattering.
  const h = PZ_CELL * Math.SQRT1_2 + 1e-6;
  const n = pzScratch.length;
  let minD = Infinity;
  for (let k = 0; k < n; k += 1) {
    const d = Math.sqrt(piazzaEdgeDistSq(cx, cy, k * 5));
    pzScratch[k] = d;
    if (d < minD) minD = d;
  }
  let cls: number;
  if (minD + h <= 24 - 1e-6) {
    cls = 2;
  } else if (minD - h >= 214 + 1e-6) {
    cls = 1;
  } else if (pointInFlatRing(cx, cy, PIAZZA_SAN_MARCO_RING)) {
    // More than 21 m from every edge with its centre inside: the whole cell is inside the ring.
    cls = 2;
  } else {
    // Centre outside the ring. A point of this cell that lies inside the ring is within h of the edge it crossed,
    // so the distance test alone gives it the basin height and the inside test is not needed. An edge can be the
    // nearest one for some point of the cell only if its distance from the centre is within 2h of the smallest.
    let packed = 0;
    let count = 0;
    for (let k = 0; k < n; k += 1) {
      if (pzScratch[k] - h <= minD + h) {
        if (count < 6) packed |= k << (count * 5);
        count += 1;
      }
    }
    if (count > 6) {
      // Too many to pack: keep them all (count 0 means "every edge").
      packed = 0;
      count = 0;
    }
    pzEdges[ci] = packed;
    pzEdgeCount[ci] = count;
    cls = 3;
  }
  pzClass[ci] = cls;
  return cls;
}

function groundZ(x: number, y: number): number {
  if (!groundFast) return elevationAt(x, y);
  let dPiazza = Infinity;
  if (x > 140 && x < 790 && y > -680 && y < -60) {
    const ci = Math.floor((y + 680) / PZ_CELL) * PZ_COLS + Math.floor((x - 140) / PZ_CELL);
    let cls = pzClass[ci];
    if (cls === 0) cls = classifyPiazzaCell(ci);
    if (cls === 2) return 0.82;
    if (cls === 3) {
      // distToPiazzaRing without its inside test (see classifyPiazzaCell): the bounding-box cut-off, then the nearest edge.
      let far = false;
      if (!(x >= PIAZZA_MIN_X && x <= PIAZZA_MAX_X && y >= PIAZZA_MIN_Y && y <= PIAZZA_MAX_Y)) {
        const bx = x < PIAZZA_MIN_X ? PIAZZA_MIN_X - x : x > PIAZZA_MAX_X ? x - PIAZZA_MAX_X : 0;
        const by = y < PIAZZA_MIN_Y ? PIAZZA_MIN_Y - y : y > PIAZZA_MAX_Y ? y - PIAZZA_MAX_Y : 0;
        if (bx * bx + by * by >= 214 * 214) far = true;
      }
      if (far) {
        dPiazza = 215;
      } else {
        let bestSq = Infinity;
        const count = pzEdgeCount[ci];
        if (count === 0) {
          for (let i = 0; i < PIAZZA_EDGES.length; i += 5) {
            const d2 = piazzaEdgeDistSq(x, y, i);
            if (d2 < bestSq) bestSq = d2;
          }
        } else {
          let packed = pzEdges[ci];
          for (let k = 0; k < count; k += 1) {
            const d2 = piazzaEdgeDistSq(x, y, (packed & 31) * 5);
            if (d2 < bestSq) bestSq = d2;
            packed >>>= 5;
          }
        }
        dPiazza = Math.sqrt(bestSq);
      }
      if (dPiazza <= 24) return 0.82;
    }
  }

  let elev = 1.22;
  const dxR = x - RIALTO_XY[0];
  const dyR = y - RIALTO_XY[1];
  const dR2 = dxR * dxR + dyR * dyR;
  if (dR2 < 180 * 180) {
    const t = 1 - Math.sqrt(dR2) / 180;
    elev -= 0.22 * t * t;
  }
  const dxA = x - ACCADEMIA_XY[0];
  const dyA = y - ACCADEMIA_XY[1];
  const dA2 = dxA * dxA + dyA * dyA;
  if (dA2 < 150 * 150) {
    const t = 1 - Math.sqrt(dA2) / 150;
    elev -= 0.14 * t * t;
  }
  const dxS = x - SANTA_LUCIA_XY[0];
  const dyS = y - SANTA_LUCIA_XY[1];
  const dS2 = dxS * dxS + dyS * dyS;
  if (dS2 < 420 * 420) {
    const t = 1 - Math.sqrt(dS2) / 420;
    elev += 0.18 * t;
  }
  // sestiereAt, reduced to the raise it stands for: Tronchetto, Giudecca and Castello +0.12 m, San Giorgio +0.16 m.
  // (A point 361 m or more from San Giorgio on one axis cannot be within 360 m of it, so the hypot is skipped there.)
  if (x < TRONCHETTO_X && y > GIUDECCA_CUT_Y) {
    elev += 0.12;
  } else {
    const dxG = x - SAN_GIORGIO_XY[0];
    const dyG = y - SAN_GIORGIO_XY[1];
    if (dxG > -361 && dxG < 361 && dyG > -361 && dyG < 361 && Math.hypot(dxG, dyG) < 360) {
      elev += 0.16;
    } else if (y < GIUDECCA_CUT_Y - 0.14 * (x + 200) || x > 690 || (x > 520 && y < -420)) {
      elev += 0.12;
    }
  }
  if (dPiazza < 214) {
    const u = (dPiazza - 24) / 190;
    const blend = u * u * (3 - 2 * u);
    elev = 0.82 + (elev - 0.82) * blend;
  }
  return Math.round(Math.max(0.80, Math.min(1.55, elev)) * 100) / 100;
}

// Load-time agreement check against `elevationAt` (about a millisecond): a spread over the whole lagoon frame and a
// dense set around the Piazza box, from a fixed linear congruential sequence.
{
  let seed = 0x9e3779b9;
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let k = 0; k < 1600 && groundFast; k += 1) {
    const wide = k % 2 === 0;
    const x = wide ? -4200 + next() * 8400 : 100 + next() * 730;
    const y = wide ? -3200 + next() * 6400 : -720 + next() * 700;
    if (groundZ(x, y) !== elevationAt(x, y)) groundFast = false;
  }
}

/** Test hooks: the crowd's ground elevation and whether it is the indexed evaluation (false = it fell back). */
export function crowdGroundElevation(x: number, y: number): number {
  return groundZ(x, y);
}
export function crowdGroundElevationIsIndexed(): boolean {
  return groundFast;
}

const SHADOW_MULTS = [1.0, 0.72, 0.50, 0.34, 0.22, 0.12] as const;
const PASS_GAIT_SINS = [-1, 1, -0.5, 0.5, -0.75, 0.75, -0.25, 0.25, -0.875, 0.875, -0.625, 0.625, -0.375, 0.375, -0.125, 0.125, 0] as const;
const BR_GAIT_SINS = [-1, 1, -0.5, 0.5, -0.75, 0.75, -0.25, 0.25] as const;
const COMPLEX_GAIT_SINS = [-1, 1, -0.5, 0.5] as const;
const FLAT_GAIT_SINS = [-1, 1] as const;
/** The stride amplitudes the stride search tries, and for each of them and each phase of a table the cosine and sine
 *  of the leg swing `gSin * 0.44 * ampFrac`: the very expression the search evaluated on every call. */
const STRIDE_AMPS = [1.0, 0.72, 0.48, 0.30, 0.18, 0.10] as const;
function swingTable(sins: readonly number[]): Float64Array {
  const out = new Float64Array(STRIDE_AMPS.length * sins.length * 2);
  for (let ai = 0; ai < STRIDE_AMPS.length; ai += 1) {
    for (let si = 0; si < sins.length; si += 1) {
      const gSwing = sins[si] * 0.44 * STRIDE_AMPS[ai];
      out[(ai * sins.length + si) * 2] = Math.cos(gSwing);
      out[(ai * sins.length + si) * 2 + 1] = Math.sin(gSwing);
    }
  }
  return out;
}
const PASS_SWING = swingTable(PASS_GAIT_SINS);
const BR_SWING = swingTable(BR_GAIT_SINS);
const COMPLEX_SWING = swingTable(COMPLEX_GAIT_SINS);
const FLAT_SWING = swingTable(FLAT_GAIT_SINS);
function strideAmpIndex(ampFrac: number): number {
  return ampFrac === 1.0 ? 0 : ampFrac === 0.72 ? 1 : ampFrac === 0.48 ? 2 : ampFrac === 0.30 ? 3 : ampFrac === 0.18 ? 4 : ampFrac === 0.10 ? 5 : -1;
}

/** Exact tight 8-halfplane outer bounding octagon strictly enclosing 100% of `raw` points in <= 8 vertices (R22). */
function boundingOctagon2D(raw: readonly [number, number][]): [number, number][] {
  if (raw.length === 0) return [];
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  let s0 = Infinity;
  let s1 = -Infinity;
  let d0 = Infinity;
  let d1 = -Infinity;
  for (let i = 0; i < raw.length; i += 1) {
    const x = raw[i][0];
    const z = raw[i][1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
    const s = x + z;
    const d = x - z;
    if (s < s0) s0 = s;
    if (s > s1) s1 = s;
    if (d < d0) d0 = d;
    if (d > d1) d1 = d;
  }
  const cand: [number, number][] = [
    [Math.max(x0, d0 + z1), z1],
    [Math.min(x1, s1 - z1), z1],
    [x1, Math.min(z1, s1 - x1)],
    [x1, Math.max(z0, x1 - d1)],
    [Math.min(x1, d1 + z0), z0],
    [Math.max(x0, s0 - z0), z0],
    [x0, Math.max(z0, s0 - x0)],
    [x0, Math.min(z1, x0 - d0)],
  ];
  const out: [number, number][] = [];
  for (let i = 0; i < cand.length; i += 1) {
    const p = cand[i];
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.008) out.push(p);
  }
  if (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= 0.008) {
    out.pop();
  }
  return out;
}

/** The 5-knot piecewise-linear height spline of the 'surface', 'ramp' and 'curve' interpolation modes at `alpha`. */
function zSplineAt(z0: number, k1: number, k2: number, k3: number, z4: number, alpha: number): number {
  const segF = alpha * 4;
  if (segF <= 1) return z0 + (k1 - z0) * segF;
  if (segF <= 2) return k1 + (k2 - k1) * (segF - 1);
  if (segF <= 3) return k2 + (k3 - k2) * (segF - 2);
  return k3 + (z4 - k3) * (segF - 3);
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

/** A handcart stands on the points of its model within this height of its lowest (its wheels and legs). */
const CART_CONTACT_BAND_M = 0.08;
/** People walk up to about 2 m/s before they break into a run (the walk-run transition). A walker's gait follows
 *  their own pace, not the moment's speed: by the moment's speed, a brisk walker slowed by a crowd or a bridge's
 *  steps changed from a jog to a walk between one tick and the next. */
const JOG_PACE_MS = 2.0;
/** Handcart placement candidates, in search order: distances ahead of the porter, then rings around them. */
const CART_AHEAD = [1.45, 0.85, 1.85, 0.55, 0.25, 0, -0.55, -1.15] as const;
const CART_RING_R = [0.35, 0.75, 1.2, 1.75, 2.35, 3.1, 4.0] as const;
/** Unit circle at sixteenths of a turn, as the nudge and handcart ring searches sample it. */
const COS16 = Float64Array.from({ length: 16 }, (_, a) => Math.cos((a / 16) * Math.PI * 2));
const SIN16 = Float64Array.from({ length: 16 }, (_, a) => Math.sin((a / 16) * Math.PI * 2));

/** The length of the quadratic Bézier from (ax, ay) by control point (mx, my) to (bx, by), over eight chords: a corner
 *  curve's walk, which its control polygon overstates by up to half again at a sharp corner. */
function quadCurveLength(ax: number, ay: number, mx: number, my: number, bx: number, by: number): number {
  let len = 0;
  let px = ax;
  let py = ay;
  for (let i = 1; i <= 8; i += 1) {
    const u = i / 8;
    const u1 = 1 - u;
    const x = u1 * u1 * ax + 2 * u1 * u * mx + u * u * bx;
    const y = u1 * u1 * ay + 2 * u1 * u * my + u * u * by;
    len += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  return len;
}

/** The vertical rate (m/s) a bridge-abutment step plans its deck and step against before it takes time from the
 *  flat stone beside the step: about a brisk stair climb, so the arch beyond the step keeps time enough not to be
 *  drawn as a vertical jump. */
const STEP_PART_VERTICAL_MS = 1.0;

/** The time (as a share of the step) a bridge-abutment step's deck part and the step itself need to keep their
 *  vertical rate at or under STEP_PART_VERTICAL_MS: each deck sixteenth at least `minSegT`, the step at most 0.28. */
function deckPartTime(dzs: readonly number[], minSegT: number, stepD: number): number {
  let t = stepD > 0 ? Math.min(0.28, stepD / STEP_PART_VERTICAL_MS) : 0;
  for (let qi = 0; qi < dzs.length; qi += 1) t += Math.max(minSegT, dzs[qi] / STEP_PART_VERTICAL_MS);
  return t;
}

const GRID_CELL = 80;
const STRUCT_CELL = 16;
const SOLID_CELL = 2;
/** How far from a person the open-paving solve may make a structure query, and the widest pad any structure query
 *  adds to a bridge or passerella box before testing it (`isNearBridge` and `isNearPasserella` use up to 2.5 m). */
const OPEN_REACH = 2;
const MAX_QUERY_PAD = 2.5;
const RING_SLAB_H = 8;

/** True iff some box in `list` comes within `r` of `(x, y)` on both axes. */
function boxWithin(
  list: readonly { minX: number; maxX: number; minY: number; maxY: number }[] | undefined,
  x: number,
  y: number,
  r: number,
): boolean {
  if (!list) return false;
  for (let i = 0; i < list.length; i += 1) {
    const b = list[i];
    if (x >= b.minX - r && x <= b.maxX + r && y >= b.minY - r && y <= b.maxY + r) return true;
  }
  return false;
}

function cellKey(gx: number, gy: number): number {
  return (gx + 4096) * 8192 + (gy + 4096);
}

function indexRing(ring: readonly number[]): IndexedRing {
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 1; i < ring.length; i += 2) {
    const y = ring[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (ring.length <= 48 || !Number.isFinite(minY) || maxY <= minY) {
    return { minY, maxY, slabH: RING_SLAB_H, ring, slabs: null };
  }
  const count = Math.floor((maxY - minY) / RING_SLAB_H) + 1;
  const buckets: number[][] = Array.from({ length: count }, () => []);
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i];
    const yi = ring[i + 1];
    const xj = ring[j];
    const yj = ring[j + 1];
    if (yi === yj) continue;
    const lo = yi < yj ? yi : yj;
    const hi = yi > yj ? yi : yj;
    const s0 = Math.max(0, Math.floor((lo - minY) / RING_SLAB_H));
    const s1 = Math.min(count - 1, Math.floor((hi - minY) / RING_SLAB_H));
    for (let s = s0; s <= s1; s += 1) {
      buckets[s].push(xi, yi, xj, yj);
    }
  }
  const slabs = buckets.map((b) => Float64Array.from(b));
  return { minY, maxY, slabH: RING_SLAB_H, ring, slabs };
}

function pointInIndexedRing(x: number, y: number, ir: IndexedRing): boolean {
  if (y < ir.minY || y >= ir.maxY) return false;
  if (!ir.slabs) return pointInFlatRing(x, y, ir.ring);
  const idx = Math.floor((y - ir.minY) / ir.slabH);
  if (idx < 0 || idx >= ir.slabs.length) return false;
  const edges = ir.slabs[idx];
  let inside = false;
  for (let k = 0; k < edges.length; k += 4) {
    const xi = edges[k];
    const yi = edges[k + 1];
    const xj = edges[k + 2];
    const yj = edges[k + 3];
    if (yi > y !== yj > y && x < xi + ((y - yi) / (yj - yi)) * (xj - xi)) inside = !inside;
  }
  return inside;
}

interface BridgeRect {
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  len: number;
  invLen: number;
  halfW: number;
  innerHW: number;
  outerHW: number;
  paraH: number;
  deckThick: number;
  baseZ: number;
  arch: number;
  segs: number;
  segZ: Float64Array;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 24 authentic Venetian street-wardrobe colors: tailored locals, sunlit tourists, café staff, facchini porters. */
const OUTFIT_HEX = [
  0x243447, 0x425264, 0x6b4735, 0x354d38, 0x5c3e4d, 0x8a7560, 0x1e2c36, 0x7c4e3d, 0x3c5866, 0x583a2c,
  0xdc623a, 0xe8a430, 0x36809e, 0xc83e48, 0x5d995c, 0xe27252, 0x2f7ac0, 0xd8a169, 0xb8586c, 0x46b07f, 0xebd0b0,
  0xf5efe6, // 21: café/restaurant/hotel worker
  0x1a5b8e, // 22: Venetian facchino porter jacket
  0xd8522a, // 23: market vendor
];

/** Build a soft radial ground contact-shadow DataTexture (32x32, works in both WebGL2 and Node). */
function contactShadowTexture(): THREE.DataTexture {
  const S = 32;
  const data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      const dx = (x + 0.5) / S * 2 - 1;
      const dy = (y + 0.5) / S * 2 - 1;
      const r = Math.hypot(dx, dy);
      const a = Math.max(0, 1 - r);
      const idx = (y * S + x) * 4;
      data[idx] = 18;
      data[idx + 1] = 16;
      data[idx + 2] = 14;
      data[idx + 3] = Math.round(a * a * 125);
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

const OUTFIT_COLORS: readonly THREE.Color[] = OUTFIT_HEX.map((h) => new THREE.Color(h));

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const pitchQuat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const xAxis = new THREE.Vector3(1, 0, 0);
const shNormal = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);

interface CrowdBucket {
  readonly modelId: string;
  readonly mesh: THREE.InstancedMesh;
  readonly strideAttr: THREE.InstancedBufferAttribute;
  readonly idleAttr: THREE.InstancedBufferAttribute;
  readonly clipAttr: THREE.InstancedBufferAttribute;
  readonly capacity: number;
  readonly painted: boolean;
  /** The attribute arrays and id list the frame loop writes, and the walk clip this model's people use. */
  readonly matrices: Float32Array;
  readonly strides: Float32Array;
  readonly idles: Float32Array;
  readonly clips: Float32Array;
  readonly colors: Float32Array | null;
  readonly ids: number[];
  readonly walkClip: number;
  count: number;
}

const TOURIST_MODEL_IDS = [
  'venice-person-tourist-hat',
  'venice-person-backpacker',
  'venice-person-traveller',
  'venice-person-student',
  'venice-person',
  'venice-person-evening',
  'venice-person-senior',
] as const;

const RESIDENT_MODEL_IDS = [
  'venice-person',
  'venice-person-business',
  'venice-person-evening',
  'venice-person-senior',
  'venice-person-student',
] as const;

const WORKER_MODEL_IDS = [
  'venice-person-waiter',
  'venice-person-barista',
  'venice-person-chef',
  'venice-person-reception',
  'venice-person-worker',
  'venice-gondolier',
] as const;

/** What the camera sees this frame. Passing one to `PeopleLayer.update` turns on frustum culling and the far pose. */
export interface CrowdView {
  /** Six frustum planes in three.js world space (x east, y up, z = -north), each [nx, ny, nz, d] with the normal pointing INTO the frustum, flattened to 24 numbers. A point p is inside when nx*px + ny*py + nz*pz + d >= 0 for all six. */
  readonly planes: ArrayLike<number>;
  /** Camera position in three.js world space. */
  readonly camX: number;
  readonly camY: number;
  readonly camZ: number;
  /** People farther than this from the camera (metres) get the cheap pose: simulation position, the cheap ground/deck height, plain stride — none of the parapet, gait-scale, shadow-fit or cart-pose solving. */
  readonly detailDistance: number;
}

/** People farther than this from the camera are drawn on the far pose (metres). Through the app's 42-degree lens a
 *  person this far away stands about nine pixels tall on a 1440-pixel-high window: too small to show the length of
 *  a stride, the clearance from a parapet or the fit of a shadow to the ground. */
export const CROWD_DETAIL_DISTANCE_M = 350;

/** The `CrowdView` of a three.js camera, refilled every frame without allocating. */
export class CameraCrowdView implements CrowdView {
  readonly planes = new Float64Array(24);
  camX = 0;
  camY = 0;
  camZ = 0;
  detailDistance: number;
  private readonly frustum = new THREE.Frustum();
  private readonly viewProjection = new THREE.Matrix4();

  constructor(detailDistance: number = CROWD_DETAIL_DISTANCE_M) {
    this.detailDistance = detailDistance;
  }

  /** Reads the camera where it stands now. Call it once the camera has moved for the frame, before `PeopleLayer.update`. */
  read(camera: THREE.PerspectiveCamera): this {
    camera.updateMatrixWorld();
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProjection);
    for (let i = 0; i < 6; i += 1) {
      const plane = this.frustum.planes[i];
      this.planes[i * 4] = plane.normal.x;
      this.planes[i * 4 + 1] = plane.normal.y;
      this.planes[i * 4 + 2] = plane.normal.z;
      this.planes[i * 4 + 3] = plane.constant;
    }
    const m = camera.matrixWorld.elements;
    this.camX = m[12];
    this.camY = m[13];
    this.camZ = m[14];
    return this;
  }
}

export class PeopleLayer {
  readonly group = new THREE.Group();
  readonly crowdMeshes: THREE.InstancedMesh[] = [];
  private readonly buckets: CrowdBucket[] = [];
  private readonly touristBucketIds: number[] = [];
  private readonly residentBucketIds: number[] = [];
  private readonly workerBucketIds: number[] = [];
  private readonly porterBucketId: number = 0;
  private readonly motionAtlas: HumanoidMotionAtlas | null;
  private readonly shadowMesh: THREE.InstancedMesh | null = null;
  private readonly cartMesh: THREE.InstancedMesh | null = null;
  private readonly maxPeople = 2800;
  private readonly maxCarts = 80;
  private readonly hasSupportIndex: boolean;
  private readonly islandGrid = new Map<number, PolyBox[]>();
  private readonly cutoutGrid = new Map<number, PolyBox[]>();
  private readonly bridgeGrid = new Map<number, BridgeRect[]>();
  /** Direct-indexed 16 m structure cell arrays eliminating Map hash lookups in hot geometry queries (R22). */
  private readonly bridgeCells: (BridgeRect[] | undefined)[] = [];
  private readonly passCells: (typeof this.passerellaSegs | undefined)[] = [];
  private readonly cornerCells: (PasserellaCorner[] | undefined)[] = [];
  private readonly rampCells: (PasserellaRamp[] | undefined)[] = [];
  /** Scratch: the soles' needed height at the eighth-way points between the 'surface' spline's knots. */
  private readonly surfMidZ = [0, 0, 0, 0];
  /** 16 m direct-indexed occupancy bitmask (bit 1 = bridge, bit 2 = passerella/corner/ramp) for O(1) empty-cell skip (R22). */
  private readonly structMask: Uint8Array = new Uint8Array(0);
  private readonly structOriginX: number = 0;
  private readonly structOriginY: number = 0;
  private readonly structCols: number = 0;
  private readonly structRows: number = 0;
  /** Exact lazy 2 m solid-land classifier: 0=unknown, 1=boundary(edge touches cell), 2=solid interior, 3=water interior (R22). */
  private readonly solidGrid: Uint8Array = new Uint8Array(0);
  private readonly solidOriginX: number = 0;
  private readonly solidOriginY: number = 0;
  private readonly solidCols: number = 0;
  private readonly solidRows: number = 0;
  private readonly maxShoeReach: number = 0.5;
  private readonly maxCartReach: number = 1.1;
  private readonly minSoleY: number = 0;
  private readonly maxBodyX: number = 0.33;
  private readonly maxBodyZ: number = 0.15;
  private readonly maxBodyY: number = 1.72;
  private readonly maxAnimZ: number = 0.47;
  private readonly maxCartX: number = 0.40;
  private readonly maxCartZ: number = 0.58;
  private readonly maxCartY: number = 1.40;
  /** Passerella street segments spatially hashed into 80 m cells so flooded 60x CPU frames stay < 4 ms (F32, R22). */
  private readonly passerellaSegs: {
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dx: number;
    dy: number;
    len: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }[] = [];
  private readonly passerellaGrid = new Map<number, typeof this.passerellaSegs>();
  private readonly passerellaCornerGrid = new Map<number, PasserellaCorner[]>();
  private readonly passerellaRampGrid = new Map<number, PasserellaRamp[]>();
  /** Exact deduplicated local-space XYZ triples `[lx0, minLy0, lz0, ...]` of every low shoe & wheel vertex (F32). */
  private readonly shoeVerts: number[] = [];
  private readonly soleVerts: number[] = [];
  private soleLBounds: readonly [number, number, number, number] | null = null;
  private soleRBounds: readonly [number, number, number, number] | null = null;
  private readonly bodyVerts: number[] = [];
  private readonly gaitVerts: number[] = [];
  private readonly cartVerts: number[] = [];
  private readonly wheelVerts: number[] = [];
  private readonly cartBodyVerts: number[] = [];
  /** Exact pose cache keyed by person id so stationary/same-tick frames skip polygon queries (R22). */
  private readonly poseCache = new Map<number, CachedPose>();
  /** `poseCache` entries by index into the people array of the last frame (a lookup shortcut, checked by id). */
  private readonly entryAt: (CachedPose | undefined)[] = [];
  private lastPasserelleDeployed = false;
  private frameTick = 0;
  /** The view's planes with unit normals, and how the last `update` split the crowd (see `viewCounts`). */
  private readonly viewPlanes = new Float64Array(24);
  private lastSolved = 0;
  private lastCheap = 0;
  private lastCulled = 0;
  /** Lowest wheel (or chassis) vertex of the handcart model, for the far pose's cart height; NaN until first used. */
  private cartMinY = NaN;
  /** One-entry memos of cosine and sine: of the last heading (`hd*`), of the last heading + 90 degrees (`th*`), and
   *  of the leg swing (`sw*`) and arm swing (`ar*`) at the two extreme phases for the last stride amplitude. The same
   *  argument always gives the same result, so reuse is exact; one solve asks for the same few angles dozens of times. */
  private hdKey = 0;
  private hdCos = 1;
  private hdSin = 0;
  private thKey = 0;
  private thCos = 1;
  private thSin = 0;
  private swKey = 0;
  private swCosNeg = 1;
  private swSinNeg = 0;
  private swCosPos = 1;
  private swSinPos = 0;
  private arKey = 0;
  private arCosNeg = 1;
  private arSinNeg = 0;
  private arCosPos = 1;
  private arSinPos = 0;
  /** Why the last `isModelSupported` call returned false: 1 = centre rejected (same for every pitch and spread),
   *  2 = a vertex or the penetration check rejected (same for every spread), 3 = the vertical spread limit rejected. */
  private supFailKind = 0;
  private cartTryPitch = 0;
  private cartTrySpreadDep = false;
  /** Per handcart search: 1 where the 0.10 m spread pass already proved a candidate fails for any spread. */
  private readonly cartDead = new Uint8Array(CART_AHEAD.length * 4 + CART_RING_R.length * 16 * 4);

  constructor(models: Models, layout?: Layout, motionAtlas: HumanoidMotionAtlas | null = null) {
    this.group.name = 'venice-people-and-carts';
    this.motionAtlas = motionAtlas;
    this.hasSupportIndex = Boolean(layout);
    if (layout) {
      const toBox = (poly: { outer: readonly number[]; holes?: readonly (readonly number[])[] }): PolyBox => {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < poly.outer.length; i += 2) {
          const x = poly.outer[i];
          const y = poly.outer[i + 1];
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        return {
          minX,
          maxX,
          minY,
          maxY,
          outer: indexRing(poly.outer),
          holes: (poly.holes ?? []).map(indexRing),
        };
      };
      const addBoxToGrid = <T extends { minX: number; maxX: number; minY: number; maxY: number }>(
        grid: Map<number, T[]>,
        b: T,
        cellSize = GRID_CELL,
      ): void => {
        const gx0 = Math.floor(b.minX / cellSize);
        const gx1 = Math.floor(b.maxX / cellSize);
        const gy0 = Math.floor(b.minY / cellSize);
        const gy1 = Math.floor(b.maxY / cellSize);
        for (let gx = gx0; gx <= gx1; gx += 1) {
          for (let gy = gy0; gy <= gy1; gy += 1) {
            const k = cellKey(gx, gy);
            let list = grid.get(k);
            if (!list) {
              list = [];
              grid.set(k, list);
            }
            list.push(b);
          }
        }
      };
      let landMinX = Infinity;
      let landMaxX = -Infinity;
      let landMinY = Infinity;
      let landMaxY = -Infinity;
      for (const isl of layout.land.islands) {
        const box = toBox(isl.poly);
        addBoxToGrid(this.islandGrid, box, GRID_CELL);
        if (box.minX < landMinX) landMinX = box.minX;
        if (box.maxX > landMaxX) landMaxX = box.maxX;
        if (box.minY < landMinY) landMinY = box.minY;
        if (box.maxY > landMaxY) landMaxY = box.maxY;
      }
      for (const cut of layout.land.canalCutouts) addBoxToGrid(this.cutoutGrid, toBox(cut), GRID_CELL);
      if (Number.isFinite(landMinX) && Number.isFinite(landMaxX)) {
        const ox = Math.floor((landMinX - 8) / SOLID_CELL) * SOLID_CELL;
        const oy = Math.floor((landMinY - 8) / SOLID_CELL) * SOLID_CELL;
        const cols = Math.ceil((landMaxX + 8 - ox) / SOLID_CELL) + 1;
        const rows = Math.ceil((landMaxY + 8 - oy) / SOLID_CELL) + 1;
        const grid = new Uint8Array(cols * rows);
        const eps = 0.002;
        const markRing = (ring: readonly number[]): void => {
          const n = ring.length;
          if (n < 6) return;
          for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
            const ax = ring[j];
            const ay = ring[j + 1];
            const bx = ring[i];
            const by = ring[i + 1];
            const dx = bx - ax;
            const dy = by - ay;
            if (Math.abs(dx) >= Math.abs(dy)) {
              const gx0 = Math.max(0, Math.floor((Math.min(ax, bx) - eps - ox) / SOLID_CELL));
              const gx1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + eps - ox) / SOLID_CELL));
              for (let gx = gx0; gx <= gx1; gx += 1) {
                let t0 = 0;
                let t1 = 1;
                if (Math.abs(dx) > 1e-9) {
                  const ta = (ox + gx * SOLID_CELL - eps - ax) / dx;
                  const tb = (ox + (gx + 1) * SOLID_CELL + eps - ax) / dx;
                  t0 = Math.max(0, Math.min(ta, tb));
                  t1 = Math.min(1, Math.max(ta, tb));
                }
                const ya = ay + dy * t0;
                const yb = ay + dy * t1;
                const gy0 = Math.max(0, Math.floor((Math.min(ya, yb) - eps - oy) / SOLID_CELL));
                const gy1 = Math.min(rows - 1, Math.floor((Math.max(ya, yb) + eps - oy) / SOLID_CELL));
                for (let gy = gy0; gy <= gy1; gy += 1) grid[gy * cols + gx] = 1;
              }
            } else {
              const gy0 = Math.max(0, Math.floor((Math.min(ay, by) - eps - oy) / SOLID_CELL));
              const gy1 = Math.min(rows - 1, Math.floor((Math.max(ay, by) + eps - oy) / SOLID_CELL));
              for (let gy = gy0; gy <= gy1; gy += 1) {
                let t0 = 0;
                let t1 = 1;
                if (Math.abs(dy) > 1e-9) {
                  const ta = (oy + gy * SOLID_CELL - eps - ay) / dy;
                  const tb = (oy + (gy + 1) * SOLID_CELL + eps - ay) / dy;
                  t0 = Math.max(0, Math.min(ta, tb));
                  t1 = Math.min(1, Math.max(ta, tb));
                }
                const xa = ax + dx * t0;
                const xb = ax + dx * t1;
                const gx0 = Math.max(0, Math.floor((Math.min(xa, xb) - eps - ox) / SOLID_CELL));
                const gx1 = Math.min(cols - 1, Math.floor((Math.max(xa, xb) + eps - ox) / SOLID_CELL));
                for (let gx = gx0; gx <= gx1; gx += 1) grid[gy * cols + gx] = 1;
              }
            }
          }
        };
        for (const isl of layout.land.islands) {
          markRing(isl.poly.outer);
          for (const h of isl.poly.holes ?? []) markRing(h);
        }
        for (const cut of layout.land.canalCutouts) {
          markRing(cut.outer);
          for (const h of cut.holes ?? []) markRing(h);
        }
        this.solidGrid = grid;
        this.solidOriginX = ox;
        this.solidOriginY = oy;
        this.solidCols = cols;
        this.solidRows = rows;
        const sox = Math.floor((landMinX - 64) / STRUCT_CELL) * STRUCT_CELL;
        const soy = Math.floor((landMinY - 64) / STRUCT_CELL) * STRUCT_CELL;
        const sCols = Math.ceil((landMaxX + 64 - sox) / STRUCT_CELL) + 1;
        const sRows = Math.ceil((landMaxY + 64 - soy) / STRUCT_CELL) + 1;
        this.structMask = new Uint8Array(sCols * sRows);
        this.structOriginX = sox;
        this.structOriginY = soy;
        this.structCols = sCols;
        this.structRows = sRows;
        this.bridgeCells.length = sCols * sRows;
        this.passCells.length = sCols * sRows;
        this.cornerCells.length = sCols * sRows;
        this.rampCells.length = sCols * sRows;
      }
      const addBoxToFlat = <T extends { minX: number; maxX: number; minY: number; maxY: number }>(
        cells: (T[] | undefined)[],
        b: T,
      ): void => {
        if (this.structCols === 0) return;
        const gx0 = Math.max(0, Math.floor((b.minX - this.structOriginX) / STRUCT_CELL));
        const gx1 = Math.min(this.structCols - 1, Math.floor((b.maxX - this.structOriginX) / STRUCT_CELL));
        const gy0 = Math.max(0, Math.floor((b.minY - this.structOriginY) / STRUCT_CELL));
        const gy1 = Math.min(this.structRows - 1, Math.floor((b.maxY - this.structOriginY) / STRUCT_CELL));
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const row = gy * this.structCols;
          for (let gx = gx0; gx <= gx1; gx += 1) {
            const idx = row + gx;
            let list = cells[idx];
            if (!list) {
              list = [];
              cells[idx] = list;
            }
            list.push(b);
          }
        }
      };
      const markStructMask = (b: { minX: number; maxX: number; minY: number; maxY: number }, bit: number): void => {
        if (this.structCols === 0) return;
        const gx0 = Math.max(0, Math.floor((b.minX - this.structOriginX) / STRUCT_CELL));
        const gx1 = Math.min(this.structCols - 1, Math.floor((b.maxX - this.structOriginX) / STRUCT_CELL));
        const gy0 = Math.max(0, Math.floor((b.minY - this.structOriginY) / STRUCT_CELL));
        const gy1 = Math.min(this.structRows - 1, Math.floor((b.maxY - this.structOriginY) / STRUCT_CELL));
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const row = gy * this.structCols;
          for (let gx = gx0; gx <= gx1; gx += 1) this.structMask[row + gx] |= bit;
        }
      };
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const halfW = br.width * 0.5;
        const paraW = br.style === 'rialto' ? 0.34 : br.style === 'accademia' ? 0.32 : 0.24;
        const outerHW = br.style === 'accademia' ? halfW + 0.04 : halfW;
        const innerHW = Math.max(0.25, halfW - paraW);
        const paraH = br.style === 'rialto' ? 1.25 : br.style === 'accademia' ? 1.26 : 0.94;
        const deckThick = br.style === 'rialto' ? 1.05 : 0.44;
        const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
        // Exact rendered segment count matching src/render/static/bridges.ts:323-328 (F32)
        const segs =
          br.style === 'rialto'
            ? 16
            : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
              ? 12
              : 6;
        const segZ = new Float64Array(segs + 1);
        for (let si = 0; si <= segs; si += 1) segZ[si] = baseZ + 0.25 + bridgeArchOffset(si / segs, br.arch);
        const brBox: BridgeRect = {
          x0: br.x0,
          y0: br.y0,
          dx,
          dy,
          len,
          invLen: 1 / len,
          halfW,
          innerHW,
          outerHW,
          paraH,
          deckThick,
          baseZ,
          arch: br.arch,
          segs,
          segZ,
          minX: Math.min(br.x0, br.x1) - outerHW - 3.5,
          maxX: Math.max(br.x0, br.x1) + outerHW + 3.5,
          minY: Math.min(br.y0, br.y1) - outerHW - 3.5,
          maxY: Math.max(br.y0, br.y1) + outerHW + 3.5,
        };
        addBoxToGrid(this.bridgeGrid, brBox, STRUCT_CELL);
        addBoxToFlat(this.bridgeCells, brBox);
        markStructMask(brBox, 1);
      }
      // Exact rendered Acqua Alta timber passerelle polylines matching src/render/static/ground.ts:327 (1.85 m wide, +1.48 m deck)
      for (const line of layout.land.passerelle) {
        for (let k = 0; k < line.length - 2; k += 2) {
          const ax = line[k];
          const ay = line[k + 1];
          const bx = line[k + 2];
          const by = line[k + 3];
          const dx = bx - ax;
          const dy = by - ay;
          const len = Math.hypot(dx, dy);
          if (len < 0.05) continue;
          const seg = {
            ax,
            ay,
            bx,
            by,
            dx,
            dy,
            len,
            minX: Math.min(ax, bx) - 3.8,
            maxX: Math.max(ax, bx) + 3.8,
            minY: Math.min(ay, by) - 3.8,
            maxY: Math.max(ay, by) + 3.8,
          };
          this.passerellaSegs.push(seg);
          addBoxToGrid(this.passerellaGrid, seg, STRUCT_CELL);
          addBoxToFlat(this.passCells, seg);
          markStructMask(seg, 2);
        }
      }
      for (const c of buildPasserellaCorners(layout.land.passerelle)) {
        const cBox = { ...c, minX: c.minX - 3.8, maxX: c.maxX + 3.8, minY: c.minY - 3.8, maxY: c.maxY + 3.8 };
        addBoxToGrid(this.passerellaCornerGrid, cBox, STRUCT_CELL);
        addBoxToFlat(this.cornerCells, cBox);
        markStructMask(cBox, 2);
      }
      for (const r of buildPasserellaRamps(layout.streets)) {
        const rBox = { ...r, minX: r.minX - 3.8, maxX: r.maxX + 3.8, minY: r.minY - 3.8, maxY: r.maxY + 3.8 };
        addBoxToGrid(this.passerellaRampGrid, rBox, STRUCT_CELL);
        addBoxToFlat(this.rampCells, rBox);
        markStructMask(rBox, 2);
      }
    }
    const loadedChars = CHARACTER_MODEL_IDS.map((id) => ({ id, model: models.get(id) })).filter(
      (x): x is { id: (typeof CHARACTER_MODEL_IDS)[number]; model: NonNullable<ReturnType<Models['get']>> } =>
        Boolean(x.model),
    );
    if (loadedChars.length > 0) {
      let minSoleY = Infinity;
      let maxBX = 0;
      let maxBZ = 0;
      let maxBY = 0;
      let maxAZ = 0;
      const cLMax = Math.cos(0.44);
      const sLMax = Math.sin(0.44);
      const cAMax = Math.cos(0.44 * 0.72);
      const sAMax = Math.sin(0.44 * 0.72);

      // Build compact conservative 2D convex-hull bands across all 15 silhouettes so PeopleLayer stays
      // < 4 ms/frame (R22) while strictly enclosing 100% of every character's 3D vertices and giving
      // a single C0-continuous flat-bottomed sole footprint over curved shoes at bridge abutments.
      const footPts: [number, number][] = [];
      const footL: [number, number][] = [];
      const footR: [number, number][] = [];
      const legPts: [number, number][] = [];
      const torsoPts: [number, number][] = [];
      const headPts: [number, number][] = [];
      const armGaitL: [number, number][] = [];
      const armGaitR: [number, number][] = [];
      const legLowL: [number, number][] = [];
      const legLowR: [number, number][] = [];
      const legHighL: [number, number][] = [];
      const legHighR: [number, number][] = [];

      for (const { model } of loadedChars) {
        const pPos = model.geometry.getAttribute('position');
        if (!pPos || pPos.count === 0) continue;
        for (let i = 0; i < pPos.count; i += 1) {
          const vx = pPos.getX(i);
          const vy = pPos.getY(i);
          const vz = pPos.getZ(i);
          if (vy < minSoleY) minSoleY = vy;
          if (Math.abs(vx) > maxBX) maxBX = Math.abs(vx);
          if (Math.abs(vz) > maxBZ) maxBZ = Math.abs(vz);
          if (vy > maxBY) maxBY = vy;
          let az = Math.abs(vz);
          if (vy < 0.80 && Math.abs(vx) > 0.02) {
            const dy = vy - 0.80;
            az = Math.max(Math.abs(dy * sLMax + vz * cLMax), Math.abs(-dy * sLMax + vz * cLMax));
            if (vy <= 0.35) {
              if (vx > 0) legLowL.push([vx, vz]);
              else legLowR.push([vx, vz]);
            } else {
              if (vx > 0) legHighL.push([vx, vz]);
              else legHighR.push([vx, vz]);
            }
          } else if (vy >= 0.74 && vy <= 1.32 && Math.abs(vx) > 0.16) {
            const dy = vy - 1.30;
            az = Math.max(Math.abs(dy * sAMax + vz * cAMax), Math.abs(-dy * sAMax + vz * cAMax));
            if (vx > 0) armGaitL.push([vx, vz]);
            else armGaitR.push([vx, vz]);
          }
          if (az > maxAZ) maxAZ = az;
          if (vy <= 0.35) {
            footPts.push([vx, vz]);
            if (vy <= 0.05) {
              if (vx > 0.02) footL.push([vx, vz]);
              else if (vx < -0.02) footR.push([vx, vz]);
            }
          }
          if (vy > 0.35 && vy <= 0.80) legPts.push([vx, vz]);
          if (vy > 0.80 && vy <= 1.35) torsoPts.push([vx, vz]);
          if (vy > 1.35) headPts.push([vx, vz]);
        }
      }
      if (maxBX > 0) this.maxBodyX = maxBX;
      if (maxBZ > 0) this.maxBodyZ = maxBZ;
      if (maxBY > 0) this.maxBodyY = maxBY;
      if (maxAZ > 0) this.maxAnimZ = Math.max(maxBZ, maxAZ);
      const soleY = Number.isFinite(minSoleY) ? minSoleY : 0;
      this.minSoleY = soleY;

      const footHull = boundingOctagon2D(footPts);
      const legHull = boundingOctagon2D(legPts);
      const torsoHull = boundingOctagon2D(torsoPts);

      let maxR = 0;
      const pushShoeSample = (vx: number, vz: number): void => {
        this.shoeVerts.push(vx, soleY, vz);
        const r = Math.hypot(vx, soleY, vz);
        if (r > maxR) maxR = r;
      };
      pushShoeSample(0, 0);
      // Compact 6-point per-shoe sole (12 soleVerts total: 4 corners + 2 arch midpoints) simultaneously pushed into
      // bodyVerts & shoeVerts so soleVerts ⊆ bodyVerts ⊆ shoeVerts identically; paired with exact zKink in bridgeDeckFloorZ.
      for (const [sideIdx, pts] of [footL, footR].entries()) {
        if (pts.length === 0) continue;
        let sx0 = Infinity;
        let sx1 = -Infinity;
        let sz0 = Infinity;
        let sz1 = -Infinity;
        for (let i = 0; i < pts.length; i += 1) {
          const px = pts[i][0];
          const pz = pts[i][1];
          if (px < sx0) sx0 = px;
          if (px > sx1) sx1 = px;
          if (pz < sz0) sz0 = pz;
          if (pz > sz1) sz1 = pz;
        }
        if (sideIdx === 0) this.soleLBounds = [sx0, sx1, sz0, sz1];
        else this.soleRBounds = [sx0, sx1, sz0, sz1];
        const shoePts: readonly [number, number][] = [
          [sx0, sz0],
          [sx1, sz0],
          [sx0, sz1],
          [sx1, sz1],
        ];
        for (const [vx, vz] of shoePts) {
          this.soleVerts.push(vx, soleY, vz);
          this.bodyVerts.push(vx, soleY, vz);
          this.bodyVerts.push(vx, 0.35, vz);
          pushShoeSample(vx, vz);
        }
      }
      if (this.soleVerts.length === 0) {
        for (const [vx, vz] of footHull) {
          this.soleVerts.push(vx, soleY, vz);
          this.bodyVerts.push(vx, soleY, vz);
          this.bodyVerts.push(vx, 0.35, vz);
          pushShoeSample(vx, vz);
        }
      }
      // Subdivide perimeter edges of footHull every <= 7 cm in shoeVerts so concave canal-quay indentations never poke between left & right shoes (R17)
      for (let i = 0; i < footHull.length; i += 1) {
        const a = footHull[i];
        const b = footHull[(i + 1) % footHull.length];
        const edgeL = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const steps = Math.floor(edgeL / 0.07);
        for (let st = 1; st <= steps; st += 1) {
          const f = st / (steps + 1);
          pushShoeSample(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f);
        }
      }
      // Compact 3D body hull across vertical bands (soleY, 0.35, 0.80, 1.35, maxBY) without duplicate seam rings (R22)
      for (const [vx, vz] of torsoHull) {
        this.bodyVerts.push(vx, 0.80, vz);
        this.bodyVerts.push(vx, 1.35, vz);
      }
      for (const [vx, vz] of legHull) {
        this.bodyVerts.push(vx, 0.58, vz);
      }
      if (headPts.length > 0) {
        let hx0 = Infinity;
        let hx1 = -Infinity;
        let hz0 = Infinity;
        let hz1 = -Infinity;
        for (let i = 0; i < headPts.length; i += 1) {
          const px = headPts[i][0];
          const pz = headPts[i][1];
          if (px < hx0) hx0 = px;
          if (px > hx1) hx1 = px;
          if (pz < hz0) hz0 = pz;
          if (pz > hz1) hz1 = pz;
        }
        this.bodyVerts.push(hx0, maxBY, hz0, hx1, maxBY, hz0, hx0, maxBY, hz1, hx1, maxBY, hz1);
      }
      // Separate lower-leg (<= 0.35 m) and upper-leg (0.35..0.80 m) octagons preserve exact opposite-sign
      // hip/shoulder gait swing without projecting wide hip/coat-hem widths down to ankle height!
      for (const pts of [legLowL, legLowR]) {
        for (const [vx, vz] of boundingOctagon2D(pts)) {
          this.gaitVerts.push(vx, soleY, vz);
          this.gaitVerts.push(vx, 0.35, vz);
        }
      }
      for (const pts of [legHighL, legHighR]) {
        for (const [vx, vz] of boundingOctagon2D(pts)) {
          this.gaitVerts.push(vx, 0.45, vz);
        }
      }
      for (const pts of [armGaitL, armGaitR]) {
        for (const [vx, vz] of boundingOctagon2D(pts)) {
          const sx = Math.abs(vx) > 0.21 ? vx : vx < 0 ? -0.22 : 0.22;
          this.gaitVerts.push(sx, 0.78, vz);
          this.gaitVerts.push(sx, 1.25, vz);
        }
      }
      this.maxShoeReach = maxR + 0.05;

      const bucketById = new Map<string, number>();
      const singleMode = loadedChars.length === 1;
      for (let bi = 0; bi < loadedChars.length; bi += 1) {
        const { id, model } = loadedChars[bi];
        const isStaff =
          id.includes('waiter') ||
          id.includes('barista') ||
          id.includes('chef') ||
          id.includes('reception') ||
          id.includes('porter') ||
          id.includes('worker') ||
          id.includes('gondolier');
        const cap = singleMode ? this.maxPeople : isStaff ? 480 : 960;
        const personGeom = model.geometry.clone();
        const strideAttr = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
        strideAttr.setUsage(THREE.DynamicDrawUsage);
        personGeom.setAttribute('aStride', strideAttr);
        const idleAttr = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
        idleAttr.setUsage(THREE.DynamicDrawUsage);
        personGeom.setAttribute('aIdle', idleAttr);
        const clipAttr = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
        clipAttr.setUsage(THREE.DynamicDrawUsage);
        personGeom.setAttribute('aClip', clipAttr);

        const paintedSlot = model.info.paintedSlot ?? (model.info.skinned ? undefined : 2);
        const mat = skinnedCrowdMaterial(paintedSlot, model.info.skinned ? (motionAtlas?.texture ?? null) : null);
        const mesh = new THREE.InstancedMesh(personGeom, mat, cap);
        mesh.name = bi === 0 ? 'venice-crowd' : `venice-crowd-${bi}`;
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.renderOrder = 6;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.userData.isCrowd = true;
        mesh.userData.modelId = id;
        mesh.userData.personIds = [] as number[];
        mesh.userData.motionAtlas = model.info.skinned ? motionAtlas : null;
        if (paintedSlot !== undefined) {
          for (let i = 0; i < cap; i += 1) mesh.setColorAt(i, OUTFIT_COLORS[i % OUTFIT_COLORS.length]);
          if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        }
        bucketById.set(id, bi);
        this.buckets.push({
          modelId: id,
          mesh,
          strideAttr,
          idleAttr,
          clipAttr,
          capacity: cap,
          painted: paintedSlot !== undefined,
          matrices: mesh.instanceMatrix.array as Float32Array,
          strides: strideAttr.array as Float32Array,
          idles: idleAttr.array as Float32Array,
          clips: clipAttr.array as Float32Array,
          colors: paintedSlot !== undefined && mesh.instanceColor ? (mesh.instanceColor.array as Float32Array) : null,
          ids: mesh.userData.personIds as number[],
          walkClip:
            id === 'venice-person-business' || id === 'venice-person-evening' || id === 'venice-person-reception' || id === 'venice-person-waiter'
              ? CLIP_WALK_FORMAL
              : id === 'venice-person-backpacker' || id === 'venice-person-barista' || id === 'venice-person-worker' || id === 'venice-person-student'
                ? CLIP_WALK_CARRYING
                : CLIP_WALK,
          count: 0,
        });
        this.crowdMeshes.push(mesh);
        this.group.add(mesh);
      }

      for (const id of TOURIST_MODEL_IDS) {
        const bi = bucketById.get(id);
        if (bi !== undefined) this.touristBucketIds.push(bi);
      }
      for (const id of RESIDENT_MODEL_IDS) {
        const bi = bucketById.get(id);
        if (bi !== undefined) this.residentBucketIds.push(bi);
      }
      for (const id of WORKER_MODEL_IDS) {
        const bi = bucketById.get(id);
        if (bi !== undefined) this.workerBucketIds.push(bi);
      }
      if (this.touristBucketIds.length === 0) this.touristBucketIds.push(0);
      if (this.residentBucketIds.length === 0) this.residentBucketIds.push(0);
      if (this.workerBucketIds.length === 0) this.workerBucketIds.push(0);
      this.porterBucketId = bucketById.get('venice-person-porter') ?? 0;

      // Soft ground contact-shadow discs beneath every pedestrian so crowds visually anchor onto stone & sloped bridges
      const shGeom = new THREE.PlaneGeometry(0.60, 0.60);
      shGeom.rotateX(-Math.PI / 2);
      const shMat = new THREE.MeshBasicMaterial({
        map: contactShadowTexture(),
        transparent: true,
        depthWrite: false,
      });
      const shMesh = new THREE.InstancedMesh(shGeom, shMat, this.maxPeople);
      shMesh.name = 'venice-crowd-shadows';
      shMesh.count = 0;
      shMesh.frustumCulled = false;
      shMesh.renderOrder = 5;
      shMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.shadowMesh = shMesh;
      this.group.add(shMesh);
    }

    const cartModel = models.get('venice-handcart');
    if (cartModel) {
      const cPos = cartModel.geometry.getAttribute('position');
      if (cPos && cPos.count > 0) {
        let minWheelY = Infinity;
        let maxCX = 0;
        let maxCZ = 0;
        let maxCY = 0;
        const wheelPts: [number, number][] = [];
        const cartUpperPts: [number, number][] = [];
        for (let i = 0; i < cPos.count; i += 1) {
          const vx = cPos.getX(i);
          const vy = cPos.getY(i);
          const vz = cPos.getZ(i);
          if (vy < minWheelY) minWheelY = vy;
          if (Math.abs(vx) > maxCX) maxCX = Math.abs(vx);
          if (Math.abs(vz) > maxCZ) maxCZ = Math.abs(vz);
          if (vy > maxCY) maxCY = vy;
          if (vy <= cartModel.info.box[1] + 0.45) wheelPts.push([vx, vz]);
          else cartUpperPts.push([vx, vz]);
        }
        if (maxCX > 0) this.maxCartX = maxCX;
        if (maxCZ > 0) this.maxCartZ = maxCZ;
        if (maxCY > 0) this.maxCartY = maxCY;
        const wY = Number.isFinite(minWheelY) ? minWheelY : 0;
        const wheelHull = boundingOctagon2D(wheelPts);
        let maxCR = 0;
        for (const [vx, vz] of wheelHull) {
          this.cartVerts.push(vx, wY, vz);
          this.wheelVerts.push(vx, wY, vz);
          this.cartBodyVerts.push(vx, wY, vz);
          this.cartBodyVerts.push(vx, 0.45, vz);
          const r = Math.hypot(vx, wY, vz);
          if (r > maxCR) maxCR = r;
        }
        // Points inside the hull too, a quarter of its size apart: a cart seated on its corners alone sinks its middle
        // into the crest of an arched bridge between them.
        const hullRing = wheelHull.flat();
        let hx0 = Infinity;
        let hx1 = -Infinity;
        let hz0 = Infinity;
        let hz1 = -Infinity;
        for (const [vx, vz] of wheelHull) {
          hx0 = Math.min(hx0, vx);
          hx1 = Math.max(hx1, vx);
          hz0 = Math.min(hz0, vz);
          hz1 = Math.max(hz1, vz);
        }
        for (let i = 1; i < 4; i += 1) {
          for (let j = 1; j < 4; j += 1) {
            const vx = hx0 + ((hx1 - hx0) * i) / 4;
            const vz = hz0 + ((hz1 - hz0) * j) / 4;
            if (!pointInFlatRing(vx, vz, hullRing)) continue;
            this.cartVerts.push(vx, wY, vz);
            this.wheelVerts.push(vx, wY, vz);
          }
        }
        // And the wheels and legs it stands on, every point of its lowest 8 cm (the lowest where points share a plan
        // position): a bridge deck's end or a canal's edge can cut under a wheel between the outline's corners.
        const contactY = new Map<string, [number, number, number]>();
        for (let i = 0; i < cPos.count; i += 1) {
          const vy = cPos.getY(i);
          if (vy > cartModel.info.box[1] + CART_CONTACT_BAND_M) continue;
          const vx = cPos.getX(i);
          const vz = cPos.getZ(i);
          const key = `${vx},${vz}`;
          const had = contactY.get(key);
          if (!had || vy < had[1]) contactY.set(key, [vx, vy, vz]);
        }
        for (const [vx, vy, vz] of contactY.values()) {
          this.cartVerts.push(vx, vy, vz);
          this.wheelVerts.push(vx, vy, vz);
        }
        for (const [vx, vz] of boundingOctagon2D(cartUpperPts)) {
          this.cartBodyVerts.push(vx, 0.45, vz);
          this.cartBodyVerts.push(vx, maxCY, vz);
        }
        this.maxCartReach = maxCR + 0.05;
      }
      const mesh = new THREE.InstancedMesh(cartModel.geometry, flatModelMaterial(), this.maxCarts);
      mesh.name = 'venice-handcarts';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.personIds = [] as number[];
      this.cartMesh = mesh;
      this.group.add(mesh);
    }
  }

  renderedCount(): { people: number; carts: number } {
    let people = 0;
    for (let i = 0; i < this.buckets.length; i += 1) people += this.buckets[i].mesh.count;
    return { people, carts: this.cartMesh?.count ?? 0 };
  }

  /** Snapshot current resolved world poses right before a sim step so 60 FPS sub-tick interpolation glides smoothly. */
  capturePrev(): void {
    for (const entry of this.poseCache.values()) {
      entry.hasPrev = true;
      entry.dirty = true;
      entry.prevPx = entry.px;
      entry.prevPy = entry.py;
      entry.prevPz = entry.pz;
      entry.prevRx = entry.rx;
      entry.prevRy = entry.ry;
      entry.prevRz = entry.rz;
      entry.prevShZ = entry.shZ;
      entry.prevShNx = entry.shNx;
      entry.prevShNy = entry.shNy;
      entry.prevShNz = entry.shNz;
      entry.prevShScale = entry.shScale;
      entry.prevH = entry.ph;
      entry.prevHasCart = entry.hasCart;
      entry.prevCx = entry.cx;
      entry.prevCy = entry.cy;
      entry.prevCz = entry.cz;
      entry.prevCh = entry.ch;
      entry.prevCPitch = entry.cPitch;
      entry.prevOnElevated = entry.onElevated;
      entry.prevTargetZ = entry.targetZ;
      entry.prevGaitScale = entry.gaitScale;
      entry.prevGaitAmp = entry.curGaitAmp;
      const tau = Math.PI * 2;
      entry.prevPhase = ((entry.endPhase % tau) + tau) % tau;
    }
  }

  /** Clear interpolation history after a clock jump or fast-forward so pedestrians never smear across Venice. */
  resetInterpolation(): void {
    for (const entry of this.poseCache.values()) {
      entry.hasPrev = false;
      entry.dirty = true;
    }
  }

  /** Return the latest smoothly interpolated world position of `personId` for 60 FPS camera follow. */
  renderedPositionOf(personId: number): { x: number; y: number; h: number } | null {
    const entry = this.poseCache.get(personId);
    return entry ? { x: entry.lastX, y: entry.lastY, h: entry.lastZ + 1.2 } : null;
  }

  /** How the last `update` treated the people it was given (riders excluded): `solved` were drawn with the full
   *  pose, `cheap` were drawn with the far pose, `culled` were outside the view and not drawn. With no view everyone
   *  drawn is `solved`. */
  viewCounts(): { solved: number; cheap: number; culled: number } {
    return { solved: this.lastSolved, cheap: this.lastCheap, culled: this.lastCulled };
  }

  private bridgesAtCell(x: number, y: number): BridgeRect[] | undefined {
    const gx = Math.floor((x - this.structOriginX) / STRUCT_CELL);
    const gy = Math.floor((y - this.structOriginY) / STRUCT_CELL);
    if (gx < 0 || gx >= this.structCols || gy < 0 || gy >= this.structRows) return undefined;
    return this.bridgeCells[gy * this.structCols + gx];
  }

  private structCellIdx(x: number, y: number): number {
    const gx = Math.floor((x - this.structOriginX) / STRUCT_CELL);
    const gy = Math.floor((y - this.structOriginY) / STRUCT_CELL);
    if (gx < 0 || gx >= this.structCols || gy < 0 || gy >= this.structRows) return -1;
    return gy * this.structCols + gx;
  }

  /** Return true iff `(x, y)` sits strictly inside solid stone pavement or a bridge clear carriageway (inside solid parapets, F32/R17). */
  private isSupportedPoint(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    const bList = this.bridgesAtCell(x, y);
    if (bList) {
      for (let i = 0; i < bList.length; i += 1) {
        const br = bList[i];
        if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
        const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) * br.invLen;
        if (proj < 0.02 || proj > br.len - 0.02) continue;
        const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) * br.invLen;
        if (perp <= br.innerHW - 0.02) return true;
      }
    }
    return this.isOnSolidLand(x, y);
  }

  private bridgeDeckAtProj(br: BridgeRect, proj: number): number {
    const u = proj <= 0 ? 0 : proj >= br.len ? 1 : proj * br.invLen;
    const segF = u * br.segs;
    const i0 = segF >= br.segs ? br.segs - 1 : Math.floor(segF);
    const z0 = br.segZ[i0];
    return z0 + (br.segZ[i0 + 1] - z0) * (segF - i0);
  }

  /** True iff any decoded (and optionally gait-swung) 3D vertex of an actor intersects a solid bridge parapet wall
   *  `[innerHW, outerHW] x [dz - deckThick, dz + paraH]` OR solid bridge deck slab `[0, innerHW] x [dz - deckThick, dz - 0.016]`
   *  (unconditional 3D volume test with zero foot-height exclusion, R17/R18!). */
  private hitsBridgeParapet(
    rx: number,
    ry: number,
    rz: number,
    heading: number,
    s: number,
    isPerson: boolean,
    gAmp = 0,
    margin = 0.015,
    skipRest = false,
  ): boolean {
    if (!this.hasSupportIndex) return false;
    const bList = this.bridgesAtCell(rx, ry);
    if (!bList) return false;
    const halfLat = isPerson ? this.maxBodyX : this.maxCartX;
    const halfFwd = isPerson ? this.maxBodyZ + (this.maxAnimZ - this.maxBodyZ) * gAmp : this.maxCartZ;
    const height = isPerson ? this.maxBodyY : this.maxCartY;
    const lat = halfLat * s;
    const fwd = halfFwd * s;
    const topZ = rz + height * s;
    const verts = isPerson ? this.bodyVerts : this.cartBodyVerts;
    let hasTrig = false;
    let hx = 0;
    let hy = 0;
    let cs = 0;
    let sn = 0;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
      if (!hasTrig) {
        if (!Object.is(heading, this.hdKey)) {
          this.hdKey = heading;
          this.hdCos = Math.cos(heading);
          this.hdSin = Math.sin(heading);
        }
        hx = this.hdCos;
        hy = this.hdSin;
        cs = -hy;
        sn = hx;
        hasTrig = true;
      }
      const invL = 1 / br.len;
      const ux = br.dx * invL;
      const uy = br.dy * invL;
      const cosA = Math.abs(hx * ux + hy * uy);
      const sinA = Math.abs(-hx * uy + hy * ux);
      const alongR = fwd * cosA + lat * sinA + margin;
      const projC = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
      if (projC + alongR <= 0 || projC - alongR >= br.len) continue;
      const perpR = lat * cosA + fwd * sinA + margin;
      const perpC = Math.abs(-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
      if (perpC - perpR >= br.outerHW) continue;
      const dzC = this.bridgeDeckAtProj(br, projC);
      if (rz >= dzC + br.paraH + 0.35 || topZ <= dzC - br.deckThick - 0.35) continue;
      // Exact safe-walkway early-out: when every vertex stays strictly inside inner parapets AND above deck top, skip vertex loop (R22)
      const strictlyInsideInner = perpC + perpR <= br.innerHW;
      let innerMaxDz = Infinity;
      if (strictlyInsideInner) {
        const dzLo = this.bridgeDeckAtProj(br, Math.max(0, projC - alongR));
        const dzHi = this.bridgeDeckAtProj(br, Math.min(br.len, projC + alongR));
        innerMaxDz = dzLo > dzC ? (dzLo > dzHi ? dzLo : dzHi) : dzC > dzHi ? dzC : dzHi;
        if (rz >= innerMaxDz - 0.015) continue;
      }
      // Exact vertex check against BOTH parapet walls AND solid deck slab (zero foot-height bypass!)
      // Check full body once at rest (gSin = 0, with upper-body bob envelope), then moving leg/arm vertices across gait phases (R22).
      if (verts.length === 0) return true;
      if (!skipRest) {
        const bobPad = isPerson && gAmp > 0.0001 ? 0.032 * gAmp * s : 0;
        const maxSlabY = strictlyInsideInner ? (innerMaxDz - 0.018 - rz) / s : Infinity;
        for (let k = 0; k < verts.length; k += 3) {
          const origY = verts[k + 1];
          if (origY > maxSlabY) continue;
          const vx = verts[k];
          const vz = verts[k + 2];
          const wx = rx + (cs * vx + sn * vz) * s;
          const wy = ry + (sn * vx - cs * vz) * s;
          const proj = ((wx - br.x0) * br.dx + (wy - br.y0) * br.dy) * invL;
          if (proj <= -margin || proj >= br.len + margin) continue;
          const perp = Math.abs(-(wx - br.x0) * br.dy + (wy - br.y0) * br.dx) * invL;
          if (perp >= br.outerHW + margin) continue;
          const dz = this.bridgeDeckAtProj(br, proj);
          const wz = rz + origY * s;
          const wzTop = origY >= 0.80 ? wz + bobPad : wz;
          if (perp > br.innerHW - margin) {
            if (wzTop >= dz - br.deckThick - 0.01 && wz <= dz + br.paraH + 0.01) return true;
          } else {
            if (wzTop >= dz - br.deckThick - 0.01 && wz <= dz - 0.018) return true;
          }
        }
      }
      if (isPerson && gAmp > 0.0001 && this.gaitVerts.length > 0) {
        const gVerts = this.gaitVerts;
        // When strictly inside inner parapets, arms (ty >= 0.72) can never hit a parapet or deck slab if rz + 0.72*s > innerMaxDz - 0.018
        const skipArms = strictlyInsideInner && rz + 0.72 * s > innerMaxDz - 0.018;
        if (!Object.is(gAmp, this.swKey)) {
          this.swKey = gAmp;
          const swNeg = -1 * 0.44 * gAmp;
          const swPos = 1 * 0.44 * gAmp;
          this.swCosNeg = Math.cos(swNeg);
          this.swSinNeg = Math.sin(swNeg);
          this.swCosPos = Math.cos(swPos);
          this.swSinPos = Math.sin(swPos);
        }
        if (!Object.is(gAmp, this.arKey)) {
          this.arKey = gAmp;
          const arNeg = -1 * 0.44 * gAmp * 0.72;
          const arPos = 1 * 0.44 * gAmp * 0.72;
          this.arCosNeg = Math.cos(arNeg);
          this.arSinNeg = Math.sin(arNeg);
          this.arCosPos = Math.cos(arPos);
          this.arSinPos = Math.sin(arPos);
        }
        for (let gi = 0; gi < 2; gi += 1) {
          const gSin = gi === 0 ? -1 : 1;
          const cL = gi === 0 ? this.swCosNeg : this.swCosPos;
          const sPos = gi === 0 ? this.swSinNeg : this.swSinPos;
          const cA = gi === 0 ? this.arCosNeg : this.arCosPos;
          const sAPos = gi === 0 ? this.arSinNeg : this.arSinPos;
          const bobH = Math.abs(gSin) * 0.032 * gAmp;
          for (let k = 0; k < gVerts.length; k += 3) {
            const origY = gVerts[k + 1];
            if (skipArms && origY >= 0.78) continue;
            const vx = gVerts[k];
            let ty = origY;
            let tz = gVerts[k + 2];
            if (origY < 0.80 && Math.abs(vx) > 0.02) {
              const sL = vx < 0 ? sPos : -sPos;
              const dy = origY - 0.80;
              ty = Math.max(0, 0.80 + dy * cL - tz * sL);
              tz = dy * sL + tz * cL;
            } else {
              const sA = vx < 0 ? -sAPos : sAPos;
              const dy = origY - 1.30;
              ty = 1.30 + dy * cA - tz * sA;
              tz = dy * sA + tz * cA;
            }
            if (origY >= 0.80) ty += bobH;
            const wx = rx + (cs * vx + sn * tz) * s;
            const wy = ry + (sn * vx - cs * tz) * s;
            const proj = ((wx - br.x0) * br.dx + (wy - br.y0) * br.dy) * invL;
            if (proj <= -margin || proj >= br.len + margin) continue;
            const perp = Math.abs(-(wx - br.x0) * br.dy + (wy - br.y0) * br.dx) * invL;
            if (perp >= br.outerHW + margin) continue;
            const dz = this.bridgeDeckAtProj(br, proj);
            const wz = rz + ty * s;
            if (perp > br.innerHW - margin) {
              if (wz >= dz - br.deckThick - 0.01 && wz <= dz + br.paraH + 0.01) return true;
            } else {
              if (wz >= dz - br.deckThick - 0.01 && wz <= dz - 0.018) return true;
            }
          }
        }
      }
    }
    return false;
  }

  /** Minimum base height `rz` so ZERO decoded vertices at `(rx, ry, heading)` penetrate any solid bridge deck slab `[dz - deckThick, dz]` (R18/R19). */
  private minBridgeClearZ(rx: number, ry: number, rz: number, heading: number, s: number): number {
    if (!this.hasSupportIndex) return rz;
    const bList = this.bridgesAtCell(rx, ry);
    if (!bList) return rz;
    let bestZ = rz;
    let hasTrig = false;
    let cs = 0;
    let sn = 0;
    const verts = this.bodyVerts;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
      const invL = 1 / br.len;
      const projC = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
      if (projC < -0.7 || projC > br.len + 0.7) continue;
      const perpC = Math.abs(-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
      if (perpC > br.innerHW + 0.65) continue;
      const dzLo = this.bridgeDeckAtProj(br, Math.max(0, projC - 0.65));
      const dzC = this.bridgeDeckAtProj(br, Math.max(0, Math.min(br.len, projC)));
      const dzHi = this.bridgeDeckAtProj(br, Math.min(br.len, projC + 0.65));
      const maxDz = dzLo > dzC ? (dzLo > dzHi ? dzLo : dzHi) : dzC > dzHi ? dzC : dzHi;
      if (bestZ >= maxDz + 0.004) continue;
      if (!hasTrig) {
        const th = heading + Math.PI * 0.5;
        if (!Object.is(th, this.thKey)) {
          this.thKey = th;
          this.thCos = Math.cos(th);
          this.thSin = Math.sin(th);
        }
        cs = this.thCos;
        sn = this.thSin;
        hasTrig = true;
      }
      const vList = bestZ >= maxDz - 0.25 && this.soleVerts.length > 0 ? this.soleVerts : verts;
      for (let k = 0; k < vList.length; k += 3) {
        const vx = vList[k];
        const vy = vList[k + 1];
        const vz = vList[k + 2];
        const wx = rx + (cs * vx + sn * vz) * s;
        const wy = ry + (sn * vx - cs * vz) * s;
        const proj = ((wx - br.x0) * br.dx + (wy - br.y0) * br.dy) * invL;
        if (proj <= 0 || proj >= br.len) continue;
        const perp = Math.abs(-(wx - br.x0) * br.dy + (wy - br.y0) * br.dx) * invL;
        if (perp > br.innerHW + 0.02) continue;
        const dz = this.bridgeDeckAtProj(br, proj);
        const wz = bestZ + vy * s;
        if (wz >= dz - br.deckThick - 0.02 && wz < dz + 0.003) {
          const req = dz + 0.003 - vy * s;
          if (req > bestZ) bestZ = req;
        }
      }
    }
    return bestZ;
  }

  /** Zero-allocation C0-continuous render-time bridge deck slab floor across ALL decoded rest + swung gait vertices.
   *  When `allowAbutmentRamp` is true (active bridge-crossing pedestrians), applies a continuous 28 cm abutment threshold
   *  ramp at `proj in (-0.28, 0]` and `[len, len + 0.28)` so entering/exiting a bridge slab never jumps discontinuously (R20). */
  private bridgeDeckFloorZ(
    rx: number,
    ry: number,
    rz: number,
    heading: number,
    s: number,
    gAmp: number,
    gPhase?: number,
    allowAbutmentRamp = false,
    refZ = rz,
  ): number {
    if (!this.hasSupportIndex) return rz;
    const bList = this.bridgesAtCell(rx, ry);
    if (!bList) return rz;
    let bestZ = rz;
    let hasTrig = false;
    let cs = 0;
    let sn = 0;
    const restVerts = this.bodyVerts;
    const soleVerts = this.soleVerts.length > 0 ? this.soleVerts : restVerts;
    const hasGait = gAmp > 0.0001;
    const hasExactPhase = hasGait && gPhase !== undefined;
    let exactSin = 0;
    const RAMP_M = 0.28;
    const refHigh = refZ > rz ? refZ : rz;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (rx < br.minX - 0.8 || rx > br.maxX + 0.8 || ry < br.minY - 0.8 || ry > br.maxY + 0.8) continue;
      const invL = 1 / br.len;
      const projC = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
      if (projC < -1.15 || projC > br.len + 1.15) continue;
      const perpC = Math.abs(-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
      if (perpC > br.innerHW + 0.85) continue;
      const clampedC = projC < 0 ? 0 : projC > br.len ? br.len : projC;
      const dzC = this.bridgeDeckAtProj(br, clampedC);
      const nearAbutment = allowAbutmentRamp && refHigh >= br.baseZ - 0.35 && dzC <= refHigh + 0.65;
      if (!nearAbutment && refHigh < dzC - br.deckThick - 0.12) continue;
      const dzLo = this.bridgeDeckAtProj(br, Math.max(0, projC - 0.95));
      const dzHi = this.bridgeDeckAtProj(br, Math.min(br.len, projC + 0.95));
      let maxDz = dzLo > dzC ? (dzLo > dzHi ? dzLo : dzHi) : dzC > dzHi ? dzC : dzHi;
      if (Math.abs(projC - br.len * 0.5) <= 1.05) {
        const dzCrest = br.baseZ + 0.25 + br.arch;
        if (dzCrest > maxDz) maxDz = dzCrest;
      }
      if (bestZ >= maxDz + 0.005) continue;
      if (!hasTrig) {
        const th = heading + Math.PI * 0.5;
        if (!Object.is(th, this.thKey)) {
          this.thKey = th;
          this.thCos = Math.cos(th);
          this.thSin = Math.sin(th);
        }
        cs = this.thCos;
        sn = this.thSin;
        if (hasExactPhase) exactSin = Math.sin(gPhase!);
        hasTrig = true;
      }
      const x0 = br.x0;
      const y0 = br.y0;
      const dx = br.dx;
      const dy = br.dy;
      const len = br.len;
      const hwPad = br.innerHW;
      const deckThickPad = br.deckThick + 0.02;
      const baseZ = br.baseZ;
      const minProj = nearAbutment ? -RAMP_M : 0;
      const maxProj = nearAbutment ? len + RAMP_M : len;
      const dzEdge = baseZ + 0.253;
      const vList = rz >= maxDz - 0.25 && this.soleVerts.length > 0 ? soleVerts : restVerts;
      for (let k = 0; k < vList.length; k += 3) {
        const vx = vList[k];
        const vy = vList[k + 1];
        const vz = vList[k + 2];
        const wx = rx + (cs * vx + sn * vz) * s;
        const wy = ry + (sn * vx - cs * vz) * s;
        const proj = ((wx - x0) * dx + (wy - y0) * dy) * invL;
        if (proj <= minProj || proj >= maxProj) continue;
        const perp = Math.abs(-(wx - x0) * dy + (wy - y0) * dx) * invL;
        if (perp > hwPad) continue;
        let need: number;
        if (proj > 0 && proj < len) {
          const dz = this.bridgeDeckAtProj(br, proj);
          if (!nearAbutment && refHigh + vy * s < dz - deckThickPad) continue;
          need = dz + 0.003 - vy * s;
        } else {
          const tR = proj <= 0 ? (proj + RAMP_M) / RAMP_M : (len + RAMP_M - proj) / RAMP_M;
          if (!nearAbutment && refHigh + vy * s < dzEdge - deckThickPad) continue;
          need = baseZ + (dzEdge - baseZ) * tR - vy * s;
        }
        if (need > bestZ) bestZ = need;
      }
      const segL = len / br.segs;
      const restProjRateZ = ((sn * dx - cs * dy) * invL) * s;
      const nearRestSeam =
        projC > -0.35 &&
        projC < len + 0.35 &&
        Math.abs(restProjRateZ) > 1e-4 &&
        Math.abs(projC - Math.round(projC / segL) * segL) <= 0.35;
      if (nearRestSeam) {
        const vy = this.minSoleY;
        for (let sb = 0; sb < 2; sb += 1) {
          const bounds = sb === 0 ? this.soleLBounds : this.soleRBounds;
          if (!bounds) continue;
          const sz0 = bounds[2];
          const sz1 = bounds[3];
          for (let ei = 0; ei < 2; ei += 1) {
            const sx = bounds[ei];
            const baseWx = rx + cs * sx * s;
            const baseWy = ry + sn * sx * s;
            const p0 = ((baseWx - x0) * dx + (baseWy - y0) * dy) * invL;
            const pA = p0 + sz0 * restProjRateZ;
            const pB = p0 + sz1 * restProjRateZ;
            const pLo = pA < pB ? pA : pB;
            const pHi = pA > pB ? pA : pB;
            const kStart = Math.max(1, Math.ceil(pLo / segL));
            const kEnd = Math.min(br.segs - 1, Math.floor(pHi / segL));
            for (let k = kStart; k <= kEnd; k += 1) {
              const zSeam = (k * segL - p0) / restProjRateZ;
              if (zSeam <= sz0 || zSeam >= sz1) continue;
              const wx = rx + (cs * sx + sn * zSeam) * s;
              const wy = ry + (sn * sx - cs * zSeam) * s;
              const proj = ((wx - x0) * dx + (wy - y0) * dy) * invL;
              if (proj <= minProj || proj >= maxProj) continue;
              const perp = Math.abs(-(wx - x0) * dy + (wy - y0) * dx) * invL;
              if (perp > hwPad) continue;
              const dz = this.bridgeDeckAtProj(br, proj);
              if (!nearAbutment && refHigh + vy * s < dz - deckThickPad) continue;
              const need = dz + 0.003 - vy * s;
              if (need > bestZ) bestZ = need;
            }
          }
        }
      }
      if (hasGait) {
        // At render time (exact `gPhase` known), check ONLY the actually displayed gait phase (`exactSin`) so a
        // hypothetical future stride never lifts a ground pedestrian 215 mm in 1 us before their shoes touch the bridge (R20).
        const nPhases = hasExactPhase ? 1 : 2;
        const canTouchSeam = projC > -0.65 && projC < len + 0.65;
        const vySole = this.minSoleY;
        const dySole = vySole - 0.80;
        if (!hasExactPhase && !Object.is(gAmp, this.swKey)) {
          this.swKey = gAmp;
          const swNeg = -1 * 0.44 * gAmp;
          const swPos = 1 * 0.44 * gAmp;
          this.swCosNeg = Math.cos(swNeg);
          this.swSinNeg = Math.sin(swNeg);
          this.swCosPos = Math.cos(swPos);
          this.swSinPos = Math.sin(swPos);
        }
        for (let si = 0; si < nPhases; si += 1) {
          let cL: number;
          let sPos: number;
          if (hasExactPhase) {
            const gSwing = exactSin * 0.44 * gAmp;
            cL = Math.cos(gSwing);
            sPos = Math.sin(gSwing);
          } else if (si === 0) {
            cL = this.swCosNeg;
            sPos = this.swSinNeg;
          } else {
            cL = this.swCosPos;
            sPos = this.swSinPos;
          }
          for (let k = 0; k < soleVerts.length; k += 3) {
            const vx = soleVerts[k];
            const vy = soleVerts[k + 1];
            const vz = soleVerts[k + 2];
            let ty = vy;
            let tz = vz;
            if (vy < 0.80 && Math.abs(vx) > 0.02) {
              const sL = vx < 0 ? sPos : -sPos;
              ty = Math.max(0, 0.80 + (vy - 0.80) * cL - vz * sL);
              tz = (vy - 0.80) * sL + vz * cL;
            }
            const wx = rx + (cs * vx + sn * tz) * s;
            const wy = ry + (sn * vx - cs * tz) * s;
            const proj = ((wx - x0) * dx + (wy - y0) * dy) * invL;
            if (proj <= minProj || proj >= maxProj) continue;
            const perp = Math.abs(-(wx - x0) * dy + (wy - y0) * dx) * invL;
            if (perp > hwPad) continue;
            let need: number;
            if (proj > 0 && proj < len) {
              const dz = this.bridgeDeckAtProj(br, proj);
              if (!nearAbutment && refHigh + ty * s < dz - deckThickPad) continue;
              need = dz + 0.003 - ty * s;
            } else {
              const tR = proj <= 0 ? (proj + RAMP_M) / RAMP_M : (len + RAMP_M - proj) / RAMP_M;
              if (!nearAbutment && refHigh + ty * s < dzEdge - deckThickPad) continue;
              need = baseZ + (dzEdge - baseZ) * tR - ty * s;
            }
            if (need > bestZ) bestZ = need;
          }
          // Analytic exact maxima for piecewise-linear dz(proj(z)) - ty(z)*s on left & right shoes (zero allocations, R22)
          if (canTouchSeam) {
            const projRateZ = restProjRateZ * cL;
            const checkRateZ = Math.abs(projRateZ) > 1e-4;
            for (let sb = 0; sb < 2; sb += 1) {
              const bounds = sb === 0 ? this.soleLBounds : this.soleRBounds;
              if (!bounds) continue;
              const sL = sb === 0 ? -sPos : sPos;
              const sz0 = bounds[2];
              const sz1 = bounds[3];
              if (Math.abs(sL) > 1e-4) {
                const zK = (0.80 * (1 - cL)) / sL;
                if (zK > sz0 && zK < sz1) {
                  const tz = dySole * sL + zK * cL;
                  for (let ei = 0; ei < 2; ei += 1) {
                    const sx = bounds[ei];
                    const wx = rx + (cs * sx + sn * tz) * s;
                    const wy = ry + (sn * sx - cs * tz) * s;
                    const proj = ((wx - x0) * dx + (wy - y0) * dy) * invL;
                    if (proj <= minProj || proj >= maxProj) continue;
                    const perp = Math.abs(-(wx - x0) * dy + (wy - y0) * dx) * invL;
                    if (perp > hwPad) continue;
                    let need: number;
                    if (proj > 0 && proj < len) {
                      const dz = this.bridgeDeckAtProj(br, proj);
                      if (!nearAbutment && refHigh < dz - deckThickPad) continue;
                      need = dz + 0.003;
                    } else {
                      const tR = proj <= 0 ? (proj + RAMP_M) / RAMP_M : (len + RAMP_M - proj) / RAMP_M;
                      if (!nearAbutment && refHigh < dzEdge - deckThickPad) continue;
                      need = baseZ + (dzEdge - baseZ) * tR;
                    }
                    if (need > bestZ) bestZ = need;
                  }
                }
              }
              if (checkRateZ) {
                const dzBase = dySole * sL;
                for (let ei = 0; ei < 2; ei += 1) {
                  const sx = bounds[ei];
                  const baseWx = rx + (cs * sx + sn * dzBase) * s;
                  const baseWy = ry + (sn * sx - cs * dzBase) * s;
                  const p0 = ((baseWx - x0) * dx + (baseWy - y0) * dy) * invL;
                  const pA = p0 + sz0 * projRateZ;
                  const pB = p0 + sz1 * projRateZ;
                  const pLo = pA < pB ? pA : pB;
                  const pHi = pA > pB ? pA : pB;
                  const kStart = Math.max(1, Math.ceil(pLo / segL));
                  const kEnd = Math.min(br.segs - 1, Math.floor(pHi / segL));
                  for (let k = kStart; k <= kEnd; k += 1) {
                    const zSeam = (k * segL - p0) / projRateZ;
                    if (zSeam <= sz0 || zSeam >= sz1) continue;
                    const ty = Math.max(0, 0.80 + dySole * cL - zSeam * sL);
                    const tz = dzBase + zSeam * cL;
                    const wx = rx + (cs * sx + sn * tz) * s;
                    const wy = ry + (sn * sx - cs * tz) * s;
                    const proj = ((wx - x0) * dx + (wy - y0) * dy) * invL;
                    if (proj <= minProj || proj >= maxProj) continue;
                    const perp = Math.abs(-(wx - x0) * dy + (wy - y0) * dx) * invL;
                    if (perp > hwPad) continue;
                    const dz = this.bridgeDeckAtProj(br, proj);
                    if (!nearAbutment && refHigh + ty * s < dz - deckThickPad) continue;
                    const need = dz + 0.003 - ty * s;
                    if (need > bestZ) bestZ = need;
                  }
                }
              }
            }
          }
        }
      }
    }
    return bestZ;
  }

  private classifySolidCell(gx: number, gy: number): number {
    if (gx < 0 || gx >= this.solidCols || gy < 0 || gy >= this.solidRows) return 3;
    const idx = gy * this.solidCols + gx;
    const state = this.solidGrid[idx];
    if (state !== 0) return state;
    const inside = this.isOnSolidLandExact(
      this.solidOriginX + (gx + 0.5) * SOLID_CELL,
      this.solidOriginY + (gy + 0.5) * SOLID_CELL,
    );
    const next = inside ? 2 : 3;
    this.solidGrid[idx] = next;
    return next;
  }

  /** True iff the ENTIRE square `[x - r, x + r] × [y - r, y + r]` sits strictly inside non-boundary solid land (exact O(1), R22). */
  private isSolidDisk(x: number, y: number, r: number): boolean {
    if (!this.hasSupportIndex) return true;
    const gx0 = Math.floor((x - r - this.solidOriginX) / SOLID_CELL);
    const gx1 = Math.floor((x + r - this.solidOriginX) / SOLID_CELL);
    const gy0 = Math.floor((y - r - this.solidOriginY) / SOLID_CELL);
    const gy1 = Math.floor((y + r - this.solidOriginY) / SOLID_CELL);
    for (let gy = gy0; gy <= gy1; gy += 1) {
      for (let gx = gx0; gx <= gx1; gx += 1) {
        if (this.classifySolidCell(gx, gy) !== 2) return false;
      }
    }
    return true;
  }

  /** True iff `(x, y)` sits on solid island stone outside every canal cutout (ignores overhead bridges). */
  private isOnSolidLand(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    if (this.solidCols > 0) {
      const state = this.classifySolidCell(
        Math.floor((x - this.solidOriginX) / SOLID_CELL),
        Math.floor((y - this.solidOriginY) / SOLID_CELL),
      );
      if (state === 2) return true;
      if (state === 3) return false;
    }
    return this.isOnSolidLandExact(x, y);
  }

  private isOnSolidLandExact(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    const key = cellKey(Math.floor(x / GRID_CELL), Math.floor(y / GRID_CELL));
    const iList = this.islandGrid.get(key);
    if (!iList) return false;
    let inIsland = false;
    for (let i = 0; i < iList.length; i += 1) {
      const ib = iList[i];
      if (x < ib.minX || x > ib.maxX || y < ib.minY || y > ib.maxY) continue;
      if (!pointInIndexedRing(x, y, ib.outer)) continue;
      let inHole = false;
      for (let h = 0; h < ib.holes.length; h += 1) {
        if (pointInIndexedRing(x, y, ib.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) {
        inIsland = true;
        break;
      }
    }
    if (!inIsland) return false;
    const cList = this.cutoutGrid.get(key);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const cb = cList[i];
        if (x < cb.minX || x > cb.maxX || y < cb.minY || y > cb.maxY) continue;
        if (!pointInIndexedRing(x, y, cb.outer)) continue;
        let inHole = false;
        for (let h = 0; h < cb.holes.length; h += 1) {
          if (pointInIndexedRing(x, y, cb.holes[h])) {
            inHole = true;
            break;
          }
        }
        if (!inHole) return false;
      }
    }
    return true;
  }

  /** Exact rendered walkable elevation at `(x, y)`: piecewise-linear bridge deck -> deployed passerella -> stone (F32).
   *  When `maxDeckZ` is supplied and solid stone exists beneath `(x, y)`, overhead bridge overpasses above `maxDeckZ`
   *  are ignored so ground-level fondamenta walkers pass smoothly UNDER high bridges without 4+ m vertical teleports! */
  private surfaceAt(x: number, y: number, passerelleDeployed: boolean, maxDeckZ = Infinity): number {
    const d = this.deckZAt(x, y, maxDeckZ);
    const pz = passerelleDeployed ? this.passerellaZAt(x, y) : -Infinity;
    if (d > -Infinity && pz > -Infinity) {
      if (pz >= d) return pz;
      if (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(pz - maxDeckZ) < Math.abs(d - maxDeckZ)) {
        return pz;
      }
      return d;
    }
    if (d > -Infinity) return d;
    if (pz > -Infinity) return pz;
    return groundZ(x, y);
  }

  /** Verify center AND every single decoded low shoe/wheel vertex sits strictly on solid stone or a rendered bridge deck
   *  with tight vertical coherence across all low vertices (<= maxSpread m, never straddling a bridge-end cliff, F32). */
  private isModelSupported(
    rx: number,
    ry: number,
    heading: number,
    s: number,
    verts: readonly number[],
    contactVerts: readonly number[],
    passerelleDeployed: boolean,
    maxSpread = 0.11,
    pitch = 0,
    maxDeckZ = Infinity,
  ): boolean {
    if (!this.hasSupportIndex) return true;
    const nearBridge = this.isNearBridge(rx, ry, 1.0);
    const nearPass = passerelleDeployed && this.isNearPasserella(rx, ry, 0.85);
    // Exact O(1) solid-interior fast path when far from bridges and shorelines (R22)
    const reach = (verts === this.shoeVerts ? this.maxShoeReach : this.maxCartReach) * s;
    const solidInterior = !nearBridge && this.isSolidDisk(rx, ry, reach);
    if (solidInterior && !nearPass) {
      return true;
    }
    // 1. Verify EVERY low model vertex sits horizontally on solid stone or bridge clear carriageway
    //    AND full 3D body clears every solid stone/timber bridge parapet wall at deck/abutment level (R17).
    // The centre checks below read neither `pitch` nor `maxSpread`, so a pose they reject is rejected for
    // every pitch and spread (`supFailKind` 1); the vertex loops and trigonometry only run past them.
    if (nearBridge) {
      if (!this.isSupportedPoint(rx, ry)) {
        this.supFailKind = 1;
        return false;
      }
      const isPerson = verts === this.shoeVerts;
      const rawEstZ = this.surfaceAt(rx, ry, passerelleDeployed, maxDeckZ);
      const estZ =
        isPerson && this.deckZAt(rx, ry, maxDeckZ) > -Infinity
          ? Math.min(rawEstZ + 0.24, this.minBridgeClearZ(rx, ry, rawEstZ, heading, s))
          : rawEstZ;
      if (this.hitsBridgeParapet(rx, ry, estZ, heading, s, isPerson, 0, 0.015)) {
        this.supFailKind = 1;
        return false;
      }
    } else if (!solidInterior && !this.isOnSolidLand(rx, ry)) {
      this.supFailKind = 1;
      return false;
    }
    const theta = heading + Math.PI / 2;
    if (!Object.is(theta, this.thKey)) {
      this.thKey = theta;
      this.thCos = Math.cos(theta);
      this.thSin = Math.sin(theta);
    }
    const cT = this.thCos;
    const sT = this.thSin;
    // cos(+0) is exactly 1 and sin(+0) exactly +0.
    const flat = Object.is(pitch, 0);
    const cP = flat ? 1 : Math.cos(pitch);
    const sP = flat ? 0 : Math.sin(pitch);
    if (nearBridge) {
      for (let i = 0; i < verts.length; i += 3) {
        const lx0 = verts[i] * s;
        const ly0 = verts[i + 1] * s;
        const lz0 = verts[i + 2] * s;
        const lz = ly0 * sP + lz0 * cP;
        const vx = rx + lx0 * cT + lz * sT;
        const vy = ry + lx0 * sT - lz * cT;
        if (!this.isSupportedPoint(vx, vy)) {
          this.supFailKind = 2;
          return false;
        }
      }
    } else if (!solidInterior) {
      for (let i = 0; i < verts.length; i += 3) {
        const lx0 = verts[i] * s;
        const ly0 = verts[i + 1] * s;
        const lz0 = verts[i + 2] * s;
        const lz = ly0 * sP + lz0 * cP;
        const vx = rx + lx0 * cT + lz * sT;
        const vy = ry + lx0 * sT - lz * cT;
        if (!this.isOnSolidLand(vx, vy)) {
          this.supFailKind = 2;
          return false;
        }
      }
    }
    // Fast path for flat paving far from bridges and passerelle (stone gradient < 0.005 m across a 0.35 m shoe, R22!)
    if (!nearBridge && !nearPass) {
      return true;
    }
    // Continuous sloped bridge-deck path: when center and every low vertex sit on the SAME sloped bridge deck,
    // verify vertical coherence against the deck's exact tangent plane (<= 0.08 m) instead of a flat horizontal
    // 0.10 m cap, which rejected 25-deg arched Venetian footbridges and hurled walkers 3.6 m off the bridge (F32, R17)!
    const rawDeck = nearBridge ? this.deckInfoAt(rx, ry, maxDeckZ) : null;
    const rawPass = nearPass ? this.passerellaInfoAt(rx, ry) : null;
    const usePass =
      rawPass !== null &&
      (rawDeck === null ||
        rawPass.z >= rawDeck.z ||
        (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(rawPass.z - maxDeckZ) < Math.abs(rawDeck.z - maxDeckZ)));
    const centerDeck = usePass ? null : rawDeck;
    const centerPass = usePass ? rawPass : null;
    const centerPlane = centerDeck ?? centerPass;
    if (centerPlane) {
      let allOnDeck = true;
      for (let i = 0; i < verts.length; i += 3) {
        const lx0 = verts[i] * s;
        const ly0 = verts[i + 1] * s;
        const lz0 = verts[i + 2] * s;
        const lz = ly0 * sP + lz0 * cP;
        const vx = rx + lx0 * cT + lz * sT;
        const vy = ry + lx0 * sT - lz * cT;
        const vz = centerDeck ? this.deckZAt(vx, vy, maxDeckZ) : this.passerellaZAt(vx, vy);
        if (vz === -Infinity) {
          allOnDeck = false;
          break;
        }
        const planeZ = centerPlane.z - (centerPlane.nx * (vx - rx) - centerPlane.nz * (vy - ry)) / Math.max(0.2, centerPlane.ny);
        if (Math.abs(vz - planeZ) > 0.12) {
          allOnDeck = false;
          break;
        }
      }
      if (allOnDeck) return true;
    }
    // 2. Verify vertical coherence strictly across bottom-most sole/wheel contact vertices (never mixing shins/handles!)
    const check = contactVerts.length > 0 ? contactVerts : verts;
    let minReq = Infinity;
    let maxReq = -Infinity;
    for (let i = 0; i < check.length; i += 3) {
      const lx0 = check[i] * s;
      const ly0 = check[i + 1] * s;
      const lz0 = check[i + 2] * s;
      const ly = ly0 * cP - lz0 * sP;
      const lz = ly0 * sP + lz0 * cP;
      const vx = rx + lx0 * cT + lz * sT;
      const vy = ry + lx0 * sT - lz * cT;
      const surf = this.surfaceAt(vx, vy, passerelleDeployed, maxDeckZ);
      const req = surf - ly;
      if (req < minReq) minReq = req;
      if (req > maxReq) maxReq = req;
    }
    if (maxReq - minReq > maxSpread) {
      this.supFailKind = 3;
      return false;
    }
    // 3. Also ensure NO higher low-body vertex (e.g. shin/ankle/chassis) penetrates a higher bridge/passerella step
    //    above the grounded sole/wheel plane (prevents a shin clipping a bridge abutment and levitating soles, F32!).
    for (let i = 0; i < verts.length; i += 3) {
      const lx0 = verts[i] * s;
      const ly0 = verts[i + 1] * s;
      const lz0 = verts[i + 2] * s;
      const ly = ly0 * cP - lz0 * sP;
      const lz = ly0 * sP + lz0 * cP;
      const vx = rx + lx0 * cT + lz * sT;
      const vy = ry + lx0 * sT - lz * cT;
      const surf = this.surfaceAt(vx, vy, passerelleDeployed, maxDeckZ);
      if (maxReq + ly < surf - 0.008) {
        this.supFailKind = 2;
        return false;
      }
    }
    return true;
  }

  /** One handcart pose test: flat first, then pitched along the local slope. Returns whether the pose is supported
   *  (pitch in `cartTryPitch`); on failure `cartTrySpreadDep` says whether a wider `spread` could change the answer. */
  private tryCartPose(tx: number, ty: number, th: number, spread: number, passerelleDeployed: boolean): boolean {
    if (this.isModelSupported(tx, ty, th, 1.2, this.cartVerts, this.wheelVerts, passerelleDeployed, spread, 0)) {
      this.cartTryPitch = 0;
      return true;
    }
    const flatFail = this.supFailKind;
    if (flatFail === 1) {
      // Rejected at the centre: the pitched retry runs the same centre checks and fails the same way.
      this.cartTrySpreadDep = false;
      return false;
    }
    const pt = this.cartPitchAt(tx, ty, th, passerelleDeployed);
    if (Math.abs(pt) > 0.01) {
      if (this.isModelSupported(tx, ty, th, 1.2, this.cartVerts, this.wheelVerts, passerelleDeployed, spread, pt)) {
        this.cartTryPitch = pt;
        return true;
      }
      this.cartTrySpreadDep = flatFail === 3 || this.supFailKind === 3;
    } else {
      this.cartTrySpreadDep = flatFail === 3;
    }
    return false;
  }

  /** Exact piecewise-linear rendered bridge deck top elevation & Three.js unit upward normal at `(x, y)` (F32).
   *  `targetZ`: `Infinity` = highest deck; `-1e9` = ground-only mode (never grab overhead bridges above ground paving);
   *  finite bridge elevation = pick the deck closest to `targetZ` (within `±0.65 m` when on land, or closest overall over water)
   *  so overlapping Venetian bridges (e.g. Ponte del Prefetto beside Ponte Papadopoli) NEVER cross-snap walkers! */
  private deckInfoAt(x: number, y: number, targetZ = Infinity): { z: number; nx: number; ny: number; nz: number } | null {
    if (!this.hasSupportIndex) return null;
    const bList = this.bridgesAtCell(x, y);
    if (!bList) return null;
    const groundOnly = targetZ < -1e6;
    const useTarget = Number.isFinite(targetZ) && !groundOnly;
    let bestMatch: { z: number; nx: number; ny: number; nz: number } | null = null;
    let bestMatchErr = Infinity;
    let bestFallback: { z: number; nx: number; ny: number; nz: number } | null = null;
    let bestFallbackScore = Infinity;
    const makeInfo = (br: (typeof bList)[number], z: number, z0: number, z1: number) => {
      const segLen = br.len / br.segs;
      const slope = segLen > 1e-4 ? (z1 - z0) / segLen : 0;
      const ux = br.dx * br.invLen;
      const uy = br.dy * br.invLen;
      const inv = 1 / Math.hypot(-slope * ux, 1, slope * uy);
      return { z, nx: -slope * ux * inv, ny: inv, nz: slope * uy * inv };
    };
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) * br.invLen;
      if (proj < 0 || proj > br.len) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) * br.invLen;
      if (perp <= br.halfW) {
        const u = proj * br.invLen;
        const segF = u * br.segs;
        const i0 = segF >= br.segs ? br.segs - 1 : Math.floor(segF);
        const z0 = br.segZ[i0];
        const z1 = br.segZ[i0 + 1];
        const z = z0 + (z1 - z0) * (segF - i0);
        if (groundOnly) {
          const gErr = Math.abs(z - groundZ(x, y));
          if (gErr <= 0.35 && gErr < bestFallbackScore) {
            bestFallbackScore = gErr;
            bestFallback = makeInfo(br, z, z0, z1);
          }
        } else if (useTarget) {
          const err = Math.abs(z - targetZ);
          if (err <= 0.65 && err < bestMatchErr) {
            bestMatchErr = err;
            bestMatch = makeInfo(br, z, z0, z1);
          }
          if (err < bestFallbackScore) {
            bestFallbackScore = err;
            bestFallback = makeInfo(br, z, z0, z1);
          }
        } else if (!bestMatch || z > bestMatch.z) {
          bestMatch = makeInfo(br, z, z0, z1);
        }
      }
    }
    if (groundOnly) return bestFallback && !this.isOnSolidLand(x, y) ? bestFallback : null;
    if (bestMatch) return bestMatch;
    if (!bestFallback) return null;
    if (useTarget && this.isOnSolidLand(x, y)) return null;
    return bestFallback;
  }

  /** Zero-allocation exact piecewise-linear rendered bridge deck top elevation at `(x, y)` matching bridges.ts triangles (F32, R22). */
  private deckZAt(x: number, y: number, targetZ = Infinity): number {
    if (!this.hasSupportIndex) return -Infinity;
    const bList = this.bridgesAtCell(x, y);
    if (!bList) return -Infinity;
    const groundOnly = targetZ < -1e6;
    const useTarget = Number.isFinite(targetZ) && !groundOnly;
    let bestMatch = -Infinity;
    let bestMatchErr = Infinity;
    let bestFallback = -Infinity;
    let bestFallbackScore = Infinity;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) * br.invLen;
      if (proj < 0 || proj > br.len) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) * br.invLen;
      if (perp <= br.halfW) {
        const segF = proj * br.invLen * br.segs;
        const i0 = segF >= br.segs ? br.segs - 1 : Math.floor(segF);
        const z0 = br.segZ[i0];
        const z = z0 + (br.segZ[i0 + 1] - z0) * (segF - i0);
        if (groundOnly) {
          const gErr = Math.abs(z - groundZ(x, y));
          if (gErr <= 0.35 && gErr < bestFallbackScore) {
            bestFallbackScore = gErr;
            bestFallback = z;
          }
        } else if (useTarget) {
          const err = Math.abs(z - targetZ);
          if (err <= 0.65 && err < bestMatchErr) {
            bestMatchErr = err;
            bestMatch = z;
          }
          if (err < bestFallbackScore) {
            bestFallbackScore = err;
            bestFallback = z;
          }
        } else if (z > bestMatch) {
          bestMatch = z;
        }
      }
    }
    if (groundOnly) return bestFallback > -Infinity && !this.isOnSolidLand(x, y) ? bestFallback : -Infinity;
    if (bestMatch > -Infinity) return bestMatch;
    if (bestFallback === -Infinity) return -Infinity;
    if (useTarget && this.isOnSolidLand(x, y)) return -Infinity;
    return bestFallback;
  }

  /** Exact local upward unit normal in Three.js `(X, Y_up, Z = -mapY)` space so contact shadows hug sloped bridges & ramps (F32). */
  private surfaceNormalAt(x: number, y: number, passerelleDeployed: boolean, maxDeckZ = Infinity): [number, number, number] {
    const info = this.deckInfoAt(x, y, maxDeckZ);
    const pInfo = passerelleDeployed ? this.passerellaInfoAt(x, y) : null;
    if (info && pInfo) {
      if (pInfo.z >= info.z) return [pInfo.nx, pInfo.ny, pInfo.nz];
      if (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(pInfo.z - maxDeckZ) < Math.abs(info.z - maxDeckZ)) {
        return [pInfo.nx, pInfo.ny, pInfo.nz];
      }
      return [info.nx, info.ny, info.nz];
    }
    if (info) return [info.nx, info.ny, info.nz];
    if (pInfo) return [pInfo.nx, pInfo.ny, pInfo.nz];
    return [0, 1, 0];
  }

  /** Exact rendered Acqua Alta timber passerella height & unit upward normal at `(x, y)` (flat deck, corner disk, or sloped ramp). */
  private passerellaInfoAt(x: number, y: number, pad = 0.005): { z: number; nx: number; ny: number; nz: number } | null {
    const idx = this.structCellIdx(x, y);
    if (idx < 0 || (this.structMask[idx] & 2) === 0) return null;
    const endTol = pad < 0 ? -pad : 0;
    const pList = this.passCells[idx];
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX - endTol || x > seg.maxX + endTol || y < seg.minY - endTol || y > seg.maxY + endTol) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj < -endTol || proj > seg.len + endTol) continue;
        const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
        if (perp <= PASSERELLA_HALF_W - pad) return { z: PASSERELLA_DECK_H, nx: 0, ny: 1, nz: 0 };
      }
    }
    const cList = this.cornerCells[idx];
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        // Inscribed radius of 16-gon = r * cos(pi/16) ~= 0.98078 * r
        const effR = c.r * 0.9807 - pad;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= effR * effR) return { z: PASSERELLA_DECK_H, nx: 0, ny: 1, nz: 0 };
      }
    }
    const rList = this.rampCells[idx];
    if (rList) {
      let best: { z: number; nx: number; ny: number; nz: number } | null = null;
      for (let i = 0; i < rList.length; i += 1) {
        const r = rList[i];
        if (x < r.minX - endTol || x > r.maxX + endTol || y < r.minY - endTol || y > r.maxY + endTol) continue;
        const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
        if (proj < -endTol || proj > r.len + endTol) continue;
        const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
        if (perp <= PASSERELLA_HALF_W - pad) {
          const u = Math.max(0, Math.min(1, proj / r.len));
          const z = rampZAtU(r, u);
          if (!best || z > best.z) {
            if (u <= r.flatFrac) {
              best = { z, nx: 0, ny: 1, nz: 0 };
            } else {
              const slopeLen = Math.max(0.1, r.len * (1 - r.flatFrac));
              const slope = (r.zB - r.zA) / slopeLen;
              const ux = r.dx / r.len;
              const uy = r.dy / r.len;
              const inv = 1 / Math.hypot(-slope * ux, 1, slope * uy);
              best = { z, nx: -slope * ux * inv, ny: inv, nz: slope * uy * inv };
            }
          }
        }
      }
      if (best) return best;
    }
    return null;
  }

  /** Zero-allocation rendered Acqua Alta timber passerella elevation at `(x, y)` (R22). */
  private passerellaZAt(x: number, y: number, pad = 0.005): number {
    const idx = this.structCellIdx(x, y);
    if (idx < 0 || (this.structMask[idx] & 2) === 0) return -Infinity;
    const endTol = pad < 0 ? -pad : 0;
    const pList = this.passCells[idx];
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX - endTol || x > seg.maxX + endTol || y < seg.minY - endTol || y > seg.maxY + endTol) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj < -endTol || proj > seg.len + endTol) continue;
        const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
        if (perp <= PASSERELLA_HALF_W - pad) return PASSERELLA_DECK_H;
      }
    }
    const cList = this.cornerCells[idx];
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        const effR = c.r * 0.9807 - pad;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= effR * effR) return PASSERELLA_DECK_H;
      }
    }
    const rList = this.rampCells[idx];
    if (rList) {
      let best = -Infinity;
      for (let i = 0; i < rList.length; i += 1) {
        const r = rList[i];
        if (x < r.minX - endTol || x > r.maxX + endTol || y < r.minY - endTol || y > r.maxY + endTol) continue;
        const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
        if (proj < -endTol || proj > r.len + endTol) continue;
        const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
        if (perp <= PASSERELLA_HALF_W - pad) {
          const u = Math.max(0, Math.min(1, proj / r.len));
          const z = rampZAtU(r, u);
          if (z > best) best = z;
        }
      }
      if (best > -Infinity) return best;
    }
    return -Infinity;
  }

  private isOnPasserella(x: number, y: number, pad = 0.005): boolean {
    return this.passerellaZAt(x, y, pad) > -Infinity;
  }

  private isOnPasserellaRamp(x: number, y: number): boolean {
    const idx = this.structCellIdx(x, y);
    if (idx < 0 || (this.structMask[idx] & 2) === 0) return false;
    const rList = this.rampCells[idx];
    if (!rList) return false;
    const topZ = this.passerellaZAt(x, y);
    for (let i = 0; i < rList.length; i += 1) {
      const r = rList[i];
      if (x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) continue;
      const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
      if (proj < -0.05 || proj > r.len + 0.05) continue;
      const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
      if (perp <= PASSERELLA_HALF_W + 0.15) {
        const u = Math.max(0, Math.min(1, proj / r.len));
        const rZ = rampZAtU(r, u);
        if (topZ <= rZ + 0.05) return true;
      }
    }
    return false;
  }

  /** True iff a point AND a 5-point cross of radius `r` sit inside the union of passerella segments (guards open ends & V-wedge bends!). */
  private isSafelyOnPasserella(x: number, y: number, r = 0.03): boolean {
    // Fast convex interior check: if inside any single segment or corner disk with full margin r+0.005, all 5 cross pts are guaranteed inside!
    const idx = this.structCellIdx(x, y);
    if (idx < 0 || (this.structMask[idx] & 2) === 0) return false;
    const margin = r + 0.005;
    const pList = this.passCells[idx];
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX || x > seg.maxX || y < seg.minY || y > seg.maxY) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj >= margin && proj <= seg.len - margin) {
          const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
          if (perp <= PASSERELLA_HALF_W - margin) return true;
        }
      }
    }
    const cList = this.cornerCells[idx];
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        const effR = c.r * 0.9807 - margin;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= effR * effR) return true;
      }
    }
    return (
      this.isOnPasserella(x, y) &&
      this.isOnPasserella(x + r, y) &&
      this.isOnPasserella(x - r, y) &&
      this.isOnPasserella(x, y + r) &&
      this.isOnPasserella(x, y - r)
    );
  }

  private isNearPasserella(x: number, y: number, pad = 2.5): boolean {
    const idx = this.structCellIdx(x, y);
    if (idx < 0 || (this.structMask[idx] & 2) === 0) return false;
    const pList = this.passCells[idx];
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX - pad || x > seg.maxX + pad || y < seg.minY - pad || y > seg.maxY + pad) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj < -pad || proj > seg.len + pad) continue;
        const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
        if (perp <= PASSERELLA_HALF_W + pad) return true;
      }
    }
    const cList = this.cornerCells[idx];
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        const rPad = c.r + pad;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= rPad * rPad) return true;
      }
    }
    const rList = this.rampCells[idx];
    if (rList) {
      for (let i = 0; i < rList.length; i += 1) {
        const r = rList[i];
        if (x < r.minX - pad || x > r.maxX + pad || y < r.minY - pad || y > r.maxY + pad) continue;
        const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
        if (proj < -pad || proj > r.len + pad) continue;
        const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
        if (perp <= PASSERELLA_HALF_W + pad) return true;
      }
    }
    return false;
  }

  private isNearBridge(x: number, y: number, pad = 2.5): boolean {
    const bList = this.bridgesAtCell(x, y);
    if (!bList) return false;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX - pad || x > br.maxX + pad || y < br.minY - pad || y > br.maxY + pad) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) * br.invLen;
      if (proj < -pad || proj > br.len + pad) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) * br.invLen;
      if (perp <= br.halfW + pad) return true;
    }
    return false;
  }

  /** True iff ANY physical bridge deck or deployed passerella slab intersects `[wz - 0.002, wz + 0.72]` at `(x, y)`
   *  (catches lower bridge abutments even when a higher overlapping bridge sits 2 m overhead!). */
  private hasLowObstacleAt(x: number, y: number, wz: number, passerelleDeployed: boolean): boolean {
    if (passerelleDeployed) {
      const pz = this.passerellaZAt(x, y, -0.025);
      if (pz > wz - 0.002 && pz - wz <= 0.78) return true;
    }
    const bList = this.bridgesAtCell(x, y);
    if (!bList) return false;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) * br.invLen;
      if (proj < -0.02 || proj > br.len + 0.02) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) * br.invLen;
      if (perp > br.halfW + 0.02) continue;
      const z = this.bridgeDeckAtProj(br, proj);
      if (z > wz - 0.006 && z - wz <= 0.72) return true;
    }
    return false;
  }

  private isNearGroundStep(x: number, y: number, z: number): boolean {
    const r = 0.65;
    return (
      Math.abs(groundZ(x + r, y + r) - z) > 0.005 ||
      Math.abs(groundZ(x - r, y + r) - z) > 0.005 ||
      Math.abs(groundZ(x + r, y - r) - z) > 0.005 ||
      Math.abs(groundZ(x - r, y - r) - z) > 0.005
    );
  }

  /** Map a person's simulation height `simZ` to a `deckInfoAt` target: ground walkers get `-1e9` (ground-only,
   *  never grabbing overhead bridges), while bridge walkers pass `simZ` to lock onto their exact bridge deck. */
  private bridgeTargetFor(x: number, y: number, simZ: number, passerelleDeployed: boolean): number {
    const g = groundZ(x, y);
    if (simZ <= g + 0.08) return -1e9;
    if (passerelleDeployed && Math.abs(simZ - 1.48) < 0.04 && this.isOnPasserella(x, y) && !this.isNearBridge(x, y, 0.5)) {
      return -1e9;
    }
    return simZ;
  }

  /** Fit a ground contact shadow scale strictly onto the local surface (all 8 perimeter samples) so zero shadow edges float or clip (F32). */
  private fitShadowPose(
    rx: number,
    ry: number,
    shZ: number,
    shNx: number,
    shNy: number,
    shNz: number,
    s: number,
    passerelleDeployed: boolean,
    maxDeckZ = Infinity,
  ): { shScale: number; shNx: number; shNy: number; shNz: number } {
    if (!this.hasSupportIndex) return { shScale: s, shNx, shNy, shNz };
    const nearBridge = this.isNearBridge(rx, ry, 1.0);
    const nearPass = passerelleDeployed && this.isNearPasserella(rx, ry, 1.6);
    if (!nearBridge && !nearPass && !this.isNearGroundStep(rx, ry, shZ)) {
      return { shScale: s, shNx: 0, shNy: 1, shNz: 0 };
    }
    const shMaxDeckZ = maxDeckZ;
    shNormal.set(shNx, shNy, shNz);
    quat.setFromUnitVectors(yAxis, shNormal);
    for (let mi = 0; mi < SHADOW_MULTS.length; mi += 1) {
      const trySc = s * SHADOW_MULTS[mi];
      const half = 0.30 * trySc;
      let ok = true;
      for (let xi = -1; xi <= 1; xi += 1) {
        const sx = xi * half;
        for (let zi = -1; zi <= 1; zi += 1) {
          const sz = zi * half;
          pos.set(sx, 0, sz).applyQuaternion(quat);
          const wx = rx + pos.x;
          const wy = ry - pos.z;
          const wz = shZ + 0.028 + pos.y;
          if (shMaxDeckZ < -1e6 ? !this.isOnSolidLand(wx, wy) : !this.isSupportedPoint(wx, wy)) {
            ok = false;
            break;
          }
          const surf = this.surfaceAt(wx, wy, passerelleDeployed, shMaxDeckZ);
          if (wz - surf < 0.002 || wz - surf > 0.068) {
            ok = false;
            break;
          }
          // Also ensure the shadow disc never penetrates ANY adjacent low bridge abutment or timber passerella step!
          if (this.hasLowObstacleAt(wx, wy, wz, passerelleDeployed)) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (ok) return { shScale: trySc, shNx, shNy, shNz };
    }
    return { shScale: 0, shNx: 0, shNy: 1, shNz: 0 };
  }

  /** Compute the maximum GPU gait amplitude scale `[0..1]` whose exact GPU-swung sole vertices stay supported
   *  and flush with the same timber passerella, sloped bridge deck, or canal-edge paving (F32). */
  private maxGaitScaleAt(
    rx: number,
    ry: number,
    heading: number,
    s: number,
    baseZ: number,
    passerelleDeployed: boolean,
    maxDeckZ = Infinity,
    capScale = 1.0,
  ): number {
    if (capScale <= 0) return 0;
    if (!this.hasSupportIndex) return Math.min(1.0, capScale);
    const verts = this.soleVerts.length > 0 ? this.soleVerts : this.shoeVerts;
    if (verts.length === 0) return Math.min(1.0, capScale);
    const nearBridge = this.isNearBridge(rx, ry, 1.0);
    const nearPass = passerelleDeployed && this.isNearPasserella(rx, ry, 1.6);
    // Exact O(1) flat-stone interior fast path when far from bridges, passerelle, shorelines and sestiere steps (R22)
    if (!nearBridge && !nearPass && this.isSolidDisk(rx, ry, 0.72 * Math.max(1, s)) && !this.isNearGroundStep(rx, ry, baseZ)) {
      return Math.min(1.0, capScale);
    }
    if (!Object.is(heading, this.hdKey)) {
      this.hdKey = heading;
      this.hdCos = Math.cos(heading);
      this.hdSin = Math.sin(heading);
    }
    const hx = this.hdCos;
    const hy = this.hdSin;
    const cs = -hy;
    const sn = hx;
    const rawDeck = nearBridge ? this.deckInfoAt(rx, ry, maxDeckZ) : null;
    const rawPass = nearPass ? this.passerellaInfoAt(rx, ry) : null;
    const usePass =
      rawPass !== null &&
      (rawDeck === null ||
        rawPass.z >= rawDeck.z ||
        (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(rawPass.z - maxDeckZ) < Math.abs(rawDeck.z - maxDeckZ)));
    const baseDeck = usePass ? null : rawDeck;
    const basePass = usePass ? rawPass : null;
    // Exact O(1) oriented bridge-deck interior fast path: when centered strictly inside a single bridge span
    // away from both abutments and both parapets (and away from passerelle and any sibling bridge), every swung sole
    // is guaranteed to lie on `br`'s clear deck with zero parapet contact, so evaluate deck height directly in O(1) (R22)!
    if (baseDeck !== null && !nearPass) {
      const bList = this.bridgesAtCell(rx, ry);
      if (bList) {
        const sc = Math.max(1, s);
        const rFwd = Math.max(0.56, this.maxAnimZ) * sc;
        const rLat = Math.max(0.22, this.maxBodyX) * sc;
        for (let i = 0; i < bList.length; i += 1) {
          const br = bList[i];
          if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
          const invL = 1 / br.len;
          const ux = br.dx * invL;
          const uy = br.dy * invL;
          const cosA = Math.abs(hx * ux + hy * uy);
          const sinA = Math.abs(-hx * uy + hy * ux);
          const alongR = rFwd * cosA + rLat * sinA + 0.05;
          const perpR = rFwd * sinA + rLat * cosA + 0.05;
          const proj = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
          if (proj < alongR || proj > br.len - alongR) continue;
          const perp = Math.abs(-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
          if (perp > br.innerHW - perpR) continue;
          let otherNear = false;
          for (let j = 0; j < bList.length; j += 1) {
            if (j === i) continue;
            const ob = bList[j];
            if (rx >= ob.minX - 0.8 && rx <= ob.maxX + 0.8 && ry >= ob.minY - 0.8 && ry <= ob.maxY + 0.8) {
              otherNear = true;
              break;
            }
          }
          if (otherNear) continue;
          const localSlope = Math.abs((this.bridgeDeckAtProj(br, proj + 0.35) - this.bridgeDeckAtProj(br, proj - 0.35)) / 0.7);
          if (1.69 * br.arch < 0.12 * br.len * br.len && localSlope <= 0.04) return 1.0;
          // Exact single-bridge deck-slope check across all 8 gait phases (zero spatial-grid lookups!):
          // allow steep Venetian bridge stairs to take a compact natural stride (<= 5.5 cm stair-step lift via bridgeDeckFloorZ)
          // instead of freezing legs rigid on steep arches (R19)!
          const fitsSingleBr = (ampFrac: number): boolean => {
            let maxLift = 0;
            const ai = strideAmpIndex(ampFrac);
            for (let si = 0; si < BR_GAIT_SINS.length; si += 1) {
              let cL: number;
              let sPos: number;
              if (ai >= 0) {
                cL = BR_SWING[(ai * BR_GAIT_SINS.length + si) * 2];
                sPos = BR_SWING[(ai * BR_GAIT_SINS.length + si) * 2 + 1];
              } else {
                const gSwing = BR_GAIT_SINS[si] * 0.44 * ampFrac;
                cL = Math.cos(gSwing);
                sPos = Math.sin(gSwing);
              }
              for (let vi = 0; vi < verts.length; vi += 3) {
                const vx = verts[vi];
                const vy = verts[vi + 1];
                const vz = verts[vi + 2];
                let ty = vy;
                let tz = vz;
                if (vy < 0.80 && Math.abs(vx) > 0.02) {
                  const sL = vx < 0 ? sPos : -sPos;
                  ty = Math.max(0, 0.80 + (vy - 0.80) * cL - vz * sL);
                  tz = (vy - 0.80) * sL + vz * cL;
                }
                const dxV = (cs * vx + sn * tz) * s;
                const dyV = (sn * vx - cs * tz) * s;
                const fz = this.bridgeDeckAtProj(br, proj + dxV * ux + dyV * uy);
                const lift = fz + 0.003 - (baseZ + ty * s);
                if (lift > maxLift) {
                  maxLift = lift;
                  if (maxLift > 0.055) return false;
                }
              }
            }
            return true;
          };
          if (capScale >= 0.999 && fitsSingleBr(1.0)) return 1.0;
          if (capScale >= 0.719 && capScale < 0.999 && fitsSingleBr(0.72)) return 0.72;
          if (capScale >= 0.479 && capScale < 0.719 && fitsSingleBr(0.48)) return 0.48;
          if (capScale >= 0.299 && capScale < 0.479 && fitsSingleBr(0.30)) return 0.30;
          if (capScale >= 0.179 && capScale < 0.299 && fitsSingleBr(0.18)) return 0.18;
          if (!fitsSingleBr(0.10)) return 0.0;
          if (capScale < 0.179) return 0.10;
          if (capScale >= 0.479 && fitsSingleBr(0.48)) return capScale >= 0.719 && fitsSingleBr(0.72) ? 0.72 : 0.48;
          if (capScale >= 0.299 && fitsSingleBr(0.30)) return 0.30;
          return fitsSingleBr(0.18) ? 0.18 : 0.10;
        }
      }
    }
    const elevatedOnTimber = nearPass && baseDeck === null && (basePass !== null || baseZ >= 1.40);
    // O(1) oriented flat-plank interior fast path: project the actual forward gait reach (0.56*s) and
    // lateral shoe width (0.22*s) onto the plank's tangent/normal axes so lane-offset walkers along the
    // 1.85 m plank skip the 17-phase x 8-vertex x 5-point sweep with 100% mathematical exactness (R22)!
    if (
      elevatedOnTimber &&
      !nearBridge &&
      basePass !== null &&
      basePass.ny > 0.999 &&
      Math.abs(baseZ - PASSERELLA_DECK_H) < 0.04 &&
      !this.isOnPasserellaRamp(rx, ry)
    ) {
      const pIdx = this.structCellIdx(rx, ry);
      const pList = pIdx >= 0 ? this.passCells[pIdx] : undefined;
      if (pList) {
        const sc = Math.max(1, s);
        const rFwd = 0.56 * sc;
        const rLat = 0.22 * sc;
        for (let i = 0; i < pList.length; i += 1) {
          const seg = pList[i];
          if (rx < seg.minX || rx > seg.maxX || ry < seg.minY || ry > seg.maxY) continue;
          const invL = 1 / seg.len;
          const ux = seg.dx * invL;
          const uy = seg.dy * invL;
          const cosA = Math.abs(hx * ux + hy * uy);
          const sinA = Math.abs(-hx * uy + hy * ux);
          const alongR = rFwd * cosA + rLat * sinA;
          const perpR = rFwd * sinA + rLat * cosA;
          const proj = ((rx - seg.ax) * seg.dx + (ry - seg.ay) * seg.dy) * invL;
          if (proj >= alongR && proj <= seg.len - alongR) {
            const perp = Math.abs(-(rx - seg.ax) * seg.dy + (ry - seg.ay) * seg.dx) * invL;
            if (perp <= PASSERELLA_HALF_W - perpR) return s > 0.96 ? 0.72 : 1.0;
          }
        }
      }
    }
    const basePlane = baseDeck ?? basePass;
    const nearComplex = baseDeck !== null || elevatedOnTimber || nearBridge || nearPass;
    // On timber passerelle, check a dense 17-step phase sweep + 30 mm cross margin so V-wedge polyline joints
    // and open plank ends NEVER allow any intermediate gait phase to overhang by even 1 mm (Round 12)!
    const allowBridgeLift = !nearPass && (baseDeck !== null || (nearBridge && baseZ >= groundZ(rx, ry) + 0.18));
    const restBridgeZ = allowBridgeLift ? this.bridgeDeckFloorZ(rx, ry, baseZ, heading, s, 0) : baseZ;
    if (nearBridge && this.hitsBridgeParapet(rx, ry, restBridgeZ, heading, s, true, 0, 0.015)) {
      return 0.0;
    }
    const gSins: readonly number[] = elevatedOnTimber
      ? PASS_GAIT_SINS
      : nearBridge
        ? BR_GAIT_SINS
        : nearComplex
          ? COMPLEX_GAIT_SINS
          : FLAT_GAIT_SINS;
    const swing = elevatedOnTimber ? PASS_SWING : nearBridge ? BR_SWING : nearComplex ? COMPLEX_SWING : FLAT_SWING;
    const fits = (ampFrac: number): boolean => {
      const checkZ = allowBridgeLift ? this.bridgeDeckFloorZ(rx, ry, baseZ, heading, s, ampFrac) : baseZ;
      if (allowBridgeLift && checkZ - restBridgeZ > 0.055) return false;
      if (nearBridge && this.hitsBridgeParapet(rx, ry, checkZ, heading, s, true, ampFrac, 0.018, true)) {
        return false;
      }
      const ai = strideAmpIndex(ampFrac);
      for (let gi = 0; gi < gSins.length; gi += 1) {
        let cL: number;
        let sPos: number;
        if (ai >= 0) {
          cL = swing[(ai * gSins.length + gi) * 2];
          sPos = swing[(ai * gSins.length + gi) * 2 + 1];
        } else {
          const gSwing = gSins[gi] * 0.44 * ampFrac;
          cL = Math.cos(gSwing);
          sPos = Math.sin(gSwing);
        }
        for (let i = 0; i < verts.length; i += 3) {
          const vx = verts[i];
          const vy = verts[i + 1];
          const vz = verts[i + 2];
          let ty = vy;
          let tz = vz;
          if (vy < 0.80 && Math.abs(vx) > 0.02) {
            const sL = vx < 0 ? sPos : -sPos;
            ty = Math.max(0, 0.80 + (vy - 0.80) * cL - vz * sL);
            tz = (vy - 0.80) * sL + vz * cL;
          }
          const wx = rx + (cs * vx + sn * tz) * s;
          const wy = ry + (sn * vx - cs * tz) * s;
          if (!nearComplex) {
            if (!this.isOnSolidLand(wx, wy)) return false;
            if (Math.abs(groundZ(wx, wy) - baseZ) > 0.16) return false;
            continue;
          }
          const rawBrZ = nearBridge ? this.deckZAt(wx, wy, Infinity) : -Infinity;
          // When walking off-deck near a bridge abutment (baseDeck === null), forbid ANY swung shoe from poking
          // into a higher bridge deck slab (zero 1-us abutment-edge discontinuity in bridgeDeckFloorZ, R19/R20)!
          if (nearBridge && (!allowBridgeLift || baseDeck === null)) {
            if (rawBrZ > -Infinity && baseZ + ty * s >= rawBrZ - 0.55 && baseZ + ty * s < rawBrZ + 0.015) {
              return false;
            }
          }
          if (elevatedOnTimber && baseZ >= 1.05) {
            if (!this.isSafelyOnPasserella(wx, wy, 0.03)) return false;
          } else {
            if (rawBrZ === -Infinity && !this.isOnSolidLand(wx, wy)) return false;
            if (nearPass && baseZ < 1.42 && this.isOnPasserella(wx, wy, -0.02)) return false;
          }
          let fz: number;
          if (nearBridge) {
            if (maxDeckZ < -1e6) {
              const pz = nearPass ? this.passerellaZAt(wx, wy) : -Infinity;
              fz = pz > -Infinity ? pz : groundZ(wx, wy);
            } else if (!Number.isFinite(maxDeckZ)) {
              const pz = nearPass ? this.passerellaZAt(wx, wy) : -Infinity;
              fz = rawBrZ > pz ? rawBrZ : pz > -Infinity ? pz : groundZ(wx, wy);
            } else {
              fz = this.surfaceAt(wx, wy, nearPass, maxDeckZ);
            }
          } else if (nearPass) {
            const pz = this.passerellaZAt(wx, wy);
            fz = pz > -Infinity ? pz : groundZ(wx, wy);
          } else {
            fz = groundZ(wx, wy);
          }
          if (nearBridge && checkZ + ty * s < fz - (allowBridgeLift ? 0.016 : 0.002)) return false;
          if (nearPass && baseZ + ty * s - fz > 0.135) return false;
          if (basePass && basePass.ny < 0.999 && fz - baseZ > 0.04) return false;
          if (!allowBridgeLift) {
            const expZ = basePlane
              ? basePlane.z - (basePlane.nx * (wx - rx) - basePlane.nz * (wy - ry)) / Math.max(0.25, basePlane.ny)
              : baseZ;
            if (Math.abs(fz - expZ) > 0.16) return false;
          }
        }
      }
      return true;
    };
    // Fast exact search over [1.0, 0.72, 0.48, 0.30, 0.18, 0.10] capped at `capScale` (100% equivalent to min(capScale, full), R22)
    if (capScale >= 0.999 && fits(1.0)) return 1.0;
    if (capScale >= 0.719 && capScale < 0.999 && fits(0.72)) return 0.72;
    if (capScale >= 0.479 && capScale < 0.719 && fits(0.48)) return 0.48;
    if (capScale >= 0.299 && capScale < 0.479 && fits(0.30)) return 0.30;
    if (capScale >= 0.179 && capScale < 0.299 && fits(0.18)) return 0.18;
    if (!fits(0.10)) return 0.0;
    if (capScale < 0.179) return 0.10;
    if (capScale >= 0.479 && fits(0.48)) return capScale >= 0.719 && fits(0.72) ? 0.72 : 0.48;
    if (capScale >= 0.299 && fits(0.30)) return 0.30;
    return fits(0.18) ? 0.18 : 0.10;
  }

  /** Compute exact non-penetrating base elevation across ALL decoded low shoe/wheel vertices on the rendered
   *  piecewise-linear bridge deck, deployed Acqua Alta passerella, or bare stone (F32). */
  private surfaceZForModel(
    wx: number,
    wy: number,
    heading: number,
    s: number,
    verts: readonly number[],
    fallbackZ: number,
    passerelleDeployed: boolean,
    pitch = 0,
    maxDeckZ = Infinity,
  ): number {
    if (!this.hasSupportIndex) return fallbackZ;
    const flatStone = !this.isNearBridge(wx, wy, 0.9) && !(passerelleDeployed && this.isNearPasserella(wx, wy, 0.9));
    if (flatStone && pitch === 0 && verts === this.soleVerts) {
      const z0 = groundZ(wx, wy);
      if (!this.isNearGroundStep(wx, wy, z0)) return z0 - this.minSoleY * s;
    }
    let bestBase = -Infinity;
    const theta = heading + Math.PI / 2;
    if (!Object.is(theta, this.thKey)) {
      this.thKey = theta;
      this.thCos = Math.cos(theta);
      this.thSin = Math.sin(theta);
    }
    const cT = this.thCos;
    const sT = this.thSin;
    const flat = Object.is(pitch, 0);
    const cP = flat ? 1 : Math.cos(pitch);
    const sP = flat ? 0 : Math.sin(pitch);
    for (let i = 0; i < verts.length; i += 3) {
      const lx0 = verts[i] * s;
      const ly0 = verts[i + 1] * s;
      const lz0 = verts[i + 2] * s;
      const ly = ly0 * cP - lz0 * sP;
      const lz = ly0 * sP + lz0 * cP;
      const vx = wx + lx0 * cT + lz * sT;
      const vy = wy + lx0 * sT - lz * cT;
      const reqBase = (flatStone ? groundZ(vx, vy) : this.surfaceAt(vx, vy, passerelleDeployed, maxDeckZ)) - ly;
      if (reqBase > bestBase) bestBase = reqBase;
    }
    return bestBase > -Infinity ? bestBase : flatStone ? groundZ(wx, wy) : this.surfaceAt(wx, wy, passerelleDeployed, maxDeckZ);
  }

  /** Estimate longitudinal slope pitch (rad) so a pushed handcart hugs sloped Venetian bridge decks cleanly (F32). */
  private cartPitchAt(cx: number, cy: number, heading: number, passerelleDeployed: boolean): number {
    if (!Object.is(heading, this.hdKey)) {
      this.hdKey = heading;
      this.hdCos = Math.cos(heading);
      this.hdSin = Math.sin(heading);
    }
    const fdx = this.hdCos * 0.55;
    const fdy = this.hdSin * 0.55;
    const zF = this.surfaceAt(cx + fdx, cy + fdy, passerelleDeployed);
    const zB = this.surfaceAt(cx - fdx, cy - fdy, passerelleDeployed);
    const dz = zF - zB;
    if (Math.abs(dz) < 0.015) return 0;
    // In local space after Y rotation by heading + pi/2, +Z is forward (+cos h, +sin h); X rotation lifts +Z when pitch < 0!
    return Math.max(-0.58, Math.min(0.58, -Math.atan2(dz, 1.1)));
  }

  /** True iff no bridge box and (when deployed) no passerella plank, corner or ramp box lies within
   *  `OPEN_REACH + MAX_QUERY_PAD` of `(x, y)` on either axis. Every structure query reads the list of its own 16 m cell
   *  and rejects a box the query point is outside of (padded by at most `MAX_QUERY_PAD`) before anything else, so each
   *  query made within `OPEN_REACH` of `(x, y)` then answers "nothing here": no deck, no plank, not near either. */
  private isOpenPaving(x: number, y: number, passerelleDeployed: boolean): boolean {
    if (this.structCols === 0) return false;
    const r = OPEN_REACH + MAX_QUERY_PAD;
    const gx0 = Math.floor((x - r - this.structOriginX) / STRUCT_CELL);
    const gx1 = Math.floor((x + r - this.structOriginX) / STRUCT_CELL);
    const gy0 = Math.floor((y - r - this.structOriginY) / STRUCT_CELL);
    const gy1 = Math.floor((y + r - this.structOriginY) / STRUCT_CELL);
    if (gx0 < 0 || gx1 >= this.structCols || gy0 < 0 || gy1 >= this.structRows) return false;
    const want = passerelleDeployed ? 3 : 1;
    for (let gy = gy0; gy <= gy1; gy += 1) {
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const idx = gy * this.structCols + gx;
        const mask = this.structMask[idx] & want;
        if (mask === 0) continue;
        if ((mask & 1) !== 0 && boxWithin(this.bridgeCells[idx], x, y, r)) return false;
        if ((mask & 2) !== 0) {
          if (boxWithin(this.passCells[idx], x, y, r) || boxWithin(this.cornerCells[idx], x, y, r) || boxWithin(this.rampCells[idx], x, y, r)) {
            return false;
          }
        }
      }
    }
    return true;
  }

  /** The solve for someone on open paving, where every bridge and passerella query within reach is known to find
   *  nothing (see `isOpenPaving`): the general solve's arithmetic with those queries folded away. It covers the common
   *  outcome only (position accepted, level ground, straight chord over land); for anything else it returns null,
   *  having changed nothing, and the general solve decides. Otherwise it returns the updated or new cache entry. */
  private solveOnOpenPaving(
    p: Person,
    entry: CachedPose | undefined,
    s: number,
    moving: boolean,
    passerelleDeployed: boolean,
    tick: number,
    animSeconds: number,
    clampedAlpha: number,
    stepDt: number,
  ): CachedPose | null {
    const px = p.x;
    const py = p.y;
    if (this.soleVerts.length === 0 || !this.isOpenPaving(px, py, passerelleDeployed)) return null;
    const heading = p.heading;
    // bridgeTargetFor, deckInfoAt and surfaceAt at the simulation position: no deck, no plank, bare paving.
    const g = groundZ(px, py);
    const maxDeckZ = p.z <= g + 0.08 ? -1e9 : p.z;
    // The simulation's position already keeps the walker to their side of the street (`Person.laneX`, `laneY`).
    const rx = px;
    const ry = py;
    const z0 = g;
    if (!this.isModelSupported(px, py, heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, maxDeckZ)) {
      return null;
    }
    let hasPrev = false;
    if (entry !== undefined) {
      // The previous pose may lie anywhere (clock jumps), so its own bridge tests are made, not assumed.
      if (this.isNearBridge(entry.rx, entry.ry, 1.4)) return null;
      if (entry.hasPrev) {
        hasPrev = true;
        if (entry.prevOnElevated) return null;
        const midX = (entry.prevRx + rx) * 0.5;
        const midY = (entry.prevRy + ry) * 0.5;
        if (!(Math.abs(midX - px) <= OPEN_REACH && Math.abs(midY - py) <= OPEN_REACH)) return null;
        if (this.isNearBridge(entry.prevRx, entry.prevRy, 2.2)) return null;
        if (!this.isOnSolidLand(midX, midY)) return null;
      }
    }
    // isNearGroundStep: level paving within 0.65 m, so soles, shadow and stride need no fitting.
    const e1 = groundZ(rx + 0.65, ry + 0.65);
    if (Math.abs(e1 - z0) > 0.005) return null;
    const e2 = groundZ(rx - 0.65, ry + 0.65);
    if (Math.abs(e2 - z0) > 0.005) return null;
    const e3 = groundZ(rx + 0.65, ry - 0.65);
    if (Math.abs(e3 - z0) > 0.005) return null;
    const e4 = groundZ(rx - 0.65, ry - 0.65);
    if (Math.abs(e4 - z0) > 0.005) return null;
    const rz = z0 - this.minSoleY * s;
    let gaitScale = 1.0;
    if (
      moving &&
      !(
        this.isSolidDisk(rx, ry, 0.72 * Math.max(1, s)) &&
        !(Math.abs(e1 - rz) > 0.005 || Math.abs(e2 - rz) > 0.005 || Math.abs(e3 - rz) > 0.005 || Math.abs(e4 - rz) > 0.005)
      )
    ) {
      gaitScale = this.maxGaitScaleAt(rx, ry, heading, s, rz, passerelleDeployed, maxDeckZ);
    }
    const stepDistNew = entry !== undefined && hasPrev ? Math.hypot(rx - entry.prevRx, ry - entry.prevRy) : 0;
    const canWalkNow = moving && (!hasPrev || stepDistNew > 0.02 * stepDt);
    const speedAmp = canWalkNow ? Math.min(1, p.speedMs / 1.25) : 0;
    const curGaitAmp = speedAmp * gaitScale;
    const prevGaitAmp = entry !== undefined && hasPrev ? entry.prevGaitAmp : curGaitAmp;
    const tauInit = Math.PI * 2;
    const gaitFreq = 3.8 + p.speedMs * 2.4;
    const rawInitPhase = (animSeconds - clampedAlpha * stepDt) * gaitFreq + p.id * 1.37;
    const basePhase = entry !== undefined && hasPrev ? entry.prevPhase : ((rawInitPhase % tauInit) + tauInit) % tauInit;
    const endPhase = canWalkNow ? basePhase + gaitFreq * stepDt : basePhase;
    if (entry !== undefined) {
      entry.px = px;
      entry.py = py;
      entry.pz = p.z;
      entry.ph = heading;
      entry.s = s;
      entry.moving = moving;
      entry.hasCart = false;
      entry.rx = rx;
      entry.ry = ry;
      entry.rz = rz;
      entry.shZ = z0;
      entry.shNx = 0;
      entry.shNy = 1;
      entry.shNz = 0;
      entry.shScale = s;
      entry.cx = 0;
      entry.cy = 0;
      entry.cz = rz;
      entry.ch = heading;
      entry.cPitch = 0;
      entry.onElevated = false;
      entry.targetZ = maxDeckZ;
      entry.interpMode = 'linear';
      entry.curveMidX = rx;
      entry.curveMidY = ry;
      entry.zK1 = rz;
      entry.zK2 = rz;
      entry.zK3 = rz;
      entry.bridgeStep = 0;
      entry.stepT = 0;
      entry.stepZ = rz;
      entry.bsUEdge = 0;
      entry.bsZLo = rz;
      entry.bsZHi = rz;
      entry.bsTimes = null;
      entry.gaitScale = gaitScale;
      entry.curGaitAmp = curGaitAmp;
      entry.gK1 = prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.25;
      entry.gK2 = prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.50;
      entry.gK3 = prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.75;
      entry.endPhase = endPhase;
      entry.nearBridgeTick = false;
      entry.seenTick = tick;
      entry.dirty = true;
      entry.cheap = false;
      return entry;
    }
    const created: CachedPose = {
      px,
      py,
      pz: p.z,
      ph: heading,
      s,
      moving,
      hasCart: false,
      rx,
      ry,
      rz,
      shZ: z0,
      shNx: 0,
      shNy: 1,
      shNz: 0,
      shScale: s,
      cx: 0,
      cy: 0,
      cz: rz,
      ch: heading,
      cPitch: 0,
      hasPrev: false,
      prevPz: p.z,
      prevRx: rx,
      prevRy: ry,
      prevRz: rz,
      prevShZ: z0,
      prevShNx: 0,
      prevShNy: 1,
      prevShNz: 0,
      prevShScale: s,
      prevH: heading,
      prevHasCart: false,
      prevCx: 0,
      prevCy: 0,
      prevCz: rz,
      prevCh: heading,
      prevCPitch: 0,
      onElevated: false,
      prevOnElevated: false,
      targetZ: maxDeckZ,
      prevTargetZ: maxDeckZ,
      interpMode: 'linear',
      curveMidX: rx,
      curveMidY: ry,
      zK1: rz,
      zK2: rz,
      zK3: rz,
      bridgeStep: 0,
      stepT: 0,
      stepZ: rz,
      bsUEdge: 0,
      bsZLo: rz,
      bsZHi: rz,
      bsTimes: null,
      gaitScale,
      prevGaitScale: gaitScale,
      curGaitAmp,
      prevGaitAmp: curGaitAmp,
      gK1: curGaitAmp,
      gK2: curGaitAmp,
      gK3: curGaitAmp,
      prevPhase: basePhase,
      endPhase,
      lastPhase: endPhase,
      lastGaitAmp: curGaitAmp,
      lastX: rx,
      lastY: ry,
      lastZ: rz,
      nearBridgeTick: false,
      seenTick: tick,
      id: p.id,
      dirty: true,
      canInterp: false,
      dH: 0,
      trigH: NaN,
      trigCos: 0,
      trigSin: 0,
      role: null,
      prefBucket: 0,
      cheap: false,
      prevPx: px,
      prevPy: py,
    };
    this.poseCache.set(p.id, created);
    return created;
  }

  /** The far pose, for people beyond the view's `detailDistance` or outside its frustum: the simulation's own
   *  position, heading and height, a level full-size shadow, the stride the walking speed gives, and a handcart
   *  1.15 m straight ahead at the same height. It makes no geometry query at all: no lane offset or support search,
   *  no parapet or deck-slab clearance, no shadow fit, no stride limit and no handcart placement search. Frames
   *  between sub-steps interpolate it in a straight line like any other 'linear' pose. */
  private solveCheap(
    p: Person,
    entry: CachedPose | undefined,
    s: number,
    moving: boolean,
    wantsCart: boolean,
    tick: number,
    animSeconds: number,
    clampedAlpha: number,
    stepDt: number,
  ): CachedPose {
    const rx = p.x;
    const ry = p.y;
    const heading = p.heading;
    const rz = p.z - this.minSoleY * s;
    let cx = 0;
    let cy = 0;
    let cz = rz;
    if (wantsCart) {
      if (this.cartMinY !== this.cartMinY) {
        const cv = this.wheelVerts.length > 0 ? this.wheelVerts : this.cartVerts;
        let minY = cv.length > 0 ? Infinity : 0;
        for (let i = 1; i < cv.length; i += 3) if (cv[i] < minY) minY = cv[i];
        this.cartMinY = minY;
      }
      cx = rx + Math.cos(heading) * 1.15;
      cy = ry + Math.sin(heading) * 1.15;
      cz = p.z - this.cartMinY * 1.2;
    }
    const hasPrev = entry !== undefined && entry.hasPrev;
    const stepDistNew = entry !== undefined && hasPrev ? Math.hypot(rx - entry.prevRx, ry - entry.prevRy) : 0;
    const canWalkNow = moving && (!hasPrev || stepDistNew > 0.02 * stepDt);
    const curGaitAmp = canWalkNow ? Math.min(1, p.speedMs / 1.25) : 0;
    const prevGaitAmp = entry !== undefined && hasPrev ? entry.prevGaitAmp : curGaitAmp;
    const tauInit = Math.PI * 2;
    const gaitFreq = 3.8 + p.speedMs * 2.4;
    const rawInitPhase = (animSeconds - clampedAlpha * stepDt) * gaitFreq + p.id * 1.37;
    const basePhase = entry !== undefined && hasPrev ? entry.prevPhase : ((rawInitPhase % tauInit) + tauInit) % tauInit;
    const endPhase = canWalkNow ? basePhase + gaitFreq * stepDt : basePhase;
    if (entry !== undefined) {
      entry.px = rx;
      entry.py = ry;
      entry.pz = p.z;
      entry.ph = heading;
      entry.s = s;
      entry.moving = moving;
      entry.hasCart = wantsCart;
      entry.rx = rx;
      entry.ry = ry;
      entry.rz = rz;
      entry.shZ = p.z;
      entry.shNx = 0;
      entry.shNy = 1;
      entry.shNz = 0;
      entry.shScale = s;
      entry.cx = cx;
      entry.cy = cy;
      entry.cz = cz;
      entry.ch = heading;
      entry.cPitch = 0;
      entry.onElevated = false;
      entry.targetZ = -1e9;
      entry.interpMode = 'linear';
      entry.curveMidX = rx;
      entry.curveMidY = ry;
      entry.zK1 = rz;
      entry.zK2 = rz;
      entry.zK3 = rz;
      entry.bridgeStep = 0;
      entry.stepT = 0;
      entry.stepZ = rz;
      entry.bsUEdge = 0;
      entry.bsZLo = rz;
      entry.bsZHi = rz;
      entry.bsTimes = null;
      entry.gaitScale = 1;
      entry.curGaitAmp = curGaitAmp;
      entry.gK1 = prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.25;
      entry.gK2 = prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.50;
      entry.gK3 = prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.75;
      if (!hasPrev) entry.prevPhase = basePhase;
      entry.endPhase = endPhase;
      entry.nearBridgeTick = false;
      entry.seenTick = tick;
      entry.dirty = true;
      entry.cheap = true;
      return entry;
    }
    const created: CachedPose = {
      px: rx,
      py: ry,
      pz: p.z,
      ph: heading,
      s,
      moving,
      hasCart: wantsCart,
      rx,
      ry,
      rz,
      shZ: p.z,
      shNx: 0,
      shNy: 1,
      shNz: 0,
      shScale: s,
      cx,
      cy,
      cz,
      ch: heading,
      cPitch: 0,
      hasPrev: false,
      prevPz: p.z,
      prevRx: rx,
      prevRy: ry,
      prevRz: rz,
      prevShZ: p.z,
      prevShNx: 0,
      prevShNy: 1,
      prevShNz: 0,
      prevShScale: s,
      prevH: heading,
      prevHasCart: wantsCart,
      prevCx: cx,
      prevCy: cy,
      prevCz: cz,
      prevCh: heading,
      prevCPitch: 0,
      onElevated: false,
      prevOnElevated: false,
      targetZ: -1e9,
      prevTargetZ: -1e9,
      interpMode: 'linear',
      curveMidX: rx,
      curveMidY: ry,
      zK1: rz,
      zK2: rz,
      zK3: rz,
      bridgeStep: 0,
      stepT: 0,
      stepZ: rz,
      bsUEdge: 0,
      bsZLo: rz,
      bsZHi: rz,
      bsTimes: null,
      gaitScale: 1,
      prevGaitScale: 1,
      curGaitAmp,
      prevGaitAmp: curGaitAmp,
      gK1: curGaitAmp,
      gK2: curGaitAmp,
      gK3: curGaitAmp,
      prevPhase: basePhase,
      endPhase,
      lastPhase: endPhase,
      lastGaitAmp: curGaitAmp,
      lastX: rx,
      lastY: ry,
      lastZ: rz,
      nearBridgeTick: false,
      seenTick: tick,
      id: p.id,
      dirty: true,
      canInterp: false,
      dH: 0,
      trigH: NaN,
      trigCos: 0,
      trigSin: 0,
      role: null,
      prefBucket: 0,
      cheap: true,
      prevPx: rx,
      prevPy: ry,
    };
    this.poseCache.set(p.id, created);
    return created;
  }

  /** Write this frame's crowd. With `view` omitted every walker is solved and drawn. With a view, a person whose
   *  bounding sphere (radius 1.6 m, 2.2 m with a handcart, centred 0.9 m above their interpolated simulation position,
   *  which is within the lane offset of the drawn one) lies outside a frustum plane is neither solved nor drawn, and a
   *  person farther than `detailDistance` from the camera gets the far pose of `solveCheap`. */
  update(
    people: readonly Person[],
    animSeconds: number,
    passerelleDeployed = false,
    alpha = 1,
    stepDt = 1.0,
    view?: CrowdView,
  ): void {
    if (this.buckets.length === 0) return;
    if (passerelleDeployed !== this.lastPasserelleDeployed) {
      this.poseCache.clear();
      this.entryAt.length = 0;
      this.lastPasserelleDeployed = passerelleDeployed;
    }
    const entryAt = this.entryAt;
    const buckets = this.buckets;
    const atlas = this.motionAtlas;
    const clampedAlpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    this.frameTick += 1;
    const tick = this.frameTick;
    for (let i = 0; i < buckets.length; i += 1) buckets[i].count = 0;
    let pCount = 0;
    let shCount = 0;
    let cCount = 0;
    const shArr = this.shadowMesh ? (this.shadowMesh.instanceMatrix.array as Float32Array) : null;
    // Entries kept alive this frame (drawn or culled) and how the drawn ones split between the two poses.
    let seen = 0;
    let nCheap = 0;
    let nCulled = 0;
    let planes: Float64Array | null = null;
    let camX = 0;
    let camY = 0;
    let camZ = 0;
    let detailSq = Infinity;
    if (view !== undefined) {
      planes = this.viewPlanes;
      for (let k = 0; k < 24; k += 4) {
        const nx = Number(view.planes[k]);
        const ny = Number(view.planes[k + 1]);
        const nz = Number(view.planes[k + 2]);
        const len = Math.hypot(nx, ny, nz);
        if (len > 0 && len < Infinity) {
          planes[k] = nx / len;
          planes[k + 1] = ny / len;
          planes[k + 2] = nz / len;
          planes[k + 3] = Number(view.planes[k + 3]) / len;
        } else {
          // A missing or degenerate plane culls nothing.
          planes[k] = 0;
          planes[k + 1] = 0;
          planes[k + 2] = 0;
          planes[k + 3] = Infinity;
        }
      }
      camX = view.camX;
      camY = view.camY;
      camZ = view.camZ;
      detailSq = view.detailDistance >= 0 ? view.detailDistance * view.detailDistance : 0;
    }

    for (let i = 0; i < people.length; i += 1) {
      const p = people[i];
      // People aboard a vaporetto, water taxi or gondola are carried by the boat; people inside a home, hotel, shop
      // or café are out of sight.
      if (!isOnStreet(p)) continue;
      if (pCount >= this.maxPeople) break;

      // Subtle architectural readability boost so crowds read crisply from Venetian canal views, times the person's
      // own size so a crowd is not all of one height.
      const s = (p.role === 'porter' ? 1.24 : 1.15) * p.stature;
      const moving = p.speedMs > 0.15;
      const wantsCart =
        Boolean(this.cartMesh) &&
        p.role === 'porter' &&
        (p.state === 'porter-delivering' || p.state === 'porter-to-wharf');

      let rx = p.x;
      let ry = p.y;
      let rz = p.z;
      let shZ = p.z;
      let shNx = 0;
      let shNy = 1;
      let shNz = 0;
      let shScale = s;
      let cx = 0;
      let cy = 0;
      let cz = p.z;
      let ch = p.heading;
      let cPitch = 0;

      // Last frame's entry for this array index is nearly always this person's; the map decides when it is not.
      let entry = entryAt[i];
      if (entry === undefined || entry.id !== p.id) entry = this.poseCache.get(p.id);
      let solved =
        entry !== undefined &&
        entry.px === p.x &&
        entry.py === p.y &&
        entry.pz === p.z &&
        entry.ph === p.heading &&
        entry.s === s &&
        entry.moving === moving &&
        entry.hasCart === wantsCart;
      // View tests on the interpolated simulation position (three.js axes: x, height, -y).
      let wantCheap = false;
      let culled = false;
      let simX = p.x;
      let simY = p.y;
      let simZ = p.z;
      if (planes !== null) {
        if (entry !== undefined && entry.hasPrev && clampedAlpha < 1) {
          simX = entry.prevPx + (simX - entry.prevPx) * clampedAlpha;
          simY = entry.prevPy + (simY - entry.prevPy) * clampedAlpha;
          simZ = entry.prevPz + (simZ - entry.prevPz) * clampedAlpha;
        }
        const midH = simZ + 0.9;
        const outside = wantsCart ? -2.2 : -1.6;
        for (let k = 0; k < 24; k += 4) {
          if (planes[k] * simX + planes[k + 1] * midH - planes[k + 2] * simY + planes[k + 3] < outside) {
            culled = true;
            break;
          }
        }
        if (culled) {
          wantCheap = true;
        } else {
          const ddx = simX - camX;
          const ddy = midH - camY;
          const ddz = -simY - camZ;
          wantCheap = ddx * ddx + ddy * ddy + ddz * ddz > detailSq;
        }
      }
      if (entry !== undefined && entry.cheap !== wantCheap) {
        // Changing between the full and the far pose: solve again and start from the new pose with no blend
        // between the two kinds, the stride starting where a pose without history starts.
        solved = false;
        entry.hasPrev = false;
        const gf = 3.8 + p.speedMs * 2.4;
        const raw = (animSeconds - clampedAlpha * stepDt) * gf + p.id * 1.37;
        entry.prevPhase = ((raw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      }
      if (!solved) {
        if (wantCheap) {
          entry = this.solveCheap(p, entry, s, moving, wantsCart, tick, animSeconds, clampedAlpha, stepDt);
          solved = true;
        } else if (!wantsCart) {
          const open = this.solveOnOpenPaving(p, entry, s, moving, passerelleDeployed, tick, animSeconds, clampedAlpha, stepDt);
          if (open !== null) {
            entry = open;
            solved = true;
          }
        }
      }
      if (culled && entry !== undefined) {
        // Outside the view: nothing is drawn. The entry stays alive, at the far pose, so the person can be
        // followed and comes back into view already interpolating.
        entry.seenTick = tick;
        entry.lastX = simX;
        entry.lastY = simY;
        entry.lastZ = simZ;
        entryAt[i] = entry;
        seen += 1;
        nCulled += 1;
        continue;
      }
      if (entry !== undefined && solved) {
        rx = entry.rx;
        ry = entry.ry;
        rz = entry.rz;
        shZ = entry.shZ;
        shNx = entry.shNx;
        shNy = entry.shNy;
        shNz = entry.shNz;
        shScale = entry.shScale;
        cx = entry.cx;
        cy = entry.cy;
        cz = entry.cz;
        ch = entry.ch;
        cPitch = entry.cPitch;
        entry.seenTick = tick;
      } else {
        // Continuity anchor from previous resolved pose so nudging near bridge rims never snaps side-to-side
        const anchorX = entry ? entry.rx : p.x;
        const anchorY = entry ? entry.ry : p.y;
        const hasAnchor = entry !== undefined;
        // Subtle lateral lane offset so walking crowds spread across calle width without hanging over water (F32)
        // NEVER lane-offset off a bridge parapet or from ground paving up onto an overhead bridge deck!
        let maxDeckZ = this.bridgeTargetFor(p.x, p.y, p.z, passerelleDeployed);
        const simDeck = this.hasSupportIndex ? this.deckInfoAt(p.x, p.y, maxDeckZ) : null;
        const simSurfZ = this.hasSupportIndex ? this.surfaceAt(p.x, p.y, passerelleDeployed, maxDeckZ) : p.z;
        const onPassRamp = passerelleDeployed && simDeck === null && this.isOnPasserellaRamp(p.x, p.y);
        const isGroundOnlyPasserella = passerelleDeployed && p.z < 1.35 && simDeck === null && !onPassRamp;
        let supported = !this.hasSupportIndex;
        // Never hoist a non-passerella ground walker (p.z < 1.35) sideways onto a 1.48 m elevated passerella!
        if (this.hasSupportIndex && isGroundOnlyPasserella && this.isOnPasserella(rx, ry, -0.26)) {
          let bestNx = rx;
          let bestNy = ry;
          let bestScore = Infinity;
          const anchorGround = hasAnchor && entry !== undefined && entry.prevRz < 1.35;
          for (const r of [0.25, 0.50, 0.80, 1.15, 1.50, 1.90, 2.40, 3.00]) {
            if (bestScore < 50 && r * 0.35 > bestScore) break;
            for (let a = 0; a < 16; a += 1) {
              const ang = (a / 16) * Math.PI * 2;
              const nx = p.x + Math.cos(ang) * r;
              const ny = p.y + Math.sin(ang) * r;
              if (this.isOnPasserella(nx, ny, -0.28)) continue;
              if (this.deckInfoAt(nx, ny, maxDeckZ) !== null) continue;
              const crossPen =
                anchorGround &&
                (this.isOnPasserella((anchorX + nx) * 0.5, (anchorY + ny) * 0.5, -0.24) ||
                  this.isOnPasserella(anchorX + (nx - anchorX) * 0.25, anchorY + (ny - anchorY) * 0.25, -0.24) ||
                  this.isOnPasserella(anchorX + (nx - anchorX) * 0.75, anchorY + (ny - anchorY) * 0.75, -0.24))
                  ? 100
                  : 0;
              const sc = (hasAnchor ? Math.hypot(nx - anchorX, ny - anchorY) : r) + r * 0.35 + crossPen;
              if (sc >= bestScore) continue;
              if (!this.isModelSupported(nx, ny, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, maxDeckZ)) continue;
              bestScore = sc;
              bestNx = nx;
              bestNy = ny;
            }
          }
          if (bestScore < Infinity) {
            rx = bestNx;
            ry = bestNy;
            supported = true;
          } else {
            supported = false;
          }
        }
        const chordHitsParapet = (ax: number, ay: number, bx: number, by: number): boolean => {
          if (!this.isNearBridge(ax, ay, 1.4) && !this.isNearBridge(bx, by, 1.4)) return false;
          const az = entry ? entry.prevRz : simSurfZ;
          const ah = entry ? entry.prevH : p.heading;
          for (const t of [0.25, 0.5, 0.75]) {
            const qx = ax + (bx - ax) * t;
            const qy = ay + (by - ay) * t;
            const qz = az + (simSurfZ - az) * t;
            const qh = lerpAngle(ah, p.heading, t);
            if (this.hitsBridgeParapet(qx, qy, qz, qh, s, true, 0, 0.012)) return true;
          }
          return false;
        };
        if (!supported && !this.isModelSupported(rx, ry, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, maxDeckZ)) {
          // Nudge bridge-end/rim-edge/parapet-adjacent walkers onto the closest coherent clear deck/stone point
          // staying in the same elevation regime (NEVER entering solid parapets or jumping across abutments, R17!).
          const simCloseToAnchor = hasAnchor && Math.hypot(p.x - anchorX, p.y - anchorY) <= 2.0;
          const simOnDryLand = this.isOnSolidLand(p.x, p.y);
          const snapDeckZ = !simOnDryLand && simDeck !== null ? Infinity : maxDeckZ;
          const snapSurfTol = !simOnDryLand ? 1.40 : 0.65;
          let resolved = false;
          if (this.isNearBridge(rx, ry, 1.0)) {
            const bList = this.bridgeGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
            if (bList) {
              const hx = Math.cos(p.heading);
              const hy = Math.sin(p.heading);
              let bestNx = rx;
              let bestNy = ry;
              let bestScore = Infinity;
              const tryCand = (cx0: number, cy0: number): void => {
                if (Math.hypot(cx0 - p.x, cy0 - p.y) > 1.65) return;
                if (simCloseToAnchor && Math.hypot(cx0 - anchorX, cy0 - anchorY) > 2.2) return;
                if (simDeck === null && simOnDryLand && this.deckInfoAt(cx0, cy0, snapDeckZ) !== null) return;
                if (Math.abs(this.surfaceAt(cx0, cy0, passerelleDeployed, snapDeckZ) - simSurfZ) > snapSurfTol) return;
                if (!this.isModelSupported(cx0, cy0, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.14, 0, snapDeckZ)) return;
                const crossPen = hasAnchor && chordHitsParapet(anchorX, anchorY, cx0, cy0) ? 100 : 0;
                const sc = (hasAnchor ? Math.hypot(cx0 - anchorX, cy0 - anchorY) : Math.hypot(cx0 - p.x, cy0 - p.y)) + crossPen;
                if (sc < bestScore) {
                  bestScore = sc;
                  bestNx = cx0;
                  bestNy = cy0;
                }
              };
              for (let i = 0; i < bList.length; i += 1) {
                const br = bList[i];
                if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
                const invL = 1 / br.len;
                const ux = br.dx * invL;
                const uy = br.dy * invL;
                const nx = -uy;
                const ny = ux;
                const cosA = Math.abs(hx * ux + hy * uy);
                const sinA = Math.abs(-hx * uy + hy * ux);
                const perpR = (this.maxBodyX * cosA + this.maxBodyZ * sinA) * s + 0.03;
                const alongR = (this.maxBodyZ * cosA + this.maxBodyX * sinA) * s + 0.03;
                const proj = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
                const sPerp = (-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
                const sgn = sPerp >= 0 ? 1 : -1;
                const targetIn = Math.max(0, br.innerHW - perpR);
                const deltaIn = sgn * targetIn - sPerp;
                const inX = rx + nx * deltaIn;
                const inY = ry + ny * deltaIn;
                tryCand(inX, inY);
                if (!simOnDryLand) {
                  if (proj < alongR + 0.05) {
                    const shift = alongR + 0.05 - proj;
                    tryCand(inX + ux * shift, inY + uy * shift);
                  }
                  if (proj > br.len - alongR - 0.05) {
                    const shift = br.len - alongR - 0.05 - proj;
                    tryCand(inX + ux * shift, inY + uy * shift);
                  }
                }
                if (simDeck === null) {
                  const targetOut = br.outerHW + perpR;
                  const deltaOut = sgn * targetOut - sPerp;
                  tryCand(rx + nx * deltaOut, ry + ny * deltaOut);
                  // Prefer lateral deflection out of parapet line over backing straight in front of the parapet end post
                  if (bestScore === Infinity) {
                    if (proj < 1.8) {
                      const shift = -alongR - proj;
                      tryCand(rx + ux * shift, ry + uy * shift);
                    }
                    if (proj > br.len - 1.8) {
                      const shift = br.len + alongR - proj;
                      tryCand(rx + ux * shift, ry + uy * shift);
                    }
                  }
                }
              }
              if (bestScore < Infinity) {
                rx = bestNx;
                ry = bestNy;
                resolved = true;
              }
            }
          }
          if (!resolved) {
            let bestLooseNx = rx;
            let bestLooseNy = ry;
            let bestLooseScore = Infinity;
            for (const r of [0.16, 0.32, 0.50, 0.72, 1.0, 1.35]) {
              let bestNx = rx;
              let bestNy = ry;
              let bestScore = Infinity;
              for (let a = 0; a < 16; a += 1) {
                const ang = (a / 16) * Math.PI * 2;
                const nx = p.x + Math.cos(ang) * r;
                const ny = p.y + Math.sin(ang) * r;
                const dAnchor = hasAnchor ? Math.hypot(nx - anchorX, ny - anchorY) : a;
                if (simCloseToAnchor && dAnchor > 2.2) continue;
                if (bestScore < 50 && dAnchor >= bestScore) continue;
                if (!this.isSupportedPoint(nx, ny)) continue;
                if (simDeck === null && simOnDryLand && this.deckInfoAt(nx, ny, snapDeckZ) !== null) continue;
                if (Math.abs(this.surfaceAt(nx, ny, passerelleDeployed, snapDeckZ) - simSurfZ) > snapSurfTol) continue;
                // Single-pass loose->tight check: never re-test failed points for a second spread value (R22)
                if (!this.isModelSupported(nx, ny, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.18, 0, snapDeckZ)) {
                  continue;
                }
                const crossPen = hasAnchor && chordHitsParapet(anchorX, anchorY, nx, ny) ? 100 : 0;
                const sc = dAnchor + crossPen;
                if (sc < bestLooseScore) {
                  bestLooseScore = sc;
                  bestLooseNx = nx;
                  bestLooseNy = ny;
                }
                if (sc < bestScore && this.isModelSupported(nx, ny, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, snapDeckZ)) {
                  bestScore = sc;
                  bestNx = nx;
                  bestNy = ny;
                }
              }
              if (bestScore < Infinity) {
                rx = bestNx;
                ry = bestNy;
                resolved = true;
                break;
              }
            }
            if (!resolved && bestLooseScore < Infinity) {
              rx = bestLooseNx;
              ry = bestLooseNy;
            }
          }
        }
        // If a ground/fondamenta pedestrian's step chord from `anchor` cuts diagonally across a bridge parapet end post
        // (e.g. a fondamenta walker grazing `proj in [0, 0.5]`), step cleanly past the bridge end if dry stone is within <= 1.25 m.
        // Never apply this ground-deflection kick to a pedestrian already walking on the bridge deck (`simDeck !== null`).
        if (hasAnchor && simDeck === null && chordHitsParapet(anchorX, anchorY, rx, ry) && Math.hypot(rx - anchorX, ry - anchorY) <= 2.2) {
          const bList = this.bridgeGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
          if (bList) {
            const hx = Math.cos(p.heading);
            const hy = Math.sin(p.heading);
            let bestNx = rx;
            let bestNy = ry;
            let bestScore = Infinity;
            for (let i = 0; i < bList.length; i += 1) {
              const br = bList[i];
              if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
              const invL = 1 / br.len;
              const ux = br.dx * invL;
              const uy = br.dy * invL;
              const cosA = Math.abs(hx * ux + hy * uy);
              const sinA = Math.abs(-hx * uy + hy * ux);
              const alongR = (this.maxBodyZ * cosA + this.maxBodyX * sinA) * s + 0.04;
              const proj = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
              const shifts: number[] = [];
              if (proj < 0.85) shifts.push(-alongR - proj, -alongR - 0.18 - proj, -alongR - 0.36 - proj);
              if (proj > br.len - 0.85) shifts.push(br.len + alongR - proj, br.len + alongR + 0.18 - proj, br.len + alongR + 0.36 - proj);
              for (const sh of shifts) {
                if (Math.abs(sh) > 1.25) continue;
                const cx0 = rx + ux * sh;
                const cy0 = ry + uy * sh;
                if (Math.hypot(cx0 - anchorX, cy0 - anchorY) > 2.2) continue;
                if (Math.abs(this.surfaceAt(cx0, cy0, passerelleDeployed, -1e9) - entry!.prevRz) > 0.65) continue;
                if (!this.isModelSupported(cx0, cy0, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.14, 0, -1e9)) continue;
                const sc = Math.hypot(cx0 - p.x, cy0 - p.y) + (chordHitsParapet(anchorX, anchorY, cx0, cy0) ? 0.4 : 0);
                if (sc < bestScore) {
                  bestScore = sc;
                  bestNx = cx0;
                  bestNy = cy0;
                }
              }
            }
            if (bestScore < Infinity) {
              rx = bestNx;
              ry = bestNy;
              maxDeckZ = -1e9;
            }
          }
        }
        // Ground height STRICTLY from bottom-most sole vertices (never shin vertices!) so soles sit 0.000 m on rendered surface (F32)
        rz = this.surfaceZForModel(rx, ry, p.heading, s, this.soleVerts.length > 0 ? this.soleVerts : this.shoeVerts, p.z, passerelleDeployed, 0, maxDeckZ);
        shZ = this.surfaceAt(rx, ry, passerelleDeployed, maxDeckZ);
        const norm = this.surfaceNormalAt(rx, ry, passerelleDeployed, maxDeckZ);
        const fitted = this.fitShadowPose(rx, ry, shZ, norm[0], norm[1], norm[2], s, passerelleDeployed, maxDeckZ);
        shScale = fitted.shScale;
        shNx = fitted.shNx;
        shNy = fitted.shNy;
        shNz = fitted.shNz;
        cz = rz;
        if (wantsCart) {
          const cs = 1.2;
          cx = rx + Math.cos(p.heading) * 1.15;
          cy = ry + Math.sin(p.heading) * 1.15;
          ch = p.heading;
          cPitch = 0;
          if (!this.hasSupportIndex || this.tryCartPose(cx, cy, ch, 0.10, passerelleDeployed)) {
            cPitch = this.hasSupportIndex ? this.cartTryPitch : 0;
          } else {
            // Same candidates in the same order for both spreads. A candidate the 0.10 m pass rejected for a reason
            // that does not involve the spread limit is skipped in the 0.16 m pass: it would be rejected again.
            const cosH = Math.cos(p.heading);
            const sinH = Math.sin(p.heading);
            const dead = this.cartDead;
            cartSearch: for (let si = 0; si < 2; si += 1) {
              const spread = si === 0 ? 0.10 : 0.16;
              let ci = 0;
              for (let ai = 0; ai < CART_AHEAD.length; ai += 1) {
                const tx = rx + cosH * CART_AHEAD[ai];
                const ty = ry + sinH * CART_AHEAD[ai];
                for (let hi = 0; hi < 4; hi += 1, ci += 1) {
                  if (si === 1 && dead[ci] === 1) continue;
                  const hCand =
                    hi === 0 ? p.heading : hi === 1 ? p.heading + Math.PI * 0.5 : hi === 2 ? p.heading + Math.PI * 0.25 : p.heading - Math.PI * 0.25;
                  if (this.tryCartPose(tx, ty, hCand, spread, passerelleDeployed)) {
                    cx = tx;
                    cy = ty;
                    ch = hCand;
                    cPitch = this.cartTryPitch;
                    break cartSearch;
                  }
                  if (si === 0) dead[ci] = this.cartTrySpreadDep ? 0 : 1;
                }
              }
              for (let ri = 0; ri < CART_RING_R.length; ri += 1) {
                const r = CART_RING_R[ri];
                for (let a = 0; a < 16; a += 1) {
                  const tx = rx + COS16[a] * r;
                  const ty = ry + SIN16[a] * r;
                  for (let hi = 0; hi < 4; hi += 1, ci += 1) {
                    if (si === 1 && dead[ci] === 1) continue;
                    const hCand =
                      hi === 0 ? p.heading : hi === 1 ? p.heading + Math.PI * 0.5 : hi === 2 ? p.heading + Math.PI * 0.25 : p.heading - Math.PI * 0.25;
                    if (this.tryCartPose(tx, ty, hCand, spread, passerelleDeployed)) {
                      cx = tx;
                      cy = ty;
                      ch = hCand;
                      cPitch = this.cartTryPitch;
                      break cartSearch;
                    }
                    if (si === 0) dead[ci] = this.cartTrySpreadDep ? 0 : 1;
                  }
                }
              }
            }
          }
          cz = this.surfaceZForModel(cx, cy, ch, cs, this.wheelVerts.length > 0 ? this.wheelVerts : this.cartVerts, rz, passerelleDeployed, cPitch);
        }
        const onElevated =
          this.hasSupportIndex &&
          (this.deckInfoAt(rx, ry, maxDeckZ) !== null ||
            fitted.shScale < s * 0.99 ||
            this.isNearBridge(rx, ry, 1.6) ||
            this.isNearGroundStep(rx, ry, shZ) ||
            (passerelleDeployed && this.isNearPasserella(rx, ry, 1.6)));
        // Verify EVERY actual GPU-swung sole vertex stays flush on the same timber passerella, sloped bridge,
        // or canal-edge paving using actual grounded height `rz` (never center `shZ`!) so soles NEVER overhang (F32)!
        const gaitScale = moving ? this.maxGaitScaleAt(rx, ry, p.heading, s, rz, passerelleDeployed, maxDeckZ) : 1.0;
        let interpMode: 'linear' | 'surface' | 'ramp' | 'curve' | 'hold' = 'linear';
        let curveMidX = rx;
        let curveMidY = ry;
        let zK1 = rz;
        let zK2 = rz;
        let zK3 = rz;
        let bridgeStep: -2 | -1 | 0 | 1 | 2 = 0;
        let stepT = 0;
        let stepZ = rz;
        let bsUEdge = 0;
        let bsZLo = rz;
        let bsZHi = rz;
        let bsTimes: number[] | null = null;
        const tryCornerCurve = (
          ax: number,
          ay: number,
          bx: number,
          by: number,
          avoidPass = false,
          zA = rz,
          zB = rz,
          hA = p.heading,
          hB = p.heading,
        ): boolean => {
          const dx = bx - ax;
          const dy = by - ay;
          const len = Math.hypot(dx, dy);
          if (len < 0.05 || len > 3.0) return false;
          const nx = -dy / len;
          const ny = dx / len;
          const mx0 = (ax + bx) * 0.5;
          const my0 = (ay + by) * 0.5;
          const okPt = (qx: number, qy: number, t: number): boolean => {
            if (!this.isSupportedPoint(qx, qy)) return false;
            if (avoidPass && this.isOnPasserella(qx, qy, -0.22)) return false;
            if (this.isNearBridge(qx, qy, 1.0)) {
              const chordZ = zA + (zB - zA) * t;
              const qh = lerpAngle(hA, hB, t);
              const qz = this.bridgeDeckFloorZ(qx, qy, chordZ, qh, s, 0);
              if (qz > chordZ + 0.18) return false;
              if (this.hitsBridgeParapet(qx, qy, qz, qh, s, true, 0, 0.014)) {
                return false;
              }
            }
            return true;
          };
          let bestCmx = 0;
          let bestCmy = 0;
          let bestMax4 = Infinity;
          const testControl = (cxM: number, cyM: number, checkQuad = true): boolean => {
            // Ensure no 0.1 s sub-step exceeds smooth walking pace (<= 0.46 m), and pick the smallest quarter-step!
            let px = ax;
            let py = ay;
            const maxStep10 = 0.46;
            for (let q = 1; q <= 10; q += 1) {
              const t = q * 0.1;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              if (Math.hypot(qx - px, qy - py) > maxStep10) return false;
              px = qx;
              py = qy;
            }
            px = ax;
            py = ay;
            let max4 = 0;
            const maxStep4 = len * 0.45 + 0.095;
            for (let q = 1; q <= 4; q += 1) {
              const t = q * 0.25;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              const d4 = Math.hypot(qx - px, qy - py);
              if (d4 > max4) max4 = d4;
              px = qx;
              py = qy;
            }
            if (checkQuad && max4 > maxStep4) return false;
            if (max4 >= bestMax4) return false;
            // Validate coarse points (0.5, 0.25, 0.75, eighths) FIRST so invalid control points reject in 1 call (R22),
            // then verify all remaining dense 1/32 points strictly along q(t) (catches alpha = 0.033!).
            for (const k of [16, 8, 24, 4, 12, 20, 28]) {
              const t = k / 32;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              if (!okPt(qx, qy, t)) return false;
            }
            for (let k = 1; k <= 31; k += 1) {
              if ((k & 3) === 0) continue;
              const t = k / 32;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              if (!okPt(qx, qy, t)) return false;
            }
            bestMax4 = max4;
            bestCmx = cxM;
            bestCmy = cyM;
            return true;
          };
          for (const checkQuad of [true, false]) {
            for (const off of [0.22, -0.22, 0.45, -0.45, 0.72, -0.72, 1.05, -1.05, 1.45, -1.45, 1.85, -1.85]) {
              if (testControl(mx0 + nx * off, my0 + ny * off, checkQuad) && checkQuad) {
                curveMidX = bestCmx;
                curveMidY = bestCmy;
                return true;
              }
            }
            // Explicitly try asymmetric L-corner control points around a nearby bridge abutment end post
            // (handles walkers entering/exiting beside `proj = 0` or `len` where the post sits near A or B, R17!)
            if (this.isNearBridge(mx0, my0, 1.8)) {
              const bList = this.bridgeGrid.get(cellKey(Math.floor(mx0 / STRUCT_CELL), Math.floor(my0 / STRUCT_CELL)));
              if (bList) {
                for (let i = 0; i < bList.length; i += 1) {
                  const br = bList[i];
                  if (mx0 < br.minX || mx0 > br.maxX || my0 < br.minY || my0 > br.maxY) continue;
                  const invL = 1 / br.len;
                  const ux = br.dx * invL;
                  const uy = br.dy * invL;
                  const bnx = -uy;
                  const bny = ux;
                  const prA = ((ax - br.x0) * br.dx + (ay - br.y0) * br.dy) * invL;
                  const prB = ((bx - br.x0) * br.dx + (by - br.y0) * br.dy) * invL;
                  const prM = (prA + prB) * 0.5;
                  const peM = (-(mx0 - br.x0) * br.dy + (my0 - br.y0) * br.dx) * invL;
                  const sgn = peM >= 0 ? 1 : -1;
                  const nearZero = prM < br.len * 0.5;
                  const prOut = nearZero ? Math.min(prA, prB, -0.20) : Math.max(prA, prB, br.len + 0.20);
                  const pTargets = [
                    prM,
                    prA * 0.75 + prB * 0.25,
                    prA * 0.25 + prB * 0.75,
                    prA * 0.88 + prB * 0.12,
                    prA * 0.12 + prB * 0.88,
                    prA,
                    prB,
                    prOut,
                    nearZero ? prOut - 0.35 : prOut + 0.35,
                  ];
                  const peTargets = [
                    sgn * Math.max(0, br.innerHW - 0.55),
                    sgn * Math.max(0, br.innerHW - 0.95),
                    sgn * Math.max(0, br.innerHW - 1.15),
                    sgn * Math.max(0, br.innerHW - 1.32),
                    sgn * (br.outerHW + 0.45),
                    sgn * (br.outerHW + 0.95),
                    sgn * (br.outerHW + 1.15),
                    sgn * (br.outerHW + 1.40),
                    0,
                  ];
                  for (const pTarget of pTargets) {
                    for (const peTarget of peTargets) {
                      const wx = br.x0 + ux * pTarget + bnx * peTarget;
                      const wy = br.y0 + uy * pTarget + bny * peTarget;
                      if (testControl(wx, wy, checkQuad) && checkQuad) {
                        curveMidX = bestCmx;
                        curveMidY = bestCmy;
                        return true;
                      }
                    }
                  }
                }
              }
            }
            if (bestMax4 < Infinity) {
              curveMidX = bestCmx;
              curveMidY = bestCmy;
              return true;
            }
          }
          return false;
        };
        if (entry && entry.hasPrev) {
          const sd = Math.hypot(rx - entry.prevRx, ry - entry.prevRy);
          if (!onElevated && !entry.prevOnElevated) {
            const midX = (entry.prevRx + rx) * 0.5;
            const midY = (entry.prevRy + ry) * 0.5;
            const midClear =
              !this.hasSupportIndex ||
              (this.isSupportedPoint(midX, midY) &&
                !this.hitsBridgeParapet(midX, midY, (entry.prevRz + rz) * 0.5, lerpAngle(entry.prevH, p.heading, 0.5), s, true, 0, 0.012));
            if (midClear) {
              interpMode = 'linear';
            } else if (tryCornerCurve(entry.prevRx, entry.prevRy, rx, ry, false, entry.prevRz, rz, entry.prevH, p.heading)) {
              interpMode = 'curve';
            } else {
              interpMode = 'hold';
            }
          } else if (sd > 0.0002 && sd <= 4.5) {
            // Precompute exact 5-knot piecewise-linear height spline (t = 0, 0.25, 0.50, 0.75, 1.0) once per 1 Hz tick!
            // Guarantees Lipschitz continuity down to microsecond sub-frame spacing with zero threshold jumps (Round 13)!
            const sameRegime = (entry.prevTargetZ < -1e6) === (maxDeckZ < -1e6);
            const soleList = this.soleVerts.length > 0 ? this.soleVerts : this.shoeVerts;
            let allSup = true;
            let smoothSurf = sameRegime;
            let prevSampleZ = entry.prevRz;
            const nearBrChord =
              this.hasSupportIndex &&
              (this.isNearBridge(entry.prevRx, entry.prevRy, 2.5) || this.isNearBridge(rx, ry, 2.5));
            const knotZ = [entry.prevRz, entry.prevRz, entry.prevRz, entry.prevRz];
            const midZ = this.surfMidZ;
            midZ.fill(-Infinity);
            let byTimber = false;
            for (let k = 1; k <= 15; k += 1) {
              const t = k / 16;
              const sx = entry.prevRx + (rx - entry.prevRx) * t;
              const sy = entry.prevRy + (ry - entry.prevRy) * t;
              const sh = lerpAngle(entry.prevH, p.heading, t);
              const chordZ = entry.prevRz + (rz - entry.prevRz) * t;
              if (this.hasSupportIndex && !this.isSupportedPoint(sx, sy)) {
                allSup = false;
                smoothSurf = false;
                break;
              }
              const nearBrK = nearBrChord && this.isNearBridge(sx, sy, 1.0);
              let checkedParapetK = false;
              if (smoothSurf && (k & 1) === 0) {
                const iSimZ = entry.prevPz + (p.z - entry.prevPz) * t;
                const iMaxDeckZ = nearBrK ? this.bridgeTargetFor(sx, sy, iSimZ, passerelleDeployed) : maxDeckZ;
                if ((iMaxDeckZ < -1e6) !== (maxDeckZ < -1e6)) {
                  smoothSurf = false;
                } else {
                  const passOk =
                    !(passerelleDeployed && this.isNearPasserella(sx, sy, 1.5) && (!nearBrK || this.deckInfoAt(sx, sy, iMaxDeckZ) === null)) ||
                    this.isModelSupported(sx, sy, sh, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.14, 0, iMaxDeckZ);
                  if (!passOk) {
                    smoothSurf = false;
                  } else {
                    const sz = this.surfaceZForModel(sx, sy, sh, s, soleList, chordZ, passerelleDeployed, 0, iMaxDeckZ);
                    if (nearBrK) {
                      checkedParapetK = true;
                      if (this.hitsBridgeParapet(sx, sy, this.minBridgeClearZ(sx, sy, sz, sh, s), sh, s, true, 0, 0.015)) {
                        allSup = false;
                        smoothSurf = false;
                        break;
                      }
                    }
                    const onRamp = passerelleDeployed && this.isOnPasserellaRamp(sx, sy);
                    if (onRamp || (passerelleDeployed && this.isNearPasserella(sx, sy, 1.5))) byTimber = true;
                    if (Math.abs(sz - prevSampleZ) > (onRamp ? 0.18 : 0.14) || (!onRamp && Math.abs(sz - chordZ) > 0.12)) {
                      smoothSurf = false;
                    }
                    prevSampleZ = sz;
                    if (k === 4) knotZ[1] = sz;
                    else if (k === 8) knotZ[2] = sz;
                    else if (k === 12) knotZ[3] = sz;
                    else midZ[(k - 2) >> 2] = sz;
                  }
                }
              }
              if (
                nearBrK &&
                !checkedParapetK &&
                this.hitsBridgeParapet(sx, sy, this.minBridgeClearZ(sx, sy, chordZ, sh, s), sh, s, true, 0, 0.015)
              ) {
                allSup = false;
                smoothSurf = false;
                break;
              }
            }
            if (smoothSurf && Math.abs(rz - prevSampleZ) > 0.14) smoothSurf = false;
            if (smoothSurf) {
              // The spline runs straight between knots a quarter of the chord apart, so where the height the soles
              // need stands higher between two knots (a heel still on the edge of a passerella deck that a boarding
              // ramp runs out from under, or a ramp's crest) the line would cut into the timber: lift the knots on
              // either side (the end ones stay put) until it clears the eighth-way sample. Only by the timber: on
              // stone, the line rounds a kerb's corner so that a step down is spread over the frames before it, and
              // lifting the knots over the kerb instead drew a hop and a drop of a kerb's height in one frame.
              for (let seg = 0; seg < 4 && byTimber; seg += 1) {
                const z0 = seg === 0 ? entry.prevRz : knotZ[seg];
                const z1 = seg === 3 ? rz : knotZ[seg + 1];
                const under = midZ[seg] - (z0 + z1) * 0.5;
                if (!(under > 0)) continue;
                if (seg === 0) knotZ[1] += 2 * under;
                else if (seg === 3) knotZ[3] += 2 * under;
                else {
                  knotZ[seg] += under;
                  knotZ[seg + 1] += under;
                }
              }
              zK1 = knotZ[1];
              zK2 = knotZ[2];
              zK3 = knotZ[3];
              interpMode = 'surface';
              if (this.isNearBridge(entry.prevRx, entry.prevRy, 2.2) || this.isNearBridge(rx, ry, 2.2)) {
                const knots = [entry.prevRz, zK1, zK2, zK3, rz];
                for (let ki = 1; ki <= 3; ki += 1) {
                  const t = ki * 0.25;
                  const qx = entry.prevRx + (rx - entry.prevRx) * t;
                  const qy = entry.prevRy + (ry - entry.prevRy) * t;
                  const qh = lerpAngle(entry.prevH, p.heading, t);
                  const cZ = this.minBridgeClearZ(qx, qy, knots[ki], qh, s);
                  if (cZ > knots[ki]) knots[ki] = cZ;
                }
                const surfK1 = this.surfaceAt(entry.prevRx + (rx - entry.prevRx) * 0.25, entry.prevRy + (ry - entry.prevRy) * 0.25, passerelleDeployed, Infinity);
                for (const u of [0.03, 0.06, 0.12, 0.18]) {
                  const qx = entry.prevRx + (rx - entry.prevRx) * u;
                  const qy = entry.prevRy + (ry - entry.prevRy) * u;
                  const qh = lerpAngle(entry.prevH, p.heading, u);
                  const baseL = entry.prevRz + (knots[1] - entry.prevRz) * (u * 4);
                  const cZ = this.bridgeDeckFloorZ(qx, qy, baseL, qh, s, 0.30, undefined, true);
                  if (cZ > baseL) {
                    const need = entry.prevRz + (cZ - entry.prevRz) / (u * 4);
                    if (need > knots[1] && need <= Math.min(cZ + 0.18, surfK1 + 0.22)) knots[1] = need;
                  }
                }
                const surfK3 = this.surfaceAt(entry.prevRx + (rx - entry.prevRx) * 0.75, entry.prevRy + (ry - entry.prevRy) * 0.75, passerelleDeployed, Infinity);
                for (const u of [0.82, 0.88, 0.94, 0.97]) {
                  const qx = entry.prevRx + (rx - entry.prevRx) * u;
                  const qy = entry.prevRy + (ry - entry.prevRy) * u;
                  const qh = lerpAngle(entry.prevH, p.heading, u);
                  const w3 = (1 - u) * 4;
                  const baseR = rz + (knots[3] - rz) * w3;
                  const cZ = this.bridgeDeckFloorZ(qx, qy, baseR, qh, s, 0.30, undefined, true);
                  if (cZ > baseR) {
                    const need = rz + (cZ - rz) / w3;
                    if (need > knots[3] && need <= Math.min(cZ + 0.18, surfK3 + 0.22)) knots[3] = need;
                  }
                }
                const maxSegDz = 2.12 * 0.25 * stepDt;
                knots[0] = entry.prevRz;
                knots[4] = rz;
                for (let ki = 1; ki <= 3; ki += 1) {
                  if (knots[ki] > knots[ki - 1] + maxSegDz) knots[ki] = knots[ki - 1] + maxSegDz;
                }
                for (let ki = 3; ki >= 1; ki -= 1) {
                  if (knots[ki] > knots[ki + 1] + maxSegDz) knots[ki] = knots[ki + 1] + maxSegDz;
                }
                zK1 = knots[1];
                zK2 = knots[2];
                zK3 = knots[3];
              }
            } else {
              zK1 = entry.prevRz + (rz - entry.prevRz) * 0.25;
              zK2 = entry.prevRz + (rz - entry.prevRz) * 0.50;
              zK3 = entry.prevRz + (rz - entry.prevRz) * 0.75;
              const bothGroundNearPass = passerelleDeployed && entry.prevRz < 1.35 && rz < 1.35;
              const chordCrossesPass =
                bothGroundNearPass &&
                (this.isOnPasserella((entry.prevRx + rx) * 0.5, (entry.prevRy + ry) * 0.5, -0.24) ||
                  this.passerellaZAt(entry.prevRx + (rx - entry.prevRx) * 0.25, entry.prevRy + (ry - entry.prevRy) * 0.25, -0.24) >= 1.44 ||
                  this.passerellaZAt(entry.prevRx + (rx - entry.prevRx) * 0.75, entry.prevRy + (ry - entry.prevRy) * 0.75, -0.24) >= 1.44);
              if (bothGroundNearPass && (isGroundOnlyPasserella || chordCrossesPass) && tryCornerCurve(entry.prevRx, entry.prevRy, rx, ry, true, entry.prevRz, rz, entry.prevH, p.heading)) {
                interpMode = 'curve';
              } else if (chordCrossesPass) {
                interpMode = 'hold';
              } else {
                interpMode = allSup
                  ? 'ramp'
                  : tryCornerCurve(entry.prevRx, entry.prevRy, rx, ry, false, entry.prevRz, rz, entry.prevH, p.heading)
                    ? 'curve'
                    : 'hold';
              }
              // Lift the 5-knot ramp/curve height spline cleanly above any bridge deck slab crossed mid-tick
              // so 60 Hz feet never sink into stone abutments/steps (R18).
              const nearBridgeStep = this.isNearBridge(entry.prevRx, entry.prevRy, 2.2) || this.isNearBridge(rx, ry, 2.2);
              if ((interpMode === 'ramp' || interpMode === 'curve') && nearBridgeStep) {
                const prevE = entry;
                const sampleXYH = (u: number): [number, number, number] => {
                  if (interpMode === 'curve') {
                    const u1 = 1 - u;
                    return [
                      u1 * u1 * prevE.prevRx + 2 * u1 * u * curveMidX + u * u * rx,
                      u1 * u1 * prevE.prevRy + 2 * u1 * u * curveMidY + u * u * ry,
                      lerpAngle(prevE.prevH, p.heading, u),
                    ];
                  }
                  return [
                    prevE.prevRx + (rx - prevE.prevRx) * u,
                    prevE.prevRy + (ry - prevE.prevRy) * u,
                    lerpAngle(prevE.prevH, p.heading, u),
                  ];
                };
                const prevOffBridge = this.deckInfoAt(entry.prevRx, entry.prevRy, entry.prevTargetZ) === null;
                const curOffBridge = this.deckInfoAt(rx, ry, maxDeckZ) === null;
                const onPassTransition =
                  passerelleDeployed &&
                  (this.isOnPasserella(entry.prevRx, entry.prevRy) || this.isOnPasserella(rx, ry));
                if (prevOffBridge !== curOffBridge && !onPassTransition) {
                  // Exact 3-phase bridge-abutment step (R20): walk flat on paving up to exact stone step `uEdge`,
                  // step smoothly up/down the 25 cm bottom stair right at `uEdge` (<= 1.75 m/s, <= 0.25 m above paving),
                  // then follow bridge arch continuously with zero floating, zero slab clips, and C0 continuity (< 0.01 mm/us)!
                  const fNoRamp = (u: number): number => {
                    const [qx, qy, qh] = sampleXYH(u);
                    const linRef = prevE.prevRz + (rz - prevE.prevRz) * u;
                    return this.bridgeDeckFloorZ(qx, qy, groundZ(qx, qy), qh, s, 0, undefined, false, linRef);
                  };
                  const onAnyU = (u: number): boolean => {
                    const [qx, qy] = sampleXYH(u);
                    return fNoRamp(u) > groundZ(qx, qy) + 0.01;
                  };
                  const onShoeU = (u: number): boolean => {
                    const [qx, qy] = sampleXYH(u);
                    return fNoRamp(u) > groundZ(qx, qy) + 0.20;
                  };
                  const f0 = fNoRamp(0);
                  const f1 = fNoRamp(1);
                  zK1 = entry.prevRz - f0;
                  zK2 = rz - f1;
                  if (prevOffBridge) {
                    bridgeStep = 2;
                    let lo = 0;
                    let hi = 1;
                    if (onAnyU(0)) {
                      lo = 0;
                      hi = 0;
                    } else {
                      for (let it = 0; it < 12; it += 1) {
                        const mid = 0.5 * (lo + hi);
                        if (onAnyU(mid)) hi = mid;
                        else lo = mid;
                      }
                    }
                    bsUEdge = lo;
                    let sLo = bsUEdge;
                    let sHi = 1;
                    if (!onShoeU(1)) {
                      sHi = hi;
                    } else {
                      for (let it = 0; it < 12; it += 1) {
                        const mid = 0.5 * (sLo + sHi);
                        if (onShoeU(mid)) sHi = mid;
                        else sLo = mid;
                      }
                    }
                    const uEdgeHi = bsUEdge;
                    bsZLo = fNoRamp(bsUEdge);
                    bsZHi = Math.max(fNoRamp(hi), fNoRamp(sHi));
                    const fBridgeU = (u: number): number => Math.max(bsZHi, fNoRamp(u));
                    const stepRise = Math.max(0, bsZHi - bsZLo);
                    const spanU = 1 - uEdgeHi;
                    const qf: number[] = [bsZHi];
                    for (let qi = 1; qi < 16; qi += 1) qf.push(fBridgeU(uEdgeHi + (spanU * qi) / 16));
                    qf.push(Math.max(bsZHi, f1));
                    const effSd = interpMode === 'curve' ? quadCurveLength(entry.prevRx, entry.prevRy, curveMidX, curveMidY, rx, ry) : sd;
                    const totalVert = Math.abs(rz - entry.prevRz);
                    const baseCap =
                      (interpMode === 'curve' ? 2.45 : 2.50) +
                      Math.min(interpMode === 'curve' ? 1.85 : 2.35, Math.max(0, totalVert - 0.85) * 3.0);
                    const hCap = Math.max(baseCap, effSd * 1.35);
                    const mE = (spanU * effSd) / (16 * hCap);
                    const dzs: number[] = [];
                    for (let qi = 0; qi < 16; qi += 1) dzs.push(Math.abs(qf[qi + 1] - qf[qi]));
                    const stepD = stepRise > 0.0005 ? stepRise : 0;
                    // The flat stone before the step keeps its share of the step (the walker's own pace) unless the
                    // step and the deck need that time to climb gently; it never runs faster than hCap.
                    const mPre = bsUEdge > 1e-4 ? Math.max((bsUEdge * effSd) / hCap, Math.min(bsUEdge, 1 - deckPartTime(dzs, mE, stepD))) : 0;
                    const budget = Math.max(16 * mE + 0.02, 1 - mPre);
                    let vLo = 0.05;
                    let vHi = 8.0;
                    for (let wi = 0; wi < 14; wi += 1) {
                      const vm = 0.5 * (vLo + vHi);
                      let sumT = stepD > 0 ? Math.min(0.28, stepD / vm) : 0;
                      for (let qi = 0; qi < 16; qi += 1) sumT += Math.max(mE, dzs[qi] / vm);
                      if (sumT > budget) vLo = vm;
                      else vHi = vm;
                    }
                    const tsF = stepD > 0 ? Math.min(0.28, stepD / vHi) : 0;
                    const segT: number[] = [];
                    let sumSeg = 0;
                    for (let qi = 0; qi < 16; qi += 1) {
                      const ti = Math.max(mE, dzs[qi] / vHi);
                      segT.push(ti);
                      sumSeg += ti;
                    }
                    const qScale = budget / Math.max(1e-6, tsF + sumSeg);
                    const stepCap = stepD > 0 ? Math.min(budget * 0.5, Math.max(0.235, stepD / 1.95)) : 0;
                    const stepActual = Math.min(stepCap, tsF * qScale);
                    const segScale = (budget - stepActual) / Math.max(1e-6, sumSeg);
                    bsTimes = [mPre, mPre + stepActual];
                    let acc = bsTimes[1];
                    for (let qi = 0; qi < 16; qi += 1) {
                      acc += segT[qi] * segScale;
                      bsTimes.push(qi === 15 ? 1 : acc);
                    }
                    stepT = uEdgeHi;
                  } else {
                    bridgeStep = -2;
                    let lo = 0;
                    let hi = 1;
                    if (onAnyU(1)) {
                      lo = 1;
                      hi = 1;
                    } else {
                      for (let it = 0; it < 12; it += 1) {
                        const mid = 0.5 * (lo + hi);
                        if (onAnyU(mid)) lo = mid;
                        else hi = mid;
                      }
                    }
                    bsUEdge = hi;
                    let sLo = 0;
                    let sHi = bsUEdge;
                    if (!onShoeU(0)) {
                      sLo = lo;
                    } else {
                      for (let it = 0; it < 12; it += 1) {
                        const mid = 0.5 * (sLo + sHi);
                        if (onShoeU(mid)) sLo = mid;
                        else sHi = mid;
                      }
                    }
                    const uEdgeHi = bsUEdge;
                    bsZHi = Math.max(fNoRamp(lo), fNoRamp(sLo));
                    bsZLo = fNoRamp(bsUEdge);
                    const fBridgeU = (u: number): number => Math.max(bsZHi, fNoRamp(u));
                    const stepDrop = Math.max(0, bsZHi - bsZLo);
                    const qf: number[] = [Math.max(bsZHi, f0)];
                    for (let qi = 1; qi < 16; qi += 1) qf.push(fBridgeU((uEdgeHi * qi) / 16));
                    qf.push(bsZHi);
                    const effSd = interpMode === 'curve' ? quadCurveLength(entry.prevRx, entry.prevRy, curveMidX, curveMidY, rx, ry) : sd;
                    const totalVert = Math.abs(rz - entry.prevRz);
                    const baseCap =
                      (interpMode === 'curve' ? 2.45 : 2.50) +
                      Math.min(interpMode === 'curve' ? 1.85 : 2.35, Math.max(0, totalVert - 0.85) * 3.0);
                    const hCap = Math.max(baseCap, effSd * 1.35);
                    const mE = (uEdgeHi * effSd) / (16 * hCap);
                    const dzs: number[] = [];
                    for (let qi = 0; qi < 16; qi += 1) dzs.push(Math.abs(qf[qi + 1] - qf[qi]));
                    const stepD = stepDrop > 0.0005 ? stepDrop : 0;
                    // The flat stone after the step keeps its share of the step (the walker's own pace) unless the
                    // deck and the step need that time to come down gently; it never runs faster than hCap.
                    const mPost =
                      bsUEdge < 0.9999 ? Math.max(((1 - bsUEdge) * effSd) / hCap, Math.min(1 - bsUEdge, 1 - deckPartTime(dzs, mE, stepD))) : 0;
                    const budget = Math.max(16 * mE + 0.02, 1 - mPost);
                    let vLo = 0.05;
                    let vHi = 8.0;
                    for (let wi = 0; wi < 14; wi += 1) {
                      const vm = 0.5 * (vLo + vHi);
                      let sumT = stepD > 0 ? Math.min(0.28, stepD / vm) : 0;
                      for (let qi = 0; qi < 16; qi += 1) sumT += Math.max(mE, dzs[qi] / vm);
                      if (sumT > budget) vLo = vm;
                      else vHi = vm;
                    }
                    const tsF = stepD > 0 ? Math.min(0.28, stepD / vHi) : 0;
                    const segT: number[] = [];
                    let sumSeg = 0;
                    for (let qi = 0; qi < 16; qi += 1) {
                      const ti = Math.max(mE, dzs[qi] / vHi);
                      segT.push(ti);
                      sumSeg += ti;
                    }
                    const qScale = budget / Math.max(1e-6, tsF + sumSeg);
                    const stepCap = stepD > 0 ? Math.min(budget * 0.5, Math.max(0.235, stepD / 1.95)) : 0;
                    const stepActual = Math.min(stepCap, tsF * qScale);
                    const segScale = (budget - stepActual) / Math.max(1e-6, sumSeg);
                    bsTimes = [];
                    let acc = 0;
                    for (let qi = 0; qi < 16; qi += 1) {
                      acc += segT[qi] * segScale;
                      bsTimes.push(acc);
                    }
                    bsTimes.push(acc + stepActual);
                    stepT = uEdgeHi;
                  }
                } else {
                  const zStart = entry.prevRz;
                  const zEnd = rz;
                  const knotGaitAmp = Math.max(0.30, moving ? Math.min(1, p.speedMs / 1.25) * gaitScale : 0.30);
                  const knots = [zStart, zStart, zStart, zStart, zEnd];
                  const knotSurf = [zStart, zStart, zStart, zStart, zEnd];
                  for (let ki = 1; ki <= 3; ki += 1) {
                    const uC = ki * 0.25;
                    const [qxC, qyC, qhC] = sampleXYH(uC);
                    const qDeckTgt = this.bridgeTargetFor(qxC, qyC, entry.prevPz + (p.z - entry.prevPz) * uC, passerelleDeployed);
                    const surfC = this.surfaceAt(qxC, qyC, passerelleDeployed, qDeckTgt);
                    knotSurf[ki] = surfC;
                    const linZ = zStart + (zEnd - zStart) * uC;
                    let req = Math.max(linZ, surfC <= Math.max(zStart, zEnd) + 0.20 ? surfC : linZ);
                    const cZ0 = this.bridgeDeckFloorZ(qxC, qyC, req, qhC, s, knotGaitAmp, undefined, true);
                    if (cZ0 > req) req = cZ0;
                    knots[ki] = req;
                  }
                  for (const u of [0.06, 0.12, 0.18]) {
                    const [qx, qy, qh] = sampleXYH(u);
                    const baseL = zStart + (knots[1] - zStart) * (u * 4);
                    const cZ = this.bridgeDeckFloorZ(qx, qy, baseL, qh, s, knotGaitAmp, undefined, true);
                    if (cZ > baseL) {
                      const need = zStart + (cZ - zStart) / (u * 4);
                      const cap1 = knotSurf[1] + 0.26;
                      if (need > knots[1] && need <= Math.min(cZ + 0.18, cap1)) knots[1] = need;
                    }
                  }
                  // Also cover interior segments [0.25, 0.50] and [0.50, 0.75] at full pedestrian gait amplitude so a
                  // swung shoe grazing a bridge abutment mid-segment never relies on a discontinuous render-time floor lift (R21).
                  for (const [u, ka, kb] of [
                    [0.33, 1, 2],
                    [0.42, 1, 2],
                    [0.58, 2, 3],
                    [0.67, 2, 3],
                  ] as const) {
                    const [qx, qy, qh] = sampleXYH(u);
                    const fSeg = (u - ka * 0.25) * 4;
                    const baseM = knots[ka] + (knots[kb] - knots[ka]) * fSeg;
                    const cZ = this.bridgeDeckFloorZ(qx, qy, baseM, qh, s, knotGaitAmp, undefined, false);
                    if (cZ > baseM) {
                      const capA = knotSurf[ka] + 0.26;
                      const capB = knotSurf[kb] + 0.26;
                      if (cZ > knots[ka] && cZ <= capA) knots[ka] = cZ;
                      if (cZ > knots[kb] && cZ <= capB) knots[kb] = cZ;
                    }
                  }
                  for (const u of [0.82, 0.88, 0.94]) {
                    const [qx, qy, qh] = sampleXYH(u);
                    const w3 = (1 - u) * 4;
                    const baseR = zEnd + (knots[3] - zEnd) * w3;
                    const cZ = this.bridgeDeckFloorZ(qx, qy, baseR, qh, s, knotGaitAmp, undefined, true);
                    if (cZ > baseR) {
                      const need = zEnd + (cZ - zEnd) / w3;
                      const cap3 = knotSurf[3] + 0.26;
                      if (need > knots[3] && need <= Math.min(cZ + 0.18, cap3)) knots[3] = need;
                    }
                  }
                  const maxSegDz = 2.12 * 0.25 * stepDt;
                  knots[0] = entry.prevRz;
                  knots[4] = rz;
                  for (let ki = 1; ki <= 3; ki += 1) {
                    if (knots[ki] > knots[ki - 1] + maxSegDz) knots[ki] = knots[ki - 1] + maxSegDz;
                  }
                  for (let ki = 3; ki >= 1; ki -= 1) {
                    if (knots[ki] > knots[ki + 1] + maxSegDz) knots[ki] = knots[ki + 1] + maxSegDz;
                  }
                  zK1 = knots[1];
                  zK2 = knots[2];
                  zK3 = knots[3];
                }
              }
            }
          } else {
            interpMode = 'hold';
          }
        } else {
          interpMode = onElevated ? 'surface' : 'linear';
        }
        // Compute continuous 5-knot gait-amplitude spline + continuous walking phase across EVERY tick & mode
        // (zero 60-frame rigid slides on curves/ramps and zero 2-microsecond vertex jumps at alpha = 1, R18!).
        const stepDistNew = entry && entry.hasPrev ? Math.hypot(rx - entry.prevRx, ry - entry.prevRy) : 0;
        const canWalkNow = moving && (!entry || !entry.hasPrev || stepDistNew > 0.02 * stepDt);
        const speedAmp = canWalkNow ? Math.min(1, p.speedMs / 1.25) : 0;
        const curGaitAmp = speedAmp * gaitScale;
        const nearBridgeTick =
          entry && entry.hasPrev
            ? this.isNearBridge(entry.prevRx, entry.prevRy, 2.2) || this.isNearBridge(rx, ry, 2.2)
            : this.isNearBridge(rx, ry, 2.2);
        const prevGaitAmp = entry && entry.hasPrev ? entry.prevGaitAmp : curGaitAmp;
        let gK1 = interpMode === 'linear' ? prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.25 : Math.min(prevGaitAmp, curGaitAmp);
        let gK2 = interpMode === 'linear' ? prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.50 : gK1;
        let gK3 = interpMode === 'linear' ? prevGaitAmp + (curGaitAmp - prevGaitAmp) * 0.75 : gK1;
        if (entry && entry.hasPrev && speedAmp > 0 && (interpMode === 'surface' || interpMode === 'ramp' || interpMode === 'curve')) {
          const prevE = entry;
          const evalPosAt = (t: number): { qx: number; qy: number; qz: number; qh: number } => {
            let uX = t;
            let qz = rz;
            if (bridgeStep === 0) {
              const f = t * 4;
              if (f <= 1) qz = prevE.prevRz + (zK1 - prevE.prevRz) * f;
              else if (f <= 2) qz = zK1 + (zK2 - zK1) * (f - 1);
              else if (f <= 3) qz = zK2 + (zK3 - zK2) * (f - 2);
              else qz = zK3 + (rz - zK3) * (f - 3);
            }
            let bsStepZ: number | null = null;
            if (bridgeStep === 2 && bsTimes) {
              const uEdgeHi = stepT;
              const spanU = 1 - uEdgeHi;
              if (t <= bsTimes[0]) {
                uX = bsTimes[0] > 1e-6 ? bsUEdge * (t / bsTimes[0]) : bsUEdge;
              } else if (t < bsTimes[1]) {
                uX = bsUEdge;
                const fr = (t - bsTimes[0]) / Math.max(1e-6, bsTimes[1] - bsTimes[0]);
                bsStepZ = bsZLo + (bsZHi - bsZLo) * fr;
              } else {
                uX = 1;
                for (let qi = 0; qi < 16; qi += 1) {
                  const ta = bsTimes[1 + qi];
                  const tb = bsTimes[2 + qi];
                  if (t <= tb || qi === 15) {
                    const fr = (t - ta) / Math.max(1e-6, tb - ta);
                    uX = uEdgeHi + (spanU * (qi + Math.min(1, Math.max(0, fr)))) / 16;
                    break;
                  }
                }
              }
            } else if (bridgeStep === -2 && bsTimes) {
              const uEdgeHi = stepT;
              if (t <= bsTimes[15]) {
                uX = uEdgeHi;
                for (let qi = 0; qi < 16; qi += 1) {
                  const ta = qi === 0 ? 0 : bsTimes[qi - 1];
                  const tb = bsTimes[qi];
                  if (t <= tb || qi === 15) {
                    const fr = (t - ta) / Math.max(1e-6, tb - ta);
                    uX = (uEdgeHi * (qi + Math.min(1, Math.max(0, fr)))) / 16;
                    break;
                  }
                }
              } else if (t < bsTimes[16]) {
                uX = bsUEdge;
                const fr = (t - bsTimes[15]) / Math.max(1e-6, bsTimes[16] - bsTimes[15]);
                bsStepZ = bsZHi + (bsZLo - bsZHi) * fr;
              } else {
                uX = bsUEdge + (1 - bsUEdge) * ((t - bsTimes[16]) / Math.max(1e-6, 1 - bsTimes[16]));
              }
            }
            let qx: number;
            let qy: number;
            if (interpMode === 'curve') {
              const u1 = 1 - uX;
              qx = u1 * u1 * prevE.prevRx + 2 * u1 * uX * curveMidX + uX * uX * rx;
              qy = u1 * u1 * prevE.prevRy + 2 * u1 * uX * curveMidY + uX * uX * ry;
            } else {
              qx = prevE.prevRx + (rx - prevE.prevRx) * uX;
              qy = prevE.prevRy + (ry - prevE.prevRy) * uX;
            }
            const qh = lerpAngle(prevE.prevH, p.heading, uX);
            if (bridgeStep === 2 || bridgeStep === -2) {
              const linRef = prevE.prevRz + (rz - prevE.prevRz) * uX;
              const onBridgeSide = bridgeStep === 2 ? (bsTimes !== null && t >= bsTimes[1]) : (bsTimes !== null && t <= bsTimes[15]);
              let fNow = bsStepZ !== null ? bsStepZ : this.bridgeDeckFloorZ(qx, qy, groundZ(qx, qy), qh, s, 0, undefined, false, linRef);
              if (onBridgeSide && fNow < bsZHi) fNow = bsZHi;
              qz = fNow + zK1 * (1 - t) + zK2 * t;
            }
            return { qx, qy, qz, qh };
          };
          const safeAmpAt = (t: number, capAmp = speedAmp): number => {
            if (capAmp <= 0) return 0;
            const { qx, qy, qz, qh } = evalPosAt(t);
            const qSimZ = bridgeStep !== 0 ? qz : prevE.prevPz + (p.z - prevE.prevPz) * t;
            const qMaxDeck = this.bridgeTargetFor(qx, qy, qSimZ, passerelleDeployed);
            return speedAmp * this.maxGaitScaleAt(qx, qy, qh, s, qz, passerelleDeployed, qMaxDeck, Math.min(1.0, capAmp / speedAmp));
          };
          const nearBrGait = nearBridgeTick && !(stepDistNew <= 0.25 && bridgeStep === 0 && interpMode === 'surface');
          if (!nearBrGait) {
            const a4 = safeAmpAt(0.50);
            if (
              interpMode === 'surface' &&
              prevGaitAmp >= speedAmp - 0.001 &&
              curGaitAmp >= speedAmp - 0.001 &&
              a4 >= speedAmp - 0.001
            ) {
              gK1 = speedAmp;
              gK2 = speedAmp;
              gK3 = speedAmp;
            } else {
              const a2 = safeAmpAt(0.25, a4);
              const a6 = safeAmpAt(0.75, a4);
              gK1 = Math.min(prevGaitAmp, a2, a4);
              gK2 = Math.min(a2, a4, a6);
              gK3 = Math.min(a4, a6, curGaitAmp);
            }
          } else {
            const a2 = safeAmpAt(0.25);
            const a4 = safeAmpAt(0.50);
            const a6 = safeAmpAt(0.75);
            if (
              bridgeStep === 0 &&
              interpMode === 'surface' &&
              prevGaitAmp >= speedAmp - 0.001 &&
              curGaitAmp >= speedAmp - 0.001 &&
              a2 >= speedAmp - 0.001 &&
              a4 >= speedAmp - 0.001 &&
              a6 >= speedAmp - 0.001
            ) {
              gK1 = speedAmp;
              gK2 = speedAmp;
              gK3 = speedAmp;
            } else {
              const a3 = safeAmpAt(0.375, Math.max(a2, a4));
              const a5 = safeAmpAt(0.625, Math.max(a4, a6));
              let k1 = Math.min(a2, a3);
              if (k1 > 0) k1 = Math.min(k1, safeAmpAt(0.06, k1));
              if (k1 > 0) k1 = Math.min(k1, safeAmpAt(0.16, k1));
              let k3 = Math.min(a5, a6);
              if (k3 > 0) k3 = Math.min(k3, safeAmpAt(0.84, k3));
              if (k3 > 0) k3 = Math.min(k3, safeAmpAt(0.94, k3));
              gK1 = k1;
              gK2 = Math.min(a3, a4, a5);
              gK3 = k3;
              if (prevGaitAmp < gK1 && gK1 > 0) gK1 = Math.min(gK1, safeAmpAt(0.02, gK1));
              if (curGaitAmp < gK3 && gK3 > 0) gK3 = Math.min(gK3, safeAmpAt(0.98, gK3));
            }
          }
        }
        const tauInit = Math.PI * 2;
        const gaitFreq = 3.8 + p.speedMs * 2.4;
        const rawInitPhase = (animSeconds - clampedAlpha * stepDt) * gaitFreq + p.id * 1.37;
        const basePhase = entry && entry.hasPrev ? entry.prevPhase : ((rawInitPhase % tauInit) + tauInit) % tauInit;
        const endPhase = canWalkNow ? basePhase + gaitFreq * stepDt : basePhase;
        if (entry) {
          entry.px = p.x;
          entry.py = p.y;
          entry.pz = p.z;
          entry.ph = p.heading;
          entry.s = s;
          entry.moving = moving;
          entry.hasCart = wantsCart;
          entry.rx = rx;
          entry.ry = ry;
          entry.rz = rz;
          entry.shZ = shZ;
          entry.shNx = shNx;
          entry.shNy = shNy;
          entry.shNz = shNz;
          entry.shScale = shScale;
          entry.cx = cx;
          entry.cy = cy;
          entry.cz = cz;
          entry.ch = ch;
          entry.cPitch = cPitch;
          entry.onElevated = onElevated;
          entry.targetZ = maxDeckZ;
          entry.interpMode = interpMode;
          entry.curveMidX = curveMidX;
          entry.curveMidY = curveMidY;
          entry.zK1 = zK1;
          entry.zK2 = zK2;
          entry.zK3 = zK3;
          entry.bridgeStep = bridgeStep;
          entry.stepT = stepT;
          entry.stepZ = stepZ;
          entry.bsUEdge = bsUEdge;
          entry.bsZLo = bsZLo;
          entry.bsZHi = bsZHi;
          entry.bsTimes = bsTimes;
          entry.gaitScale = gaitScale;
          entry.curGaitAmp = curGaitAmp;
          entry.gK1 = gK1;
          entry.gK2 = gK2;
          entry.gK3 = gK3;
          entry.endPhase = endPhase;
          entry.nearBridgeTick = nearBridgeTick;
          entry.seenTick = tick;
          entry.dirty = true;
          entry.cheap = false;
        } else {
          entry = {
            px: p.x,
            py: p.y,
            pz: p.z,
            ph: p.heading,
            s,
            moving,
            hasCart: wantsCart,
            rx,
            ry,
            rz,
            shZ,
            shNx,
            shNy,
            shNz,
            shScale,
            cx,
            cy,
            cz,
            ch,
            cPitch,
            hasPrev: false,
            prevPz: p.z,
            prevRx: rx,
            prevRy: ry,
            prevRz: rz,
            prevShZ: shZ,
            prevShNx: shNx,
            prevShNy: shNy,
            prevShNz: shNz,
            prevShScale: shScale,
            prevH: p.heading,
            prevHasCart: wantsCart,
            prevCx: cx,
            prevCy: cy,
            prevCz: cz,
            prevCh: ch,
            prevCPitch: cPitch,
            onElevated,
            prevOnElevated: onElevated,
            targetZ: maxDeckZ,
            prevTargetZ: maxDeckZ,
            interpMode,
            curveMidX,
            curveMidY,
            zK1,
            zK2,
            zK3,
            bridgeStep,
            stepT,
            stepZ,
            bsUEdge,
            bsZLo,
            bsZHi,
            bsTimes,
            gaitScale,
            prevGaitScale: gaitScale,
            curGaitAmp,
            prevGaitAmp: curGaitAmp,
            gK1: curGaitAmp,
            gK2: curGaitAmp,
            gK3: curGaitAmp,
            prevPhase: basePhase,
            endPhase,
            lastPhase: endPhase,
            lastGaitAmp: curGaitAmp,
            lastX: rx,
            lastY: ry,
            lastZ: rz,
            nearBridgeTick,
            seenTick: tick,
            id: p.id,
            dirty: true,
            canInterp: false,
            dH: 0,
            trigH: NaN,
            trigCos: 0,
            trigSin: 0,
            role: null,
            prefBucket: 0,
            cheap: false,
            prevPx: p.x,
            prevPy: p.y,
          };
          this.poseCache.set(p.id, entry);
        }
      }

      entryAt[i] = entry;
      if (entry.dirty) {
        // Interpolation facts that hold until the next solve or capturePrev: the turn to make and whether
        // there is anything to interpolate (the per-frame test minus `alpha < 1`).
        entry.dirty = false;
        if (entry.hasPrev) {
          let dH = p.heading - entry.prevH;
          while (dH > Math.PI) dH -= Math.PI * 2;
          while (dH < -Math.PI) dH += Math.PI * 2;
          entry.dH = dH;
          const stepDist = Math.hypot(rx - entry.prevRx, ry - entry.prevRy);
          const zDist = Math.abs(rz - entry.prevRz);
          const hDist = Math.abs(entry.prevH + dH * 1 - entry.prevH);
          entry.canInterp = (stepDist > 0.0002 && stepDist <= 4.5) || (stepDist <= 0.0002 && (zDist > 0.0005 || hDist > 0.001));
        } else {
          entry.dH = 0;
          entry.canInterp = false;
        }
      }

      // Smooth 60 FPS sub-tick interpolation between 1 Hz simulation ticks so pedestrians walk naturally
      // rather than freezing and teleporting once per second, while keeping soles flush with bridges/stone!
      let drawX = rx;
      let drawY = ry;
      let drawZ = rz;
      let drawH = p.heading;
      let drawShZ = shZ;
      let drawShNx = shNx;
      let drawShNy = shNy;
      let drawShNz = shNz;
      let drawShScale = shScale;
      let drawCx = cx;
      let drawCy = cy;
      let drawCz = cz;
      let drawCh = ch;
      let drawCPitch = cPitch;

      if (entry.canInterp && clampedAlpha < 1) {
        const mode = entry.interpMode;
        if (mode === 'linear') {
          // Fast path for ~95% of pedestrians walking on flat stone paving (zero per-frame polygon/bridge queries, R22!)
          // Always linearly interpolate drawZ/drawShZ (matching the linear island triangle slope and avoiding elevationAt cm rounding steps!).
          drawX = entry.prevRx + (rx - entry.prevRx) * clampedAlpha;
          drawY = entry.prevRy + (ry - entry.prevRy) * clampedAlpha;
          drawH = entry.prevH + entry.dH * clampedAlpha;
          drawZ = entry.prevRz + (rz - entry.prevRz) * clampedAlpha;
          drawShZ = entry.prevShZ + (shZ - entry.prevShZ) * clampedAlpha;
          drawShScale = Math.min(entry.shScale, entry.prevShScale);
          if (wantsCart && entry.prevHasCart) {
            const cartDist = Math.hypot(cx - entry.prevCx, cy - entry.prevCy);
            if (cartDist <= 4.5) {
              drawCx = entry.prevCx + (cx - entry.prevCx) * clampedAlpha;
              drawCy = entry.prevCy + (cy - entry.prevCy) * clampedAlpha;
              drawCh = lerpAngle(entry.prevCh, ch, clampedAlpha);
              drawCPitch = entry.prevCPitch + (cPitch - entry.prevCPitch) * clampedAlpha;
              drawCz = entry.prevCz + (cz - entry.prevCz) * clampedAlpha;
            }
          }
        } else if (mode === 'surface') {
          drawX = entry.prevRx + (rx - entry.prevRx) * clampedAlpha;
          drawY = entry.prevRy + (ry - entry.prevRy) * clampedAlpha;
          drawH = entry.prevH + entry.dH * clampedAlpha;
          drawZ = zSplineAt(entry.prevRz, entry.zK1, entry.zK2, entry.zK3, rz, clampedAlpha);
          const iSimZ = entry.prevPz + (p.z - entry.prevPz) * clampedAlpha;
          const iMaxDeckZ = this.bridgeTargetFor(drawX, drawY, iSimZ, passerelleDeployed);
          drawShZ = this.surfaceAt(drawX, drawY, passerelleDeployed, iMaxDeckZ);
          const iNorm = this.surfaceNormalAt(drawX, drawY, passerelleDeployed, iMaxDeckZ);
          const iFit = this.fitShadowPose(drawX, drawY, drawShZ, iNorm[0], iNorm[1], iNorm[2], s, passerelleDeployed, iMaxDeckZ);
          drawShScale = iFit.shScale;
          drawShNx = iFit.shNx;
          drawShNy = iFit.shNy;
          drawShNz = iFit.shNz;
        } else if (mode === 'ramp' || mode === 'curve') {
          let uX = clampedAlpha;
          let bsStepZNow: number | null = null;
          if (entry.bridgeStep === 1) {
            if (clampedAlpha <= entry.stepT) {
              uX = 0;
              drawZ = entry.prevRz + (entry.stepZ - entry.prevRz) * (clampedAlpha / entry.stepT);
            } else {
              uX = (clampedAlpha - entry.stepT) / (1 - entry.stepT);
              const f = uX * 4;
              if (f <= 1) drawZ = entry.stepZ + (entry.zK1 - entry.stepZ) * f;
              else if (f <= 2) drawZ = entry.zK1 + (entry.zK2 - entry.zK1) * (f - 1);
              else if (f <= 3) drawZ = entry.zK2 + (entry.zK3 - entry.zK2) * (f - 2);
              else drawZ = entry.zK3 + (rz - entry.zK3) * (f - 3);
            }
          } else if (entry.bridgeStep === -1) {
            const cut = 1 - entry.stepT;
            if (clampedAlpha >= cut) {
              uX = 1;
              drawZ = entry.stepZ + (rz - entry.stepZ) * ((clampedAlpha - cut) / entry.stepT);
            } else {
              uX = clampedAlpha / cut;
              const f = uX * 4;
              if (f <= 1) drawZ = entry.prevRz + (entry.zK1 - entry.prevRz) * f;
              else if (f <= 2) drawZ = entry.zK1 + (entry.zK2 - entry.zK1) * (f - 1);
              else if (f <= 3) drawZ = entry.zK2 + (entry.zK3 - entry.zK2) * (f - 2);
              else drawZ = entry.zK3 + (entry.stepZ - entry.zK3) * (f - 3);
            }
          } else if (entry.bridgeStep === 2 && entry.bsTimes) {
            const bt = entry.bsTimes;
            const uEdgeHi = entry.stepT;
            const spanU = 1 - uEdgeHi;
            if (clampedAlpha <= bt[0]) {
              uX = bt[0] > 1e-6 ? entry.bsUEdge * (clampedAlpha / bt[0]) : entry.bsUEdge;
            } else if (clampedAlpha < bt[1]) {
              uX = entry.bsUEdge;
              const fr = (clampedAlpha - bt[0]) / Math.max(1e-6, bt[1] - bt[0]);
              bsStepZNow = entry.bsZLo + (entry.bsZHi - entry.bsZLo) * fr;
            } else {
              uX = 1;
              for (let qi = 0; qi < 16; qi += 1) {
                const ta = bt[1 + qi];
                const tb = bt[2 + qi];
                if (clampedAlpha <= tb || qi === 15) {
                  const fr = (clampedAlpha - ta) / Math.max(1e-6, tb - ta);
                  uX = uEdgeHi + (spanU * (qi + Math.min(1, Math.max(0, fr)))) / 16;
                  break;
                }
              }
            }
          } else if (entry.bridgeStep === -2 && entry.bsTimes) {
            const bt = entry.bsTimes;
            const uEdgeHi = entry.stepT;
            if (clampedAlpha <= bt[15]) {
              uX = uEdgeHi;
              for (let qi = 0; qi < 16; qi += 1) {
                const ta = qi === 0 ? 0 : bt[qi - 1];
                const tb = bt[qi];
                if (clampedAlpha <= tb || qi === 15) {
                  const fr = (clampedAlpha - ta) / Math.max(1e-6, tb - ta);
                  uX = (uEdgeHi * (qi + Math.min(1, Math.max(0, fr)))) / 16;
                  break;
                }
              }
            } else if (clampedAlpha < bt[16]) {
              uX = entry.bsUEdge;
              const fr = (clampedAlpha - bt[15]) / Math.max(1e-6, bt[16] - bt[15]);
              bsStepZNow = entry.bsZHi + (entry.bsZLo - entry.bsZHi) * fr;
            } else {
              uX = entry.bsUEdge + (1 - entry.bsUEdge) * ((clampedAlpha - bt[16]) / Math.max(1e-6, 1 - bt[16]));
            }
          } else {
            drawZ = zSplineAt(entry.prevRz, entry.zK1, entry.zK2, entry.zK3, rz, clampedAlpha);
          }
          if (mode === 'curve') {
            const u1 = 1 - uX;
            drawX = u1 * u1 * entry.prevRx + 2 * u1 * uX * entry.curveMidX + uX * uX * rx;
            drawY = u1 * u1 * entry.prevRy + 2 * u1 * uX * entry.curveMidY + uX * uX * ry;
          } else {
            drawX = entry.prevRx + (rx - entry.prevRx) * uX;
            drawY = entry.prevRy + (ry - entry.prevRy) * uX;
          }
          drawH = entry.prevH + entry.dH * uX;
          if (entry.bridgeStep === 2 || entry.bridgeStep === -2) {
            const linRefZ = entry.prevRz + (rz - entry.prevRz) * uX;
            const onBridgeSide =
              entry.bridgeStep === 2
                ? entry.bsTimes !== null && clampedAlpha >= entry.bsTimes[1]
                : entry.bsTimes !== null && clampedAlpha <= entry.bsTimes[15];
            let fNow = bsStepZNow !== null ? bsStepZNow : this.bridgeDeckFloorZ(drawX, drawY, groundZ(drawX, drawY), drawH, s, 0, undefined, false, linRefZ);
            if (onBridgeSide && fNow < entry.bsZHi) fNow = entry.bsZHi;
            // Decay any sub-millimeter endpoint offset (zK1/zK2) to 0 well before the abutment step boundary so a
            // negative zK1/zK2 never pulls drawZ 1 mm below bsZHi right as shoes cross proj = 0 / len (R21).
            const k1End = entry.bridgeStep === -2 && entry.bsTimes ? Math.max(0.05, entry.bsTimes[15] * 0.5) : 1;
            const wK1 = clampedAlpha < k1End ? 1 - clampedAlpha / k1End : 0;
            const k2Start = entry.bridgeStep === 2 && entry.bsTimes ? Math.min(0.95, 1 - (1 - entry.bsTimes[1]) * 0.5) : 0;
            const wK2 = clampedAlpha > k2Start ? (clampedAlpha - k2Start) / Math.max(1e-6, 1 - k2Start) : 0;
            drawZ = fNow + entry.zK1 * wK1 + entry.zK2 * wK2;
          }
          drawShScale = 0;
        } else {
          // Unsupported chord corner hold: preserve vertical continuity without crossing open water,
          // capping vertical rate <= 1.90 m/s (<= 0.19 m per 0.1 s) while staying strictly above bridge decks (R18)!
          // On flooded passerella side-holds away from bridges, keep soles grounded on prev/cur surface (never mid-air).
          const riseH = rz - entry.prevRz;
          const allowMidAirRamp =
            !passerelleDeployed || this.isNearBridge(entry.prevRx, entry.prevRy, 2.2) || this.isNearBridge(rx, ry, 2.2);
          if (allowMidAirRamp && riseH > 0.05) {
            const tSwitch = Math.min(0.92, Math.max(0.5, riseH / 1.85));
            if (clampedAlpha < tSwitch) {
              drawX = entry.prevRx;
              drawY = entry.prevRy;
              drawH = entry.prevH;
              drawZ = entry.prevRz + riseH * (clampedAlpha / tSwitch);
            } else {
              drawZ = rz;
            }
            drawShScale = 0;
          } else if (allowMidAirRamp && riseH < -0.05) {
            const dropH = -riseH;
            const tSwitch = Math.max(0.08, Math.min(0.5, 1 - dropH / 1.85));
            if (clampedAlpha < tSwitch) {
              drawX = entry.prevRx;
              drawY = entry.prevRy;
              drawH = entry.prevH;
              drawZ = entry.prevRz;
            } else {
              drawZ = entry.prevRz - dropH * ((clampedAlpha - tSwitch) / (1 - tSwitch));
            }
            drawShScale = 0;
          } else if (clampedAlpha < 0.5) {
            drawX = entry.prevRx;
            drawY = entry.prevRy;
            drawZ = entry.prevRz;
            drawH = entry.prevH;
            drawShZ = entry.prevShZ;
            drawShNx = entry.prevShNx;
            drawShNy = entry.prevShNy;
            drawShNz = entry.prevShNz;
            drawShScale = entry.prevShScale;
          }
        }
        if (mode !== 'linear' && wantsCart && entry.prevHasCart) {
          const cartDist = Math.hypot(cx - entry.prevCx, cy - entry.prevCy);
          if (cartDist <= 4.5) {
            const icx = entry.prevCx + (cx - entry.prevCx) * clampedAlpha;
            const icy = entry.prevCy + (cy - entry.prevCy) * clampedAlpha;
            if (!this.hasSupportIndex || this.isSupportedPoint(icx, icy)) {
              drawCx = icx;
              drawCy = icy;
              drawCh = lerpAngle(entry.prevCh, ch, clampedAlpha);
              drawCPitch = entry.prevCPitch + (cPitch - entry.prevCPitch) * clampedAlpha;
              drawCz = this.surfaceZForModel(
                drawCx,
                drawCy,
                drawCh,
                1.2,
                this.wheelVerts.length > 0 ? this.wheelVerts : this.cartVerts,
                drawZ,
                passerelleDeployed,
                drawCPitch,
              );
            }
          }
        }
      }

      // Drive GPU leg-and-arm walking gait continuously across ALL interpolation modes & tick boundaries (R18/R19!)
      let finalGaitAmp = entry.curGaitAmp;
      const finalGaitPhase = entry.prevPhase + (entry.endPhase - entry.prevPhase) * clampedAlpha;
      if (entry.hasPrev) {
        const gf = clampedAlpha * 4;
        if (gf <= 1) finalGaitAmp = entry.prevGaitAmp + (entry.gK1 - entry.prevGaitAmp) * gf;
        else if (gf <= 2) finalGaitAmp = entry.gK1 + (entry.gK2 - entry.gK1) * (gf - 1);
        else if (gf <= 3) finalGaitAmp = entry.gK2 + (entry.gK3 - entry.gK2) * (gf - 2);
        else {
          const u4 = gf - 3;
          const blend = entry.bridgeStep === 2 && entry.curGaitAmp > entry.gK3 + 0.25 ? u4 * u4 * u4 : u4;
          finalGaitAmp = entry.gK3 + (entry.curGaitAmp - entry.gK3) * blend;
        }
        // Smoothly gather feet during the 0.15 s bridge bottom-stair step so a swung heel never clips proj > 0 mid-step (R20)
        if ((entry.bridgeStep === 2 || entry.bridgeStep === -2) && entry.bsTimes && clampedAlpha < 1) {
          const st0 = entry.bridgeStep === 2 ? entry.bsTimes[0] : entry.bsTimes[15];
          const st1 = entry.bridgeStep === 2 ? entry.bsTimes[1] : entry.bsTimes[16];
          if (st1 > st0 + 1e-5) {
            const wPre = Math.min(0.18, st0);
            const wPost = Math.min(0.18, 1 - st1);
            let mask = 1;
            if (clampedAlpha >= st0 && clampedAlpha <= st1) {
              mask = 0;
            } else if (clampedAlpha < st0 && wPre > 1e-5 && clampedAlpha > st0 - wPre) {
              mask = (st0 - clampedAlpha) / wPre;
            } else if (clampedAlpha > st1 && wPost > 1e-5 && clampedAlpha < st1 + wPost) {
              mask = (clampedAlpha - st1) / wPost;
            }
            finalGaitAmp *= mask;
          }
        }
      }
      entry.lastPhase = finalGaitPhase;
      // Crowd bucket by role (first one with room when the preferred one is full) and the clip for this pose.
      if (entry.role !== p.role) {
        entry.role = p.role;
        entry.prefBucket =
          p.role === 'porter'
            ? this.porterBucketId
            : p.role === 'worker'
              ? this.workerBucketIds[p.id % this.workerBucketIds.length]
              : p.role === 'resident'
                ? this.residentBucketIds[p.id % this.residentBucketIds.length]
                : this.touristBucketIds[p.id % this.touristBucketIds.length];
      }
      let bucket = buckets[entry.prefBucket];
      if (bucket.count >= bucket.capacity) {
        bucket = buckets[0];
        for (let k = 0; k < buckets.length; k += 1) {
          if (buckets[k].count < buckets[k].capacity) {
            bucket = buckets[k];
            break;
          }
        }
      }
      const bi = bucket.count;
      const isWalkingPose = finalGaitAmp > 0.0001;
      let clip: number;
      if (wantsCart) clip = CLIP_PUSHING;
      else if (isWalkingPose) clip = p.paceMs > JOG_PACE_MS ? CLIP_JOG : bucket.walkClip;
      else {
        const m = p.id % 3;
        clip = m === 0 ? CLIP_TALKING : m === 1 ? CLIP_PHONE : CLIP_IDLE;
      }
      const skinAmp = !isWalkingPose
        ? 0
        : clip === CLIP_PUSHING
          ? Math.min(finalGaitAmp, 0.62)
          : clip === CLIP_JOG
            ? Math.min(finalGaitAmp, 0.78)
            : finalGaitAmp;
      entry.lastGaitAmp = skinAmp;

      // Exact C0-continuous bridge slab floor at the actual rendered pose & exact displayed GPU stride amplitude (0.00 mm slab contacts at 60 Hz, R19/R20!)
      if (entry.nearBridgeTick) {
        drawZ = this.bridgeDeckFloorZ(drawX, drawY, drawZ, drawH, s, skinAmp, finalGaitPhase, false);
      }

      entry.lastX = drawX;
      entry.lastY = drawY;
      entry.lastZ = drawZ;

      bucket.clips[bi] = clip;
      const o2 = bi * 2;
      if (!isWalkingPose) {
        bucket.strides[o2] = 0;
        bucket.strides[o2 + 1] = 0;
        if (!entry.nearBridgeTick && atlas && animSeconds > 0) {
          const dur = atlas.clipDurations[clip] ?? 2.5;
          bucket.idles[o2] = (animSeconds / dur) * Math.PI * 2 + p.id * 1.37;
          bucket.idles[o2 + 1] = 0.55;
        } else {
          bucket.idles[o2] = 0;
          bucket.idles[o2 + 1] = 0;
        }
      } else {
        bucket.strides[o2] = finalGaitPhase;
        bucket.strides[o2 + 1] = skinAmp;
        bucket.idles[o2] = 0;
        bucket.idles[o2 + 1] = 0;
      }

      // Direct column-major Y-rotation + uniform scale matrix write (zero Quaternion/Matrix4 overhead at 60 FPS, R22).
      // The cosine and sine are kept per person for as long as the drawn heading stays the same.
      if (drawH !== entry.trigH) {
        const th = drawH + Math.PI * 0.5;
        entry.trigCos = Math.cos(th);
        entry.trigSin = Math.sin(th);
        entry.trigH = drawH;
      }
      const csY = entry.trigCos * s;
      const snY = entry.trigSin * s;
      const pArr = bucket.matrices;
      const pOff = bi * 16;
      pArr[pOff] = csY;
      pArr[pOff + 1] = 0;
      pArr[pOff + 2] = -snY;
      pArr[pOff + 3] = 0;
      pArr[pOff + 4] = 0;
      pArr[pOff + 5] = s;
      pArr[pOff + 6] = 0;
      pArr[pOff + 7] = 0;
      pArr[pOff + 8] = snY;
      pArr[pOff + 9] = 0;
      pArr[pOff + 10] = csY;
      pArr[pOff + 11] = 0;
      pArr[pOff + 12] = drawX;
      pArr[pOff + 13] = drawZ;
      pArr[pOff + 14] = -drawY;
      pArr[pOff + 15] = 1;
      if (bucket.colors !== null) {
        const colour = OUTFIT_COLORS[p.outfit % OUTFIT_COLORS.length];
        const o3 = bi * 3;
        bucket.colors[o3] = colour.r;
        bucket.colors[o3 + 1] = colour.g;
        bucket.colors[o3 + 2] = colour.b;
      }
      bucket.ids[bi] = p.id;
      bucket.count = bi + 1;
      if (shArr !== null && drawShScale > 0.01) {
        if (drawShNy > 0.999999) {
          const sOff = shCount * 16;
          shArr[sOff] = drawShScale;
          shArr[sOff + 1] = 0;
          shArr[sOff + 2] = 0;
          shArr[sOff + 3] = 0;
          shArr[sOff + 4] = 0;
          shArr[sOff + 5] = 1;
          shArr[sOff + 6] = 0;
          shArr[sOff + 7] = 0;
          shArr[sOff + 8] = 0;
          shArr[sOff + 9] = 0;
          shArr[sOff + 10] = drawShScale;
          shArr[sOff + 11] = 0;
          shArr[sOff + 12] = drawX;
          shArr[sOff + 13] = drawShZ + 0.028;
          shArr[sOff + 14] = -drawY;
          shArr[sOff + 15] = 1;
        } else {
          scale.set(drawShScale, 1, drawShScale);
          shNormal.set(drawShNx, drawShNy, drawShNz);
          quat.setFromUnitVectors(yAxis, shNormal);
          pos.set(drawX, drawShZ + 0.028, -drawY);
          mat4.compose(pos, quat, scale);
          mat4.toArray(shArr, shCount * 16);
        }
        shCount += 1;
      }
      pCount += 1;
      seen += 1;
      if (wantCheap) nCheap += 1;

      // Draw a loaded Venetian handcart (carrello) rolled ahead of active porters with EVERY decoded wheel/chassis
      // vertex verified both horizontally and vertically on solid stone or rendered bridge decks (F32)!
      if (wantsCart && this.cartMesh && cCount < this.maxCarts) {
        const cs = 1.2;
        scale.set(cs, cs, cs);
        quat.setFromAxisAngle(yAxis, drawCh + Math.PI / 2);
        if (Math.abs(drawCPitch) > 0.001) {
          pitchQuat.setFromAxisAngle(xAxis, drawCPitch);
          quat.multiply(pitchQuat);
        }
        pos.set(drawCx, drawCz, -drawCy);
        mat4.compose(pos, quat, scale);
        this.cartMesh.setMatrixAt(cCount, mat4);
        (this.cartMesh.userData.personIds as number[])[cCount] = p.id;
        cCount += 1;
      }
    }
    entryAt.length = people.length;

    // Prune departed / boarded person IDs so poseCache never retains stale entries over long runs (F32)
    this.lastSolved = pCount - nCheap;
    this.lastCheap = nCheap;
    this.lastCulled = nCulled;
    if (this.poseCache.size > seen) {
      for (const [id, entry] of this.poseCache) {
        if (entry.seenTick !== tick) {
          entry.id = -1;
          this.poseCache.delete(id);
        }
      }
    }

    for (let i = 0; i < this.buckets.length; i += 1) {
      const b = this.buckets[i];
      b.mesh.count = b.count;
      (b.mesh.userData.personIds as number[]).length = b.count;
      b.mesh.instanceMatrix.needsUpdate = true;
      if (b.painted && b.mesh.instanceColor) b.mesh.instanceColor.needsUpdate = true;
      b.strideAttr.needsUpdate = true;
      b.idleAttr.needsUpdate = true;
      b.clipAttr.needsUpdate = true;
    }
    if (this.shadowMesh) {
      this.shadowMesh.count = shCount;
      this.shadowMesh.instanceMatrix.needsUpdate = true;
    }

    if (this.cartMesh) {
      this.cartMesh.count = cCount;
      (this.cartMesh.userData.personIds as number[]).length = cCount;
      this.cartMesh.instanceMatrix.needsUpdate = true;
    }
  }
}
