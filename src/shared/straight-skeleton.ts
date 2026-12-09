// Straight skeleton of a polygon with holes, delivered as one hip-roof face per footprint edge.
// Pure geometry: no three.js, no DOM, no randomness, no clock. The same input always gives the same output.
//
// How it works. Every footprint edge moves inward at unit speed, staying parallel to itself; the shrinking
// outline is the wavefront. A wavefront vertex sits where two moving edge lines meet, so it travels in a
// straight line at constant velocity, and the path it traces is a skeleton arc between the two edges' roof
// faces. The outline only changes shape at two kinds of moment: a wavefront edge shrinks to nothing (its two
// end vertices meet), or a reflex or straight vertex runs into another part of the wavefront. The code finds
// the earliest such moment, moves to it, and rebuilds the wavefront there.
//
// The rebuild is done on the picture at that instant rather than per event type, so that any number of things
// happening at once resolve the same way whatever order they were found in:
//   1. every vertex involved is grouped with the vertices it has met and with any other vertex standing on
//      the same spot (one skeleton node per group), and an edge that a vertex ran into is cut at that node;
//   2. two wavefront edges that now lie on top of each other, running opposite ways, are the two sides of a
//      strip that has just closed (the ridge of a rectangle); the overlap is removed and becomes a ridge arc,
//      walking along the strip from node to node until the two edges part;
//   3. whatever edge ends are left at a node are sorted by direction, and each wedge of still-open interior
//      between an outgoing end and the next incoming end becomes one new wavefront vertex.
// A loop that is down to two vertices has no area left and is closed on the spot.
//
// An outline may touch itself where it was given the very same point twice: a courtyard that meets the outer
// wall at a corner, or a slit walked both ways that joins a courtyard to the outside. Those corners are opened
// into separate wedges by the same rebuild at time zero; a slit has no width, carries no face and is not a wall.
//
// What happens at one instant and place is told from what only nearly does by tolerances that scale with the
// footprint size: points within a ten-millionth of the size are one point. Three things keep that from
// compounding. A new vertex starts where its two moving lines really cross rather than at the place its event
// was given, so that later events are predicted from the lines and not from positions that have drifted. A
// vertex that ends within the tolerance of where it began makes one skeleton node of its two events. And a
// footprint that still comes out inconsistent, because something in it is just the size of the tolerance, is
// shrunk again with the tolerances 32 times coarser and then 32 times finer.
//
// Nothing here trusts itself: the finished faces are checked (simple, counter-clockwise, tiling the footprint,
// planar, meeting without steps, inside the footprint and no higher than the clearance to the walls allows)
// and a footprint that fails at every tolerance returns null.

export interface RoofFace {
  /** Closed face outline in map metres as a flat ring [x0, y0, x1, y1, ...], counter-clockwise seen from above, without repeating the first vertex. The first two vertices are the face's eave: the footprint edge it rises from, in the direction that keeps the footprint interior on the left. */
  outline: number[];
  /** For each outline vertex, its perpendicular distance in metres from the eave line (0 for the two eave vertices, > 0 inside). Roof height at a vertex is dist * tan(pitch), so every face is planar by construction. */
  dist: number[];
}

export interface RoofSkeleton {
  faces: RoofFace[];
  /** Largest dist over all faces (the footprint's inradius under the straight-skeleton metric). */
  maxDist: number;
}

// ---- input cleaning ----
/** Consecutive vertices closer than this are one vertex (metres). */
const DUPLICATE = 0.01;
/** A vertex is dropped as collinear when the outline turns less than about 0.5 degrees at it ... */
const COLLINEAR_SIN = Math.sin((0.5 * Math.PI) / 180);
/** ... and it lies within this distance of the straight line between its neighbours (metres). */
const COLLINEAR_OFFSET = 0.01;
/** Courtyards smaller than this are ignored (square metres). */
const MIN_HOLE_AREA = 1;
/** A footprint must enclose at least this much (square metres). */
const MIN_AREA = 1e-6;

// ---- wavefront tolerances (the first three are multiplied by the footprint size) ----
/** Events this close in time are handled as one moment (times LADDER on a further attempt). */
const EPS_TIME = 1e-9;
/** Points this close are one point (times LADDER on a further attempt). */
const EPS_SPACE = 1e-7;
/** Rings that come this close to themselves or each other are rejected as self-touching. */
const EPS_TOUCH = 1e-9;
/** |n_a + n_b|^2 below this means the two edges run exactly opposite ways and no vertex can sit between them. */
const UTURN_S2 = 1e-18;
/** A vertex turning left by less than this (sine) counts as straight, and so may run into things. */
const CONVEX_EPS = 1e-9;
/** Two edges leaving a place within about a degree of one direction may be the sides of a closed strip. */
const STRIP_COS = 0.9998;
/** How many space tolerances the two sides of a strip may be apart where the event that joins them has already made one place of them. */
const STRIP_PAST = 4;
/** Closing speeds below this are not closing. */
const RATE_EPS = 1e-12;
/** Two wavefront lines turning by more than this (sine) cross at a point that is well enough defined to start a vertex from. */
const CROSS_MIN = 0.1;
/** Skeleton nodes joined by an arc shorter than this are output as one node (metres). */
const MERGE_TOL = 1e-6;
/** What the time and space tolerances are multiplied by on the first attempt and on each further one. */
const LADDER = [1, 32, 1 / 32];

// ---- acceptance of the finished roof (each tighter than the published contract) ----
const PLANAR_TOL = 1e-3;
const CLEARANCE_TOL = 2e-3;
const SHARED_RADIUS = 1.5e-3;
const SHARED_TOL = 5e-3;
const AREA_TOL_ABS = 0.01;
const AREA_TOL_REL = 2e-4;
/** Against the rings exactly as given, when cleaning has moved the outline: the published tolerances (0.05 m2 or 0.1 % of area; 1 cm), less a margin for rounding. Cleaning may use half of the area tolerance. */
const GIVEN_SHARE = 0.9;
const GIVEN_REACH = 0.01 - 1e-6;
const CLEAN_SHARE = 0.5;

/** Every way out of the algorithm without a roof goes through here; the reason is for the reader and for diagnostics. */
function fail(_reason: string): null {
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Scratch storage, reused between calls so a whole city does not allocate per footprint. Every call starts by
// resetting the counters, so nothing carries over from one footprint to the next.
// ---------------------------------------------------------------------------------------------------------

// Footprint edges (edge i runs from corner i to corner eEnd[i]; corner ids are also node ids).
let eCap = 0;
let eDx: Float64Array = new Float64Array(0);
let eDy: Float64Array = new Float64Array(0);
let eNx: Float64Array = new Float64Array(0);
let eNy: Float64Array = new Float64Array(0);
let eC: Float64Array = new Float64Array(0);
let eEnd: Int32Array = new Int32Array(0);
let ePrev: Int32Array = new Int32Array(0);
let fHead: Int32Array = new Int32Array(0);
let cornerX: Float64Array = new Float64Array(0);
let cornerY: Float64Array = new Float64Array(0);
let eLoX: Float64Array = new Float64Array(0); // bounding box of each edge, to rule most pairs out cheaply
let eHiX: Float64Array = new Float64Array(0);
let eLoY: Float64Array = new Float64Array(0);
let eHiY: Float64Array = new Float64Array(0);
let eSlit: Uint8Array = new Uint8Array(0); // 1 for a wall that the outline walks both ways: a slit with no width

// Skeleton nodes (local coordinates, time of creation = distance from every edge that meets there).
let nCap = 0;
let nCount = 0;
let nX: Float64Array = new Float64Array(0);
let nY: Float64Array = new Float64Array(0);
let nT: Float64Array = new Float64Array(0);
let nAlias: Int32Array = new Int32Array(0);

// Half-edges of the roof faces: face (= footprint edge) lists of directed skeleton arcs.
let hCap = 0;
let hCount = 0;
let hFrom: Int32Array = new Int32Array(0);
let hTo: Int32Array = new Int32Array(0);
let hNext: Int32Array = new Int32Array(0);

// Wavefront vertices.
let vCap = 0;
let vCount = 0;
let vEa: Int32Array = new Int32Array(0); // edge arriving at the vertex
let vEb: Int32Array = new Int32Array(0); // edge leaving the vertex
let vPrev: Int32Array = new Int32Array(0);
let vNext: Int32Array = new Int32Array(0);
let vNode: Int32Array = new Int32Array(0); // node the vertex started from
let vHs: Int32Array = new Int32Array(0); // start vertex of the wavefront edge this vertex will run into
let vUf: Int32Array = new Int32Array(0);
let vEp: Int32Array = new Int32Array(0);
let vStamp: Int32Array = new Int32Array(0);
let vEpStamp: Int32Array = new Int32Array(0);
let vSegStamp: Int32Array = new Int32Array(0);
let vChg: Int32Array = new Int32Array(0);
let vBorn: Int32Array = new Int32Array(0);
let vLivePos: Int32Array = new Int32Array(0);
let live: Int32Array = new Int32Array(0);
let vAlive: Uint8Array = new Uint8Array(0);
let vConvex: Uint8Array = new Uint8Array(0);
let vPx: Float64Array = new Float64Array(0);
let vPy: Float64Array = new Float64Array(0);
let vT0: Float64Array = new Float64Array(0);
let vVx: Float64Array = new Float64Array(0);
let vVy: Float64Array = new Float64Array(0);
let vSp: Float64Array = new Float64Array(0); // speed squared
let vTc: Float64Array = new Float64Array(0); // when the wavefront edge leaving this vertex shrinks to nothing
let vTh: Float64Array = new Float64Array(0); // when this vertex runs into edge vHs
let liveCount = 0;

// Per-footprint scalars.
let step = 0;
let epsT = 0;
let epsX = 0;
let tMax = 0;

// Per-event scratch: the picture at one instant.
const act: number[] = [];
let actCount = 0;
const hitX: number[] = [];
let hitCount = 0;
const splitX: number[] = [];
const splitSeg: number[] = [];
let splitCount = 0;
const epX: number[] = [];
const epY: number[] = [];
const epActive: number[] = [];
const epVertex: number[] = [];
const epNode: number[] = [];
const epAlias: number[] = [];
const epBest: number[] = [];
let epCount = 0;
const sgLine: number[] = [];
const sgFrom: number[] = [];
const sgTo: number[] = [];
const sgFrom0: number[] = []; // the two ends as first found, before places were folded into one another
const sgTo0: number[] = [];
const sgAlive: number[] = [];
const sgFromV: number[] = [];
const sgToV: number[] = [];
let sgCount = 0;
const dying: number[] = [];
let dyingCount = 0;
const newV: number[] = [];
let newCount = 0;
const chg: number[] = [];
let chgCount = 0;
const seedA: number[] = [];
const seedB: number[] = [];
let seedCount = 0;
let slits = 0;
const tmpEp: number[] = [];
const tmpParam: number[] = [];
const srtSeg: number[] = [];
const srtIn: number[] = [];
const srtAng: number[] = [];
const srtOrder: number[] = [];
const faceFrom: number[] = [];
const faceTo: number[] = [];
const nodeOrder: number[] = [];

function growF(a: Float64Array, n: number): Float64Array {
  const b = new Float64Array(n);
  b.set(a);
  return b;
}

function growI(a: Int32Array, n: number): Int32Array {
  const b = new Int32Array(n);
  b.set(a);
  return b;
}

function growU(a: Uint8Array, n: number): Uint8Array {
  const b = new Uint8Array(n);
  b.set(a);
  return b;
}

function reserveEdges(n: number): void {
  if (n <= eCap) return;
  eCap = Math.max(n, eCap * 2, 64);
  eDx = new Float64Array(eCap);
  eDy = new Float64Array(eCap);
  eNx = new Float64Array(eCap);
  eNy = new Float64Array(eCap);
  eC = new Float64Array(eCap);
  eEnd = new Int32Array(eCap);
  ePrev = new Int32Array(eCap);
  fHead = new Int32Array(eCap);
  cornerX = new Float64Array(eCap);
  cornerY = new Float64Array(eCap);
  eLoX = new Float64Array(eCap);
  eHiX = new Float64Array(eCap);
  eLoY = new Float64Array(eCap);
  eHiY = new Float64Array(eCap);
  eSlit = new Uint8Array(eCap);
}

function reserveNodes(n: number): void {
  if (n <= nCap) return;
  nCap = Math.max(n, nCap * 2, 256);
  nX = growF(nX, nCap);
  nY = growF(nY, nCap);
  nT = growF(nT, nCap);
  nAlias = growI(nAlias, nCap);
}

function reserveHalfEdges(n: number): void {
  if (n <= hCap) return;
  hCap = Math.max(n, hCap * 2, 512);
  hFrom = growI(hFrom, hCap);
  hTo = growI(hTo, hCap);
  hNext = growI(hNext, hCap);
}

function reserveVertices(n: number): void {
  if (n <= vCap) return;
  vCap = Math.max(n, vCap * 2, 256);
  vEa = growI(vEa, vCap);
  vEb = growI(vEb, vCap);
  vPrev = growI(vPrev, vCap);
  vNext = growI(vNext, vCap);
  vNode = growI(vNode, vCap);
  vHs = growI(vHs, vCap);
  vUf = growI(vUf, vCap);
  vEp = growI(vEp, vCap);
  vStamp = growI(vStamp, vCap);
  vEpStamp = growI(vEpStamp, vCap);
  vSegStamp = growI(vSegStamp, vCap);
  vChg = growI(vChg, vCap);
  vBorn = growI(vBorn, vCap);
  vLivePos = growI(vLivePos, vCap);
  live = growI(live, vCap);
  vAlive = growU(vAlive, vCap);
  vConvex = growU(vConvex, vCap);
  vPx = growF(vPx, vCap);
  vPy = growF(vPy, vCap);
  vT0 = growF(vT0, vCap);
  vVx = growF(vVx, vCap);
  vVy = growF(vVy, vCap);
  vSp = growF(vSp, vCap);
  vTc = growF(vTc, vCap);
  vTh = growF(vTh, vCap);
}

// ---------------------------------------------------------------------------------------------------------
// Input cleaning and validity
// ---------------------------------------------------------------------------------------------------------

/** How far cleaning may move the footprint's area either way by dropping vertices, and how far it has moved it so far (square metres, signed). Set per footprint, so that cleaning alone can never use up the area tolerance of the contract. */
let cleanBudget = 0;
let cleanDrift = 0;

/** What dropping vertex i of a ring would add to the footprint's area. sense is +1 for a ring whose given direction has the footprint on its left, -1 for the other way. */
function dropGain(pts: readonly number[], i: number, n: number, sense: number): number {
  const p = i === 0 ? n - 1 : i - 1;
  const q = i === n - 1 ? 0 : i + 1;
  const cross = (pts[2 * i] - pts[2 * p]) * (pts[2 * q + 1] - pts[2 * i + 1]) - (pts[2 * i + 1] - pts[2 * p + 1]) * (pts[2 * q] - pts[2 * i]);
  return (-sense * cross) / 2;
}

/** Whether the footprint's area would still be within the cleaning budget after dropping vertex i. */
function affordable(pts: readonly number[], i: number, n: number, sense: number): boolean {
  return Math.abs(cleanDrift + dropGain(pts, i, n, sense)) <= cleanBudget;
}

/** Whether the outline passes through vertex i of the ring being cleaned a second time (in this ring or in another): a pinch, which has to stay a vertex even on a straight wall. */
function passesTwice(pts: readonly number[], i: number, self: readonly number[], given: readonly (readonly number[])[]): boolean {
  const x = pts[2 * i];
  const y = pts[2 * i + 1];
  for (let k = 0; k < pts.length; k += 2) {
    if (k !== 2 * i && pts[k] === x && pts[k + 1] === y) return true;
  }
  for (const ring of given) {
    if (ring === self) continue;
    for (let k = 0; k + 1 < ring.length; k += 2) {
      if (ring[k] === x && ring[k + 1] === y) return true;
    }
  }
  return false;
}

/** Whether the wall that would replace vertex i (from its predecessor straight to its successor) stays within reach of every given vertex it then stands for: vertex i itself and any dropped before it on either side. Without this, dropping one nearly collinear vertex after another could walk the wall away from where it was given. */
function spans(ring: readonly number[], pts: readonly number[], from: readonly number[], i: number, n: number): boolean {
  const p = i === 0 ? n - 1 : i - 1;
  const q = i === n - 1 ? 0 : i + 1;
  const ax = pts[2 * p];
  const ay = pts[2 * p + 1];
  const ex = pts[2 * q] - ax;
  const ey = pts[2 * q + 1] - ay;
  const l2 = ex * ex + ey * ey;
  const count = ring.length >> 1;
  for (let k = from[p] + 1 === count ? 0 : from[p] + 1; k !== from[q]; k = k + 1 === count ? 0 : k + 1) {
    const dx = ring[2 * k] - ax;
    const dy = ring[2 * k + 1] - ay;
    let t = l2 > 0 ? (dx * ex + dy * ey) / l2 : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const px = dx - t * ex;
    const py = dy - t * ey;
    if (px * px + py * py > GIVEN_REACH * GIVEN_REACH) return false;
  }
  return true;
}

/** Copy of a ring without its repeated closing vertex, near-duplicate vertices and collinear vertices; null when fewer than three vertices remain. A vertex stays if dropping it would take the footprint's area outside the budget, would leave a given vertex a centimetre or more from the outline, or if the outline passes through it twice. */
function cleanRing(ring: readonly number[], given: readonly (readonly number[])[], sense: number): number[] | null {
  if (ring.length < 6 || ring.length % 2 !== 0) return null;
  const pts: number[] = [];
  const from: number[] = []; // for each vertex still in pts, its index in the ring as given
  for (let i = 0; i < ring.length; i += 1) {
    if (!Number.isFinite(ring[i])) return null;
    pts.push(ring[i]);
    if (i % 2 === 0) from.push(i >> 1);
  }
  for (;;) {
    const n = pts.length >> 1;
    if (n < 3) return null;
    let drop = -1;
    for (let i = 0; i < n; i += 1) {
      const p = i === 0 ? n - 1 : i - 1;
      const q = i === n - 1 ? 0 : i + 1;
      const ax = pts[2 * i] - pts[2 * p];
      const ay = pts[2 * i + 1] - pts[2 * p + 1];
      const la = Math.sqrt(ax * ax + ay * ay);
      if (la < DUPLICATE) {
        // Keep the earlier of two coincident vertices so the ring still starts where the input did.
        const later = i === 0 ? n - 1 : i;
        if (la === 0 || (affordable(pts, later, n, sense) && spans(ring, pts, from, later, n))) {
          drop = later;
          break;
        }
        continue;
      }
      const bx = pts[2 * q] - pts[2 * i];
      const by = pts[2 * q + 1] - pts[2 * i + 1];
      const lb = Math.sqrt(bx * bx + by * by);
      if (lb < DUPLICATE) continue; // handled when the loop reaches q
      // Straight on (not doubling back), and within the offset of the chord between its neighbours.
      const cross = Math.abs(ax * by - ay * bx);
      if (cross > COLLINEAR_SIN * la * lb || ax * bx + ay * by <= 0) continue;
      const chord = Math.sqrt((ax + bx) * (ax + bx) + (ay + by) * (ay + by));
      if (cross < COLLINEAR_OFFSET * chord && affordable(pts, i, n, sense) && spans(ring, pts, from, i, n) && !passesTwice(pts, i, ring, given)) {
        drop = i;
        break;
      }
    }
    if (drop < 0) return pts;
    cleanDrift += dropGain(pts, drop, n, sense);
    pts.splice(2 * drop, 2);
    from.splice(drop, 1);
  }
}

function signedArea(ring: readonly number[]): number {
  const x0 = ring[0];
  const y0 = ring[1];
  let twice = 0;
  for (let i = 2; i + 3 < ring.length; i += 2) {
    twice += (ring[i] - x0) * (ring[i + 3] - y0) - (ring[i + 2] - x0) * (ring[i + 1] - y0);
  }
  return twice / 2;
}

/** Reverse a ring's direction in place, keeping its first vertex first. */
function reverseRing(ring: number[]): void {
  for (let i = 2, j = ring.length - 2; i < j; i += 2, j -= 2) {
    const x = ring[i];
    const y = ring[i + 1];
    ring[i] = ring[j];
    ring[i + 1] = ring[j + 1];
    ring[j] = x;
    ring[j + 1] = y;
  }
}

/** Whether two closed segments cross or come within eps of touching. */
function segmentsMeet(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number, eps: number): boolean {
  if (Math.max(ax, bx) < Math.min(cx, dx) - eps || Math.max(cx, dx) < Math.min(ax, bx) - eps) return false;
  if (Math.max(ay, by) < Math.min(cy, dy) - eps || Math.max(cy, dy) < Math.min(ay, by) - eps) return false;
  const abx = bx - ax;
  const aby = by - ay;
  const lab = Math.sqrt(abx * abx + aby * aby);
  const c1 = (abx * (cy - ay) - aby * (cx - ax)) / lab;
  const c2 = (abx * (dy - ay) - aby * (dx - ax)) / lab;
  if ((c1 > eps && c2 > eps) || (c1 < -eps && c2 < -eps)) return false;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const lcd = Math.sqrt(cdx * cdx + cdy * cdy);
  const a1 = (cdx * (ay - cy) - cdy * (ax - cx)) / lcd;
  const a2 = (cdx * (by - cy) - cdy * (bx - cx)) / lcd;
  if ((a1 > eps && a2 > eps) || (a1 < -eps && a2 < -eps)) return false;
  if (Math.abs(c1) <= eps && Math.abs(c2) <= eps) {
    // On one line: they meet only if their extents along it overlap.
    const t1 = (abx * (cx - ax) + aby * (cy - ay)) / lab;
    const t2 = (abx * (dx - ax) + aby * (dy - ay)) / lab;
    return Math.max(t1, t2) >= -eps && Math.min(t1, t2) <= lab + eps;
  }
  return true;
}

/** Whether footprint edges i and j (corner-indexed, local coordinates) cross or touch. */
function edgesMeet(i: number, j: number, eps: number): boolean {
  const i2 = eEnd[i];
  const j2 = eEnd[j];
  return segmentsMeet(nX[i], nY[i], nX[i2], nY[i2], nX[j], nY[j], nX[j2], nY[j2], eps);
}

/** Footprint edges i and j touch. True when they only share coinciding corners (which are noted, to be opened into separate wedges), false when they cross or lie along each other. */
function pinch(i: number, j: number): boolean {
  const i2 = eEnd[i];
  const j2 = eEnd[j];
  const ss = cornersCoincide(i, j);
  const se = cornersCoincide(i, j2);
  const es = cornersCoincide(i2, j);
  const ee = cornersCoincide(i2, j2);
  const count = (ss ? 1 : 0) + (se ? 1 : 0) + (es ? 1 : 0) + (ee ? 1 : 0);
  if (count === 2) {
    // The same wall walked both ways is a slit with no width; the same way twice is not an outline.
    if (!(se && es)) return false;
    seed(i, j2);
    seed(i2, j);
    eSlit[i] = 1;
    eSlit[j] = 1;
    slits += 1;
    return true;
  }
  if (count !== 1) return false;
  const p = ss || se ? i : i2;
  const a = ss || se ? i2 : i;
  const q = ss || es ? j : j2;
  const b = ss || es ? j2 : j;
  const ux = nX[a] - nX[p];
  const uy = nY[a] - nY[p];
  const vx = nX[b] - nX[q];
  const vy = nY[b] - nY[q];
  // Leaving the shared corner the same way, the two walls overlap.
  if (ux * vx + uy * vy > 0 && Math.abs(ux * vy - uy * vx) <= epsX * (Math.sqrt(ux * ux + uy * uy) + Math.sqrt(vx * vx + vy * vy))) return false;
  seed(p, q);
  return true;
}

/** Two footprint corners are one point only when they were given as exactly the same point: the faces around a pinch share it as a vertex, so nearly the same is not enough. */
function cornersCoincide(a: number, b: number): boolean {
  return cornerX[a] === cornerX[b] && cornerY[a] === cornerY[b];
}

function seed(a: number, b: number): void {
  seedA[seedCount] = a;
  seedB[seedCount] = b;
  seedCount += 1;
}

/** Even-odd test of a local point against the footprint ring that occupies corners [start, start + n). */
function insideRing(x: number, y: number, start: number, n: number): boolean {
  let inside = false;
  for (let i = start, j = start + n - 1; i < start + n; j = i, i += 1) {
    const yi = nY[i];
    const yj = nY[j];
    if (yi > y !== yj > y && x < nX[i] + ((y - yi) / (yj - yi)) * (nX[j] - nX[i])) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------------------------------------------------
// Skeleton bookkeeping
// ---------------------------------------------------------------------------------------------------------

function newNode(x: number, y: number, t: number): number {
  if (nCount === nCap) reserveNodes(nCount + 1);
  nX[nCount] = x;
  nY[nCount] = y;
  nT[nCount] = t;
  nAlias[nCount] = nCount;
  nCount += 1;
  return nCount - 1;
}

function nodeFind(n: number): number {
  while (nAlias[n] !== n) {
    nAlias[n] = nAlias[nAlias[n]];
    n = nAlias[n];
  }
  return n;
}

/** Make two nodes one; the older (lower id) survives, so footprint corners never move. */
function nodeUnion(a: number, b: number): void {
  const ra = nodeFind(a);
  const rb = nodeFind(b);
  if (ra === rb) return;
  if (ra < rb) nAlias[rb] = ra;
  else nAlias[ra] = rb;
}

/** Add the directed arc from -> to to the boundary of a face. */
function addHalf(face: number, from: number, to: number): void {
  if (hCount === hCap) reserveHalfEdges(hCount + 1);
  hFrom[hCount] = from;
  hTo[hCount] = to;
  hNext[hCount] = fHead[face];
  fHead[face] = hCount;
  hCount += 1;
}

/** A wavefront vertex between edge ea (arriving) and edge eb (leaving), born at a node; -1 if the edges run exactly opposite ways. */
function newVertex(ea: number, eb: number, node: number, px: number, py: number, t0: number): number {
  const sx = eNx[ea] + eNx[eb];
  const sy = eNy[ea] + eNy[eb];
  const s2 = sx * sx + sy * sy;
  if (s2 < UTURN_S2) return -1;
  if (vCount === vCap) reserveVertices(vCount + 1);
  const v = vCount;
  vCount += 1;
  // The point on both moving lines moves with v where v.n_a = v.n_b = 1, which is 2s/|s|^2 for s = n_a + n_b.
  // Written this way it stays accurate for nearly opposite edges (a fast vertex) and for collinear ones (s = 2n).
  const k = 2 / s2;
  vEa[v] = ea;
  vEb[v] = eb;
  vNode[v] = node;
  vPx[v] = px;
  vPy[v] = py;
  vT0[v] = t0;
  vVx[v] = sx * k;
  vVy[v] = sy * k;
  vSp[v] = 4 / s2;
  vConvex[v] = eDx[ea] * eDy[eb] - eDy[ea] * eDx[eb] > CONVEX_EPS ? 1 : 0;
  vTc[v] = Infinity;
  vTh[v] = Infinity;
  vHs[v] = -1;
  vAlive[v] = 1;
  vStamp[v] = 0;
  vEpStamp[v] = 0;
  vSegStamp[v] = 0;
  vChg[v] = 0;
  vBorn[v] = step;
  vPrev[v] = -1;
  vNext[v] = -1;
  vLivePos[v] = liveCount;
  live[liveCount] = v;
  liveCount += 1;
  return v;
}

function kill(v: number): void {
  if (vAlive[v] === 0) return;
  vAlive[v] = 0;
  liveCount -= 1;
  const last = live[liveCount];
  const at = vLivePos[v];
  live[at] = last;
  vLivePos[last] = at;
}

/** The arc a vertex traced from its starting node to the node where it ends: forward along the face of its arriving edge, backward along the face of its leaving edge. */
function emitArc(v: number, end: number): void {
  const from = vNode[v];
  if (from === end) return;
  addHalf(vEa[v], from, end);
  addHalf(vEb[v], end, from);
}

// ---------------------------------------------------------------------------------------------------------
// Event prediction
// ---------------------------------------------------------------------------------------------------------

/** When the wavefront edge from u to its successor shrinks to nothing. */
function collapseTime(u: number, now: number): number {
  const w = vNext[u];
  const e = vEb[u];
  const dx = eDx[e];
  const dy = eDy[e];
  const closing = (vVx[u] - vVx[w]) * dx + (vVy[u] - vVy[w]) * dy;
  if (closing <= RATE_EPS) return Infinity;
  const du = now - vT0[u];
  const dw = now - vT0[w];
  const gap = (vPx[w] + dw * vVx[w] - vPx[u] - du * vVx[u]) * dx + (vPy[w] + dw * vVy[w] - vPy[u] - du * vVy[u]) * dy;
  const t = gap > 0 ? now + gap / closing : now;
  return t > tMax ? Infinity : t;
}

/** When vertex x runs into the wavefront edge that starts at u, or Infinity if it never does while both stay as they are. */
function hitTime(x: number, u: number, now: number): number {
  const w = vNext[u];
  if (u === x || w === x) return Infinity;
  const e = vEb[u];
  if (e === vEa[x] || e === vEb[x]) return Infinity;
  // Vertices born at one node fan out from it and cannot meet again.
  const origin = vNode[x];
  if (vNode[u] === origin || vNode[w] === origin) return Infinity;
  const nx = eNx[e];
  const ny = eNy[e];
  const closing = 1 - (nx * vVx[x] + ny * vVy[x]);
  if (closing <= RATE_EPS) return Infinity;
  const dn = now - vT0[x];
  const ahead = nx * (vPx[x] + dn * vVx[x]) + ny * (vPy[x] + dn * vVy[x]) - eC[e] - now;
  if (ahead < -epsX) return Infinity;
  const t = ahead > 0 ? now + ahead / closing : now;
  if (t > tMax) return Infinity;
  // The vertex reaches the edge's line at t; it is an event only if the edge is there at that moment.
  const dx = eDx[e];
  const dy = eDy[e];
  const tx = t - vT0[x];
  const tu = t - vT0[u];
  const tw = t - vT0[w];
  const ux = vPx[u] + tu * vVx[u];
  const uy = vPy[u] + tu * vVy[u];
  const s = (vPx[x] + tx * vVx[x] - ux) * dx + (vPy[x] + tx * vVy[x] - uy) * dy;
  if (s < -epsX) return Infinity;
  const len = (vPx[w] + tw * vVx[w] - ux) * dx + (vPy[w] + tw * vVy[w] - uy) * dy;
  if (s > len + epsX) return Infinity;
  return t;
}

/** Earliest edge a straight or reflex vertex will run into, over the whole wavefront. */
function fullHit(x: number, now: number): void {
  let best = Infinity;
  let seg = -1;
  for (let i = 0; i < liveCount; i += 1) {
    const u = live[i];
    const t = hitTime(x, u, now);
    if (t < best) {
      best = t;
      seg = u;
    }
  }
  vTh[x] = best;
  vHs[x] = seg;
}

// ---------------------------------------------------------------------------------------------------------
// Rebuilding the wavefront at one instant
// ---------------------------------------------------------------------------------------------------------

function touch(v: number): void {
  if (vStamp[v] !== step) {
    vStamp[v] = step;
    vUf[v] = v;
    act[actCount] = v;
    actCount += 1;
  }
}

function find(v: number): number {
  while (vUf[v] !== v) {
    vUf[v] = vUf[vUf[v]];
    v = vUf[v];
  }
  return v;
}

function union(a: number, b: number): void {
  touch(a);
  touch(b);
  const ra = find(a);
  const rb = find(b);
  if (ra === rb) return;
  if (ra < rb) vUf[rb] = ra;
  else vUf[ra] = rb;
}

function epFind(e: number): number {
  while (epAlias[e] >= 0) e = epAlias[e];
  return e;
}

/** The place a vertex occupies in the instant's picture: its group's node if it is involved, otherwise itself where it stands now. */
function endpointOf(v: number, t: number): number {
  if (vEpStamp[v] === step) return epFind(vEp[v]);
  const e = epCount;
  epCount += 1;
  const dt = t - vT0[v];
  epX[e] = vPx[v] + dt * vVx[v];
  epY[e] = vPy[v] + dt * vVy[v];
  epActive[e] = 0;
  epVertex[e] = v;
  epNode[e] = -1;
  epAlias[e] = -1;
  epBest[e] = v;
  vEpStamp[v] = step;
  vEp[v] = e;
  return e;
}

function pushSeg(line: number, from: number, to: number, from0: number, to0: number): void {
  if (from === to) return;
  sgLine[sgCount] = line;
  sgFrom[sgCount] = from;
  sgTo[sgCount] = to;
  sgFrom0[sgCount] = from0;
  sgTo0[sgCount] = to0;
  sgAlive[sgCount] = 1;
  sgFromV[sgCount] = -1;
  sgToV[sgCount] = -1;
  sgCount += 1;
}

/** Bring the wavefront edge that starts at vertex u into the picture, cut at every node that landed on it. */
function addSeg(u: number, t: number): void {
  if (vSegStamp[u] === step) return;
  vSegStamp[u] = step;
  const line = vEb[u];
  const from = endpointOf(u, t);
  const to = endpointOf(vNext[u], t);
  let m = 0;
  for (let k = 0; k < splitCount; k += 1) {
    if (splitSeg[k] !== u) continue;
    const e = epFind(vEp[splitX[k]]);
    if (e === from || e === to) continue;
    let seen = false;
    for (let j = 0; j < m; j += 1) if (tmpEp[j] === e) seen = true;
    if (seen) continue;
    const param = (epX[e] - epX[from]) * eDx[line] + (epY[e] - epY[from]) * eDy[line];
    let j = m;
    while (j > 0 && tmpParam[j - 1] > param) {
      tmpParam[j] = tmpParam[j - 1];
      tmpEp[j] = tmpEp[j - 1];
      j -= 1;
    }
    tmpParam[j] = param;
    tmpEp[j] = e;
    m += 1;
  }
  let at = from;
  let at0 = vEp[u];
  for (let j = 0; j < m; j += 1) {
    pushSeg(line, at, tmpEp[j], at0, tmpEp[j]);
    at = tmpEp[j];
    at0 = at;
  }
  pushSeg(line, at, to, at0, vEp[vNext[u]]);
}

/** A bystander vertex turns out to be part of the event: it ends here, and its two edges join the picture. */
function activate(e: number, t: number): void {
  if (epActive[e] === 1) return;
  epActive[e] = 1;
  epNode[e] = newNode(epX[e], epY[e], t);
  const w = epVertex[e];
  dying[dyingCount] = w;
  dyingCount += 1;
  addSeg(vPrev[w], t);
  addSeg(w, t);
}

/** Two places in the picture are the same point: q is folded into p. */
function mergeEndpoints(p: number, q: number, t: number): void {
  activate(p, t);
  activate(q, t);
  epAlias[q] = p;
  nodeUnion(epNode[p], epNode[q]);
  for (let s = 0; s < sgCount; s += 1) {
    if (sgAlive[s] === 0) continue;
    if (sgFrom[s] === q) sgFrom[s] = p;
    if (sgTo[s] === q) sgTo[s] = p;
    if (sgFrom[s] === sgTo[s]) sgAlive[s] = 0;
  }
}

/** Whether edge a, arriving at place E, and edge b, leaving it, are the two sides of a strip that has closed: they run back along one another, and the far end of the shorter one has the other's line upon it. Judged on how far apart the two moving lines still are rather than on their being exactly parallel, so that a strip between nearly parallel walls closes the same way whichever side of parallel the rounding fell. */
function closedStrip(a: number, b: number, E: number, t: number): boolean {
  const la = sgLine[a];
  const lb = sgLine[b];
  const ax = -eDx[la];
  const ay = -eDy[la];
  const bx = eDx[lb];
  const by = eDy[lb];
  const fa = sgFrom[a];
  const fb = sgTo[b];
  if (fa === fb) return true; // two edges between the same two places enclose nothing
  if (ax * bx + ay * by < STRIP_COS) return false;
  const sa = (epX[fa] - epX[E]) * ax + (epY[fa] - epY[E]) * ay;
  const sb = (epX[fb] - epX[E]) * bx + (epY[fb] - epY[E]) * by;
  // The width the strip still has at the far end of its shorter side (negative once the lines have passed).
  const width = sa <= sb ? eNx[lb] * epX[fa] + eNy[lb] * epY[fa] - eC[lb] - t : eNx[la] * epX[fb] + eNy[la] * epY[fb] - eC[la] - t;
  if (width < -STRIP_PAST * epsX) return false;
  // Sides that draw apart from here have met if no width is left at that far end. Sides that draw together are
  // at their widest here, where the event has already found them at one place, so they have met all along.
  return width <= (bx * ay - by * ax > 0 ? epsX : STRIP_PAST * epsX);
}

/** Edge a arrives at place E and edge b leaves it back along the same line: the strip between them has closed. Remove their overlap, which becomes a ridge. */
function zip(a: number, b: number, E: number, t: number): void {
  const lb = sgLine[b];
  const la = sgLine[a];
  let far = sgFrom[a];
  const fb = sgTo[b];
  if (far !== fb) {
    const sa = (epX[E] - epX[far]) * eDx[la] + (epY[E] - epY[far]) * eDy[la];
    const sb = (epX[fb] - epX[E]) * eDx[lb] + (epY[fb] - epY[E]) * eDy[lb];
    if (Math.abs(sa - sb) <= epsX) {
      mergeEndpoints(far, fb, t);
    } else if (sa < sb) {
      // Edge a is the shorter: b is cut where a began and carries on beyond it.
      activate(far, t);
      pushSeg(lb, far, fb, far, fb);
      sgTo[b] = far;
      sgTo0[b] = far;
    } else {
      activate(fb, t);
      pushSeg(la, far, fb, far, fb);
      sgFrom[a] = fb;
      sgFrom0[a] = fb;
      far = fb;
    }
  } else {
    activate(far, t);
  }
  sgAlive[a] = 0;
  sgAlive[b] = 0;
  const here = epNode[E];
  const there = epNode[far];
  addHalf(lb, there, here);
  addHalf(la, here, there);
}

function makeVertex(inSeg: number, outSeg: number, E: number, t: number): boolean {
  const la = sgLine[inSeg];
  const lb = sgLine[outSeg];
  if (la === lb) return false;
  // The vertex starts where its two moving lines really cross at this instant. The place is only within
  // tolerance of both, and a vertex started there would stay that far off its lines for good, so that the
  // events around it later on would be predicted from positions that do not fit together. Two lines that are
  // nearly parallel do not pin a point down, and such a vertex starts at the place.
  let px = epX[E];
  let py = epY[E];
  const det = eNx[la] * eNy[lb] - eNy[la] * eNx[lb];
  if (Math.abs(det) > CROSS_MIN) {
    const ca = eC[la] + t;
    const cb = eC[lb] + t;
    px = (ca * eNy[lb] - cb * eNy[la]) / det;
    py = (cb * eNx[la] - ca * eNx[lb]) / det;
  }
  const v = newVertex(la, lb, nodeFind(epNode[E]), px, py, t);
  if (v < 0) return false;
  sgToV[inSeg] = v;
  sgFromV[outSeg] = v;
  newV[newCount] = v;
  newCount += 1;
  return true;
}

/** Move the wavefront to time t and rebuild it around everything that happens there. False when the picture does not add up. */
function resolve(t: number): boolean {
  step += 1;
  actCount = 0;
  hitCount = 0;
  splitCount = 0;
  epCount = 0;
  sgCount = 0;
  dyingCount = 0;
  newCount = 0;
  chgCount = 0;

  // 1. Which vertices meet. An event belongs to this instant when it is due within the time tolerance and
  // the vertices involved are already within the space tolerance of where it happens; the second condition
  // is what keeps a very fast vertex (between nearly opposite edges) from being merged with a place it has
  // not reached yet.
  const limit = t + epsT;
  const reach = epsX * epsX;
  for (let k = 0; k < seedCount; k += 1) union(seedA[k], seedB[k]);
  seedCount = 0;
  for (let i = 0; i < liveCount; i += 1) {
    const v = live[i];
    if (vTc[v] <= limit) {
      const w = vNext[v];
      const dt = vTc[v] - t;
      if (dt * dt * Math.max(vSp[v], vSp[w]) <= reach) union(v, w);
    }
    if (vTh[v] <= limit) {
      const u = vHs[v];
      const dt = vTh[v] - t;
      if (dt * dt * Math.max(vSp[v], vSp[u], vSp[vNext[u]]) <= reach) {
        hitX[hitCount] = v;
        hitCount += 1;
      }
    }
  }
  for (let i = 0; i < hitCount; i += 1) {
    const x = hitX[i];
    const u = vHs[x];
    const w = vNext[u];
    const e = vEb[u];
    const th = vTh[x];
    const tu = th - vT0[u];
    const ux = vPx[u] + tu * vVx[u];
    const uy = vPy[u] + tu * vVy[u];
    const tx = th - vT0[x];
    const tw = th - vT0[w];
    const s = (vPx[x] + tx * vVx[x] - ux) * eDx[e] + (vPy[x] + tx * vVy[x] - uy) * eDy[e];
    const len = (vPx[w] + tw * vVx[w] - ux) * eDx[e] + (vPy[w] + tw * vVy[w] - uy) * eDy[e];
    if (s <= epsX) union(x, u);
    else if (s >= len - epsX) union(x, w);
    else {
      touch(x);
      splitX[splitCount] = x;
      splitSeg[splitCount] = u;
      splitCount += 1;
    }
  }
  // A vertex standing where one of those vertices stands is part of what happens there, whether or not an
  // event of its own is due: a wedge born at the same spot a moment ago, or a vertex whose own collision is
  // predicted a little later than the time tolerance although it is already within the space tolerance. Left
  // out, it would leave the picture incomplete. The list grows as vertices join, so the test carries on from
  // each newcomer.
  for (let i = 0; i < actCount; i += 1) {
    const a = act[i];
    const da = t - vT0[a];
    const ax = vPx[a] + da * vVx[a];
    const ay = vPy[a] + da * vVy[a];
    // Whether a has yet to leave the node it started from: vertices born there with it are then still with it.
    const home = da * da * vSp[a] <= reach ? vNode[a] : -1;
    for (let j = 0; j < liveCount; j += 1) {
      const v = live[j];
      if (vStamp[v] === step) continue;
      const dv = t - vT0[v];
      if (vNode[v] === home && dv * dv * vSp[v] <= reach) {
        union(a, v);
        continue;
      }
      const dx = vPx[v] + dv * vVx[v] - ax;
      const dy = vPy[v] + dv * vVy[v] - ay;
      if (dx * dx + dy * dy <= reach) union(a, v);
    }
  }

  // 2. One place per group, positioned by its slowest member (the best conditioned one).
  for (let i = 0; i < actCount; i += 1) {
    const v = act[i];
    const r = find(v);
    if (vEpStamp[r] !== step) {
      vEpStamp[r] = step;
      vEp[r] = epCount;
      epActive[epCount] = 1;
      epVertex[epCount] = -1;
      epNode[epCount] = -1;
      epAlias[epCount] = -1;
      epBest[epCount] = v;
      epCount += 1;
    } else if (vSp[v] < vSp[epBest[vEp[r]]]) {
      epBest[vEp[r]] = v;
    }
  }
  const groups = epCount;
  for (let e = 0; e < groups; e += 1) {
    const v = epBest[e];
    const dt = t - vT0[v];
    epX[e] = vPx[v] + dt * vVx[v];
    epY[e] = vPy[v] + dt * vVy[v];
  }
  for (let i = 0; i < actCount; i += 1) {
    const v = act[i];
    vEp[v] = vEp[find(v)];
    vEpStamp[v] = step;
    dying[dyingCount] = v;
    dyingCount += 1;
  }
  // Groups that landed on the same spot are one place.
  for (let i = 0; i < groups; i += 1) {
    if (epAlias[i] >= 0) continue;
    for (let j = i + 1; j < groups; j += 1) {
      if (epAlias[j] >= 0) continue;
      const dx = epX[j] - epX[i];
      const dy = epY[j] - epY[i];
      if (dx * dx + dy * dy > epsX * epsX) continue;
      epAlias[j] = i;
      if (vSp[epBest[j]] < vSp[epBest[i]]) {
        epBest[i] = epBest[j];
        epX[i] = epX[j];
        epY[i] = epY[j];
      }
    }
  }
  for (let e = 0; e < groups; e += 1) {
    if (epAlias[e] < 0) epNode[e] = newNode(epX[e], epY[e], t);
  }

  // 3. The wavefront edges around those places, cut where a vertex ran into them.
  for (let i = 0; i < actCount; i += 1) {
    const v = act[i];
    addSeg(vPrev[v], t);
    addSeg(v, t);
  }
  for (let i = 0; i < splitCount; i += 1) addSeg(splitSeg[i], t);

  // 4. Close every edge that has no length left, and then every strip whose two sides have met. An edge has
  // no length when the two vertices it joins stand within the tolerance of each other, wherever the places
  // they have since been folded into are taken to be; that keeps "the same place" from depending on the
  // order in which things were found.
  let budget = 64 + 8 * liveCount;
  for (let again = true; again; ) {
    again = false;
    budget -= 1;
    if (budget < 0) return false;
    for (let a = 0; a < sgCount; a += 1) {
      if (sgAlive[a] === 0) continue;
      const E = sgTo[a];
      const F = sgFrom[a];
      const lx = epX[E] - epX[F];
      const ly = epY[E] - epY[F];
      const mx = epX[sgTo0[a]] - epX[sgFrom0[a]];
      const my = epY[sgTo0[a]] - epY[sgFrom0[a]];
      if (lx * lx + ly * ly <= reach || mx * mx + my * my <= reach) {
        mergeEndpoints(epActive[E] === 1 ? E : F, epActive[E] === 1 ? F : E, t);
        again = true;
        break;
      }
    }
    if (again) continue;
    search: for (let a = 0; a < sgCount; a += 1) {
      if (sgAlive[a] === 0) continue;
      const E = sgTo[a];
      if (epActive[E] === 0) continue;
      for (let b = 0; b < sgCount; b += 1) {
        if (sgAlive[b] === 0 || sgFrom[b] !== E || !closedStrip(a, b, E, t)) continue;
        zip(a, b, E, t);
        again = true;
        break search;
      }
    }
  }

  // A vertex that ends within the tolerance of where it began has traced no arc: the event that made it and
  // this one are a single skeleton node, the earlier one.
  for (let i = 0; i < dyingCount; i += 1) {
    const v = dying[i];
    const dt = t - vT0[v];
    if (dt * dt * vSp[v] <= reach) nodeUnion(vNode[v], epNode[epFind(vEp[v])]);
  }

  // 5. New vertices: one per wedge of open interior, from an outgoing edge round to the next incoming one.
  for (let E = 0; E < epCount; E += 1) {
    if (epActive[E] === 0 || epAlias[E] >= 0) continue;
    let k = 0;
    for (let s = 0; s < sgCount; s += 1) {
      if (sgAlive[s] === 0) continue;
      const l = sgLine[s];
      if (sgTo[s] === E) {
        srtSeg[k] = s;
        srtIn[k] = 1;
        srtAng[k] = Math.atan2(-eDy[l], -eDx[l]);
        k += 1;
      }
      if (sgFrom[s] === E) {
        srtSeg[k] = s;
        srtIn[k] = 0;
        srtAng[k] = Math.atan2(eDy[l], eDx[l]);
        k += 1;
      }
    }
    if (k === 0) continue;
    if (k % 2 === 1) return false;
    if (k === 2) {
      if (srtIn[0] === srtIn[1]) return false;
      const ok = srtIn[0] === 1 ? makeVertex(srtSeg[0], srtSeg[1], E, t) : makeVertex(srtSeg[1], srtSeg[0], E, t);
      if (!ok) return false;
      continue;
    }
    for (let i = 0; i < k; i += 1) {
      let j = i;
      while (j > 0 && srtAng[srtOrder[j - 1]] > srtAng[i]) {
        srtOrder[j] = srtOrder[j - 1];
        j -= 1;
      }
      srtOrder[j] = i;
    }
    for (let i = 0; i < k; i += 1) {
      const out = srtOrder[i];
      if (srtIn[out] === 1) continue;
      const into = srtOrder[i + 1 === k ? 0 : i + 1];
      if (srtIn[into] === 0) return false;
      if (!makeVertex(srtSeg[into], srtSeg[out], E, t)) return false;
    }
  }

  // 6. Join the new vertices to each other and to the untouched wavefront.
  for (let s = 0; s < sgCount; s += 1) {
    if (sgAlive[s] === 0) continue;
    const f = sgFrom[s];
    const g = sgTo[s];
    const fv = epActive[f] === 1 ? sgFromV[s] : epVertex[f];
    const tv = epActive[g] === 1 ? sgToV[s] : epVertex[g];
    if (fv < 0 || tv < 0) return false;
    vNext[fv] = tv;
    vPrev[tv] = fv;
    if (vChg[fv] !== step) {
      vChg[fv] = step;
      chg[chgCount] = fv;
      chgCount += 1;
    }
  }
  for (let i = 0; i < dyingCount; i += 1) {
    const v = dying[i];
    kill(v);
    emitArc(v, epNode[epFind(vEp[v])]);
  }

  // 7. A loop of two vertices has no interior left.
  for (let i = 0; i < newCount; i += 1) {
    const v = newV[i];
    if (vAlive[v] === 0) continue;
    const w = vNext[v];
    if (w === v) return false;
    if (vNext[w] !== v) continue;
    if (vBorn[w] === step) {
      addHalf(vEb[v], vNode[w], vNode[v]);
      addHalf(vEb[w], vNode[v], vNode[w]);
    } else {
      emitArc(w, vNode[v]);
    }
    kill(v);
    kill(w);
  }

  // 8. Refresh the predictions that the change can have altered.
  for (let i = 0; i < chgCount; i += 1) {
    const c = chg[i];
    if (vAlive[c] === 1) vTc[c] = collapseTime(c, t);
  }
  for (let i = 0; i < liveCount; i += 1) {
    const x = live[i];
    if (vConvex[x] === 1) continue;
    const hs = vHs[x];
    if (vBorn[x] === step || (hs >= 0 && (vAlive[hs] === 0 || vChg[hs] === step))) {
      fullHit(x, t);
      continue;
    }
    for (let j = 0; j < chgCount; j += 1) {
      const c = chg[j];
      if (vAlive[c] === 0) continue;
      const th = hitTime(x, c, t);
      if (th < vTh[x]) {
        vTh[x] = th;
        vHs[x] = c;
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------
// Checking the finished roof
// ---------------------------------------------------------------------------------------------------------

/** Area of a face outline if it is a simple counter-clockwise polygon, otherwise -1. */
function simpleFaceArea(o: readonly number[], eps: number): number {
  const k = o.length >> 1;
  if (k < 3) return -1;
  const area = signedArea(o);
  if (!(area > 0)) return -1;
  if (k === 3) return area;
  for (let i = 0; i < k; i += 1) {
    const i2 = i + 1 === k ? 0 : i + 1;
    const i3 = i2 + 1 === k ? 0 : i2 + 1;
    // Two consecutive edges must not fold back onto each other.
    const ax = o[2 * i2] - o[2 * i];
    const ay = o[2 * i2 + 1] - o[2 * i + 1];
    const bx = o[2 * i3] - o[2 * i2];
    const by = o[2 * i3 + 1] - o[2 * i2 + 1];
    if (ax * bx + ay * by < 0 && Math.abs(ax * by - ay * bx) <= 1e-12 * (ax * ax + ay * ay + bx * bx + by * by)) return -1;
    for (let j = i + 2; j < k; j += 1) {
      if (i === 0 && j === k - 1) continue;
      const j2 = j + 1 === k ? 0 : j + 1;
      if (segmentsMeet(o[2 * i], o[2 * i + 1], o[2 * i2], o[2 * i2 + 1], o[2 * j], o[2 * j + 1], o[2 * j2], o[2 * j2 + 1], eps)) return -1;
    }
  }
  return area;
}

/** For each given ring, which of its walls (indexed by their end vertex) are walked both ways somewhere in the footprint: slits with no width. */
function slitsOf(given: readonly (readonly number[])[]): Uint8Array[] {
  const marks = given.map((r) => new Uint8Array(r.length >> 1));
  for (let a = 0; a < given.length; a += 1) {
    const r = given[a];
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      for (let b = 0; b < given.length; b += 1) {
        const q = given[b];
        for (let k = 0, l = q.length - 2; k < q.length; l = k, k += 2) {
          if (r[j] === q[k] && r[j + 1] === q[k + 1] && r[i] === q[l] && r[i + 1] === q[l + 1]) marks[a][i >> 1] = 1;
        }
      }
    }
  }
  return marks;
}

/** The same inside-and-clearance test against the rings exactly as they were given, for footprints whose outline cleaning has moved (by up to a centimetre). */
function fitsGiven(given: readonly (readonly number[])[], skip: readonly Uint8Array[] | null, x: number, y: number, t: number): boolean {
  let inside = false;
  let best = Infinity;
  for (let g = 0; g < given.length; g += 1) {
    const r = given[g];
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      if (skip !== null && skip[g][i >> 1] === 1) continue;
      const ax = r[j];
      const ay = r[j + 1];
      const bx = r[i];
      const by = r[i + 1];
      if (ay > y !== by > y && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) inside = !inside;
      const ex = bx - ax;
      const ey = by - ay;
      const l2 = ex * ex + ey * ey;
      let s = l2 > 0 ? ((x - ax) * ex + (y - ay) * ey) / l2 : 0;
      if (s < 0) s = 0;
      else if (s > 1) s = 1;
      const px = x - ax - s * ex;
      const py = y - ay - s * ey;
      const d2 = px * px + py * py;
      if (d2 < best) best = d2;
    }
  }
  const clearance = Math.sqrt(best);
  return (inside || clearance <= GIVEN_REACH) && clearance >= t - GIVEN_REACH;
}

// ---------------------------------------------------------------------------------------------------------
// The whole thing
// ---------------------------------------------------------------------------------------------------------

/** Straight skeleton of a simple polygon with optional holes, as hip-roof faces. Ring orientation of the inputs may be either way. Returns null when the footprint cannot be skeletonised reliably (it then gets a fallback roof), never a wrong or partial answer. */
export function straightSkeleton(outer: readonly number[], holes?: readonly (readonly number[])[]): RoofSkeleton | null {
  // ---- clean the rings: outer counter-clockwise, courtyards clockwise ----
  if (outer.length < 6 || outer.length % 2 !== 0) return fail('outer ring has fewer than three vertices');
  // The footprint as given (courtyards of at least 1 m2 only): its area sets how much cleaning may change, and
  // it is what the finished roof is checked against when cleaning has moved the outline.
  const given: (readonly number[])[] = [outer];
  const outerArea = signedArea(outer);
  let givenArea = Math.abs(outerArea);
  if (holes) {
    for (const hole of holes) {
      if (hole.length % 2 !== 0) return fail('courtyard ring is malformed');
      if (hole.length < 6) continue;
      const size = Math.abs(signedArea(hole));
      if (!Number.isFinite(size)) return fail('courtyard ring is malformed');
      if (size < MIN_HOLE_AREA) continue;
      given.push(hole);
      givenArea -= size;
    }
  }
  if (!(givenArea > MIN_AREA)) return fail('footprint encloses no area');
  cleanBudget = CLEAN_SHARE * Math.max(0.05, 0.001 * givenArea);
  cleanDrift = 0;
  const first = cleanRing(outer, given, outerArea > 0 ? 1 : -1);
  if (first === null) return fail('outer ring has fewer than three distinct vertices');
  let area = signedArea(first);
  if (area < 0) {
    reverseRing(first);
    area = -area;
  }
  if (!(area > MIN_AREA)) return fail('outer ring encloses no area');
  const rings: number[][] = [first];
  let altered = first.length !== outer.length;
  for (let h = 1; h < given.length; h += 1) {
    const ring = cleanRing(given[h], given, signedArea(given[h]) > 0 ? -1 : 1);
    if (ring === null) return fail('courtyard ring is degenerate');
    const a = signedArea(ring);
    if (a > 0) reverseRing(ring);
    rings.push(ring);
    area -= Math.abs(a);
    if (ring.length !== given[h].length) altered = true;
  }
  if (!(area > MIN_AREA)) return fail('courtyards leave no area');

  // ---- local frame: coordinates near zero keep full precision, tolerances scale with the footprint ----
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < first.length; i += 2) {
    if (first[i] < minX) minX = first[i];
    if (first[i] > maxX) maxX = first[i];
    if (first[i + 1] < minY) minY = first[i + 1];
    if (first[i + 1] > maxY) maxY = first[i + 1];
  }
  const size = Math.max(maxX - minX, maxY - minY);
  if (!(size > 0) || !Number.isFinite(size)) return fail('outer ring has no extent');
  const ox = Math.round((minX + maxX) / 2);
  const oy = Math.round((minY + maxY) / 2);
  tMax = size;
  const touchEps = EPS_TOUCH * size;

  let n0 = 0;
  for (const ring of rings) n0 += ring.length >> 1;
  reserveEdges(n0);
  reserveNodes(4 * n0 + 16);
  reserveHalfEdges(12 * n0 + 32);
  reserveVertices(4 * n0 + 16);
  nCount = 0;

  let base = 0;
  for (const ring of rings) {
    const n = ring.length >> 1;
    for (let i = 0; i < n; i += 1) {
      const id = base + i;
      cornerX[id] = ring[2 * i];
      cornerY[id] = ring[2 * i + 1];
      newNode(ring[2 * i] - ox, ring[2 * i + 1] - oy, 0);
      eEnd[id] = base + (i + 1 === n ? 0 : i + 1);
      ePrev[id] = base + (i === 0 ? n - 1 : i - 1);
      eSlit[id] = 0;
    }
    base += n;
  }
  for (let e = 0; e < n0; e += 1) {
    const b = eEnd[e];
    const dx = nX[b] - nX[e];
    const dy = nY[b] - nY[e];
    const len = Math.sqrt(dx * dx + dy * dy);
    eDx[e] = dx / len;
    eDy[e] = dy / len;
    eNx[e] = -dy / len;
    eNy[e] = dx / len;
    eC[e] = eNx[e] * nX[e] + eNy[e] * nY[e];
    eLoX[e] = Math.min(nX[e], nX[b]);
    eHiX[e] = Math.max(nX[e], nX[b]);
    eLoY[e] = Math.min(nY[e], nY[b]);
    eHiY[e] = Math.max(nY[e], nY[b]);
  }

  // ---- the footprint must be a simple polygon with its courtyards inside and apart ----
  // The one kind of contact allowed is a pinch: corners of the outline that coincide (a courtyard touching the
  // outer wall at a corner, or a keyhole slit joining a courtyard to the outside). Those corners are opened
  // into separate wavefront wedges before the shrink starts.
  seedCount = 0;
  slits = 0;
  for (let i = 0; i < n0; i += 1) {
    const loX = eLoX[i] - touchEps;
    const hiX = eHiX[i];
    const loY = eLoY[i] - touchEps;
    const hiY = eHiY[i];
    for (let j = i + 1; j < n0; j += 1) {
      // Boxes apart: the edges cannot meet (the same test segmentsMeet starts with, without the call).
      if (eHiX[j] < loX || hiX < eLoX[j] - touchEps || eHiY[j] < loY || hiY < eLoY[j] - touchEps) continue;
      if (eEnd[i] === j || eEnd[j] === i) continue;
      if (edgesMeet(i, j, touchEps) && !pinch(i, j)) return fail('rings cross or run along each other');
    }
  }
  const outerN = first.length >> 1;
  base = outerN;
  for (let r = 1; r < rings.length; r += 1) {
    const n = rings[r].length >> 1;
    // A point on the courtyard's first wall, clear of any corner it may share with another ring.
    const mx = (nX[base] + nX[base + 1]) / 2;
    const my = (nY[base] + nY[base + 1]) / 2;
    if (!insideRing(mx, my, 0, outerN)) return fail('courtyard lies outside the outer ring');
    let other = outerN;
    for (let q = 1; q < rings.length; q += 1) {
      const m = rings[q].length >> 1;
      if (q !== r && insideRing(mx, my, other, m)) return fail('courtyard lies inside another courtyard');
      other += m;
    }
    base += n;
  }

  // ---- shrink, at the usual tolerances first ----
  // Events that fall together are told from events that only nearly do by a tolerance, and a footprint with
  // something of just that size in it (corners that all but meet, a gap of a micrometre) can straddle it and
  // come out inconsistent. The same footprint is then shrunk again with the tolerances set well to one side
  // and then the other. Every attempt is held to the same checks, so this only ever turns a refusal into a roof.
  const seeds = seedCount;
  for (let k = 0; k < LADDER.length; k += 1) {
    epsT = EPS_TIME * size * LADDER[k];
    epsX = EPS_SPACE * size * LADDER[k];
    seedCount = seeds;
    const roof = shrink(n0, ox, oy, touchEps, area, altered, given, givenArea);
    if (roof !== null) return roof;
  }
  return null;
}

/** One attempt at the whole shrink, from the footprint edges already set up, at the tolerances now in force: the roof, or null if it does not pass every check. */
function shrink(n0: number, ox: number, oy: number, touchEps: number, area: number, altered: boolean, given: readonly (readonly number[])[], givenArea: number): RoofSkeleton | null {
  nCount = n0;
  hCount = 0;
  vCount = 0;
  liveCount = 0;
  step = 0;
  for (let i = 0; i < n0; i += 1) {
    nAlias[i] = i;
    fHead[i] = -1;
  }
  for (let i = 0; i < n0; i += 1) {
    if (newVertex(ePrev[i], i, i, nX[i], nY[i], 0) < 0) return fail('footprint doubles back on itself');
  }
  for (let i = 0; i < n0; i += 1) {
    vNext[i] = eEnd[i];
    vPrev[eEnd[i]] = i;
  }
  if (seedCount > 0 && !resolve(0)) return fail('pinched outline could not be opened');
  for (let i = 0; i < liveCount; i += 1) {
    const v = live[i];
    vTc[v] = collapseTime(v, 0);
    if (vConvex[v] === 0) fullHit(v, 0);
  }
  let budget = 8 * n0 + 64;
  while (liveCount > 0) {
    budget -= 1;
    if (budget < 0) return fail('too many events');
    let t = Infinity;
    for (let i = 0; i < liveCount; i += 1) {
      const v = live[i];
      if (vTc[v] < t) t = vTc[v];
      if (vTh[v] < t) t = vTh[v];
    }
    if (t === Infinity) return fail('wavefront stopped before it closed');
    if (!resolve(t)) return fail('wavefront could not be rebuilt at an event');
  }

  // ---- nodes joined by a negligible arc are one node ----
  // Negligible is under a micrometre, and under the space tolerance where that is finer still: what the shrink
  // itself told apart is kept apart.
  const mergeTol = Math.min(MERGE_TOL, epsX);
  for (let h = 0; h < hCount; h += 1) {
    const a = nodeFind(hFrom[h]);
    const b = nodeFind(hTo[h]);
    if (a === b) continue;
    const dx = nX[a] - nX[b];
    const dy = nY[a] - nY[b];
    if (dx * dx + dy * dy < mergeTol * mergeTol) nodeUnion(a, b);
  }

  // Corners that have become one node must be one point exactly, or the faces around them would not share it.
  for (let i = 0; i < n0; i += 1) {
    const r = nodeFind(i);
    if (r !== i && (cornerX[r] !== cornerX[i] || cornerY[r] !== cornerY[i])) return fail('separate footprint corners fall into one skeleton node');
  }

  // ---- chain each face's arcs into its outline, starting with the eave ----
  const faces: RoofFace[] = [];
  let maxDist = 0;
  let sum = 0;
  for (let e = 0; e < n0; e += 1) {
    const start = nodeFind(e);
    const end = nodeFind(eEnd[e]);
    let m = 0;
    for (let h = fHead[e]; h >= 0; h = hNext[h]) {
      const a = nodeFind(hFrom[h]);
      const b = nodeFind(hTo[h]);
      if (a === b) continue;
      faceFrom[m] = a;
      faceTo[m] = b;
      m += 1;
    }
    const outline: number[] = [cornerX[e], cornerY[e], cornerX[eEnd[e]], cornerY[eEnd[e]]];
    const dist: number[] = [0, 0];
    let at = end;
    let used = 0;
    while (at !== start) {
      let pick = -1;
      for (let j = 0; j < m; j += 1) {
        if (faceFrom[j] !== at) continue;
        if (pick >= 0) return fail('face outline branches');
        pick = j;
      }
      if (pick < 0) return fail('face outline is open');
      at = faceTo[pick];
      faceFrom[pick] = -1;
      used += 1;
      if (at === start) break;
      if (at < n0) return fail('face outline passes through a footprint corner');
      outline.push(nX[at] + ox, nY[at] + oy);
      dist.push(nT[at]);
      // Planar: the node must be as far from this eave line as its time says.
      if (Math.abs(eNx[e] * nX[at] + eNy[e] * nY[at] - eC[e] - nT[at]) > PLANAR_TOL) return fail('face is not planar');
      if (nT[at] > maxDist) maxDist = nT[at];
    }
    if (used !== m) return fail('face has arcs outside its outline');
    if (outline.length === 4) {
      if (eSlit[e] === 1) continue; // one side of a slit with no width: it carries no roof
      return fail('wall is left without a face');
    }
    const faceArea = simpleFaceArea(outline, touchEps);
    if (faceArea < 0) return fail('face is not a simple counter-clockwise polygon');
    sum += faceArea;
    faces.push({ outline, dist });
  }
  if (Math.abs(sum - area) > Math.max(AREA_TOL_ABS, AREA_TOL_REL * area)) return fail('faces do not tile the footprint');
  if (altered && Math.abs(sum - givenArea) > GIVEN_SHARE * Math.max(0.05, 0.001 * givenArea)) return fail('cleaning changed the footprint area too much');

  // ---- every node lies inside the footprint, no higher than its clearance to the walls allows ----
  const skip = altered && slits > 0 ? slitsOf(given) : null;
  let m = 0;
  for (let n = n0; n < nCount; n += 1) {
    if (nAlias[n] !== n) continue;
    const x = nX[n];
    const y = nY[n];
    let inside = false;
    let best = Infinity;
    for (let e = 0; e < n0; e += 1) {
      if (eSlit[e] === 1) continue; // a slit with no width is not a wall (and its two sides cancel in the count)
      const b = eEnd[e];
      const ax = nX[e];
      const ay = nY[e];
      const bx = nX[b];
      const by = nY[b];
      if (ay > y !== by > y && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) inside = !inside;
      const ex = bx - ax;
      const ey = by - ay;
      let s = ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey);
      if (s < 0) s = 0;
      else if (s > 1) s = 1;
      const px = x - ax - s * ex;
      const py = y - ay - s * ey;
      const d2 = px * px + py * py;
      if (d2 < best) best = d2;
    }
    const clearance = Math.sqrt(best);
    if (!inside && clearance > CLEARANCE_TOL) return fail('skeleton node lies outside the footprint');
    if (clearance < nT[n] - CLEARANCE_TOL) return fail('skeleton node is higher than its clearance allows');
    if (altered && !fitsGiven(given, skip, x + ox, y + oy, nT[n])) return fail('cleaning moved the outline too far from a skeleton node');
    nodeOrder[m] = n;
    m += 1;
  }

  // ---- nodes at one spot must be at one height, or neighbouring roof planes would not meet ----
  for (let i = 1; i < m; i += 1) {
    const n = nodeOrder[i];
    let j = i;
    while (j > 0 && nX[nodeOrder[j - 1]] > nX[n]) {
      nodeOrder[j] = nodeOrder[j - 1];
      j -= 1;
    }
    nodeOrder[j] = n;
  }
  for (let i = 0; i < m; i += 1) {
    const a = nodeOrder[i];
    for (let j = i + 1; j < m; j += 1) {
      const b = nodeOrder[j];
      if (nX[b] - nX[a] > SHARED_RADIUS) break;
      if (Math.abs(nY[b] - nY[a]) <= SHARED_RADIUS && Math.abs(nT[b] - nT[a]) > SHARED_TOL) return fail('roof planes meet with a step');
    }
  }
  return { faces, maxDist };
}
