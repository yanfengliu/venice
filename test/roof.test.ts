// Hip-roof geometry: the straight skeleton of a building footprint (src/shared/straight-skeleton.ts).
//
// Shapes whose skeleton can be worked out by hand pin the algorithm; the cleaning rules, the rejections and
// determinism pin the contract; random outlines and every real Venetian footprint are held to the same
// requirements by verifyRoof below. The verifier is written from the contract alone and shares no code with
// the module, so a mistake in the module's own acceptance checks cannot hide behind the same mistake here.
//
// What verifyRoof holds a roof to, against the footprint exactly as it was given:
//   1. every face is a simple counter-clockwise polygon, the faces cover the footprint once (areas within
//      max(0.05 m2, 0.1 %), and edge for edge: each inner edge shared by exactly two faces with the very same
//      end points, each eave by one);
//   2. dist is the distance from the face's eave line within 1 cm, and faces that meet at a point (within 1 mm)
//      agree on its dist within 2 cm;
//   3. every vertex lies inside the footprint or within 1 cm of it, no dist exceeds the clearance to the walls
//      by more than 1 cm, and maxDist is the largest dist;
//   4. every wall carries exactly one face, where an eave may run straight over vertices that cleaning dropped
//      if each lies within 1 cm of it, and a slit walked both ways carries none.
// It is itself tested below: each kind of wrong roof has to be turned down.

import { describe, expect, it } from 'vitest';
import { straightSkeleton, type RoofFace, type RoofSkeleton } from '../src/shared/straight-skeleton.ts';
import { loadDiskLayout } from './helpers/layout.ts';

// ---------------------------------------------------------------------------------------------------------
// The independent verifier
// ---------------------------------------------------------------------------------------------------------

type Ring = readonly number[];

interface Footprint {
  /** Outer ring counter-clockwise, then each courtyard of at least 1 m2 clockwise: the inside is on the left of every wall. */
  rings: number[][];
  /** Outer area less those courtyards, in square metres. */
  area: number;
}

/** Signed area of a flat ring, positive when counter-clockwise. */
function shoelace(ring: Ring): number {
  let twice = 0;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    twice += (ring[j] - ring[0]) * (ring[i + 1] - ring[1]) - (ring[i] - ring[0]) * (ring[j + 1] - ring[1]);
  }
  return twice / 2;
}

function turned(ring: Ring, counterClockwise: boolean): number[] {
  if (shoelace(ring) > 0 === counterClockwise) return [...ring];
  const out: number[] = [];
  for (let i = ring.length - 2; i >= 0; i -= 2) out.push(ring[i], ring[i + 1]);
  return out;
}

/** The footprint as the contract reads the input. Nothing is cleaned here: a roof is judged against the walls exactly as they were given. */
function footprintOf(outer: Ring, holes: readonly Ring[] = []): Footprint {
  const rings = [turned(outer, true)];
  let area = Math.abs(shoelace(outer));
  for (const hole of holes) {
    const size = Math.abs(shoelace(hole));
    if (size < 1) continue;
    rings.push(turned(hole, false));
    area -= size;
  }
  return { rings, area };
}

function distanceToSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const ex = bx - ax;
  const ey = by - ay;
  const l2 = ex * ex + ey * ey;
  const s = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / l2));
  return Math.hypot(x - ax - s * ex, y - ay - s * ey);
}

/**
 * Whether two closed segments cross or come within eps of each other. Segments that do not cross are nearest at
 * an end of one of them, which the four distances find. Segments that cross without any end within eps of the
 * other have every end more than eps clear of the other's line, on opposite sides; a side read off a distance
 * smaller than that would only be rounding, as it is for two stretches of one ridge.
 */
function segmentsTouch(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number, eps: number): boolean {
  if (
    distanceToSegment(cx, cy, ax, ay, bx, by) <= eps ||
    distanceToSegment(dx, dy, ax, ay, bx, by) <= eps ||
    distanceToSegment(ax, ay, cx, cy, dx, dy) <= eps ||
    distanceToSegment(bx, by, cx, cy, dx, dy) <= eps
  ) {
    return true;
  }
  const ab = Math.hypot(bx - ax, by - ay);
  const cd = Math.hypot(dx - cx, dy - cy);
  const c = ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / ab;
  const d = ((bx - ax) * (dy - ay) - (by - ay) * (dx - ax)) / ab;
  const a = ((dx - cx) * (ay - cy) - (dy - cy) * (ax - cx)) / cd;
  const b = ((dx - cx) * (by - cy) - (dy - cy) * (bx - cx)) / cd;
  return ((c > eps && d < -eps) || (c < -eps && d > eps)) && ((a > eps && b < -eps) || (a < -eps && b > eps));
}

const edgeKey = (ax: number, ay: number, bx: number, by: number): string => `${ax},${ay}>${bx},${by}`;

/** The walls that an eave from a to b runs over when it is not one wall as given: a walk along a ring from a to b past vertices that each lie within 1 cm of the eave. Null when there is no such walk. */
function wallsUnder(rings: readonly Ring[], ax: number, ay: number, bx: number, by: number): string[] | null {
  for (const ring of rings) {
    const n = ring.length / 2;
    for (let start = 0; start < n; start += 1) {
      if (ring[2 * start] !== ax || ring[2 * start + 1] !== ay) continue;
      const keys: string[] = [];
      for (let i = start, steps = 0; steps < n; steps += 1) {
        const j = (i + 1) % n;
        keys.push(edgeKey(ring[2 * i], ring[2 * i + 1], ring[2 * j], ring[2 * j + 1]));
        if (ring[2 * j] === bx && ring[2 * j + 1] === by) return keys;
        if (distanceToSegment(ring[2 * j], ring[2 * j + 1], ax, ay, bx, by) > 0.01) break;
        i = j;
      }
    }
  }
  return null;
}

/** Everything wrong with a roof offered for a footprint. An empty list means it meets requirements 1 to 4 of the contract. */
function verifyRoof(fp: Footprint, roof: RoofSkeleton): string[] {
  const wrong: string[] = [];
  const say = (text: string): void => {
    if (wrong.length < 40) wrong.push(text);
  };

  // The walls, as directed edges with the inside on their left. A wall walked both ways is a slit with no
  // width: it encloses nothing, is not a wall to keep clear of, and carries no face.
  const edges: number[][] = [];
  for (const ring of fp.rings) {
    for (let i = 0, n = ring.length; i < n; i += 2) edges.push([ring[i], ring[i + 1], ring[(i + 2) % n], ring[(i + 3) % n]]);
  }
  const facesOn = new Map<string, number>();
  for (const e of edges) facesOn.set(edgeKey(e[0], e[1], e[2], e[3]), 0);
  if (facesOn.size !== edges.length) say('the footprint walks one wall twice the same way');
  const walls = edges.filter((e) => !facesOn.has(edgeKey(e[2], e[3], e[0], e[1])));
  const inside = (x: number, y: number): boolean => {
    let odd = false;
    for (const w of walls) if (w[1] > y !== w[3] > y && x < w[0] + ((y - w[1]) / (w[3] - w[1])) * (w[2] - w[0])) odd = !odd;
    return odd;
  };
  const clearance = (x: number, y: number): number => {
    let least = Infinity;
    for (const w of walls) least = Math.min(least, distanceToSegment(x, y, w[0], w[1], w[2], w[3]));
    return least;
  };

  if (roof.faces.length === 0) say('the roof has no faces');
  let covered = 0;
  let highest = 0;
  const used = new Map<string, number>(); // every directed edge of every face
  const eaves = new Set<string>();
  const corners: number[][] = []; // every vertex of every face as [x, y, dist]

  roof.faces.forEach((face, f) => {
    const o = face.outline;
    const d = face.dist;
    const k = d.length;
    if (k < 3 || o.length !== 2 * k) return say(`face ${f}: outline and dist do not describe a polygon`);
    if (![...o, ...d].every(Number.isFinite)) return say(`face ${f}: not finite`);
    const x = (i: number): number => o[2 * (i % k)];
    const y = (i: number): number => o[2 * (i % k) + 1];

    // 1. A simple polygon with positive (counter-clockwise) area.
    const area = shoelace(o);
    if (!(area > 0)) say(`face ${f}: area ${area} is not positive`);
    covered += area;
    for (let i = 0; i < k; i += 1) {
      const ux = x(i + 1) - x(i);
      const uy = y(i + 1) - y(i);
      const vx = x(i + 2) - x(i + 1);
      const vy = y(i + 2) - y(i + 1);
      if (ux === 0 && uy === 0) say(`face ${f}: edge ${i} has no length`);
      if (ux * vx + uy * vy < 0 && Math.abs(ux * vy - uy * vx) <= 1e-12 * Math.abs(ux * vx + uy * vy)) say(`face ${f}: doubles back at vertex ${(i + 1) % k}`);
      for (let j = i + 2; j < k; j += 1) {
        if (i === 0 && j === k - 1) continue;
        if (segmentsTouch(x(i), y(i), x(i + 1), y(i + 1), x(j), y(j), x(j + 1), y(j + 1), 1e-9)) say(`face ${f}: edges ${i} and ${j} touch`);
      }
      const key = edgeKey(x(i), y(i), x(i + 1), y(i + 1));
      used.set(key, (used.get(key) ?? 0) + 1);
      if (i === 0) eaves.add(key);
    }

    // 2. Planar: dist is the distance from the line of the eave, which is the first edge.
    const ex = x(1) - x(0);
    const ey = y(1) - y(0);
    const eave = Math.hypot(ex, ey);
    if (d[0] !== 0 || d[1] !== 0) say(`face ${f}: the eave is not at dist 0`);
    for (let i = 0; i < k; i += 1) {
      const from = (ex * (y(i) - y(0)) - ey * (x(i) - x(0))) / eave;
      if (!(Math.abs(from - d[i]) <= 0.01)) say(`face ${f}: vertex ${i} is ${from} m from its eave, dist says ${d[i]}`);
      if (i >= 2 && !(d[i] > 0)) say(`face ${f}: vertex ${i} off the eave has dist ${d[i]}`);
      // 3. Inside the footprint (or within 1 cm of it) and no higher than the walls around it allow. The largest
      // circle that fits in the footprint is at least as large as the clearance of any point inside, so this
      // also holds maxDist to the inscribed radius plus 1 cm.
      if (d[i] > roof.maxDist) say(`face ${f}: vertex ${i} has dist ${d[i]} above maxDist ${roof.maxDist}`);
      if (d[i] > highest) highest = d[i];
      const room = clearance(x(i), y(i));
      if (room > 0.01 && !inside(x(i), y(i))) say(`face ${f}: vertex ${i} is ${room} m outside the footprint`);
      if (!(d[i] <= room + 0.01)) say(`face ${f}: vertex ${i} has dist ${d[i]} with only ${room} m of clearance`);
      corners.push([x(i), y(i), d[i]]);
    }
  });
  if (roof.maxDist !== highest) say(`maxDist ${roof.maxDist} is not the largest dist, ${highest}`);
  if (!(Math.abs(covered - fp.area) <= Math.max(0.05, 0.001 * fp.area))) say(`faces cover ${covered} m2 of ${fp.area}`);

  // 1 again, as a proof rather than a sum. Every face edge is used once; an edge inside the roof is shared with
  // exactly one neighbour that runs the other way between the very same two points; an eave is shared with no
  // one. Faces that are simple, counter-clockwise and paired like this cover each point as often as their
  // eaves wind round it, and the eaves are shown next to be the walls: so every point inside is covered once.
  for (const [key, times] of used) {
    if (times !== 1) say(`edge ${key} is used ${times} times`);
    const [a, b] = key.split('>');
    const twin = used.has(`${b}>${a}`);
    if (eaves.has(key) && twin) say(`eave ${key} has a face on its other side`);
    if (!eaves.has(key) && !twin) say(`edge ${key} has no neighbour: the roof is open there`);
  }

  // 4. One face per wall. An eave is a wall as given, or runs straight over vertices that cleaning dropped, each
  // within 1 cm of it; either way every wall ends up under exactly one eave.
  for (const face of roof.faces) {
    const o = face.outline;
    const key = edgeKey(o[0], o[1], o[2], o[3]);
    const direct = facesOn.get(key);
    if (direct !== undefined) {
      facesOn.set(key, direct + 1);
      continue;
    }
    const run = wallsUnder(fp.rings, o[0], o[1], o[2], o[3]);
    if (run === null) say(`eave ${key} is not a stretch of the footprint`);
    else for (const wall of run) facesOn.set(wall, (facesOn.get(wall) ?? 0) + 1);
  }
  for (const [key, times] of facesOn) {
    if (times === 1) continue;
    const [a, b] = key.split('>');
    const slit = times === 0 && facesOn.get(`${b}>${a}`) === 0;
    if (!slit) say(`wall ${key} has ${times} faces`);
  }

  // 2 again: wherever faces meet at a point (within 1 mm) they agree on its height (within 2 cm).
  const cells = new Map<string, number[][]>();
  for (const c of corners) {
    const cx = Math.floor(c[0] * 1000);
    const cy = Math.floor(c[1] * 1000);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (const other of cells.get(`${cx + dx},${cy + dy}`) ?? []) {
          const step = Math.abs(c[2] - other[2]);
          if (step > 0.02 && Math.hypot(c[0] - other[0], c[1] - other[1]) <= 0.001) say(`a step of ${step} m at ${c[0]},${c[1]}`);
        }
      }
    }
    const here = `${cx},${cy}`;
    const list = cells.get(here);
    if (list) list.push(c);
    else cells.set(here, [c]);
  }
  return wrong;
}

// ---------------------------------------------------------------------------------------------------------
// Helpers for the cases
// ---------------------------------------------------------------------------------------------------------

/** The roof of a footprint that must have one, already passed through the verifier. */
function roofOf(outer: Ring, holes?: readonly Ring[]): RoofSkeleton {
  const roof = straightSkeleton(outer, holes);
  if (roof === null) throw new Error('no roof for a footprint that must have one');
  expect(verifyRoof(footprintOf(outer, holes), roof)).toEqual([]);
  return roof;
}

const rect = (x: number, y: number, w: number, h: number): number[] => [x, y, x + w, y, x + w, y + h, x, y + h];

/** The same ring walked the other way, starting from the same vertex. */
function reversed(ring: Ring): number[] {
  const out = [ring[0], ring[1]];
  for (let i = ring.length - 2; i >= 2; i -= 2) out.push(ring[i], ring[i + 1]);
  return out;
}

/** A ring scaled, turned by an angle and moved. */
function placed(ring: Ring, scale: number, angle: number, dx: number, dy: number): number[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const out: number[] = [];
  for (let i = 0; i < ring.length; i += 2) out.push(scale * (ring[i] * c - ring[i + 1] * s) + dx, scale * (ring[i] * s + ring[i + 1] * c) + dy);
  return out;
}

/** A number to the micrometre, with -0 written as 0. */
const fixed = (v: number): string => (Math.round(v * 1e6) / 1e6 + 0).toFixed(6);
const triple = (x: number, y: number, d: number): string => `${fixed(x)} ${fixed(y)} ${fixed(d)}`;

/** The skeleton nodes of a roof (the vertices off the eaves), each once, as sorted "x y dist" strings. */
function nodesOf(roof: RoofSkeleton): string[] {
  const seen = new Set<string>();
  for (const face of roof.faces) {
    for (let i = 2; i < face.dist.length; i += 1) seen.add(triple(face.outline[2 * i], face.outline[2 * i + 1], face.dist[i]));
  }
  return [...seen].sort();
}

const inOrder = (...list: [number, number, number][]): string[] => list.map(([x, y, d]) => triple(x, y, d));
const nodes = (...list: [number, number, number][]): string[] => inOrder(...list).sort();

/** Number of vertices of each face, in the order the faces are listed. */
const sizes = (roof: RoofSkeleton): number[] => roof.faces.map((face) => face.dist.length);

/** The face that rises from the wall a -> b. */
function faceOn(roof: RoofSkeleton, ax: number, ay: number, bx: number, by: number): RoofFace {
  const found = roof.faces.filter((face) => face.outline[0] === ax && face.outline[1] === ay && face.outline[2] === bx && face.outline[3] === by);
  expect(found.length).toBe(1);
  return found[0];
}

/** A face as its vertices "x y dist", in order from the eave. */
const vertices = (face: RoofFace): string[] => face.dist.map((d, i) => triple(face.outline[2 * i], face.outline[2 * i + 1], d));

/** A roof as a sorted list of faces, so that two roofs can be compared whatever order their faces are listed in. */
const canonical = (roof: RoofSkeleton): string[] => roof.faces.map((face) => vertices(face).join(' | ')).sort();

const totalArea = (roof: RoofSkeleton): number => roof.faces.reduce((sum, face) => sum + shoelace(face.outline), 0);

/** Small seeded generator (mulberry32): the tests draw nothing from Math.random. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const L_SHAPE = [0, 0, 10, 0, 10, 2, 4, 2, 4, 6, 0, 6];
const U_SHAPE = [0, 0, 9, 0, 9, 6, 6, 6, 6, 3, 3, 3, 3, 6, 0, 6];
const T_SHAPE = [0, 0, 2, 0, 2, 4, 5, 4, 5, 6, -3, 6, -3, 4, 0, 4];
const H_SHAPE = [0, 0, 2, 0, 2, 3, 6, 3, 6, 0, 8, 0, 8, 8, 6, 8, 6, 5, 2, 5, 2, 8, 0, 8];
const PLUS_SHAPE = [3, 0, 6, 0, 6, 3, 9, 3, 9, 6, 6, 6, 6, 9, 3, 9, 3, 6, 0, 6, 0, 3, 3, 3];

// ---------------------------------------------------------------------------------------------------------
// Shapes whose skeleton is known by hand
// ---------------------------------------------------------------------------------------------------------

describe('straight skeleton of shapes worked out by hand', () => {
  it.each([
    [10, 4],
    [4, 10],
    [7.5, 2.25],
    [300, 0.4],
    [0.4, 300],
    [1, 1000],
  ])('a %f x %f rectangle gives two trapezoids, two triangles and a ridge of length |w - h|', (w, h) => {
    const x0 = 120.5;
    const y0 = -40.25;
    const roof = roofOf(rect(x0, y0, w, h));
    const half = Math.min(w, h) / 2;
    expect(roof.maxDist).toBeCloseTo(half, 9);
    // Walls in order: bottom, right, top, left. The long ones carry the trapezoids.
    expect(sizes(roof)).toEqual(w > h ? [4, 3, 4, 3] : [3, 4, 3, 4]);
    const ends: [number, number, number][] =
      w > h
        ? [
            [x0 + half, y0 + half, half],
            [x0 + w - half, y0 + half, half],
          ]
        : [
            [x0 + half, y0 + half, half],
            [x0 + half, y0 + h - half, half],
          ];
    expect(nodesOf(roof)).toEqual(nodes(...ends));
    const trapezoid = w > h ? faceOn(roof, x0, y0, x0 + w, y0) : faceOn(roof, x0 + w, y0, x0 + w, y0 + h);
    const ridge = Math.hypot(trapezoid.outline[6] - trapezoid.outline[4], trapezoid.outline[7] - trapezoid.outline[5]);
    expect(ridge).toBeCloseTo(Math.abs(w - h), 9);
  });

  it('a square gives four triangles that meet at its centre', () => {
    for (const angle of [0, Math.PI / 4, 1.1]) {
      const ring = placed(rect(-3, -3, 6, 6), 1, angle, 50, 70);
      const roof = roofOf(ring);
      expect(sizes(roof)).toEqual([3, 3, 3, 3]);
      expect(nodesOf(roof)).toEqual(nodes([50, 70, 3]));
      expect(roof.maxDist).toBeCloseTo(3, 9);
    }
  });

  it('an L shape: the narrow arm closes first, where its reflex corner splits the long wall', () => {
    const roof = roofOf(L_SHAPE);
    expect(roof.maxDist).toBeCloseTo(2, 9);
    expect(nodesOf(roof)).toEqual(nodes([9, 1, 1], [3, 1, 1], [2, 2, 2], [2, 4, 2]));
    expect(sizes(roof)).toEqual([5, 3, 4, 5, 3, 4]);
    expect(vertices(faceOn(roof, 0, 0, 10, 0))).toEqual(inOrder([0, 0, 0], [10, 0, 0], [9, 1, 1], [3, 1, 1], [2, 2, 2]));
    expect(vertices(faceOn(roof, 4, 2, 4, 6))).toEqual(inOrder([4, 2, 0], [4, 6, 0], [2, 4, 2], [2, 2, 2], [3, 1, 1]));
    expect(vertices(faceOn(roof, 10, 2, 4, 2))).toEqual(inOrder([10, 2, 0], [4, 2, 0], [3, 1, 1], [9, 1, 1]));
  });

  it('a U shape whose arms and base all close at the same moment', () => {
    const roof = roofOf(U_SHAPE);
    expect(roof.maxDist).toBeCloseTo(1.5, 9);
    expect(nodesOf(roof)).toEqual(nodes([1.5, 1.5, 1.5], [7.5, 1.5, 1.5], [7.5, 4.5, 1.5], [1.5, 4.5, 1.5]));
    expect(sizes(roof)).toEqual([4, 4, 3, 4, 4, 4, 3, 4]);
  });

  it('a U shape with arms and base of different widths', () => {
    // Base 2 high, left arm 2 wide, right arm 3 wide: the right arm is the last to close, at half its width.
    const roof = roofOf([0, 0, 11, 0, 11, 7, 8, 7, 8, 2, 2, 2, 2, 5, 0, 5]);
    expect(roof.faces.length).toBe(8);
    expect(roof.maxDist).toBeCloseTo(1.5, 9);
  });

  it('a plus shape: four arms and four reflex corners arrive at the centre together', () => {
    const roof = roofOf(PLUS_SHAPE);
    expect(roof.maxDist).toBeCloseTo(1.5, 9);
    expect(nodesOf(roof)).toEqual(nodes([4.5, 1.5, 1.5], [7.5, 4.5, 1.5], [4.5, 7.5, 1.5], [1.5, 4.5, 1.5], [4.5, 4.5, 1.5]));
    expect(sizes(roof)).toEqual([3, 4, 4, 3, 4, 4, 3, 4, 4, 3, 4, 4]);
  });

  it('T and H shapes with exact right angles', () => {
    const t = roofOf(T_SHAPE);
    expect(t.maxDist).toBeCloseTo(1, 9);
    expect(nodesOf(t)).toEqual(nodes([1, 1, 1], [1, 5, 1], [4, 5, 1], [-2, 5, 1]));
    // The long top wall meets two neighbours along its ridge, so its face has a vertex in the middle of that ridge.
    expect(sizes(t)).toEqual([3, 4, 4, 3, 5, 3, 4, 4]);
    const h = roofOf(H_SHAPE);
    expect(h.faces.length).toBe(12);
    expect(h.maxDist).toBeCloseTo(1, 9);
  });

  it.each([3, 5, 6, 8, 12, 64, 360])('a regular polygon with %i sides gives that many triangles meeting at its centre', (n) => {
    const radius = 5;
    const ring: number[] = [];
    for (let k = 0; k < n; k += 1) ring.push(3 + radius * Math.cos(0.3 + (2 * Math.PI * k) / n), -2 + radius * Math.sin(0.3 + (2 * Math.PI * k) / n));
    const roof = roofOf(ring);
    const apothem = radius * Math.cos(Math.PI / n);
    expect(roof.faces.length).toBe(n);
    expect(sizes(roof).every((size) => size === 3)).toBe(true);
    expect(nodesOf(roof)).toEqual(nodes([3, -2, apothem]));
    expect(roof.maxDist).toBeCloseTo(apothem, 9);
  });

  it('a rectangle with a centred rectangular courtyard rises to half the width of the ring', () => {
    const even = roofOf(rect(0, 0, 12, 10), [rect(3, 3, 6, 4)]);
    expect(even.maxDist).toBeCloseTo(1.5, 9);
    expect(sizes(even)).toEqual([4, 4, 4, 4, 4, 4, 4, 4]);
    expect(nodesOf(even)).toEqual(nodes([1.5, 1.5, 1.5], [10.5, 1.5, 1.5], [10.5, 8.5, 1.5], [1.5, 8.5, 1.5]));

    // Sides 5 wide, top and bottom 3 wide: the narrow bands close at 1.5, the wide ones at 2.5.
    const uneven = roofOf(rect(0, 0, 20, 12), [rect(5, 3, 10, 6)]);
    expect(uneven.maxDist).toBeCloseTo(2.5, 9);
    expect(nodesOf(uneven)).toEqual(
      nodes([3.5, 1.5, 1.5], [16.5, 1.5, 1.5], [3.5, 10.5, 1.5], [16.5, 10.5, 1.5], [2.5, 2.5, 2.5], [2.5, 9.5, 2.5], [17.5, 2.5, 2.5], [17.5, 9.5, 2.5]),
    );
  });

  it('several courtyards in one footprint', () => {
    const roof = roofOf(rect(0, 0, 30, 12), [rect(3, 4, 6, 4), rect(12, 4, 6, 4), rect(21, 4, 6, 4)]);
    expect(roof.faces.length).toBe(16);
    expect(roof.maxDist).toBeCloseTo(2, 9);
    expect(totalArea(roof)).toBeCloseTo(30 * 12 - 3 * 24, 9);
  });

  it('long thin slivers', () => {
    expect(roofOf([0, 0, 100, 0, 100, 0.02, 0, 0.03]).faces.length).toBe(4);
    expect(roofOf(placed([0, 0, 250, 0, 250, 0.3, 125, 0.35, 0, 0.3], 1, 0.7, -3000, 9000)).faces.length).toBe(5);
  });

  it('the same skeleton at any size, turned any way and far from the origin', () => {
    const expected: [number, number, number][] = [
      [9, 1, 1],
      [3, 1, 1],
      [2, 2, 2],
      [2, 4, 2],
    ];
    for (const [scale, angle, dx, dy] of [
      [0.25, 0, 0, 0],
      [1, 2.1, -640, 310],
      [40, 0.5, 2_600_000, -5_100_000],
      [1, Math.PI / 2, 12_000_000, 12_000_000],
    ]) {
      const roof = roofOf(placed(L_SHAPE, scale, angle, dx, dy));
      const moved = expected.map(([x, y, d]): [number, number, number] => {
        const [px, py] = placed([x, y], scale, angle, dx, dy);
        return [px, py, d * scale];
      });
      expect(sizes(roof)).toEqual([5, 3, 4, 5, 3, 4]);
      expect(nodesOf(roof)).toEqual(nodes(...moved));
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The contract around the algorithm: orientation, cleaning, rejection, determinism
// ---------------------------------------------------------------------------------------------------------

describe('ring orientation', () => {
  it.each([
    ['an L', L_SHAPE, []],
    ['a U', U_SHAPE, []],
    ['a ring with a courtyard', rect(0, 0, 20, 12), [rect(5, 3, 10, 6)]],
    ['a block with two courtyards', rect(0, 0, 30, 12), [rect(3, 4, 6, 4), rect(21, 3, 5, 6)]],
  ] as [string, number[], number[][]][])('%s gives the same roof whichever way its rings are given', (_name, outer, holes) => {
    const expected = canonical(roofOf(outer, holes));
    expect(canonical(roofOf(reversed(outer), holes))).toEqual(expected);
    expect(canonical(roofOf(outer, holes.map(reversed)))).toEqual(expected);
    expect(canonical(roofOf(reversed(outer), holes.map(reversed)))).toEqual(expected);
  });

  it('every eave keeps the footprint on its left, and the faces follow the walls in order', () => {
    const roof = roofOf(reversed(rect(0, 0, 10, 4)));
    expect(roof.faces.map((face) => face.outline.slice(0, 4))).toEqual([
      [0, 0, 10, 0],
      [10, 0, 10, 4],
      [10, 4, 0, 4],
      [0, 4, 0, 0],
    ]);
  });
});

describe('input cleaning', () => {
  const plain = canonical(roofOf(rect(0, 0, 10, 4)));

  it('drops a repeated closing vertex', () => {
    expect(canonical(roofOf([0, 0, 10, 0, 10, 4, 0, 4, 0, 0]))).toEqual(plain);
  });

  it('drops consecutive vertices closer than 1 cm, keeping the earlier one', () => {
    expect(canonical(roofOf([0, 0, 10, 0, 10, 0, 10, 4, 0, 4]))).toEqual(plain);
    expect(canonical(roofOf([0, 0, 10, 0, 10.004, 0.003, 10, 4, 0, 4]))).toEqual(plain);
    expect(canonical(roofOf([0, 0, 10, 0, 10, 4, 0, 4, 0.002, 0.006]))).toEqual(plain);
    // 2 cm apart is two vertices.
    expect(roofOf([0, 0, 10, 0, 10.016, 0.012, 10, 4, 0, 4]).faces.length).toBe(5);
  });

  it('drops a collinear vertex: turn under about 0.5 degrees and offset under 1 cm', () => {
    expect(canonical(roofOf([0, 0, 5, 0, 10, 0, 10, 4, 0, 4]))).toEqual(plain);
    expect(canonical(roofOf([0, 0, 2, 0, 5, 0, 7.5, 0, 10, 0, 10, 1, 10, 4, 3, 4, 0, 4, 0, 2]))).toEqual(plain);
    // 4 mm off the wall, turning 0.09 degrees.
    expect(canonical(roofOf([0, 0, 5, 0.004, 10, 0, 10, 4, 0, 4]))).toEqual(plain);
  });

  it('keeps a vertex that turns less than 0.5 degrees but lies more than 1 cm off the line', () => {
    // 30 cm off a 200 m wall: 0.34 degrees.
    expect(roofOf([0, 0, 100, 0.3, 200, 0, 200, 50, 0, 50]).faces.length).toBe(5);
  });

  it('keeps a vertex that lies within 1 cm of the line but turns more than 0.5 degrees', () => {
    // 8 mm off a 1 m wall: 1.8 degrees.
    expect(roofOf([0, 0, 0.5, 0.008, 1, 0, 1, 1, 0, 1]).faces.length).toBe(5);
  });

  it('never lets a run of dropped vertices walk a wall more than 1 cm from where it was given', () => {
    // A 40 m wall bowed outwards by 5 cm, given as 21 vertices: each turns 0.03 degrees and lies 0.5 mm off the
    // line between its neighbours, but dropping them all would move the wall 5 cm. roofOf holds every eave to
    // within 1 cm of the vertices it replaces.
    const ring: number[] = [];
    for (let i = 0; i <= 20; i += 1) ring.push(2 * i, -0.05 * (1 - (i / 10 - 1) ** 2));
    ring.push(40, 15, 0, 15);
    const roof = roofOf(ring);
    expect(roof.faces.length).toBeGreaterThan(4);
    expect(roof.faces.length).toBeLessThan(23);
  });

  it('ignores courtyards smaller than 1 m2 and keeps larger ones', () => {
    const square = canonical(roofOf(rect(0, 0, 10, 10)));
    expect(canonical(roofOf(rect(0, 0, 10, 10), [rect(2, 2, 0.9, 0.9)]))).toEqual(square);
    expect(canonical(roofOf(rect(0, 0, 10, 10), [[4, 4, 4.5, 4]]))).toEqual(square);
    expect(roofOf(rect(0, 0, 10, 10), [rect(2, 2, 1.1, 1.1)]).faces.length).toBe(8);
  });

  it('does not change the arrays it is given', () => {
    const outer = Object.freeze(reversed([0, 0, 5, 0, 10, 0, 10, 4, 0, 4, 0, 0]));
    const holes = Object.freeze([Object.freeze(reversed(rect(2, 1, 3, 1.5)))]);
    expect(straightSkeleton(outer, holes)).not.toBeNull();
  });
});

describe('footprints that get no roof', () => {
  it.each([
    ['no vertices', []],
    ['two vertices', [0, 0, 1, 1]],
    ['half a coordinate', [0, 0, 10, 0, 10, 4, 0]],
    ['a coordinate that is not a number', [0, 0, 10, 0, Number.NaN, 4, 0, 4]],
    ['an infinite coordinate', [0, 0, 10, 0, Number.POSITIVE_INFINITY, 4, 0, 4]],
    ['three vertices within 1 cm of each other', [0, 0, 0, 0.004, 0.004, 0]],
    ['three vertices on one line', [0, 0, 5, 0, 10, 0]],
    ['a wall that doubles back on itself', [0, 0, 10, 0, 10, 5, 14, 5, 10, 5, 10, 10, 0, 10]],
  ] as [string, number[]][])('%s', (_name, outer) => {
    expect(straightSkeleton(outer)).toBeNull();
  });

  it.each([
    ['a bow-tie', [0, 0, 4, 4, 4, 0, 0, 4]],
    ['a lopsided bow-tie', [0, 0, 6, 6, 6, 0, 0, 2]],
    ['a bow-tie that crosses at one of its own vertices', [0, 0, 4, 2, 4, -2, 0, 0, -3, 3, -3, -3]],
    ['a five-pointed star drawn in one stroke', [0, 5, 2.94, -4.05, -4.76, 1.55, 4.76, 1.55, -2.94, -4.05]],
    ['an outline that crosses itself far from its corners', [0, 0, 10, 0, 10, 10, 4, 10, 4, -3, 6, -3, 6, 6, 0, 6]],
  ] as [string, number[]][])('a ring that crosses itself: %s', (_name, outer) => {
    expect(straightSkeleton(outer)).toBeNull();
    expect(straightSkeleton(reversed(outer))).toBeNull();
  });

  it.each([
    ['a courtyard outside the outer ring', [rect(20, 20, 3, 3)]],
    ['a courtyard that crosses the outer ring', [rect(8, 4, 4, 2)]],
    ['a courtyard that shares a wall with the outer ring', [rect(0, 2, 3, 4)]],
    ['a courtyard inside another courtyard', [rect(2, 2, 6, 6), rect(4, 4, 2, 2)]],
    ['courtyards that overlap', [rect(2, 2, 4, 4), rect(4, 4, 4, 4)]],
    ['a courtyard that crosses itself', [[2, 2, 8, 7, 8, 2, 2, 5]]],
    ['a courtyard as large as the footprint', [rect(0, 0, 10, 10)]],
  ] as [string, number[][]][])('%s', (_name, holes) => {
    expect(straightSkeleton(rect(0, 0, 10, 10), holes)).toBeNull();
    expect(straightSkeleton(rect(0, 0, 10, 10), holes.map(reversed))).toBeNull();
  });

  it('a courtyard that is not a list of points', () => {
    expect(straightSkeleton(rect(0, 0, 10, 10), [[2, 2, 2, 5, 5, 5, 5]])).toBeNull();
    expect(straightSkeleton(rect(0, 0, 10, 10), [[2, 2, 2, Number.NaN, 5, 5, 5, 2]])).toBeNull();
    expect(straightSkeleton(rect(0, 0, 10, 10), [rect(2, 2, 3, 3), [6, 6, 8, Number.POSITIVE_INFINITY, 8, 6]])).toBeNull();
  });
});

describe('outlines that touch themselves at a point they were given twice', () => {
  // A diamond courtyard standing on the bottom wall of a square, at a vertex of that wall.
  const oneRing = [0, 0, 5, 0, 3, 2, 5, 4, 7, 2, 5, 0, 10, 0, 10, 10, 0, 10];
  const wall = [0, 0, 5, 0, 10, 0, 10, 10, 0, 10];
  const diamond = [5, 0, 7, 2, 5, 4, 3, 2];

  it('a courtyard touching the outer wall gives the same roof as one ring or as two', () => {
    const roof = roofOf(oneRing);
    expect(roof.faces.length).toBe(9);
    expect(totalArea(roof)).toBeCloseTo(100 - 8, 9);
    expect(canonical(roofOf(wall, [diamond]))).toEqual(canonical(roof));
    expect(canonical(roofOf(reversed(oneRing)))).toEqual(canonical(roof));
  });

  it('two courtyards touching at a corner, and two blocks joined only at a corner', () => {
    expect(roofOf(rect(0, 0, 20, 10), [rect(4, 3, 4, 2), rect(8, 5, 4, 2)]).faces.length).toBe(12);
    expect(roofOf([0, 0, 4, -2, 4, 2, 0, 0, -3, 3, -3, -3]).faces.length).toBe(6);
  });

  it('a courtyard joined to the outside by a slit: the slit has no width, carries no face and is not a wall', () => {
    const keyhole = [0, 0, 4, 0, 4, 3, 4, 7, 8, 7, 8, 3, 4, 3, 4, 0, 12, 0, 12, 10, 0, 10];
    const roof = roofOf(keyhole);
    const twoRings = roofOf(rect(0, 0, 12, 10), [rect(4, 3, 4, 4)]);
    // Same surface as the plain ring: the slit only splits the bottom wall's face in two where it starts.
    expect(roof.faces.length).toBe(twoRings.faces.length + 1);
    expect(roof.maxDist).toBeCloseTo(twoRings.maxDist, 9);
    expect(totalArea(roof)).toBeCloseTo(totalArea(twoRings), 9);
    expect(nodesOf(roof)).toEqual([...nodesOf(twoRings), triple(4, 1.5, 1.5)].sort());
  });

  it('nearly the same point is not the same point: no roof, rather than faces that do not share a vertex', () => {
    for (const gap of [1e-12, 1e-9, -1e-9, -1e-3]) expect(straightSkeleton(wall, [[5, gap, 7, 2, 5, 4, 3, 2]])).toBeNull();
    // A courtyard clear of the wall is simply a courtyard, be it by a millimetre or a micrometre.
    for (const gap of [1e-3, 1e-5, 1e-6]) expect(roofOf(wall, [[5, gap, 7, 2, 5, 4, 3, 2]]).faces.length).toBe(8);
  });

  it('a hair of footprint a micrometre wide, between a courtyard or a slot and the wall behind it, is roofed like any other', () => {
    for (const gap of [1e-3, 1e-5, 1e-6]) {
      // A courtyard that close to the bottom wall: the strip between them rises to half the gap.
      const yard = roofOf(rect(0, 0, 12, 10), [[4, gap, 4, 4, 8, 4, 8, gap]]);
      expect(yard.faces.length).toBe(8);
      expect(yard.maxDist).toBeCloseTo(3, 5);
      expect(Math.min(...faceOn(yard, 8, gap, 4, gap).dist.slice(2))).toBeCloseTo(gap / 2, 9);
      // A slot cut from the bottom wall to within that of the top wall all but parts the footprint in two.
      const slot = roofOf([0, 0, 5, 0, 5, 10 - gap, 7, 10 - gap, 7, 0, 12, 0, 12, 10, 0, 10]);
      expect(slot.faces.length).toBe(8);
      expect(slot.maxDist).toBeCloseTo(2.5, 5);
      expect(Math.max(...faceOn(slot, 5, 10 - gap, 7, 10 - gap).dist)).toBeCloseTo(gap / 2, 9);
    }
  });
});

describe('determinism', () => {
  it('gives the same bytes for the same footprint, whatever was computed in between', () => {
    const cases: [number[], number[][]][] = [
      [L_SHAPE, []],
      [placed(PLUS_SHAPE, 1.7, 0.4, 12, -7), []],
      [rect(0, 0, 30, 12), [rect(3, 4, 6, 4), rect(12, 4, 6, 4), rect(21, 4, 6, 4)]],
      [[0, 0, 4, 0, 4, 3, 4, 7, 8, 7, 8, 3, 4, 3, 4, 0, 12, 0, 12, 10, 0, 10], []],
      [[0, 0, 6, 6, 6, 0, 0, 2], []],
    ];
    const first = cases.map(([outer, holes]) => JSON.stringify(straightSkeleton(outer, holes)));
    expect(first[4]).toBe('null');
    for (let round = 0; round < 3; round += 1) {
      for (let i = cases.length - 1; i >= 0; i -= 1) expect(JSON.stringify(straightSkeleton(cases[i][0], cases[i][1]))).toBe(first[i]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The verifier itself: every kind of wrong roof must be caught
// ---------------------------------------------------------------------------------------------------------

describe('the verifier rejects wrong roofs', () => {
  const footprint = footprintOf(L_SHAPE);
  const good = (): RoofSkeleton => {
    const roof = roofOf(L_SHAPE);
    return { maxDist: roof.maxDist, faces: roof.faces.map((face) => ({ outline: [...face.outline], dist: [...face.dist] })) };
  };
  /** Apply a change to every use of the skeleton node at (x, y). */
  const atNode = (roof: RoofSkeleton, x: number, y: number, change: (face: RoofFace, i: number) => void): void => {
    for (const face of roof.faces) {
      for (let i = 2; i < face.dist.length; i += 1) if (Math.hypot(face.outline[2 * i] - x, face.outline[2 * i + 1] - y) < 1e-6) change(face, i);
    }
  };

  it.each([
    ['one face lifts a corner it shares by 3 cm', (roof: RoofSkeleton) => void (roof.faces[0].dist[3] += 0.03), /from its eave.*dist says|a step of/],
    ['a node is lifted 3 cm in every face', (roof: RoofSkeleton) => atNode(roof, 3, 1, (face, i) => void (face.dist[i] += 0.03)), /from its eave/],
    ['a node is moved 5 cm in every face', (roof: RoofSkeleton) => atNode(roof, 2, 2, (face, i) => void (face.outline[2 * i] += 0.05)), /from its eave/],
    ['a face is missing', (roof: RoofSkeleton) => void roof.faces.splice(1, 1), /has no neighbour/],
    ['a face is listed twice', (roof: RoofSkeleton) => void roof.faces.push(roof.faces[2]), /is used 2 times/],
    [
      'a face is wound the wrong way',
      (roof: RoofSkeleton) => {
        const face = roof.faces[2];
        face.outline = [...face.outline.slice(0, 4), face.outline[6], face.outline[7], face.outline[4], face.outline[5]];
      },
      /touch|not positive/,
    ],
    ['maxDist is overstated', (roof: RoofSkeleton) => void (roof.maxDist += 0.001), /is not the largest dist/],
    [
      'a neighbour has an extra vertex in the middle of a shared edge',
      (roof: RoofSkeleton) => {
        const face = roof.faces[0];
        face.outline.splice(6, 0, 6, 1);
        face.dist.splice(3, 0, 1);
      },
      /has no neighbour/,
    ],
    ['a vertex is not finite', (roof: RoofSkeleton) => void (roof.faces[4].outline[4] = Number.NaN), /not finite/],
    ['outline and dist disagree in length', (roof: RoofSkeleton) => void roof.faces[4].dist.pop(), /do not describe a polygon/],
  ] as [string, (roof: RoofSkeleton) => void, RegExp][])('%s', (_name, spoil, complaint) => {
    const roof = good();
    expect(verifyRoof(footprint, roof)).toEqual([]);
    spoil(roof);
    expect(verifyRoof(footprint, roof).join('\n')).toMatch(complaint);
  });

  it('a roof for other walls', () => {
    expect(verifyRoof(footprintOf(rect(0, 0, 10, 5)), roofOf(rect(0, 0, 10, 4))).join('\n')).toMatch(/is not a stretch of the footprint/);
    expect(verifyRoof(footprintOf(rect(0, 0, 10, 4)), roofOf(rect(0.02, 0, 10, 4))).join('\n')).toMatch(/is not a stretch of the footprint/);
  });

  it('a roof that ignores a courtyard', () => {
    const complaints = verifyRoof(footprintOf(rect(0, 0, 12, 10), [rect(3, 3, 6, 4)]), roofOf(rect(0, 0, 12, 10))).join('\n');
    expect(complaints).toMatch(/outside the footprint/);
    expect(complaints).toMatch(/of clearance/);
    expect(complaints).toMatch(/faces cover/);
    expect(complaints).toMatch(/has 0 faces/);
  });

  it('faces that tile the footprint and are each planar, but do not meet at one height', () => {
    // Four triangles from the walls of a 10 x 4 rectangle to its centre: 2 m from the long walls, 5 m from the short ones.
    const faces: RoofFace[] = [
      { outline: [0, 0, 10, 0, 5, 2], dist: [0, 0, 2] },
      { outline: [10, 0, 10, 4, 5, 2], dist: [0, 0, 5] },
      { outline: [10, 4, 0, 4, 5, 2], dist: [0, 0, 2] },
      { outline: [0, 4, 0, 0, 5, 2], dist: [0, 0, 5] },
    ];
    const complaints = verifyRoof(footprintOf(rect(0, 0, 10, 4)), { faces, maxDist: 5 }).join('\n');
    expect(complaints).toMatch(/a step of 3 m/);
    expect(complaints).toMatch(/of clearance/);
  });

  it('a roof with no faces', () => {
    expect(verifyRoof(footprint, { faces: [], maxDist: 0 }).join('\n')).toMatch(/no faces/);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Random outlines
// ---------------------------------------------------------------------------------------------------------

interface Shape {
  outer: number[];
  holes: number[][];
  /** The outline passes through some point twice. */
  touches: boolean;
}

/**
 * Outline of the largest connected blob of unit cells on a random grid: every corner a right angle, every wall
 * given as unit steps (so most vertices are collinear), a courtyard wherever the blob encloses empty cells.
 * Cells that touch only at a corner make the outline pass through that corner twice: 'lobes' walks it so that
 * the blob's own boundary touches itself there, 'rings' so that courtyards touch each other or the outer wall.
 */
function blob(rnd: () => number, w: number, h: number, fill: number, style: 'lobes' | 'rings'): Shape | null {
  const cell: boolean[][] = Array.from({ length: h }, () => Array.from({ length: w }, () => rnd() < fill));
  const tag: number[][] = cell.map((row) => row.map(() => -1));
  let best = -1;
  let bestSize = 0;
  let tags = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!cell[y][x] || tag[y][x] >= 0) continue;
      let size = 0;
      const stack = [[x, y]];
      tag[y][x] = tags;
      while (stack.length > 0) {
        const [cx, cy] = stack.pop() as number[];
        size += 1;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h || !cell[ny][nx] || tag[ny][nx] >= 0) continue;
          tag[ny][nx] = tags;
          stack.push([nx, ny]);
        }
      }
      if (size > bestSize) {
        bestSize = size;
        best = tags;
      }
      tags += 1;
    }
  }
  if (bestSize < 2) return null;
  const filled = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < w && y < h && tag[y][x] === best;

  // Unit steps along the boundary with the blob on their left.
  interface Step {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    done: boolean;
  }
  const steps: Step[] = [];
  const leaving = new Map<string, Step[]>();
  const add = (x0: number, y0: number, x1: number, y1: number): void => {
    const step = { x0, y0, x1, y1, done: false };
    steps.push(step);
    const from = leaving.get(`${x0},${y0}`);
    if (from) from.push(step);
    else leaving.set(`${x0},${y0}`, [step]);
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!filled(x, y)) continue;
      if (!filled(x, y - 1)) add(x, y, x + 1, y);
      if (!filled(x + 1, y)) add(x + 1, y, x + 1, y + 1);
      if (!filled(x, y + 1)) add(x + 1, y + 1, x, y + 1);
      if (!filled(x - 1, y)) add(x, y + 1, x, y);
    }
  }
  const next = (step: Step): Step => {
    const options = leaving.get(`${step.x1},${step.y1}`) as Step[];
    if (options.length === 1) return options[0];
    // Two walls leave a corner where two cells touch only diagonally: left stays with the same lobe of the
    // blob, right goes round the empty cell.
    const dx = step.x1 - step.x0;
    const dy = step.y1 - step.y0;
    return options.find((o) => (style === 'lobes' ? dx * (o.y1 - o.y0) - dy * (o.x1 - o.x0) > 0 : dx * (o.y1 - o.y0) - dy * (o.x1 - o.x0) < 0)) as Step;
  };
  const rings: number[][] = [];
  for (const first of steps) {
    if (first.done) continue;
    const ring: number[] = [];
    for (let step = first; !step.done; step = next(step)) {
      step.done = true;
      ring.push(step.x0, step.y0);
    }
    rings.push(ring);
  }
  const outer = rings.filter((ring) => shoelace(ring) > 0);
  if (outer.length !== 1) return null;
  return { outer: outer[0], holes: rings.filter((ring) => ring !== outer[0]), touches: [...leaving.values()].some((from) => from.length > 1) };
}

/** A star-shaped ring round (cx, cy): n vertices at evenly spaced angles, each jittered, at radii between r0 and r1. */
function star(rnd: () => number, n: number, r0: number, r1: number, cx: number, cy: number): number[] {
  const ring: number[] = [];
  for (let k = 0; k < n; k += 1) {
    const angle = ((k + (rnd() - 0.5) * 0.8) * 2 * Math.PI) / n;
    const radius = r0 + rnd() * (r1 - r0);
    ring.push(cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
  }
  return ring;
}

describe('random outlines: every roof returned meets every requirement', () => {
  it('right-angled outlines with courtyards, unit-step walls and corners that touch', () => {
    const failures: string[] = [];
    let made = 0;
    let touching = 0;
    let withCourtyards = 0;
    for (let i = 0; i < 1200; i += 1) {
      const rnd = seeded(1000 + i);
      const large = i % 4 === 3;
      const shape = blob(rnd, large ? 9 : 5, large ? 9 : 5, large ? 0.78 : 0.7, i % 2 === 0 ? 'lobes' : 'rings');
      if (shape === null) continue;
      const angle = i % 3 === 0 ? 0 : rnd() * 6.3;
      const outer = placed(shape.outer, 2.5, angle, 300, -200);
      const holes = shape.holes.map((hole) => placed(hole, 2.5, angle, 300, -200));
      made += 1;
      if (shape.touches) touching += 1;
      if (holes.length > 0) withCourtyards += 1;
      const roof = straightSkeleton(outer, holes);
      if (roof === null) {
        failures.push(`blob ${i}: no roof`);
        continue;
      }
      const wrong = verifyRoof(footprintOf(outer, holes), roof);
      if (wrong.length > 0) failures.push(`blob ${i}: ${wrong[0]}`);
    }
    expect(failures).toEqual([]);
    // The generator must keep producing what this test is for.
    expect(made).toBeGreaterThan(1000);
    expect(touching).toBeGreaterThan(400);
    expect(withCourtyards).toBeGreaterThan(400);
  });

  it('right-angled outlines with every vertex moved a little, so that what met exactly now only nearly meets', () => {
    // Events that were simultaneous come apart by about the size of the move. Most of the moves here are near
    // the tolerance that tells such events apart (about two micrometres at these sizes), where a rebuild that
    // took part of an event for the whole of it used to give no roof for about one outline in a hundred.
    const failures: string[] = [];
    let made = 0;
    for (let i = 0; i < 2400; i += 1) {
      const rnd = seeded(20000 + i);
      const large = i % 3 === 2;
      const shape = blob(rnd, large ? 9 : 5, large ? 9 : 5, large ? 0.8 : 0.72, 'lobes');
      if (shape === null || shape.touches) continue;
      const move = [1e-7, 3e-7, 1e-6, 3e-6, 1e-5, 1e-3][i % 6];
      const angle = i % 2 === 0 ? 0 : rnd() * 6.3;
      const moved = (ring: number[]): number[] => placed(ring.map((v) => 3 * v + (rnd() - 0.5) * 2 * move), 1, angle, 500, -300);
      const outer = moved(shape.outer);
      const holes = shape.holes.map(moved);
      made += 1;
      const roof = straightSkeleton(outer, holes);
      if (roof === null) {
        failures.push(`blob ${i} moved by ${move}: no roof`);
        continue;
      }
      const wrong = verifyRoof(footprintOf(outer, holes), roof);
      if (wrong.length > 0) failures.push(`blob ${i} moved by ${move}: ${wrong[0]}`);
    }
    expect(failures).toEqual([]);
    expect(made).toBeGreaterThan(1000);
  });

  it('walls given as runs of nearly collinear vertices, from exactly straight to 20 cm out of line', () => {
    const failures: string[] = [];
    for (let i = 0; i < 1200; i += 1) {
      const rnd = seeded(5000 + i);
      const w = 5 + rnd() * 60;
      const h = 5 + rnd() * 30;
      const out = [0, 1e-9, 1e-6, 1e-3, 0.004, 0.02, 0.05, 0.2][i % 8];
      const corner = [0, 0, w, 0, w, h, 0, h];
      const ring: number[] = [];
      for (let side = 0; side < 4; side += 1) {
        const ax = corner[2 * side];
        const ay = corner[2 * side + 1];
        const bx = corner[(2 * side + 2) % 8];
        const by = corner[(2 * side + 3) % 8];
        const length = Math.hypot(bx - ax, by - ay);
        const extra = 1 + Math.floor(rnd() * 9);
        ring.push(ax, ay);
        for (let j = 1; j <= extra; j += 1) {
          const along = j / (extra + 1);
          const off = (rnd() - 0.5) * 2 * out;
          ring.push(ax + (bx - ax) * along - ((by - ay) / length) * off, ay + (by - ay) * along + ((bx - ax) / length) * off);
        }
      }
      const outer = placed(ring, 1, rnd() * 6.3, 1000, -500);
      const roof = straightSkeleton(outer);
      if (roof === null) {
        failures.push(`wall ${i}: no roof`);
        continue;
      }
      const wrong = verifyRoof(footprintOf(outer), roof);
      if (wrong.length > 0) failures.push(`wall ${i}: ${wrong[0]}`);
      // Vertices a millimetre or less out of line are cleaned away: only the four walls are left.
      if (out <= 1e-3 && roof.faces.length !== 4) failures.push(`wall ${i}: ${roof.faces.length} faces`);
    }
    expect(failures).toEqual([]);
  });

  it('star-shaped outlines at every angle, with up to four courtyards', () => {
    const failures: string[] = [];
    let roofed = 0;
    const count = 800;
    for (let i = 0; i < count; i += 1) {
      const rnd = seeded(9000 + i);
      const spiky = i % 5 === 4;
      const outer = star(rnd, 8 + Math.floor(rnd() * 30), 20, spiky ? 60 : 30, -40, 25);
      const holes: number[][] = [];
      const courtyards = i % 3 === 0 ? 0 : 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < courtyards; k += 1) {
        const angle = (2 * Math.PI * (k + rnd() * 0.3)) / courtyards;
        const away = courtyards === 1 ? rnd() * 9 : 8 + rnd() * 3;
        const hole = star(rnd, 3 + Math.floor(rnd() * 8), 1.5, 3.2, -40 + away * Math.cos(angle), 25 + away * Math.sin(angle));
        holes.push(k % 2 === 0 ? hole : reversed(hole));
      }
      const roof = straightSkeleton(i % 2 === 0 ? outer : reversed(outer), holes);
      if (roof === null) continue;
      roofed += 1;
      const wrong = verifyRoof(footprintOf(outer, holes), roof);
      if (wrong.length > 0) failures.push(`star ${i}: ${wrong[0]}`);
    }
    expect(failures).toEqual([]);
    expect(roofed).toBeGreaterThanOrEqual(0.99 * count);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Every real footprint
// ---------------------------------------------------------------------------------------------------------

describe('the real Venetian footprints', async () => {
  const { buildings } = await loadDiskLayout();

  it('are there to be roofed', () => {
    expect(buildings.length).toBeGreaterThan(5000);
    expect(buildings.filter((b) => (b.holes?.length ?? 0) > 0).length).toBeGreaterThan(300);
  });

  it('get a roof that meets every requirement, for at least 99.9 % of them and never a wrong one', () => {
    const failures: string[] = [];
    let roofed = 0;
    for (let i = 0; i < buildings.length; i += 1) {
      const b = buildings[i];
      const roof = straightSkeleton(b.poly, b.holes);
      if (roof === null) continue;
      roofed += 1;
      const wrong = verifyRoof(footprintOf(b.poly, b.holes), roof);
      if (wrong.length > 0 && failures.length < 20) failures.push(`building ${i}: ${wrong[0]}`);
    }
    expect(failures).toEqual([]);
    expect(roofed).toBeGreaterThanOrEqual(Math.ceil(0.999 * buildings.length));
  });

  it('get the same bytes when the city is roofed in the opposite order', () => {
    const forward = buildings.map((b) => JSON.stringify(straightSkeleton(b.poly, b.holes)));
    let different = 0;
    for (let i = buildings.length - 1; i >= 0; i -= 1) {
      if (JSON.stringify(straightSkeleton(buildings[i].poly, buildings[i].holes)) !== forward[i]) different += 1;
    }
    expect(different).toBe(0);
  });

  it('are all roofed quickly enough to do while the city loads', () => {
    // The target is 250 ms for the whole city. With a performance core free it measured about 140 ms on the
    // first pass and 80 to 95 ms on later ones; with every core taken by other work, two to three times that.
    // This is not that measurement: the bound is loose because the machine that runs the tests is shared, and
    // it only catches a change that makes the algorithm several times slower.
    let best = Infinity;
    for (let pass = 0; pass < 3; pass += 1) {
      const start = performance.now();
      for (const b of buildings) straightSkeleton(b.poly, b.holes);
      best = Math.min(best, performance.now() - start);
    }
    expect(best).toBeLessThan(1500);
  });
});
