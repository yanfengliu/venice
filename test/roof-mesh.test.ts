// Pitched roofs, checked on every real footprint through the mesher the app uses.
//
// The owner's report was that the city did not look real, and its plainest cause was that almost every roof was a
// flat slab. These tests hold the fix in place as a class: every building whose data says it has a pitched, hipped
// or domed roof gets slopes over its whole footprint, at a pitch coppi are really laid at, and the roof still
// honours the two older roof defects (F21: nothing outside the footprint or over a courtyard; F36: no gap above
// the walls).

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { MeshBuilder, rgb } from '../src/render/builder.ts';
import { buildBuildings } from '../src/render/static/buildings.ts';
import {
  coppiPitch,
  emitPitchedRoof,
  pitchedRoof,
  roofRiseAt,
  roofRiseNear,
  ROOF_MAX_RISE_M,
  ROOF_PITCH_MAX,
  ROOF_PITCH_MIN,
  SHED_BAY_MIN_SPAN_M,
  SHED_BAY_WIDTH_M,
  shedBayRoofs,
  shedBays,
  triangulateFace,
} from '../src/render/static/roofs.ts';
import { pointInFlatRing, ringCentroid, type Vec2 } from '../src/shared/geo.ts';
import type { BuildingData } from '../src/shared/layout.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { loadDiskLayout } from './helpers/layout.ts';
import { asEmitted } from './helpers/emitted.ts';

function ringArea2(ring: readonly number[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) a += ring[j] * ring[i + 1] - ring[i] * ring[j + 1];
  return a;
}

/** Footprint area in square metres: the outer ring less its courtyards. */
function footprintArea(b: BuildingData): number {
  let a = Math.abs(ringArea2(b.poly)) / 2;
  for (const h of b.holes ?? []) a -= Math.abs(ringArea2(h)) / 2;
  return a;
}

/**
 * Counts T-junctions in a triangulated outline: outline vertices lying inside an edge of a triangle rather than
 * at one of its corners. Across such an edge the neighbouring triangles do not share vertices, and once the
 * points are rounded for the GPU the background can show through.
 */
function tJunctions(o: readonly number[], tris: readonly number[]): number {
  let count = 0;
  const n = o.length / 2;
  for (let t = 0; t < tris.length; t += 3) {
    for (let e = 0; e < 3; e += 1) {
      const i = tris[t + e];
      const j = tris[t + ((e + 1) % 3)];
      const dx = o[j * 2] - o[i * 2];
      const dy = o[j * 2 + 1] - o[i * 2 + 1];
      const len2 = dx * dx + dy * dy;
      for (let k = 0; k < n; k += 1) {
        if (k === i || k === j) continue;
        const px = o[k * 2] - o[i * 2];
        const py = o[k * 2 + 1] - o[i * 2 + 1];
        const along = (px * dx + py * dy) / len2;
        if (along <= 1e-9 || along >= 1 - 1e-9) continue;
        if (Math.abs(px * dy - py * dx) / Math.sqrt(len2) < 1e-9) count += 1;
      }
    }
  }
  return count;
}

function inFootprint(b: BuildingData, x: number, y: number): boolean {
  if (!pointInFlatRing(x, y, b.poly)) return false;
  for (const h of b.holes ?? []) if (pointInFlatRing(x, y, h)) return false;
  return true;
}

/** Where the mesher puts a building's eaves: ground level at the footprint's centroid plus the eave height. */
function eaveHeight(b: BuildingData): number {
  const ring: Vec2[] = [];
  for (let i = 0; i < b.poly.length; i += 2) ring.push([b.poly[i], b.poly[i + 1]]);
  const [cx, cy] = ringCentroid(ring);
  return elevationAt(cx, cy) + b.h;
}

interface RoofStats {
  triangles: number;
  /** Plan area under triangles steeper than 1 in 20. */
  slopedArea: number;
  /** Plan area under all triangles. */
  area: number;
  minY: number;
  maxY: number;
  /** Triangles facing down or standing on edge. */
  notUp: number;
  /** Triangles with a centroid or an inset edge midpoint outside the footprint or inside a courtyard. */
  outside: number;
  /** Steepest and shallowest slope among triangles of real size. */
  steepest: number;
  shallowest: number;
  /** Roof vertices as "x,y" -> lowest height seen there. */
  lowestAt: Map<string, number>;
}

/** Measures every triangle of a roof geometry against its own footprint. */
function measureRoof(geometry: THREE.BufferGeometry, b: BuildingData): RoofStats {
  const pos = asEmitted(geometry).getAttribute('position');
  const stats: RoofStats = {
    triangles: pos.count / 3,
    slopedArea: 0,
    area: 0,
    minY: Infinity,
    maxY: -Infinity,
    notUp: 0,
    outside: 0,
    steepest: 0,
    shallowest: Infinity,
    lowestAt: new Map(),
  };
  for (let t = 0; t < pos.count; t += 3) {
    const ax = pos.getX(t);
    const az = pos.getY(t);
    const ay = -pos.getZ(t);
    const bx = pos.getX(t + 1);
    const bz = pos.getY(t + 1);
    const by = -pos.getZ(t + 1);
    const cx = pos.getX(t + 2);
    const cz = pos.getY(t + 2);
    const cy = -pos.getZ(t + 2);
    for (const [x, y, z] of [
      [ax, ay, az],
      [bx, by, bz],
      [cx, cy, cz],
    ]) {
      if (z < stats.minY) stats.minY = z;
      if (z > stats.maxY) stats.maxY = z;
      const key = `${x},${y}`;
      const seen = stats.lowestAt.get(key);
      if (seen === undefined || z < seen) stats.lowestAt.set(key, z);
    }
    // Plan area (counter-clockwise positive) and the plane's gradient
    const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (!(area2 > 0)) {
      stats.notUp += 1;
      continue;
    }
    const gx = ((bz - az) * (cy - ay) - (cz - az) * (by - ay)) / area2;
    const gy = ((cz - az) * (bx - ax) - (bz - az) * (cx - ax)) / area2;
    const slope = Math.hypot(gx, gy);
    stats.area += area2 / 2;
    if (slope > 0.05) stats.slopedArea += area2 / 2;
    // Float32 rounding of a sliver's corners can tilt it; slope is judged on triangles of real size
    if (area2 > 0.5) {
      if (slope > stats.steepest) stats.steepest = slope;
      if (slope < stats.shallowest) stats.shallowest = slope;
    }
    const mx = (ax + bx + cx) / 3;
    const my = (ay + by + cy) / 3;
    const probes = [
      [mx, my],
      [(ax + bx) / 2, (ay + by) / 2],
      [(bx + cx) / 2, (by + cy) / 2],
      [(cx + ax) / 2, (cy + ay) / 2],
    ];
    for (const [px, py] of probes) {
      if (!inFootprint(b, px + (mx - px) * 0.005, py + (my - py) * 0.005)) {
        stats.outside += 1;
        break;
      }
    }
  }
  return stats;
}

describe('pitched roofs on the straight skeleton', async () => {
  const layout = await loadDiskLayout();
  const buildings = layout.buildings;

  it('cuts every slope of every real roof into triangles that tile it and use every corner', () => {
    let faces = 0;
    let unfinished = 0;
    let wrongArea = 0;
    let inverted = 0;
    let junctions = 0;
    const noRoof: number[] = [];
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      const roof = pitchedRoof(b.poly, b.holes, coppiPitch(0.5));
      if (!roof) {
        noRoof.push(bi);
        continue;
      }
      expect(roof.triangles.length).toBe(roof.skeleton.faces.length);
      for (const face of roof.skeleton.faces) {
        faces += 1;
        const o = face.outline;
        const tris: number[] = [];
        // Ear clipping alone must finish: the earcut fallback is there for outlines the data does not have
        if (!triangulateFace(o, tris)) {
          unfinished += 1;
          continue;
        }
        let area2 = 0;
        for (let t = 0; t < tris.length; t += 3) {
          const [i, j, k] = [tris[t], tris[t + 1], tris[t + 2]];
          const turn = (o[j * 2] - o[i * 2]) * (o[k * 2 + 1] - o[i * 2 + 1]) - (o[j * 2 + 1] - o[i * 2 + 1]) * (o[k * 2] - o[i * 2]);
          if (!(turn > 0)) inverted += 1;
          area2 += turn;
        }
        const want = ringArea2(o);
        if (Math.abs(area2 - want) > 1e-7 * Math.max(1, want)) wrongArea += 1;
        if (tris.length !== (o.length / 2 - 2) * 3) wrongArea += 1;
        junctions += tJunctions(o, tris);
      }
    }
    expect(buildings.length).toBeGreaterThan(6000);
    expect(noRoof, 'buildings whose footprint has no skeleton').toEqual([]);
    expect(faces).toBeGreaterThan(50_000);
    expect(unfinished, 'faces ear clipping could not finish').toBe(0);
    expect(inverted, 'triangles turning clockwise').toBe(0);
    expect(wrongArea, 'faces whose triangles do not add up to the face').toBe(0);
    expect(junctions, 'outline corners left inside the edge of a triangle').toBe(0);
  });

  it('refuses an outline it cannot cut, and keeps a corner that lies on a straight run', () => {
    // A square with an extra vertex in the middle of every side: 8 corners, 6 triangles, none stranded
    const square = [0, 0, 5, 0, 10, 0, 10, 5, 10, 10, 5, 10, 0, 10, 0, 5];
    const tris: number[] = [7, 7, 7];
    expect(triangulateFace(square, tris)).toBe(true);
    expect(tris.slice(0, 3)).toEqual([7, 7, 7]);
    expect(tris.length).toBe(3 + 6 * 3);
    expect(tJunctions(square, tris.slice(3))).toBe(0);
    let area2 = 0;
    for (let t = 3; t < tris.length; t += 3) {
      const [i, j, k] = [tris[t], tris[t + 1], tris[t + 2]];
      const turn = (square[j * 2] - square[i * 2]) * (square[k * 2 + 1] - square[i * 2 + 1]) - (square[j * 2 + 1] - square[i * 2 + 1]) * (square[k * 2] - square[i * 2]);
      expect(turn).toBeGreaterThan(0);
      area2 += turn;
    }
    expect(area2).toBeCloseTo(200, 9);
    // A triangle with a vertex in the middle of its base, starting at the apex: cutting the apex off first would
    // leave that vertex inside the cut edge, so the two base corners must go first
    const based = [1, 1, 0, 0, 1, 0, 2, 0];
    const basedTris: number[] = [];
    expect(triangulateFace(based, basedTris)).toBe(true);
    expect(basedTris.length).toBe(2 * 3);
    expect(tJunctions(based, basedTris)).toBe(0);
    expect(tJunctions(based, [3, 0, 1])).toBe(1); // the cut that must not be made
    // An L: the notch corner must not be cut across
    const ell = [0, 0, 10, 0, 10, 4, 4, 4, 4, 10, 0, 10];
    const ellTris: number[] = [];
    expect(triangulateFace(ell, ellTris)).toBe(true);
    expect(ellTris.length).toBe(4 * 3);
    for (let t = 0; t < ellTris.length; t += 3) {
      const mx = (ell[ellTris[t] * 2] + ell[ellTris[t + 1] * 2] + ell[ellTris[t + 2] * 2]) / 3;
      const my = (ell[ellTris[t] * 2 + 1] + ell[ellTris[t + 1] * 2 + 1] + ell[ellTris[t + 2] * 2 + 1]) / 3;
      expect(pointInFlatRing(mx, my, ell)).toBe(true);
    }
    // Wound the wrong way, or with no area, an outline is refused and the output left alone
    const kept = [1, 2, 3];
    expect(triangulateFace([0, 0, 0, 10, 10, 10, 10, 0], kept)).toBe(false);
    expect(triangulateFace([0, 0, 5, 0, 10, 0, 15, 0], kept)).toBe(false);
    expect(triangulateFace([0, 0, 5, 0], kept)).toBe(false);
    expect(kept).toEqual([1, 2, 3]);
  });

  it('lays roofs at the pitch of coppi, lowering it only where the ridge would stand too high', () => {
    let capped = 0;
    let free = 0;
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      const wanted = coppiPitch((bi % 97) / 96);
      expect(wanted).toBeGreaterThanOrEqual(ROOF_PITCH_MIN);
      expect(wanted).toBeLessThanOrEqual(ROOF_PITCH_MAX);
      const roof = pitchedRoof(b.poly, b.holes, wanted)!;
      expect(roof.rise).toBeLessThanOrEqual(ROOF_MAX_RISE_M + 1e-9);
      expect(roof.rise).toBeCloseTo(roof.pitch * roof.skeleton.maxDist, 9);
      if (roof.pitch < wanted) {
        capped += 1;
        expect(roof.rise).toBeCloseTo(ROOF_MAX_RISE_M, 9);
      } else {
        free += 1;
        expect(roof.pitch).toBe(wanted);
      }
    }
    // Most of Venice is narrow enough to take the full pitch; only the deepest blocks are held down
    expect(free).toBeGreaterThan(buildings.length * 0.8);
    expect(capped).toBeGreaterThan(0);
    // A lower ceiling and a lower pitch are honoured too (lead roofs on the landmarks)
    const big = buildings.reduce((a, b) => (footprintArea(b) > footprintArea(a) ? b : a));
    const low = pitchedRoof(big.poly, big.holes, 0.22, 1.6)!;
    expect(low.rise).toBeLessThanOrEqual(1.6 + 1e-9);
    expect(low.pitch).toBeLessThanOrEqual(0.22);
  });

  it('gives every building that should have one a sloped roof, flush on its own walls and nowhere else', () => {
    const shouldSlope = (b: BuildingData): boolean => b.roof === 'pitched' || b.roof === 'hip' || b.roof === 'dome';
    let sloped = 0;
    let required = 0;
    const flatDespiteData: string[] = [];
    const problems: string[] = [];
    const note = (bi: number, what: string): void => {
      if (problems.length < 12) problems.push(`building ${bi} (${buildings[bi].kind}/${buildings[bi].roof}): ${what}`);
    };
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      const world = buildBuildings([b]);
      // Tiled roofs are in the roof mesh and lead-sheet roofs in the dome mesh; upward faces of either are roof
      const stats = measureRoof((world.group.getObjectByName('venice-roofs') as THREE.Mesh).geometry, b);
      const area = footprintArea(b);
      const lead = world.group.getObjectByName('venice-domes') as THREE.Mesh | undefined;
      let leadSloped = 0;
      if (lead && b.landmark) {
        // A landmark's lead roof shares the dome mesh with its domes; count only its planar slopes
        const pos = asEmitted(lead.geometry).getAttribute('position');
        for (let t = 0; t < pos.count; t += 3) {
          const ax = pos.getX(t);
          const ay = -pos.getZ(t);
          const bx = pos.getX(t + 1);
          const by = -pos.getZ(t + 1);
          const cx = pos.getX(t + 2);
          const cy = -pos.getZ(t + 2);
          const lowest = Math.min(pos.getY(t), pos.getY(t + 1), pos.getY(t + 2));
          const highest = Math.max(pos.getY(t), pos.getY(t + 1), pos.getY(t + 2));
          const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
          if (area2 > 0 && highest - lowest < 3 && inFootprint(b, (ax + bx + cx) / 3, (ay + by + cy) / 3)) leadSloped += area2 / 2;
        }
      }
      const isSloped = stats.slopedArea >= area * 0.95 || leadSloped >= area * 0.95;
      if (isSloped) sloped += 1;
      if (shouldSlope(b)) {
        required += 1;
        if (!isSloped) flatDespiteData.push(`${bi}:${b.kind}/${b.roof}${b.landmark ? `/${b.landmark}` : ''}`);
      }
      // What follows is exact for the tiled roof mesh
      if (stats.notUp > 0) note(bi, `${stats.notUp} roof triangles do not face up`);
      if (stats.outside > 0) note(bi, `${stats.outside} roof triangles leave the footprint or cover a courtyard`);
      if (stats.triangles === 0 || leadSloped > 0) continue;
      const eave = Math.fround(eaveHeight(b));
      // Coverage: a sloped roof's plan area is the footprint's, to a part in ten thousand, so nothing is missing or doubled
      if (isSloped && Math.abs(stats.area - area) > Math.max(0.02, area * 1e-4)) {
        note(bi, `roof covers ${stats.area.toFixed(3)} m2 of a ${area.toFixed(3)} m2 footprint`);
      }
      // Landmarks set their own roof heights
      if (b.landmark) continue;
      // F36: the lowest roof edge is the wall top, and the roof touches down at every corner of every wall
      if (stats.minY !== eave) note(bi, `roof starts at ${stats.minY}, walls end at ${eave}`);
      for (const ring of [b.poly, ...(b.holes ?? [])]) {
        for (let k = 0; k < ring.length; k += 2) {
          if (stats.lowestAt.get(`${ring[k]},${ring[k + 1]}`) !== eave) {
            note(bi, `no roof vertex at the wall top of corner (${ring[k]}, ${ring[k + 1]})`);
            break;
          }
        }
      }
      if (!isSloped) {
        if (stats.maxY !== eave) note(bi, 'a flat roof is not level');
        continue;
      }
      // One pitch on every slope, inside the range coppi are laid at unless the rise ceiling lowered it
      if (stats.steepest > ROOF_PITCH_MAX * 1.01) note(bi, `slope ${stats.steepest.toFixed(4)} is steeper than tiles hold`);
      if (stats.steepest - stats.shallowest > 0.012) note(bi, `slopes differ: ${stats.shallowest.toFixed(4)} to ${stats.steepest.toFixed(4)}`);
      const rise = stats.maxY - eave;
      if (rise > ROOF_MAX_RISE_M + 0.01) note(bi, `ridge stands ${rise.toFixed(2)} m above the eave`);
      if (stats.shallowest < ROOF_PITCH_MIN * 0.99 && rise < ROOF_MAX_RISE_M - 0.02) note(bi, `slope ${stats.shallowest.toFixed(4)} is too shallow for no reason`);
    }
    expect(problems).toEqual([]);
    expect(flatDespiteData, 'buildings the data roofs with slopes but the mesher left flat').toEqual([]);
    // The class the owner reported: a city of flat slabs. Nine roofs in ten must slope.
    expect(required).toBeGreaterThan(5500);
    expect(sloped / buildings.length).toBeGreaterThanOrEqual(0.9);
  }, 240_000);

  it('roofs a wide shed in parallel bays that tile it, and leaves every other footprint whole', () => {
    const rect = (w: number, l: number, turn = 0.4, ox = 900, oy = -300): number[] => {
      const c = Math.cos(turn);
      const s = Math.sin(turn);
      return [0, 0, l, 0, l, w, 0, w].map((v, i, all) => (i % 2 === 0 ? ox + v * c - all[i + 1] * s : oy + all[i - 1] * s + v * c));
    };
    const area = (ring: readonly number[]): number => Math.abs(ringArea2(ring)) / 2;
    /** Length of the bay along the long side of the block it was cut from, and across it. */
    const extent = (bay: readonly number[], turn: number): [number, number] => {
      const c = Math.cos(turn);
      const s = Math.sin(turn);
      let a0 = Infinity;
      let a1 = -Infinity;
      let b0 = Infinity;
      let b1 = -Infinity;
      for (let i = 0; i < bay.length; i += 2) {
        const a = bay[i] * c + bay[i + 1] * s;
        const b = bay[i + 1] * c - bay[i] * s;
        a0 = Math.min(a0, a);
        a1 = Math.max(a1, a);
        b0 = Math.min(b0, b);
        b1 = Math.max(b1, b);
      }
      return [a1 - a0, b1 - b0];
    };

    // A row of sheds (the Arsenale's Novissima, 54 m by 188 m): nine bays side by side, each spanning the narrow side
    const row = shedBays(rect(54, 188));
    expect(row?.length).toBe(9);
    for (const bay of row ?? []) {
      const [along, across] = extent(bay, 0.4);
      expect(along).toBeCloseTo(188 / 9, 6);
      expect(across).toBeCloseTo(54, 6);
    }
    // One long hall (the Corderie, 45 m by 378 m): two bays running its whole length
    const hall = shedBays(rect(45, 378));
    expect(hall?.length).toBe(2);
    for (const bay of hall ?? []) {
      const [along, across] = extent(bay, 0.4);
      expect(along).toBeCloseTo(378, 6);
      expect(across).toBeCloseTo(22.5, 6);
    }
    // Narrow enough for one ridge, or not a plain block: left whole
    expect(shedBays(rect(SHED_BAY_MIN_SPAN_M - 1, 150))).toBeNull();
    expect(shedBays([0, 0, 120, 0, 120, 40, 40, 40, 40, 120, 0, 120])).toBeNull();
    expect(shedBays([0, 0, 10, 0])).toBeNull();
    // A block with a slot run into it from one end is cut in four places by a line across the slot: left whole
    expect(shedBays([0, 0, 200, 0, 200, 20, 100, 20, 100, 30, 200, 30, 200, 50, 0, 50])).toBeNull();
    // One bay more or fewer than the even division, when asked
    expect(shedBays(rect(54, 188), 1)?.length).toBe(10);
    expect(shedBays(rect(54, 188), -1)?.length).toBe(8);

    // On the real city: every shed the rule cuts is tiled exactly by its bays, bay by bay roofable, and the
    // roofs the app builds for it stand in rows of ridges rather than one low pyramid
    let cut = 0;
    let bayTotal = 0;
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      if (b.kind !== 'warehouse' || b.roof === 'flat' || (b.holes && b.holes.length > 0)) continue;
      const bays = shedBays(b.poly);
      if (!bays) continue;
      expect(bays.length, `building ${bi}`).toBeGreaterThanOrEqual(2);
      let covered = 0;
      for (const bay of bays) {
        covered += area(bay);
        for (let i = 0; i < bay.length; i += 2) {
          const j = (i + 2) % bay.length;
          const k = (i + 4) % bay.length;
          // The middle of a corner's triangle, where it falls inside the bay, must be inside the footprint too
          const mx = (bay[i] + bay[j] + bay[k]) / 3;
          const my = (bay[i + 1] + bay[j + 1] + bay[k + 1]) / 3;
          if (!pointInFlatRing(mx, my, bay)) continue;
          expect(pointInFlatRing(mx, my, b.poly), `building ${bi}: a bay lies outside the footprint`).toBe(true);
        }
      }
      expect(Math.abs(covered - area(b.poly)), `building ${bi}: bays do not tile the footprint`).toBeLessThan(1e-6 * area(b.poly));
      // The roofs the app lays on it: one per bay, one pitch, each bay narrow enough to reach a ridge at the
      // pitch of tiles, and so standing in rows of ridges rather than as one low pyramid
      const bayRoofs = shedBayRoofs(b.poly, 0.35);
      expect(bayRoofs, `building ${bi}: a wide shed was left without bays`).not.toBeNull();
      if (!bayRoofs) continue;
      cut += 1;
      bayTotal += bayRoofs.length;
      for (const roof of bayRoofs) {
        expect(roof.pitch).toBe(bayRoofs[0].pitch);
        expect(roof.skeleton.maxDist).toBeLessThanOrEqual(SHED_BAY_WIDTH_M * 0.8);
        expect(roof.rise).toBeLessThanOrEqual(ROOF_MAX_RISE_M + 1e-9);
      }
      // In the app: under one ridge a block this wide could only be laid far shallower than tiles are, so
      // slopes at the pitch of tiles are the bays' own
      const world = buildBuildings([b]);
      const stats = measureRoof((world.group.getObjectByName('venice-roofs') as THREE.Mesh).geometry, b);
      expect(stats.shallowest, `building ${bi}: roofed under one ridge`).toBeGreaterThanOrEqual(ROOF_PITCH_MIN * 0.99);
      const eave = Math.fround(eaveHeight(b));
      expect(stats.maxY - eave, `building ${bi}: bays stand ${(stats.maxY - eave).toFixed(2)} m`).toBeGreaterThan(2.4);
      expect(stats.maxY - eave).toBeLessThanOrEqual(ROOF_MAX_RISE_M + 0.01);
    }
    // One building, one pitch: a bay cut short by a slanted end wall could be laid steeper than its full
    // neighbours under a low rise limit, and is held to theirs
    const slanted = shedBayRoofs([0, 0, 100, 0, 88, 50, 0, 50], 0.4, 3);
    expect(slanted?.length).toBe(5);
    const reach = (slanted ?? []).map((r) => r.skeleton.maxDist);
    expect(Math.min(...reach)).toBeLessThan(Math.max(...reach) - 1);
    for (const roof of slanted ?? []) {
      expect(roof.pitch).toBeCloseTo(3 / Math.max(...reach), 12);
      expect(roof.rise).toBeCloseTo(roof.pitch * roof.skeleton.maxDist, 12);
    }
    // The class: the big sheds of the Arsenale, Giudecca and Tronchetto, which were flat slabs
    expect(cut).toBeGreaterThanOrEqual(10);
    expect(bayTotal).toBeGreaterThanOrEqual(36);
    // Sheds and halls are roofed with slopes by the data; only car parks, garages and huts stay flat
    const sheds = buildings.filter((b) => b.kind === 'warehouse' && footprintArea(b) >= 34);
    expect(sheds.length).toBeGreaterThan(150);
    expect(sheds.filter((b) => b.roof === 'flat').length).toBeLessThanOrEqual(4);
  }, 120_000);

  it('answers how high the roof stands at a point, and never underestimates it nearby', () => {
    // A 10 m by 6 m hall: hips run in from the corners at 45 degrees and the ridge joins (3, 3) to (7, 3)
    const hall = pitchedRoof([0, 0, 10, 0, 10, 6, 0, 6], undefined, 0.35)!;
    expect(hall.rise).toBeCloseTo(3 * 0.35, 12);
    expect(roofRiseAt(hall, 5, 3)).toBeCloseTo(3 * 0.35, 9); // on the ridge
    expect(roofRiseAt(hall, 3, 3)).toBeCloseTo(3 * 0.35, 9); // the ridge's end, where three slopes meet
    expect(roofRiseAt(hall, 2, 2)).toBeCloseTo(2 * 0.35, 9); // on a hip
    expect(roofRiseAt(hall, 5, 1)).toBeCloseTo(1 * 0.35, 9);
    expect(roofRiseAt(hall, 9.5, 3)).toBeCloseTo(0.5 * 0.35, 9);
    expect(roofRiseAt(hall, 5, 0)).toBeCloseTo(0, 9); // on a wall
    expect(roofRiseAt(hall, 5, -2)).toBe(0); // outside

    // On real roofs the answer matches the mesh, and the nearby bound holds wherever a chimney, altana or drum may stand
    let seed = 12345;
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    let meshChecks = 0;
    let nearChecks = 0;
    let worstMesh = 0;
    let underestimates = 0;
    for (let bi = 0; bi < buildings.length; bi += 5) {
      const b = buildings[bi];
      const roof = pitchedRoof(b.poly, b.holes, coppiPitch(rand()))!;
      const builder = new MeshBuilder();
      emitPitchedRoof(builder, roof, 0, rgb(0xb86647), 0.14, 0, 0);
      const geometry = builder.build();
      const pos = asEmitted(geometry).getAttribute('position');
      for (let t = 0; t < pos.count; t += 3) {
        const mx = (pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2)) / 3;
        const my = -(pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2)) / 3;
        const mz = (pos.getY(t) + pos.getY(t + 1) + pos.getY(t + 2)) / 3;
        const err = Math.abs(roofRiseAt(roof, mx, my) - mz);
        if (err > worstMesh) worstMesh = err;
        meshChecks += 1;
      }
      geometry.dispose();
      // A disc that fits inside the footprint: the bound at its centre covers every point of it
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let k = 0; k < b.poly.length; k += 2) {
        x0 = Math.min(x0, b.poly[k]);
        x1 = Math.max(x1, b.poly[k]);
        y0 = Math.min(y0, b.poly[k + 1]);
        y1 = Math.max(y1, b.poly[k + 1]);
      }
      for (let tries = 0; tries < 6; tries += 1) {
        const px = x0 + (x1 - x0) * rand();
        const py = y0 + (y1 - y0) * rand();
        if (!inFootprint(b, px, py)) continue;
        // Clearance to the nearest wall is the largest radius a disc here may have
        let clear = Infinity;
        for (const ring of [b.poly, ...(b.holes ?? [])]) {
          for (let k = 0; k < ring.length; k += 2) {
            const j = (k + 2) % ring.length;
            const dx = ring[j] - ring[k];
            const dy = ring[j + 1] - ring[k + 1];
            const l2 = dx * dx + dy * dy;
            const s = l2 > 0 ? Math.max(0, Math.min(1, ((px - ring[k]) * dx + (py - ring[k + 1]) * dy) / l2)) : 0;
            clear = Math.min(clear, Math.hypot(ring[k] + dx * s - px, ring[k + 1] + dy * s - py));
          }
        }
        const radius = clear * 0.98;
        const bound = roofRiseNear(roof, px, py, radius);
        for (let a = 0; a < 12; a += 1) {
          const r = radius * (a % 3 === 0 ? 1 : rand());
          const qx = px + Math.cos((a * Math.PI) / 6) * r;
          const qy = py + Math.sin((a * Math.PI) / 6) * r;
          if (roofRiseAt(roof, qx, qy) > bound + 1e-9) underestimates += 1;
          nearChecks += 1;
        }
      }
    }
    expect(meshChecks).toBeGreaterThan(20_000);
    expect(worstMesh).toBeLessThan(2e-3);

    // The middle of a hip, valley or ridge lies on the line between two slopes. Rounding can leave such a point
    // inside neither slope's outline; the answer must still be the roof's height there, not zero.
    let arcChecks = 0;
    let unclaimed = 0;
    let worstArc = 0;
    for (const b of buildings) {
      const roof = pitchedRoof(b.poly, b.holes, 0.35)!;
      for (const face of roof.skeleton.faces) {
        const o = face.outline;
        const n = o.length / 2;
        for (let i = 2; i < n; i += 1) {
          const j = (i + 1) % n;
          const mx = (o[i * 2] + o[j * 2]) / 2;
          const my = (o[i * 2 + 1] + o[j * 2 + 1]) / 2;
          if (!roof.skeleton.faces.some((g) => pointInFlatRing(mx, my, g.outline))) unclaimed += 1;
          const err = Math.abs(roofRiseAt(roof, mx, my) - ((face.dist[i] + face.dist[j]) / 2) * roof.pitch);
          if (err > worstArc) worstArc = err;
          arcChecks += 1;
        }
      }
    }
    expect(arcChecks).toBeGreaterThan(100_000);
    expect(unclaimed, 'arc midpoints inside neither slope: the case the nearest-slope rule exists for').toBeGreaterThan(0);
    // The skeleton's own distances and the distance measured from an outline agree to its planarity tolerance (1 mm)
    expect(worstArc).toBeLessThan(1e-4);
    expect(nearChecks).toBeGreaterThan(20_000);
    expect(underestimates).toBe(0);
  });
});
