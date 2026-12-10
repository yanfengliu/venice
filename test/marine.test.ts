// Marine traffic, hydrodynamics, moto ondoso wake enforcement, bridge clearance, determinism and 24-hour soak tests.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { project } from '../src/shared/geo.ts';
import { resolvePontoons, vaporettoHullPontoonDistance } from '../src/shared/pontoons.ts';
import { CONFIG } from '../src/sim/config.ts';
import { angleDiff, lerpAngle } from '../src/sim/behaviour/geometry.ts';
import { hullsOverlap } from '../src/sim/marine/marine.ts';
import { specFor, stepHydrodynamics, wakeEnergyFor, wakeIntensityFor } from '../src/sim/marine/physics.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout, repoRoot } from './helpers/layout.ts';

/** Independent decoded-3D-mesh oracle for vaporetto-to-pontoon boarding gap (Round 11):
 *  decodes public/models/venice-vaporetto.bin directly without calling production vaporettoHullPontoonDistance! */
function loadVaporettoMeshFootprint(): readonly [number, number][] {
  const modelsDir = join(repoRoot, 'public', 'models');
  const idx = JSON.parse(readFileSync(join(modelsDir, 'index.json'), 'utf8')) as {
    models: { id: string; file: string; vertices: number; box: [number, number, number, number, number, number] }[];
  };
  const info = idx.models.find((m) => m.id === 'venice-vaporetto')!;
  const raw = readFileSync(join(modelsDir, info.file));
  const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const q = new Int16Array(buf, 0, info.vertices * 3);
  const pts: [number, number][] = [];
  for (let i = 0; i < info.vertices; i += 1) {
    const mx = info.box[0] + ((q[i * 3] + 32768) / 65535) * info.box[3];
    const mz = info.box[2] + ((q[i * 3 + 2] + 32768) / 65535) * info.box[5];
    pts.push([mx, mz]);
  }
  // 2D Andrew monotone chain convex hull of all decoded 3D mesh vertices
  pts.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function pointToSegDist2D(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function pointInConvexCCW(px: number, py: number, poly: readonly [number, number][]): boolean {
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    if ((b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]) < -1e-9) return false;
  }
  return true;
}

function segsIntersect2D(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const cr = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) =>
    (x2 - x1) * (y3 - y1) - (y2 - y1) * (x3 - x1);
  const d1 = cr(ax, ay, bx, by, cx, cy);
  const d2 = cr(ax, ay, bx, by, dx, dy);
  const d3 = cr(cx, cy, dx, dy, ax, ay);
  const d4 = cr(cx, cy, dx, dy, bx, by);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Exact symmetric 2D Euclidean distance between the decoded 3D vaporetto convex hull and an oriented pontoon box. */
function decodedMeshPontoonDistance(
  hullPts: readonly [number, number][],
  vx: number,
  vy: number,
  vh: number,
  px: number,
  py: number,
  ph: number,
  pLen: number,
  pWid: number,
): number {
  const cV = Math.cos(vh);
  const sV = Math.sin(vh);
  const cP = Math.cos(ph);
  const sP = Math.sin(ph);
  const hL = pLen * 0.5;
  const hW = pWid * 0.5;
  const worldHull: [number, number][] = hullPts.map(([mx, mz]) => [vx + mz * cV - mx * sV, vy + mz * sV + mx * cV]);
  const pontoonRect: [number, number][] = [
    [px - cP * hL + sP * hW, py - sP * hL - cP * hW],
    [px + cP * hL + sP * hW, py + sP * hL - cP * hW],
    [px + cP * hL - sP * hW, py + sP * hL + cP * hW],
    [px - cP * hL - sP * hW, py - sP * hL + cP * hW],
  ];
  // Ensure CCW winding on worldHull (world transform preserves orientation, guard just in case)
  let area2 = 0;
  for (let i = 0; i < worldHull.length; i += 1) {
    const a = worldHull[i];
    const b = worldHull[(i + 1) % worldHull.length];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  if (area2 < 0) worldHull.reverse();
  for (const p of worldHull) if (pointInConvexCCW(p[0], p[1], pontoonRect)) return 0;
  for (const p of pontoonRect) if (pointInConvexCCW(p[0], p[1], worldHull)) return 0;
  for (let i = 0; i < worldHull.length; i += 1) {
    const a = worldHull[i];
    const b = worldHull[(i + 1) % worldHull.length];
    for (let j = 0; j < 4; j += 1) {
      const c = pontoonRect[j];
      const d = pontoonRect[(j + 1) % 4];
      if (segsIntersect2D(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) return 0;
    }
  }
  let best = Infinity;
  for (const [wx, wy] of worldHull) {
    const dx = wx - px;
    const dy = wy - py;
    const u = dx * cP + dy * sP;
    const w = -dx * sP + dy * cP;
    const d = Math.hypot(Math.max(0, Math.abs(u) - hL), Math.max(0, Math.abs(w) - hW));
    if (d < best) best = d;
  }
  for (const [cx, cy] of pontoonRect) {
    for (let i = 0; i < worldHull.length; i += 1) {
      const a = worldHull[i];
      const b = worldHull[(i + 1) % worldHull.length];
      const d = pointToSegDist2D(cx, cy, a[0], a[1], b[0], b[1]);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Count 60 Hz renderer-interpolated sub-tick vessel hull overlaps across moving/rotating pairs (R20/R21). */
function countSubTickHullOverlaps(
  vessels: readonly { id: number; kind: Parameters<typeof specFor>[0]; x: number; y: number; heading: number }[],
  prevPose: Map<number, { x: number; y: number; h: number }>,
  full60Hz: boolean,
): number {
  let overlaps = 0;
  for (let i = 0; i < vessels.length; i += 1) {
    const a = vessels[i];
    const pa = prevPose.get(a.id)!;
    const aMove = Math.hypot(a.x - pa.x, a.y - pa.y);
    const aDh = angleDiff(a.heading, pa.h);
    const aActive = aMove >= 0.05 || Math.abs(aDh) >= 0.02;
    const aInterp = aMove <= 18;
    const sa = specFor(a.kind);
    for (let j = i + 1; j < vessels.length; j += 1) {
      const b = vessels[j];
      if (Math.abs(a.x - b.x) > 36 || Math.abs(a.y - b.y) > 36) continue;
      const pb = prevPose.get(b.id)!;
      const bMove = Math.hypot(b.x - pb.x, b.y - pb.y);
      const bDh = angleDiff(b.heading, pb.h);
      if (!aActive && bMove < 0.05 && Math.abs(bDh) < 0.02) continue;
      const bInterp = bMove <= 18;
      const sb = specFor(b.kind);
      const nSub = full60Hz || Math.abs(aDh) > 0.35 || Math.abs(bDh) > 0.35 ? 60 : 8;
      for (let sub = 1; sub < nSub; sub += 1) {
        const f = sub / nSub;
        const ax = aInterp ? pa.x + (a.x - pa.x) * f : a.x;
        const ay = aInterp ? pa.y + (a.y - pa.y) * f : a.y;
        const ah = aInterp ? lerpAngle(pa.h, a.heading, f) : a.heading;
        const bx = bInterp ? pb.x + (b.x - pb.x) * f : b.x;
        const by = bInterp ? pb.y + (b.y - pb.y) * f : b.y;
        const bh = bInterp ? lerpAngle(pb.h, b.heading, f) : b.heading;
        if (hullsOverlap(ax, ay, ah, sa.lengthM, sa.beamM, bx, by, bh, sb.lengthM, sb.beamM, 0)) {
          overlaps += 1;
          break;
        }
      }
    }
  }
  return overlaps;
}

interface BlockedLaunchState {
  streak: number;
  prevDwell: number;
  prevStops: number;
  prevNodeId: number;
}

/** Update docked legal-launch blocked duration tracker; catches BOTH route-retaining FIFO launch waits (`route.length > 0 && dwell <= 0`)
 *  AND route-clearing retry-backoff loops (e.g. pre-fix Veritas 2 #76 331 s denial loop where dwell jumps from <=1 up to 3..5 s with zero progress, R21/R22). */
function trackDockedBlockedLaunch(
  v: {
    id: number;
    kind: string;
    state: string;
    nodeId: number;
    route: readonly unknown[];
    dwellRemainingS: number;
    berthSlotId: number;
    stopsCompleted: number;
    idleGlideTarget: unknown;
    scheduledLegPending?: boolean;
  },
  tracker: Map<number, BlockedLaunchState>,
): number {
  if (v.state !== 'docked') {
    tracker.delete(v.id);
    return 0;
  }
  const prev = tracker.get(v.id);
  const active = prev?.streak ?? 0;
  const readyWithRoute = v.route.length > 0 && v.dwellRemainingS <= 0;
  const retryBackoffReset =
    prev !== undefined &&
    prev.prevNodeId === v.nodeId &&
    prev.prevDwell <= 1 &&
    v.dwellRemainingS > prev.prevDwell &&
    v.dwellRemainingS <= 5 &&
    v.stopsCompleted === prev.prevStops;
  const continuingBackoff =
    active > 0 && v.dwellRemainingS <= 5 && !(v.kind === 'gondola' && v.berthSlotId === -1 && v.route.length === 0);
  const next = readyWithRoute || retryBackoffReset || continuingBackoff ? active + 1 : 0;
  tracker.set(v.id, {
    streak: next,
    prevDwell: v.dwellRemainingS,
    prevStops: v.stopsCompleted,
    prevNodeId: v.nodeId,
  });
  return next;
}

describe('Venice marine traffic and hydrodynamics', async () => {
  const layout = await loadDiskLayout();
  const vaporettoMeshHull = loadVaporettoMeshFootprint();

  it('runs a full 24-hour marine day with zero OBB collisions, bounded waits, zero wait-pocket teleports, legal berths and >=95% ACTV completion (F1-F4, F37)', () => {
    const pontoons = resolvePontoons(layout.canals, layout.land, layout.buildings);
    const pontoonByNode = new Map(pontoons.map((pt) => [pt.canalNode, pt]));
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    const prevX = sim.marine.vessels.map((v) => v.x);
    const prevY = sim.marine.vessels.map((v) => v.y);
    const prevState = sim.marine.vessels.map((v) => v.state);
    let maxAnyStepExcess = 0;
    let maxSpeedMismatch = 0;
    let stationaryNonZeroSpeed = 0;
    let midGlideBoardings = 0;
    let offshoreBoardings = 0;
    let zeroSpdMoves = 0;
    let dryDocked = 0;
    let maxPierDist = 0;
    // All 81 spawned vessels must start in verified open-water, bridge-clear, pontoon-clear single-row berth slots
    // with at least one navigable exit edge at normal tide (F0 — eliminates permanently trapped Bacino slots!)
    expect(sim.marine.vessels.length).toBe(81);
    expect(sim.marine.vessels.filter((v) => v.berthSlotId === -1).length).toBe(0);
    // Round 9/10 Finding 1: EVERY ACTV pier berth slot sits directly beside its rendered floating pontoon
    // measured on the ACTUAL tapered 3D vaporetto hull (<= 8.35 m, strictly < 8.50 m)!
    const allSlots = (sim.marine as unknown as { allBerthSlots: { nodeId: number; role: string; x: number; y: number; heading: number; len: number; beam: number }[] }).allBerthSlots;
    for (const pier of layout.canals.piers) {
      const pt = pontoonByNode.get(pier.canalNode)!;
      const pSlots = allSlots.filter((sl) => sl.nodeId === pier.canalNode && sl.role === 'pier');
      expect(pSlots.length, `pier ${pier.id} has pontoon-side berths`).toBeGreaterThanOrEqual(1);
      for (const sl of pSlots) {
        const hullGap = vaporettoHullPontoonDistance(sl.x, sl.y, sl.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
        expect(hullGap, `pier ${pier.id} slot tapered hull gap`).toBeLessThanOrEqual(8.35);
      }
    }
    // Round 9 Finding 3: Stazio Bacino Orseolo sits inside its real OSM basin behind Piazza San Marco (NOT by Rialto!),
    // and its 3 gondolas spawn inside Bacino Orseolo and sail > 150 m out through Rio Orseolo/Fuseri/San Luca!
    const bacinoStazio = layout.canals.stazi.find((st) => st.id === 'stazio-bacino-orseolo')!;
    const [bx0, by0] = project(45.43426, 12.33689);
    expect(Math.hypot(bacinoStazio.x - bx0, bacinoStazio.y - by0), 'Bacino Orseolo stazio inside real OSM basin').toBeLessThan(35);
    const bacinoGondolas = sim.marine.vessels.filter((v) => v.kind === 'gondola' && v.homeId === 'stazio-bacino-orseolo');
    expect(bacinoGondolas.length).toBeGreaterThanOrEqual(3);
    const bacinoSpawnPos = bacinoGondolas.map((g) => ({ id: g.id, x: g.x, y: g.y, maxD: 0 }));
    for (const g of bacinoGondolas) {
      expect(Math.hypot(g.x - bx0, g.y - by0), `${g.callsign} spawned in Bacino Orseolo`).toBeLessThan(48);
    }
    for (const v of sim.marine.vessels) {
      const sp = specFor(v.kind);
      const inc = layout.canals.edges.filter((e) => e.a === v.nodeId || e.b === v.nodeId);
      expect(inc.some((e) => e.clearance - 0.35 >= sp.airDraftM + 0.25), `${v.callsign} trapped at node ${v.nodeId}`).toBe(true);
    }
    let bacinoTrackedRides = 0;
    let totalCargoLoads = 0;
    let overflowCargoLoads = 0;
    let totalCargoDeliveries = 0;
    let offshoreCargoDeliveries = 0;
    let vaporettoDockCallbacks = 0;
    let decodedOffshoreBoardings = 0;
    const mInternals = sim.marine as unknown as {
      berthSlotById: Map<number, { id: number; nodeId: number; role: string; x: number; y: number }>;
      cb: {
        onGondolaDropoff?: (v: { homeId: string }, pid: number, nid: number, fare: number, completed: boolean) => void;
        onCargoLoaded?: (v: { x: number; y: number; berthSlotId: number; idleGlideTarget: unknown }, originWharfId: string, orders: unknown) => void;
        onCargoDelivered?: (v: { x: number; y: number; berthSlotId: number; idleGlideTarget: unknown }, destWharfId: string, manifest: unknown) => void;
        onVaporettoDock?: (v: { x: number; y: number; heading: number }, pierId: string) => void;
      };
    };
    const mCb = mInternals.cb;
    const origGondolaDrop = mCb.onGondolaDropoff;
    mCb.onGondolaDropoff = (v, pid, nid, fare, completed) => {
      if (v.homeId === 'stazio-bacino-orseolo' && completed) bacinoTrackedRides += 1;
      origGondolaDrop?.(v, pid, nid, fare, completed);
    };
    const origCargoLoad = mCb.onCargoLoaded;
    mCb.onCargoLoaded = (v, originWharfId, orders) => {
      totalCargoLoads += 1;
      const origin = layout.canals.wharves.find((w) => w.id === originWharfId);
      const sl = v.berthSlotId !== -1 ? mInternals.berthSlotById.get(v.berthSlotId) : undefined;
      if (
        !origin ||
        !sl ||
        sl.role !== 'wharf' ||
        sl.nodeId !== origin.canalNode ||
        v.idleGlideTarget !== null ||
        Math.hypot(v.x - sl.x, v.y - sl.y) > 6.0
      ) {
        overflowCargoLoads += 1;
      }
      origCargoLoad?.(v, originWharfId, orders);
    };
    const origCargoDeliv = mCb.onCargoDelivered;
    mCb.onCargoDelivered = (v, destWharfId, manifest) => {
      totalCargoDeliveries += 1;
      const dest = layout.canals.wharves.find((w) => w.id === destWharfId);
      const sl = v.berthSlotId !== -1 ? mInternals.berthSlotById.get(v.berthSlotId) : undefined;
      if (
        !dest ||
        !sl ||
        sl.role !== 'wharf' ||
        sl.nodeId !== dest.canalNode ||
        v.idleGlideTarget !== null ||
        Math.hypot(v.x - sl.x, v.y - sl.y) > 6.0
      ) {
        offshoreCargoDeliveries += 1;
      }
      origCargoDeliv?.(v, destWharfId, manifest);
    };
    const pontoonByPierId = new Map(pontoons.map((pt) => [pt.pierId, pt]));
    const origVapDock = mCb.onVaporettoDock;
    mCb.onVaporettoDock = (v, pierId) => {
      vaporettoDockCallbacks += 1;
      const pt = pontoonByPierId.get(pierId);
      if (pt && decodedMeshPontoonDistance(vaporettoMeshHull, v.x, v.y, v.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM) > 8.5) {
        decodedOffshoreBoardings += 1;
      }
      origVapDock?.(v, pierId);
    };
    const vById = new Map(sim.marine.vessels.map((v) => [v.id, v]));
    const people = sim.people.people;
    const wasWaitingIds = new Set<number>();
    const prevPose7 = new Map<number, { x: number; y: number; h: number }>();
    const blockedLaunch7 = new Map<number, BlockedLaunchState>();
    let subTickHullOverlaps7 = 0;
    let inTransitClearanceViolations7 = 0;
    let maxBlockedLaunchS7 = 0;
    for (let s = 0; s < 24 * 3600; s += 1) {
      wasWaitingIds.clear();
      for (let pi = 0; pi < people.length; pi += 1) {
        if (people[pi].state === 'waiting-vaporetto') wasWaitingIds.add(people[pi].id);
      }
      prevPose7.clear();
      for (const v of sim.marine.vessels) prevPose7.set(v.id, { x: v.x, y: v.y, h: v.heading });
      sim.step();
      const lvl7 = sim.tide.lagoonLevelM;
      subTickHullOverlaps7 += countSubTickHullOverlaps(sim.marine.vessels, prevPose7, s < 300);
      for (let pi = 0; pi < people.length; pi += 1) {
        if (wasWaitingIds.has(people[pi].id) && people[pi].state === 'riding-vaporetto') {
          const boat = vById.get(people[pi].ridingVesselId ?? -1);
          if (boat) {
            if (boat.idleGlideTarget !== null) midGlideBoardings += 1;
            const pt = pontoonByNode.get(boat.nodeId);
            if (pt) {
              const gap = vaporettoHullPontoonDistance(boat.x, boat.y, boat.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
              if (gap > 8.5) offshoreBoardings += 1;
            }
          }
        }
      }
      if (s % 15 === 0) {
        for (const bg of bacinoSpawnPos) {
          const v = vById.get(bg.id)!;
          const d = Math.hypot(v.x - bg.x, v.y - bg.y);
          if (d > bg.maxD) bg.maxD = d;
        }
      }
      for (let i = 0; i < sim.marine.vessels.length; i += 1) {
        const v = sim.marine.vessels[i];
        const spec = specFor(v.kind);
        if (v.state === 'underway' && v.routeIndex < v.route.length) {
          const ed = v.route[v.routeIndex].edge;
          if (ed.clearance < 50 && ed.clearance - lvl7 < spec.airDraftM + 0.15 - 1e-6) {
            inTransitClearanceViolations7 += 1;
          }
        }
        const bl7 = trackDockedBlockedLaunch(v, blockedLaunch7);
        if (bl7 > maxBlockedLaunchS7) maxBlockedLaunchS7 = bl7;
        const d = Math.hypot(v.x - prevX[i], v.y - prevY[i]);
        // F37/F31: EVERY tick of EVERY vessel obeys strict <= maxSpeedMs (zero 5 mm slop!) and exact groundSpeedMs === d / dt!
        const cap = spec.maxSpeedMs + 1e-6;
        if (d > cap && d - cap > maxAnyStepExcess) maxAnyStepExcess = d - cap;
        const speedErr = Math.abs(v.groundSpeedMs - d);
        if (speedErr > maxSpeedMismatch) maxSpeedMismatch = speedErr;
        if (d === 0 && v.groundSpeedMs > 1e-6) stationaryNonZeroSpeed += 1;
        if (d > 0.1 && v.groundSpeedMs <= 0) zeroSpdMoves += 1;
        if (s % 240 === 0 && (v.state === 'docked' || v.state === 'idle')) {
          if (!sim.marine.isHullInOpenWater(v.x, v.y, v.heading, spec.lengthM, spec.beamM, 0.05)) dryDocked += 1;
          if (v.kind === 'vaporetto' && v.state === 'docked' && v.idleGlideTarget === null) {
            const pt = pontoonByNode.get(v.nodeId);
            if (pt) {
              const pd = vaporettoHullPontoonDistance(v.x, v.y, v.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
              if (pd > maxPierDist) maxPierDist = pd;
            }
          }
        }
        prevX[i] = v.x;
        prevY[i] = v.y;
        prevState[i] = v.state;
      }
    }

    expect(maxAnyStepExcess).toBe(0);
    expect(maxSpeedMismatch).toBeLessThan(1e-6);
    expect(stationaryNonZeroSpeed).toBe(0);
    expect(midGlideBoardings).toBe(0);
    expect(offshoreBoardings).toBe(0);
    expect(decodedOffshoreBoardings, 'independent decoded 3D vaporetto mesh boarding gap <= 8.5 m').toBe(0);
    expect(totalCargoLoads, 'real freight loading transfers observed').toBeGreaterThanOrEqual(80);
    expect(overflowCargoLoads, 'zero freight transfers from overflow slips or mid-glide (Round 11)').toBe(0);
    const vapStopsSum = sim.marine.vessels.filter((v) => v.kind === 'vaporetto').reduce((s, v) => s + v.stopsCompleted, 0);
    expect(vapStopsSum, 'Inspector stopsCompleted equals actual completed vaporetto dock callbacks (Round 11)').toBe(vaporettoDockCallbacks);
    expect(zeroSpdMoves).toBe(0);
    expect(dryDocked).toBe(0);
    expect(maxPierDist).toBeLessThanOrEqual(8.5);
    for (const bg of bacinoSpawnPos) {
      expect(bg.maxD, `Bacino Orseolo gondola ${bg.id} sailed out of basin`).toBeGreaterThan(150);
    }
    expect(bacinoTrackedRides, 'Bacino Orseolo serves tracked passenger rides').toBeGreaterThanOrEqual(1);
    expect(sim.marine.totalCollisions).toBe(0);
    expect(subTickHullOverlaps7, 'seed 7 zero 60 Hz sub-tick interpolated vessel hull overlaps (R20/R21)').toBe(0);
    expect(inTransitClearanceViolations7, 'seed 7 in-transit every-tick bridge clearance >= 150 mm (R20/R21)').toBe(0);
    expect(maxBlockedLaunchS7, 'seed 7 max docked legal-launch blocked seconds < 180 s (R20/R21)').toBeLessThan(180);
    expect(sim.marine.maxWaitSeconds).toBeLessThan(180);
    expect(sim.marine.maxYieldSeconds).toBeLessThan(180);
    expect(sim.marine.maxStallSeconds).toBeLessThan(180);
    expect(sim.marine.berthCapacityViolations).toBe(0);
    expect(sim.marine.unberthedCargoLoads).toBe(0);
    expect(totalCargoDeliveries, 'seed 7 physical destination cargo deliveries').toBeGreaterThanOrEqual(80);
    expect(offshoreCargoDeliveries, 'seed 7 zero offshore destination deliveries').toBe(0);
    expect(sim.marine.unberthedCargoUnloads, 'seed 7 zero unberthed destination unloads').toBe(0);
    expect(sim.marine.closedEdgeViolations).toBe(0);
    expect(sim.marine.clearanceViolations).toBe(0);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThanOrEqual(800);
    expect(sim.marine.actvScheduleCompletionRate()).toBeGreaterThanOrEqual(0.95);
    for (const line of ['1', '2', '4.1', '4.2'] as const) {
      expect(sim.marine.actvScheduleCompletionRate(line)).toBeGreaterThanOrEqual(0.95);
      // Every ACTV line must still be serving actively in the final hour (04:00..05:00 = 14400..18000 s, F4/F31)
      const lastSec = sim.marine.lastActvCallSecByLine.get(line) ?? -1;
      expect(lastSec, `ACTV line ${line} active near end of 24h day`).toBeGreaterThanOrEqual(14_400);
      expect(lastSec, `ACTV line ${line} active near end of 24h day`).toBeLessThanOrEqual(18_000);
    }
    expect(sim.marine.totalCargoCratesDelivered).toBeGreaterThanOrEqual(250);
    expect(sim.marine.totalWasteBinsHauled).toBeGreaterThanOrEqual(40);
    expect(sim.marine.totalWakeEnergy).toBeGreaterThan(100);
  });

  it('detects true 2D SAT oriented-hull overlaps across arbitrary crossing angles (F1)', () => {
    // Two vaporetti crossing perpendicularly at the exact same point must overlap
    expect(hullsOverlap(0, 0, 0, 22, 4.4, 0, 0, Math.PI / 2, 22, 4.4, 0)).toBe(true);
    // Side-by-side in opposite starboard lanes separated by 10 m clear beam (4.4/2 + 4.4/2 = 4.4 m < 10 m) must NOT overlap
    expect(hullsOverlap(0, 0, 0, 22, 4.4, 0, 10, Math.PI, 22, 4.4, 0)).toBe(false);
    // Bow-to-side crossing collision 6 m away on a 22 m hull must overlap
    expect(hullsOverlap(0, 0, 0, 22, 4.4, 6, 0, Math.PI / 2, 13.5, 3.4, 0)).toBe(true);
  });

  it('visits the first scheduled ACTV stop without skipping and respects single-berth limits under reduced service (F3, F4)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600 });
    const l1First = sim.marine.vessels.find((v) => v.callsign === 'ACTV 1-01')!;
    expect(l1First.stopIds[l1First.stopCursor]).toBe('piazzale-roma');
    // Step just until ACTV 1-01 launches onto its very first scheduled leg: target MUST be ferrovia (index 1), never skipped to riva-di-biasio!
    let firstTarget: string | null = null;
    for (let s = 0; s < 120; s += 1) {
      sim.step();
      if (l1First.state === 'underway') {
        firstTarget = l1First.stopIds[l1First.stopCursor];
        break;
      }
    }
    expect(firstTarget).toBe('ferrovia');

    // Switch to reduced service (longer layovers) and verify berth capacity is never exceeded even at 1-berth stops
    sim.setHeadwayMode('reduced');
    sim.run(2 * 3600);
    expect(sim.marine.berthCapacityViolations).toBe(0);
    expect(sim.marine.unberthedCargoLoads).toBe(0);
    expect(sim.marine.unberthedCargoUnloads).toBe(0);
    expect(sim.marine.totalCollisions).toBe(0);
  });

  it('penalizes blocked ACTV launches honestly in schedule completion and wait counters (F4 negative control)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600 });
    const l41 = sim.marine.vessels.filter((v) => v.kind === 'vaporetto' && v.line === '4.1');
    expect(l41.length).toBeGreaterThan(0);
    // Pin idle blocking hulls right on top of Line 4.1's departure lane entries so Line 4.1 cannot launch
    const origCheck = (sim.marine as unknown as { findLaneEntryBlocker: (v: unknown, de: unknown) => number }).findLaneEntryBlocker.bind(sim.marine);
    (sim.marine as unknown as { findLaneEntryBlocker: (v: { line?: string }, de: unknown) => number }).findLaneEntryBlocker = (v, de) =>
      v.line === '4.1' ? 9999 : origCheck(v, de);
    sim.run(1800);
    // Blocked launches MUST remain in the denominator (0% completion, NEVER 100%!) and increment maxWaitSeconds
    expect(sim.marine.actvScheduledByLine.get('4.1') ?? 0).toBeGreaterThan(0);
    expect(sim.marine.actvCompletedByLine.get('4.1') ?? 0).toBe(0);
    expect(sim.marine.actvScheduleCompletionRate('4.1')).toBeLessThan(0.1);
    expect(sim.marine.maxWaitSeconds).toBeGreaterThan(600);

    // F4 (mid-day outage): running 6h normally then blocking Line 4.1 for 6h MUST drop completion well below 95%!
    const outage = new Sim(layout, { seed: 7, startTime: 5 * 3600 });
    outage.run(6 * 3600);
    const origClear = (outage.marine as unknown as { isLaneEntryClear: (v: unknown, de: unknown) => boolean }).isLaneEntryClear.bind(outage.marine);
    (outage.marine as unknown as { isLaneEntryClear: (v: { line?: string }, de: unknown) => boolean }).isLaneEntryClear = (v, de) =>
      v.line === '4.1' ? false : origClear(v, de);
    outage.run(6 * 3600);
    expect(outage.marine.actvScheduleCompletionRate('4.1')).toBeLessThan(0.7);
  });

  it('finishes current edge smoothly when a water-taxi booking is canceled mid-edge so redispatch never jumps (F34)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 10 * 3600 });
    const orig = layout.canals.piers.find((p) => p.id === 'riva-di-biasio')!;
    const dest = layout.canals.piers.find((p) => p.id === 'rialto')!;
    const taxi = sim.marine.requestTrackedWaterTaxi(999_001, orig.canalNode, dest.canalNode, 65, sim.tide.lagoonLevelM);
    expect(taxi).not.toBeNull();
    // Advance until taxi is genuinely underway mid-edge (> 15 m along its current edge)
    for (let s = 0; s < 180; s += 1) {
      sim.step();
      if (taxi!.state === 'underway' && taxi!.edgeProgressM > 15 && taxi!.taxiPhase === 'to-pickup') break;
    }
    expect(taxi!.state).toBe('underway');
    expect(taxi!.edgeProgressM).toBeGreaterThan(15);

    // Cancel booking mid-edge: taxi MUST finish current edge cleanly without teleporting!
    let prevX = taxi!.x;
    let prevY = taxi!.y;
    let maxStepJump = 0;
    sim.marine.cancelTaxiBooking(taxi!, 999_001);
    for (let s = 0; s < 180 && taxi!.state !== 'idle'; s += 1) {
      sim.step();
      const d = Math.hypot(taxi!.x - prevX, taxi!.y - prevY);
      if (d > maxStepJump) maxStepJump = d;
      prevX = taxi!.x;
      prevY = taxi!.y;
    }
    expect(taxi!.state).toBe('idle');
    // Redispatch from its actual settled node: must not jump 27 m back to the previous edge's origin!
    const beforeRedispX = taxi!.x;
    const beforeRedispY = taxi!.y;
    const dispatched = sim.marine.requestTrackedWaterTaxi(999_002, dest.canalNode, orig.canalNode, 65, sim.tide.lagoonLevelM);
    expect(dispatched).not.toBeNull();
    if (dispatched!.id === taxi!.id) {
      // F34: Redispatching a settled taxi produces 0.00 m instantaneous jump without advancing time, then glides smoothly!
      expect(Math.hypot(taxi!.x - beforeRedispX, taxi!.y - beforeRedispY)).toBeLessThan(0.01);
      const cn = layout.canals.nodes[taxi!.nodeId];
      expect(Math.hypot(beforeRedispX - cn.x, beforeRedispY - cn.y)).toBeLessThan(35);
    }
    expect(maxStepJump).toBeLessThan(CONFIG.marine.classes.waterTaxi.maxSpeedMs * 3.5);
  });

  it('calibrates wave heave and roll response strongly by vessel displacement mass (F25)', () => {
    const edge = layout.canals.edges.find((e) => e.kind === 'giudecca')!;
    let maxGondolaHeave = 0;
    let maxVaporettoHeave = 0;
    let maxGondolaRoll = 0;
    let maxVaporettoRoll = 0;
    for (let t = 0; t < 40; t += 0.2) {
      const g = stepHydrodynamics({
        kind: 'gondola',
        waterSpeedMs: 1.2,
        targetSpeedMs: 1.2,
        headingRad: 0,
        currentVec: [0, 0],
        edge,
        waveHeightM: 0.45,
        timeS: t,
        vesselId: 1,
        dt: 0.2,
      });
      const v = stepHydrodynamics({
        kind: 'vaporetto',
        waterSpeedMs: 2.0,
        targetSpeedMs: 2.0,
        headingRad: 0,
        currentVec: [0, 0],
        edge,
        waveHeightM: 0.45,
        timeS: t,
        vesselId: 1,
        dt: 0.2,
      });
      maxGondolaHeave = Math.max(maxGondolaHeave, Math.abs(g.heaveM));
      maxVaporettoHeave = Math.max(maxVaporettoHeave, Math.abs(v.heaveM));
      maxGondolaRoll = Math.max(maxGondolaRoll, Math.abs(g.rollRad));
      maxVaporettoRoll = Math.max(maxVaporettoRoll, Math.abs(v.rollRad));
    }
    expect(maxGondolaHeave).toBeGreaterThan(maxVaporettoHeave * 2.5);
    expect(maxGondolaRoll).toBeGreaterThan(maxVaporettoRoll * 2.5);
  });

  it('reduces wake energy and speed violations under strict Polizia Locale anti-wake enforcement', () => {
    const standard = new Sim(layout, { seed: 11, startTime: 9 * 3600 });
    const strict = new Sim(layout, { seed: 11, startTime: 9 * 3600 });
    strict.setSpeedEnforcement('strict');
    standard.run(3 * 3600);
    strict.run(3 * 3600);

    expect(strict.marine.totalSpeedViolations).toBeLessThanOrEqual(standard.marine.totalSpeedViolations);
    expect(strict.marine.totalWakeEnergy).toBeLessThan(standard.marine.totalWakeEnergy);
  });

  it('dynamically blocks over-height craft under low bridges and keeps 100% of berthed hulls in open water during extreme Acqua Alta (F0, F2)', () => {
    for (const seed of [13, 7]) {
      const sim = new Sim(layout, { seed, startTime: 8 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
      let dryBerthPoses = 0;
      let bridgeBerthHits = 0;
      const durS = seed === 13 ? 4 * 3600 : 2 * 3600;
      for (let s = 0; s < durS; s += 1) {
        sim.step();
        for (const v of sim.marine.vessels) {
          if (v.state === 'underway') continue;
          const sp = specFor(v.kind);
          if (!sim.marine.isHullInOpenWater(v.x, v.y, v.heading, sp.lengthM, sp.beamM, 0.01)) {
            dryBerthPoses += 1;
          }
          if (
            s % 30 === 0 &&
            !(sim.marine as unknown as {
              isHullClearOfBridges: (x: number, y: number, h: number, l: number, b: number, a: number, lvl: number) => boolean;
            }).isHullClearOfBridges(v.x, v.y, v.heading, sp.lengthM, sp.beamM, sp.airDraftM, sim.tide.lagoonLevelM)
          ) {
            bridgeBerthHits += 1;
          }
        }
      }
      expect(dryBerthPoses, `seed ${seed} natural Acqua Alta dry berth hull poses`).toBe(0);
      expect(bridgeBerthHits, `seed ${seed} natural Acqua Alta berthed hull bridge hits`).toBe(0);
      expect(sim.marine.clearanceViolations).toBe(0);
      expect(sim.marine.totalCollisions).toBe(0);
      if (seed === 13) {
        // Low inner-canal edge clearance check: with lagoon > 1.2 m, a 2.6 m bridge leaves < 1.4 m (blocks cargo barge airDraft 2.35 m)
        const lowEdge = layout.canals.edges.find((e) => e.clearance < 3.0);
        expect(lowEdge).toBeDefined();
        expect(sim.marine.net.canPass(lowEdge!, 2.35, 3.4, 1.35)).toBe(false);
      }
    }
  });

  it('handles mid-transit Grand Canal Regatta closure without entering closed edges or colliding (F2)', () => {
    const sim = new Sim(layout, { seed: 19, startTime: 10 * 3600 });
    // Let boats get underway on the Grand Canal first, then close Regatta mid-transit!
    sim.run(900);
    sim.setRegattaClosure(true);
    expect(sim.marine.closedEdges.size).toBeGreaterThan(0);
    // Vessels already mid-edge when closure drops are grandfathered for that single edge; ZERO closedEdgeViolations! (F33)
    sim.run(2 * 3600);
    expect(sim.marine.closedEdgeViolations).toBe(0);
    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThan(20);

    // F38: Closing Regatta while docked vaporetti hold pre-planned pending routes (seed 7 @ t=1072 s) produces 0 closed-edge entries!
    const pendingReg = new Sim(layout, { seed: 7, startTime: 5 * 3600 });
    pendingReg.run(1072);
    pendingReg.setRegattaClosure(true);
    pendingReg.run(1200);
    expect(pendingReg.marine.closedEdgeViolations).toBe(0);

    // Fresh closure from start must produce literally zero closed-edge violations
    const fresh = new Sim(layout, { seed: 23, startTime: 10 * 3600 });
    fresh.setRegattaClosure(true);
    fresh.run(2 * 3600);
    expect(fresh.marine.closedEdgeViolations).toBe(0);
    expect(fresh.marine.totalCollisions).toBe(0);
  });

  it('is strictly deterministic over 6 simulated hours from the same seed', () => {
    const a = new Sim(layout, { seed: 42, startTime: 7 * 3600 });
    const b = new Sim(layout, { seed: 42, startTime: 7 * 3600 });
    a.run(6 * 3600);
    b.run(6 * 3600);
    expect(a.checksum()).toBe(b.checksum());
    expect(a.marine.totalStopsCompleted).toBe(b.marine.totalStopsCompleted);
    expect(a.marine.totalCargoCratesDelivered).toBe(b.marine.totalCargoCratesDelivered);
  });

  it('penalizes Line 4.1 completion even when blocked boats micro-move once every 150 s (F4)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600 });
    sim.run(6 * 3600);
    const calls6h = sim.marine.actvCompletedByLine.get('4.1') ?? 0;
    expect(calls6h).toBeGreaterThan(60);
    const marineAny = sim.marine as unknown as { findYieldBlocker: (...args: unknown[]) => number };
    const orig = marineAny.findYieldBlocker.bind(sim.marine);
    let tick = 0;
    marineAny.findYieldBlocker = (...args: unknown[]) => {
      const v = args[0] as { kind: string; line?: string };
      if (v.kind === 'vaporetto' && v.line === '4.1' && tick % 150 !== 0) return 99999;
      return orig(...args);
    };
    for (let t = 0; t < 6 * 3600; t += 1) {
      tick = t;
      sim.step();
    }
    // With 144 single-second move ticks over 6 h (~720 m max creep), at most an already-approaching leg can arrive,
    // while the missed-call denominator must still accrue and drive Line 4.1 completion well below 50% (F4).
    expect(sim.marine.actvCompletedByLine.get('4.1') ?? 0).toBeLessThanOrEqual(calls6h + 2);
    expect(sim.marine.actvScheduledByLine.get('4.1') ?? 0).toBeGreaterThan(250);
    expect(sim.marine.actvScheduleCompletionRate('4.1')).toBeLessThan(0.5);
  });

  it('keeps settling water taxis <= maxSpeedMs, never disembarks occupied craft mid-lagoon, and matches pointInFlatRing on all shoreline vertices (F13, F34, F44)', async () => {
    const { pointInFlatRing } = await import('../src/shared/geo.ts');
    const sim = new Sim(layout, { seed: 7, startTime: 11 * 3600 });

    // F34: canceled water taxi glides into idle at <= 7.2 m/s per tick
    const acc = layout.canals.piers.find((p) => p.id === 'accademia')!;
    const sb = layout.canals.piers.find((p) => p.id === 'san-basilio')!;
    const taxi = sim.marine.requestTrackedWaterTaxi(999, acc.canalNode, sb.canalNode, 65, sim.tide.lagoonLevelM)!;
    expect(taxi).not.toBeNull();
    sim.run(15);
    sim.marine.cancelTaxiBooking(taxi, 999);
    let maxMove = 0;
    let reachedIdle = false;
    for (let t = 0; t < 300; t += 1) {
      const x0 = taxi.x;
      const y0 = taxi.y;
      sim.step();
      maxMove = Math.max(maxMove, Math.hypot(taxi.x - x0, taxi.y - y0));
      if (taxi.state === 'idle' && taxi.idleGlideTarget === null) {
        reachedIdle = true;
        break;
      }
    }
    expect(reachedIdle).toBe(true);
    expect(maxMove).toBeLessThanOrEqual(7.2);

    // F13: closing all exits around mid-lagoon node 47 keeps an occupied rider safely aboard (never 686 m jump!)
    const f13Sim = new Sim(layout, { seed: 7, startTime: 11 * 3600 });
    const n47 = layout.canals.nodes[47];
    const inc47 = layout.canals.edges.filter((e) => e.a === 47 || e.b === 47);
    const tBoat = f13Sim.marine.vessels.find((v) => v.kind === 'waterTaxi')!;
    const rider = f13Sim.people.people.find((p) => p.role === 'overnight')!;
    tBoat.nodeId = 47;
    tBoat.x = n47.x;
    tBoat.y = n47.y;
    tBoat.bookedPersonId = rider.id;
    tBoat.taxiPhase = 'to-dropoff';
    tBoat.bookedDropoffNode = layout.canals.piers[0].canalNode;
    tBoat.state = 'underway';
    f13Sim.marine.boardTrackedPassenger(tBoat, rider.id);
    rider.state = 'riding-taxi';
    rider.ridingVesselId = tBoat.id;
    rider.x = n47.x;
    rider.y = n47.y;
    for (const e of inc47) f13Sim.marine.closedEdges.add(e.id);
    tBoat.route = [{ edgeId: inc47[0].id, edge: inc47[0], from: 47, to: inc47[0].a === 47 ? inc47[0].b : inc47[0].a, reversed: inc47[0].b === 47 }];
    tBoat.routeIndex = 0;
    tBoat.edgeProgressM = 0;
    f13Sim.run(30);
    expect(rider.state).toBe('riding-taxi');
    expect(tBoat.trackedPassengerIds.has(rider.id)).toBe(true);

    // F13 (displaced gondola): a gondola docked away from its home stazio can NEVER be booked for a rider at home stazio,
    // and completing a truncated route away from home drops the rider beside the gondola's actual node (not 1 km away!)
    const gSim = new Sim(layout, { seed: 7, startTime: 11 * 3600 });
    const gStazio = layout.canals.stazi.find((s) => s.kind === 'gondola')!;
    const farNode = layout.canals.nodes.find((n) => Math.hypot(n.x - gStazio.x, n.y - gStazio.y) > 400)!;
    for (const g of gSim.marine.vessels) {
      if (g.kind === 'gondola' && g.homeId === gStazio.id) {
        g.state = 'docked';
        g.nodeId = farNode.id;
        g.x = farNode.x;
        g.y = farNode.y;
        g.bookedPersonId = null;
      }
    }
    expect(gSim.marine.boardGondolaAtStazio(12345, gStazio.id, 90, gSim.tide.lagoonLevelM)).toBeNull();

    // F39 (ACTV service clock checksum): mutating sinceLastCallS MUST alter MarineSim.checksum()!
    const actvBoat = gSim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    const hBeforeClk = gSim.marine.checksum();
    actvBoat.sinceLastCallS += 1;
    expect(gSim.marine.checksum()).not.toBe(hBeforeClk);

    // F39: Exact float64 hashing of idleGlideTarget, berthSlotId, mergeWaypoints & dockingTarget
    const tVessel = gSim.marine.vessels.find((v) => v.kind === 'waterTaxi')!;
    tVessel.idleGlideTarget = { x: 6.62, y: 10, heading: 0 };
    const hG1 = gSim.checksum();
    tVessel.idleGlideTarget = { x: 6.628, y: 10, heading: 0 };
    const hG2 = gSim.checksum();
    expect(hG1).not.toBe(hG2);
    tVessel.idleGlideTarget = null;
    const origSlot = tVessel.berthSlotId;
    tVessel.berthSlotId = 63;
    const hSlot63 = gSim.checksum();
    tVessel.berthSlotId = 63.00000000000001;
    expect(gSim.checksum()).not.toBe(hSlot63);
    tVessel.berthSlotId = origSlot;
    tVessel.dockingTarget = { x: 12.34, y: -56.78, heading: 0.5 };
    const hDock1 = gSim.checksum();
    tVessel.dockingTarget = { x: 12.345, y: -56.78, heading: 0.5 };
    expect(gSim.checksum()).not.toBe(hDock1);
    tVessel.dockingTarget = null;
    tVessel.mergeWaypoints = [{ x: 1, y: 2, heading: 0.1 }];
    const hMerge1 = gSim.checksum();
    tVessel.mergeWaypoints = [{ x: 1.005, y: 2, heading: 0.1 }];
    expect(gSim.checksum()).not.toBe(hMerge1);
    tVessel.mergeWaypoints = [];

    // Round 9 Note A (F39): Equal-length pendingDockPierId strings MUST produce distinct checksums!
    const vapChk = gSim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    const origPending = vapChk.pendingDockPierId;
    vapChk.pendingDockPierId = 'san-zaccaria';
    const hPendA = gSim.checksum();
    vapChk.pendingDockPierId = 'san-marcuola';
    const hPendB = gSim.checksum();
    expect(hPendA).not.toBe(hPendB);
    vapChk.pendingDockPierId = origPending;

    // Round 9/10 Finding 1 (controlled obstruction): if a vaporetto's berth glide stays blocked past the 35 s timeout,
    // pendingDockPierId MUST cancel cleanly without EVER boarding passengers mid-water OR crediting ACTV completion!
    const obSim = new Sim(layout, { seed: 7, startTime: 8 * 3600 });
    const obBoat = obSim.marine.vessels.find((v) => v.kind === 'vaporetto' && v.state === 'docked')!;
    const obPier = layout.canals.piers.find((p) => p.canalNode === obBoat.nodeId)!;
    const callsBefore = obSim.marine.totalActvCompletedCalls;
    obBoat.pendingDockPierId = obPier.id;
    obBoat.idleGlideTarget = { x: obBoat.x + 25, y: obBoat.y + 25, heading: obBoat.heading };
    obBoat.waitSeconds = 35;
    obBoat.dwellRemainingS = 10;
    const origStepGlide = (obSim.marine as unknown as { stepIdleGlide: (...a: unknown[]) => void }).stepIdleGlide.bind(obSim.marine);
    (obSim.marine as unknown as { stepIdleGlide: (...a: unknown[]) => void }).stepIdleGlide = () => {};
    let obBoarded = false;
    const origFinish = (obSim.marine as unknown as { finishVaporettoBoarding: (...a: unknown[]) => void }).finishVaporettoBoarding.bind(obSim.marine);
    (obSim.marine as unknown as { finishVaporettoBoarding: (...a: unknown[]) => void }).finishVaporettoBoarding = (...a: unknown[]) => {
      obBoarded = true;
      origFinish(...a);
    };
    obSim.step();
    expect(obBoarded).toBe(false);
    expect(obBoat.pendingDockPierId).toBeNull();
    expect(obSim.marine.totalActvCompletedCalls).toBe(callsBefore);
    (obSim.marine as unknown as { stepIdleGlide: (...a: unknown[]) => void }).stepIdleGlide = origStepGlide;

    // Round 10: Stazio Bacino Orseolo boards tracked passengers on the very first hail using curved Rio Orseolo departure!
    const bacinoHailSim = new Sim(layout, { seed: 7, startTime: 10 * 3600 });
    const hailedBoat = bacinoHailSim.marine.boardGondolaAtStazio(99999, 'stazio-bacino-orseolo', 80, bacinoHailSim.tide.lagoonLevelM);
    expect(hailedBoat).not.toBeNull();
    expect(hailedBoat!.homeId).toBe('stazio-bacino-orseolo');
    expect(hailedBoat!.route.length).toBeGreaterThan(0);

    // Round 10: San Zaccaria waiting-berth MUST NOT self-requeue an existing berth holder into berthWaiters!
    const szSim = new Sim(layout, { seed: 7, startTime: 8 * 3600 });
    const szPier = layout.canals.piers.find((p) => p.id === 'san-zaccaria')!;
    const szKey = `pier:${szPier.id}`;
    const szBoat = szSim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    const szM = szSim.marine as unknown as {
      berthLocks: Map<string, Set<number>>;
      berthWaiters: Map<string, number[]>;
    };
    szBoat.state = 'waiting-berth';
    szBoat.stopCursor = szBoat.stopIds.indexOf(szPier.id);
    if (szBoat.stopCursor < 0) szBoat.stopCursor = 0;
    szBoat.heldBerthKey = szKey;
    let szSet = szM.berthLocks.get(szKey);
    if (!szSet) {
      szSet = new Set();
      szM.berthLocks.set(szKey, szSet);
    }
    szSet.add(szBoat.id);
    szBoat.route = [];
    szBoat.routeIndex = 0;
    szSim.step();
    expect(szM.berthWaiters.get(szKey)?.includes(szBoat.id) ?? false).toBe(false);

    // Round 10 R22: isHullInOpenWater matches dense 50-point hull scan identically (including waste-barge edge case)
    // AND BERTH_SLOT_CACHE invalidates when buildings change for the same canals object!
    const spWaste = specFor('wasteBarge');
    const wx0 = 2494.9;
    const wy0 = -734.78;
    const wh0 = Math.PI / 12;
    const fastHull = sim.marine.isHullInOpenWater(wx0, wy0, wh0, spWaste.lengthM, spWaste.beamM, 0.25);
    const hlW = spWaste.lengthM * 0.5 + 0.15;
    const hbW = spWaste.beamM * 0.5 + 0.15;
    const cW = Math.cos(wh0);
    const sW = Math.sin(wh0);
    const lStepsW = Math.max(6, Math.ceil((hlW * 2) / 1.6));
    const rawPointCheck = (sim.marine as unknown as { isPointInOpenWater: (x: number, y: number, pad: number) => boolean }).isPointInOpenWater.bind(sim.marine);
    let rawHull = true;
    for (let li = 0; li <= lStepsW && rawHull; li += 1) {
      const fl = -hlW + (li / lStepsW) * (hlW * 2);
      for (const fb of [-hbW, -hbW * 0.5, 0, hbW * 0.5, hbW]) {
        if (!rawPointCheck(wx0 + cW * fl - sW * fb, wy0 + sW * fl + cW * fb, 0.45)) {
          rawHull = false;
          break;
        }
      }
    }
    expect(fastHull).toBe(rawHull);
    // Round 11: Warm PONTOON_CACHE MUST invalidate on altered building footprints so San Zaccaria's pontoon
    // actually shifts > 20 m out of the new building and receives >= 1 legal pier berth slot!
    const origPontoonsWarm = resolvePontoons(layout.canals, layout.land, layout.buildings);
    const origSanZac = origPontoonsWarm.find((pt) => pt.pierId === 'san-zaccaria')!;
    const alteredBuildings = [
      ...layout.buildings,
      { id: 999999, kind: 'house' as const, roof: 'flat' as const, h: 12, tone: 0, sestiere: 'san-marco' as const, poly: [720, -455, 745, -455, 745, -430, 720, -430] },
    ];
    const altPontoonsWarm = resolvePontoons(layout.canals, layout.land, alteredBuildings);
    const altSanZac = altPontoonsWarm.find((pt) => pt.pierId === 'san-zaccaria')!;
    expect(Math.hypot(altSanZac.x - origSanZac.x, altSanZac.y - origSanZac.y), 'warm pontoon cache moves San Zaccaria out of altered building').toBeGreaterThan(20);
    const alteredSim = new Sim({ ...layout, buildings: alteredBuildings }, { seed: 7, startTime: 5 * 3600 });
    const origSlotArr = (sim.marine as unknown as { allBerthSlots: { nodeId: number; role: string }[] }).allBerthSlots;
    const altSlotArr = (alteredSim.marine as unknown as { allBerthSlots: { nodeId: number; role: string }[] }).allBerthSlots;
    expect(altSlotArr).not.toBe(origSlotArr);
    const sanZacPier = layout.canals.piers.find((p) => p.id === 'san-zaccaria')!;
    expect(altSlotArr.filter((sl) => sl.nodeId === sanZacPier.canalNode && sl.role === 'pier').length, 'altered San Zaccaria retains >= 1 legal pier berth slot').toBeGreaterThanOrEqual(1);

    // Round 12: In-place mutation of the SAME buildings array reference MUST invalidate warm pontoon, terrain, and berth caches!
    const mutBuildings = [...layout.buildings];
    const beforeMutPontoons = resolvePontoons(layout.canals, layout.land, mutBuildings);
    const beforeMutSanZac = beforeMutPontoons.find((pt) => pt.pierId === 'san-zaccaria')!;
    const beforeMutSim = new Sim({ ...layout, buildings: mutBuildings }, { seed: 7, startTime: 5 * 3600 });
    const beforeMutSlots = (beforeMutSim.marine as unknown as { allBerthSlots: { nodeId: number; role: string; x: number; y: number }[] }).allBerthSlots;
    mutBuildings.push({
      kind: 'house' as const,
      roof: 'flat' as const,
      h: 12,
      tone: 0,
      sestiere: 'san-marco' as const,
      poly: [720, -455, 745, -455, 745, -430, 720, -430],
    });
    const afterMutPontoons = resolvePontoons(layout.canals, layout.land, mutBuildings);
    const afterMutSanZac = afterMutPontoons.find((pt) => pt.pierId === 'san-zaccaria')!;
    expect(Math.hypot(afterMutSanZac.x - beforeMutSanZac.x, afterMutSanZac.y - beforeMutSanZac.y), 'in-place buildings.push invalidates PONTOON_CACHE').toBeGreaterThan(20);
    const afterMutSim = new Sim({ ...layout, buildings: mutBuildings }, { seed: 7, startTime: 5 * 3600 });
    const afterMutSlots = (afterMutSim.marine as unknown as { allBerthSlots: { nodeId: number; role: string; x: number; y: number }[] }).allBerthSlots;
    expect(afterMutSlots).not.toBe(beforeMutSlots);
    const afterMutPierSlots = afterMutSlots.filter((sl) => sl.nodeId === sanZacPier.canalNode && sl.role === 'pier');
    expect(afterMutPierSlots.length, 'in-place mutated San Zaccaria retains >= 1 legal pier slot').toBeGreaterThanOrEqual(1);
    for (const sl of afterMutPierSlots) {
      expect(sl.x >= 720 && sl.x <= 745 && sl.y >= -455 && sl.y <= -430, 'mutated pier slot never sits inside pushed building').toBe(false);
    }

    // Round 12/13: Sub-centimetre (9.75 mm) in-place vertex mutation of the SAME buildings array invalidates ALL caches!
    const szIdx = mutBuildings.findIndex((b) => b.poly[0] > 690 && b.poly[0] < 760 && b.poly[1] > -465 && b.poly[1] < -400);
    expect(szIdx).toBeGreaterThanOrEqual(0);
    const subMmBuildings = mutBuildings.map((b) => ({ ...b, poly: [...b.poly] }));
    const preSubSim = new Sim({ ...layout, buildings: subMmBuildings }, { seed: 7, startTime: 5 * 3600 });
    const preSubSlots = (preSubSim.marine as unknown as { allBerthSlots: unknown[] }).allBerthSlots;
    const hitSubSim = new Sim({ ...layout, buildings: subMmBuildings }, { seed: 7, startTime: 5 * 3600 });
    const hitSubSlots = (hitSubSim.marine as unknown as { allBerthSlots: unknown[] }).allBerthSlots;
    expect(hitSubSlots[0], 'unchanged buildings reuse identical cached BerthSlot object reference').toBe(preSubSlots[0]);
    subMmBuildings[szIdx].poly[0] += 0.00975; // 9.75 mm in-place vertex edit (caught by exact float64 bit-hash!)
    const postSubSim = new Sim({ ...layout, buildings: subMmBuildings }, { seed: 7, startTime: 5 * 3600 });
    const postSubSlots = (postSubSim.marine as unknown as { allBerthSlots: unknown[] }).allBerthSlots;
    expect(postSubSlots[0], '9.75 mm in-place vertex edit invalidates BERTH_SLOT_CACHE slot objects').not.toBe(preSubSlots[0]);

    // Round 12/14: Symmetric decodedMeshPontoonDistance measures angled midship-edge-to-pontoon-corner at 8.300 m <= 8.35 m
    // (old one-sided vertex-to-pontoon-edge returned 10.542 m > 8.5 m and failed this witness!).
    const symWitness = decodedMeshPontoonDistance(vaporettoMeshHull, 0, 15.37, 0, 0, 0, Math.PI * 0.5, 10, 3);
    expect(symWitness, 'symmetric midship-to-pontoon-corner distance is 8.300 m <= 8.35 m (one-sided gave 10.542 m)').toBeLessThanOrEqual(8.35);
    expect(symWitness).toBeGreaterThan(8.25);

    // Round 12/13 Finding 1: Obstructed Cargo 01 boxed in on its REAL seed-19 Tronchetto approach (75.5 m from reserved slot!)
    // MUST NOT credit crates offshore on docking timeout, and must restore the exact 5 original orders (24 crates) to pendingCargo!
    const obsSim = new Sim(layout, { seed: 19, startTime: 5 * 3600 });
    let obsBarge: (typeof obsSim.marine.vessels)[number] | undefined;
    for (let s = 0; s < 300; s += 1) {
      obsSim.step();
      const cand = obsSim.marine.vessels.find(
        (v) => v.kind === 'cargoBarge' && v.dockingTarget !== null && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0,
      );
      if (cand) {
        obsBarge = cand;
        break;
      }
    }
    expect(obsBarge, 'Cargo 01 naturally enters Tronchetto docking approach on seed 19').toBeDefined();
    const origOrderIds = obsBarge!.stagedOrders.map((o) => o.id);
    const origCratesTotal = obsBarge!.stagedOrders.reduce((s, o) => s + o.crates, 0);
    expect(origOrderIds.length).toBeGreaterThanOrEqual(3);
    const obsSlots = (obsSim.marine as unknown as { berthSlotById: Map<number, { id: number; nodeId: number; role: string; x: number; y: number; heading: number }> }).berthSlotById;
    const obsSlot = obsSlots.get(obsBarge!.berthSlotId)!;
    expect(Math.hypot(obsBarge!.x - obsSlot.x, obsBarge!.y - obsSlot.y), 'Cargo 01 is > 40 m offshore when boxed in').toBeGreaterThan(40);
    let cratesCreditedOffshore = 0;
    const obsCb = (obsSim.marine as unknown as { cb: { onCargoLoaded?: (v: unknown, w: string, o: { crates: number }[]) => void } }).cb;
    const prevObsLoad = obsCb.onCargoLoaded;
    obsCb.onCargoLoaded = (v, w, o) => {
      if ((v as { id: number }).id === obsBarge!.id) cratesCreditedOffshore += o.reduce((s, x) => s + x.crates, 0);
      prevObsLoad?.(v, w, o);
    };
    const bxOff = obsBarge!.x;
    const byOff = obsBarge!.y;
    const bhOff = obsBarge!.heading;
    const cB = Math.cos(bhOff);
    const sB = Math.sin(bhOff);
    const blockers = obsSim.marine.vessels.filter((v) => v.kind === 'gondola').slice(0, 4);
    const boxLocal: [number, number, number][] = [
      [10.2, 0, bhOff + Math.PI * 0.5],
      [-10.2, 0, bhOff + Math.PI * 0.5],
      [0, 4.4, bhOff],
      [0, -4.4, bhOff],
    ];
    for (let bi = 0; bi < 4; bi += 1) {
      const g = blockers[bi];
      g.state = 'idle';
      g.dwellRemainingS = 9999;
      g.idleGlideTarget = null;
      g.route = [];
      g.x = bxOff + boxLocal[bi][0] * cB - boxLocal[bi][1] * sB;
      g.y = byOff + boxLocal[bi][0] * sB + boxLocal[bi][1] * cB;
      g.heading = boxLocal[bi][2];
    }
    for (let s = 0; s < 15; s += 1) obsSim.step();
    expect(cratesCreditedOffshore, 'boxed-in Cargo 01 > 40 m offshore credits 0 crates on docking timeout').toBe(0);
    expect(obsBarge!.cargoCrates, 'boxed-in Cargo 01 holds 0 crates offshore').toBe(0);
    expect(obsSim.marine.unberthedCargoLoads, 'zero unberthed cargo loads on docking timeout').toBe(0);
    let exactOrdersRestored = false;
    let enteredDocked = false;
    const pendingRef = (obsSim.marine as unknown as { pendingCargo: { id: number; crates: number }[] }).pendingCargo;
    for (let s = 0; s < 75; s += 1) {
      obsSim.step();
      if (obsBarge!.state === 'docked') enteredDocked = true;
      if (obsBarge!.stagedOrders.length === 0) {
        const presentIds = new Set(pendingRef.map((o) => o.id));
        if (origOrderIds.every((id) => presentIds.has(id))) {
          const restoredCrates = pendingRef.filter((o) => origOrderIds.includes(o.id)).reduce((a, o) => a + o.crates, 0);
          if (restoredCrates === origCratesTotal) exactOrdersRestored = true;
        }
      }
    }
    expect(enteredDocked, 'boxed-in Cargo 01 timed out of docking approach without loading offshore').toBe(true);
    expect(cratesCreditedOffshore, 'still 0 offshore crates after deferred glide timeout').toBe(0);
    expect(obsBarge!.cargoCrates, 'boxed-in barge still holds 0 crates after deferred glide timeout').toBe(0);
    expect(obsSim.marine.unberthedCargoLoads, 'still 0 unberthed cargo loads after deferred glide timeout').toBe(0);
    expect(exactOrdersRestored, 'exact original staged orders and crate totals restored to pendingCargo').toBe(true);

    // Round 13 Finding 1: Boxed-in DESTINATION delivery barge offshore MUST NOT unload or spawn porter tasks!
    const destObsSim = new Sim(layout, { seed: 19, startTime: 5 * 3600 });
    let destBarge: (typeof destObsSim.marine.vessels)[number] | undefined;
    for (let s = 0; s < 1800; s += 1) {
      destObsSim.step();
      const cand = destObsSim.marine.vessels.find(
        (v) => v.kind === 'cargoBarge' && v.dockingTarget !== null && v.cargoPhase === 'to-dest' && v.cargoCrates > 0,
      );
      if (cand) {
        const dSlots = (destObsSim.marine as unknown as { berthSlotById: Map<number, { x: number; y: number }> }).berthSlotById;
        const ds = dSlots.get(cand.berthSlotId);
        if (ds && Math.hypot(cand.x - ds.x, cand.y - ds.y) > 12) {
          destBarge = cand;
          break;
        }
      }
    }
    expect(destBarge, 'loaded cargo barge enters destination docking approach > 12 m offshore').toBeDefined();
    let deliveredOffshore = 0;
    const destCb = (destObsSim.marine as unknown as { cb: { onCargoDelivered?: (v: unknown, w: string, m: { crates: number }[]) => void } }).cb;
    const prevDestDeliv = destCb.onCargoDelivered;
    destCb.onCargoDelivered = (v, w, m) => {
      if ((v as { id: number }).id === destBarge!.id) deliveredOffshore += m.reduce((s, x) => s + x.crates, 0);
      prevDestDeliv?.(v, w, m);
    };
    const dbx = destBarge!.x, dby = destBarge!.y, dbh = destBarge!.heading;
    const dcB = Math.cos(dbh), dsB = Math.sin(dbh);
    const dBlockers = destObsSim.marine.vessels.filter((v) => v.kind === 'gondola').slice(0, 4);
    const dBoxLocal: [number, number, number][] = [
      [10.2, 0, dbh + Math.PI * 0.5],
      [-10.2, 0, dbh + Math.PI * 0.5],
      [0, 4.4, dbh],
      [0, -4.4, dbh],
    ];
    for (let bi = 0; bi < 4; bi += 1) {
      const g = dBlockers[bi];
      g.state = 'idle'; g.dwellRemainingS = 9999; g.idleGlideTarget = null; g.route = [];
      g.x = dbx + dBoxLocal[bi][0] * dcB - dBoxLocal[bi][1] * dsB;
      g.y = dby + dBoxLocal[bi][0] * dsB + dBoxLocal[bi][1] * dcB;
      g.heading = dBoxLocal[bi][2];
    }
    const cratesAboardBefore = destBarge!.cargoCrates;
    for (let s = 0; s < 35; s += 1) destObsSim.step();
    expect(deliveredOffshore, 'boxed-in destination barge > 12 m offshore delivers 0 crates').toBe(0);
    expect(destBarge!.cargoCrates, 'boxed-in destination barge retains all crates aboard until berthed').toBe(cratesAboardBefore);
    expect(destObsSim.marine.unberthedCargoUnloads, 'zero unberthed destination unloads').toBe(0);

    // Round 13 Finding 7: Zero-displacement craft incur ZERO speeding fines & zero wake energy; fast docking craft book > 0 wake energy!
    const wakeSim = new Sim(layout, { seed: 7, startTime: 9 * 3600, moseMode: 'raised' });
    wakeSim.setMoseMode('raised', true);
    wakeSim.setSpeedEnforcement('strict');
    wakeSim.run(120);
    const movingV = wakeSim.marine.vessels.find(
      (v) => v.kind === 'waterTaxi' && v.state === 'underway' && v.route.length > 0 && !v.mergingOntoLane && v.dockingTarget === null,
    ) ?? wakeSim.marine.vessels.find(
      (v) => v.state === 'underway' && v.route.length > 0 && !v.mergingOntoLane && v.dockingTarget === null,
    )!;
    for (const u of wakeSim.marine.vessels) {
      if (u.id !== movingV.id) { u.state = 'idle'; u.dwellRemainingS = 9999; u.idleGlideTarget = null; }
    }
    const blkV = wakeSim.marine.vessels.find((v) => v.id !== movingV.id && v.kind === 'gondola')!;
    blkV.x = movingV.x + Math.cos(movingV.heading) * 7.5;
    blkV.y = movingV.y + Math.sin(movingV.heading) * 7.5;
    blkV.heading = movingV.heading + Math.PI * 0.5;
    movingV.waterSpeedMs = 6.5;
    const violBefore = wakeSim.marine.totalSpeedViolations;
    const energyBeforeZero = wakeSim.marine.totalWakeEnergy;
    wakeSim.step();
    expect(movingV.groundSpeedMs, 'blocked craft has 0 displacement').toBe(0);
    expect(wakeSim.marine.totalSpeedViolations, '0 speed violations at zero displacement (Round 13)').toBe(violBefore);
    expect(wakeSim.marine.totalWakeEnergy - energyBeforeZero, '0 wake energy at zero displacement').toBe(0);
    blkV.x += 500;
    const dockV = wakeSim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    dockV.state = 'underway';
    dockV.dockingTarget = { x: dockV.x + Math.cos(dockV.heading) * 12, y: dockV.y + Math.sin(dockV.heading) * 12, heading: dockV.heading };
    dockV.dockingDetour = null;
    dockV.dockingBlockedTicks = 0;
    dockV.dockingElapsedS = 0;
    const energyBeforeDock = wakeSim.marine.totalWakeEnergy;
    wakeSim.step();
    if (wakeIntensityFor(dockV.kind, dockV.waterSpeedMs) > 0) {
      expect(wakeSim.marine.totalWakeEnergy - energyBeforeDock, 'fast docking approach books > 0 wake energy (Round 13)').toBeGreaterThan(0);
    }
    // Round 14: Under raised MOSE (zero current), reported waterSpeedMs equals actual 1-tick displacement across 100% of vessel-ticks!
    const spdSim = new Sim(layout, { seed: 7, startTime: 9 * 3600, moseMode: 'raised' });
    spdSim.setMoseMode('raised', true);
    let waterSpeedMismatches = 0;
    const sPreX = new Float64Array(spdSim.marine.vessels.length);
    const sPreY = new Float64Array(spdSim.marine.vessels.length);
    for (let s = 0; s < 300; s += 1) {
      for (let i = 0; i < spdSim.marine.vessels.length; i += 1) {
        sPreX[i] = spdSim.marine.vessels[i].x;
        sPreY[i] = spdSim.marine.vessels[i].y;
      }
      spdSim.step();
      for (let i = 0; i < spdSim.marine.vessels.length; i += 1) {
        const v = spdSim.marine.vessels[i];
        const d = Math.hypot(v.x - sPreX[i], v.y - sPreY[i]);
        const expW = d < 0.05 ? 0 : Math.min(specFor(v.kind).maxSpeedMs, d);
        if (Math.abs(v.waterSpeedMs - expW) > 1e-6) waterSpeedMismatches += 1;
      }
    }
    expect(waterSpeedMismatches, 'zero-current reported waterSpeedMs matches actual displacement on 100% of vessel-ticks (Round 14)').toBe(0);
    // Also verify tidal-current enabled cruising, docking, merging, AND stationary (< 0.05 m/s) ticks reconcile
    // waterSpeedMs, wakeIntensity, totalWakeEnergy, and onWakeErosion against measured travel-direction current (Round 15)!
    const curSpdSim = new Sim(layout, { seed: 7, startTime: 9 * 3600 });
    let tidalErosionBooked = 0;
    const curMarineCb = (curSpdSim.marine as unknown as { cb: { onWakeErosion?: (c: number) => void } }).cb;
    const prevTidalEro = curMarineCb.onWakeErosion;
    curMarineCb.onWakeErosion = (c) => {
      tidalErosionBooked += c;
      prevTidalEro?.(c);
    };
    let tidalDockMergeCount = 0;
    let tidalStillCount = 0;
    let tidalStillMismatches = 0;
    let tidalSpeedMismatches = 0;
    let tidalWakeMismatches = 0;
    let tidalEnergyExp = 0;
    let tidalErosionExp = 0;
    for (let s = 0; s < 300; s += 1) {
      const prePos: [number, number][] = [];
      const preDockOrMerge: boolean[] = [];
      for (const v of curSpdSim.marine.vessels) {
        prePos.push([v.x, v.y]);
        preDockOrMerge.push(v.dockingTarget !== null || v.mergingOntoLane);
      }
      curSpdSim.step();
      const [cx, cy] = curSpdSim.tide.currentVector();
      const tickShelter = (curSpdSim.marine as unknown as { tickShelter: Float64Array }).tickShelter;
      const tickWidth = (curSpdSim.marine as unknown as { tickEdgeWidth: Float64Array }).tickEdgeWidth;
      for (let i = 0; i < curSpdSim.marine.vessels.length; i += 1) {
        const v = curSpdSim.marine.vessels[i];
        const dx = v.x - prePos[i][0];
        const dy = v.y - prePos[i][1];
        const d = Math.hypot(dx, dy);
        if (d < 0.05) {
          tidalStillCount += 1;
          if (v.waterSpeedMs !== 0 || v.wakeIntensity !== 0) tidalStillMismatches += 1;
          continue;
        }
        const shelter = tickShelter[i];
        const curTrack = ((cx * dx + cy * dy) / d) * shelter;
        const spec = specFor(v.kind);
        const expW = Math.min(spec.maxSpeedMs, Math.max(0, d - curTrack));
        if (preDockOrMerge[i] && Math.abs(curTrack) > 0.01) tidalDockMergeCount += 1;
        if (Math.abs(v.waterSpeedMs - expW) > 1e-6) tidalSpeedMismatches += 1;
        if (Math.abs(v.wakeIntensity - wakeIntensityFor(v.kind, expW)) > 1e-6) tidalWakeMismatches += 1;
        const we = wakeEnergyFor(v.kind, expW, tickWidth[i], 1);
        tidalEnergyExp += we;
        if (we > 0.25) tidalErosionExp += we * CONFIG.marine.wakeErosionCostEur * 0.01;
      }
    }
    expect(tidalStillCount, 'sampled stationary ticks under active tidal current (Round 15)').toBeGreaterThan(100);
    expect(tidalStillMismatches, 'stationary (< 0.05 m/s) ticks report 0 waterSpeedMs and 0 wakeIntensity (Round 15)').toBe(0);
    expect(tidalDockMergeCount, 'sampled moving docking/merging ticks under active tidal current (Round 15)').toBeGreaterThan(20);
    expect(tidalSpeedMismatches, 'tidal-current reported waterSpeedMs matches actual displacement minus travel-direction current across all modes (Round 15)').toBe(0);
    expect(tidalWakeMismatches, 'reported wakeIntensity is the wake of the measured water speed (physics.ts wakeIntensityFor)').toBe(0);
    expect(Math.abs(curSpdSim.marine.totalWakeEnergy - tidalEnergyExp), 'tidal-current wake energy matches measured track speeds (Round 15)').toBeLessThan(1e-6);
    expect(Math.abs(tidalErosionBooked - tidalErosionExp), 'tidal-current erosion callbacks match measured track speeds (Round 15)').toBeLessThan(1e-6);

    // Round 11: Canceled vaporetto boarding (glide timeout / offshore obstruction) MUST NOT credit stopsCompleted!
    const cancelSim = new Sim(layout, { seed: 7, startTime: 8 * 3600 });
    const cancelVap = cancelSim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    const stopsBeforeCancel = cancelVap.stopsCompleted;
    cancelVap.state = 'docked';
    cancelVap.pendingDockPierId = 'arsenale';
    cancelVap.idleGlideTarget = { x: cancelVap.x + 50, y: cancelVap.y + 50, heading: cancelVap.heading };
    cancelVap.waitSeconds = 35;
    cancelSim.step();
    expect(cancelVap.pendingDockPierId).toBeNull();
    expect(cancelVap.stopsCompleted, 'canceled boarding does not credit Inspector stopsCompleted').toBe(stopsBeforeCancel);

    // F13: Displaced gondolas do NOT count toward their home-stazio reserve and launch immediately home
    const st = layout.canals.stazi.find((s) => s.id === 'stazio-san-toma')!;
    const stGondolas = gSim.marine.vessels.filter((v) => v.kind === 'gondola' && v.homeId === st.id);
    for (const g of stGondolas) {
      g.nodeId = 10;
      g.state = 'docked';
      g.dwellRemainingS = 0;
      g.route = [];
      g.bookedPersonId = null;
    }
    gSim.step();
    expect(stGondolas.some((g) => g.state === 'underway' && g.route[g.route.length - 1]?.to === st.canalNode)).toBe(true);

    // F44: MarineSim.pointInBP matches pointInFlatRing bit-for-bit on ALL island & cutout vertices
    const mAny = sim.marine as unknown as {
      landIslands: { outer: { ring: readonly number[] }; holes: { ring: readonly number[] }[] }[];
      landCutouts: { outer: { ring: readonly number[] }; holes: { ring: readonly number[] }[] }[];
      pointInBP: (x: number, y: number, bp: { ring: readonly number[] }) => boolean;
    };
    let disagreements = 0;
    for (const grp of [...mAny.landIslands, ...mAny.landCutouts]) {
      for (const bp of [grp.outer, ...grp.holes]) {
        for (let k = 0; k < bp.ring.length; k += 2) {
          if (mAny.pointInBP(bp.ring[k], bp.ring[k + 1], bp) !== pointInFlatRing(bp.ring[k], bp.ring[k + 1], bp.ring)) {
            disagreements += 1;
          }
        }
      }
    }
    expect(disagreements).toBe(0);
  });

  it('vacates physical Tronchetto wharf slots overnight so late cargo arrivals dock at real wharf berths (Round 10)', () => {
    const tronWharf = layout.canals.wharves.find((w) => w.id === 'wharf-tronchetto')!;
    const simNight = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    simNight.run(17 * 3600); // 22:00
    const mNight = simNight.marine as unknown as {
      berthSlotsByNode: Map<number, { id: number; role: string }[]>;
    };
    const tronWharfSlotIds = new Set(
      (mNight.berthSlotsByNode.get(tronWharf.canalNode) ?? []).filter((sl) => sl.role === 'wharf').map((sl) => sl.id),
    );
    expect(tronWharfSlotIds.size).toBeGreaterThanOrEqual(4);
    const emptySittingOnWharf = simNight.marine.vessels.filter(
      (v) =>
        tronWharfSlotIds.has(v.berthSlotId) &&
        ((v.kind === 'cargoBarge' && v.cargoCrates === 0 && v.stagedOrders.length === 0) ||
          (v.kind === 'wasteBarge' && v.wasteBins === 0)),
    );
    expect(emptySittingOnWharf.length, 'empty overnight barges vacate physical Tronchetto wharf slots').toBe(0);
  }, 120_000);

  for (const seed of [19, 42, 53] as const) {
    it(`sustains 24-hour multi-seed marine convoy flow, physical wharf loading, and decoded 3D hull boarding on seed ${seed} (Round 9/10/11)`, () => {
      const pontoons = new Map(resolvePontoons(layout.canals, layout.land, layout.buildings).map((pt) => [pt.pierId, pt]));
      const simN = new Sim(layout, { seed, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
      let offshoreBoardings = 0;
      let totalLoads = 0;
      let overflowLoads = 0;
      let totalDeliveries = 0;
      let offshoreDeliveries = 0;
      let vapCallbacks = 0;
      const mN = simN.marine as unknown as {
        berthSlotById: Map<number, { id: number; nodeId: number; role: string; x: number; y: number }>;
        cb: {
          onVaporettoDock?: (v: { x: number; y: number; heading: number }, pierId: string) => void;
          onCargoLoaded?: (v: { x: number; y: number; berthSlotId: number; idleGlideTarget: unknown }, originWharfId: string, orders: unknown) => void;
          onCargoDelivered?: (v: { x: number; y: number; berthSlotId: number; idleGlideTarget: unknown }, destWharfId: string, manifest: unknown) => void;
        };
      };
      const origDock = mN.cb.onVaporettoDock;
      mN.cb.onVaporettoDock = (v, pierId) => {
        vapCallbacks += 1;
        const pt = pontoons.get(pierId);
        if (pt && decodedMeshPontoonDistance(vaporettoMeshHull, v.x, v.y, v.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM) > 8.5) {
          offshoreBoardings += 1;
        }
        origDock?.(v, pierId);
      };
      const origLoad = mN.cb.onCargoLoaded;
      mN.cb.onCargoLoaded = (v, originWharfId, orders) => {
        totalLoads += 1;
        const origin = layout.canals.wharves.find((w) => w.id === originWharfId);
        const sl = v.berthSlotId !== -1 ? mN.berthSlotById.get(v.berthSlotId) : undefined;
        if (
          !origin ||
          !sl ||
          sl.role !== 'wharf' ||
          sl.nodeId !== origin.canalNode ||
          v.idleGlideTarget !== null ||
          Math.hypot(v.x - sl.x, v.y - sl.y) > 6.0
        ) {
          overflowLoads += 1;
        }
        origLoad?.(v, originWharfId, orders);
      };
      const origDelivN = mN.cb.onCargoDelivered;
      mN.cb.onCargoDelivered = (v, destWharfId, manifest) => {
        totalDeliveries += 1;
        const dest = layout.canals.wharves.find((w) => w.id === destWharfId);
        const sl = v.berthSlotId !== -1 ? mN.berthSlotById.get(v.berthSlotId) : undefined;
        if (
          !dest ||
          !sl ||
          sl.role !== 'wharf' ||
          sl.nodeId !== dest.canalNode ||
          v.idleGlideTarget !== null ||
          Math.hypot(v.x - sl.x, v.y - sl.y) > 6.0
        ) {
          offshoreDeliveries += 1;
        }
        origDelivN?.(v, destWharfId, manifest);
      };
      let subTickHullOverlapsN = 0;
      let inTransitClearanceViolations = 0;
      let maxBlockedLaunchS = 0;
      const blockedLaunchS = new Map<number, BlockedLaunchState>();
      const prevPoseN = new Map<number, { x: number; y: number; h: number }>();
      for (let t = 0; t < 24 * 3600; t += 1) {
        prevPoseN.clear();
        for (const v of simN.marine.vessels) prevPoseN.set(v.id, { x: v.x, y: v.y, h: v.heading });
        simN.step();
        const lvl = simN.tide.lagoonLevelM;
        subTickHullOverlapsN += countSubTickHullOverlaps(simN.marine.vessels, prevPoseN, t < 300);
        for (const v of simN.marine.vessels) {
          if (v.state === 'underway' && v.routeIndex < v.route.length) {
            const ed = v.route[v.routeIndex].edge;
            if (ed.clearance < 50 && ed.clearance - lvl < specFor(v.kind).airDraftM + 0.15 - 1e-6) {
              inTransitClearanceViolations += 1;
            }
          }
          const bl = trackDockedBlockedLaunch(v, blockedLaunchS);
          if (bl > maxBlockedLaunchS) maxBlockedLaunchS = bl;
        }
      }
      expect(simN.marine.totalCollisions, `seed ${seed} collisions`).toBe(0);
      expect(subTickHullOverlapsN, `seed ${seed} zero 60 Hz sub-tick interpolated vessel hull overlaps (R20/R21)`).toBe(0);
      expect(simN.marine.clearanceViolations, `seed ${seed} clearance`).toBe(0);
      expect(inTransitClearanceViolations, `seed ${seed} in-transit every-tick bridge clearance >= 150 mm (R20)`).toBe(0);
      expect(maxBlockedLaunchS, `seed ${seed} max docked legal-launch blocked seconds < 180 s (R20/R21)`).toBeLessThan(180);
      expect(offshoreBoardings, `seed ${seed} independent decoded 3D mesh offshore boardings`).toBe(0);
      expect(totalLoads, `seed ${seed} cargo loads`).toBeGreaterThanOrEqual(80);
      expect(overflowLoads, `seed ${seed} overflow-slip cargo loads`).toBe(0);
      expect(totalDeliveries, `seed ${seed} cargo deliveries`).toBeGreaterThanOrEqual(80);
      expect(offshoreDeliveries, `seed ${seed} offshore destination cargo deliveries`).toBe(0);
      expect(simN.marine.unberthedCargoUnloads, `seed ${seed} unberthedCargoUnloads`).toBe(0);
      const vapStopsSum = simN.marine.vessels.filter((v) => v.kind === 'vaporetto').reduce((s, v) => s + v.stopsCompleted, 0);
      expect(vapStopsSum, `seed ${seed} Inspector vaporetto stops match dock callbacks`).toBe(vapCallbacks);
      expect(simN.marine.maxWaitSeconds, `seed ${seed} maxWait`).toBeLessThan(180);
      expect(simN.marine.maxYieldSeconds, `seed ${seed} maxYield`).toBeLessThan(180);
      expect(simN.marine.maxStallSeconds, `seed ${seed} maxStall`).toBeLessThan(180);
      expect(simN.marine.berthCapacityViolations, `seed ${seed} berthCap`).toBe(0);
      expect(simN.marine.unberthedCargoLoads, `seed ${seed} unberthedCargo`).toBe(0);
      expect(simN.marine.actvScheduleCompletionRate(), `seed ${seed} ACTV rate`).toBeGreaterThanOrEqual(0.95);
      for (const line of ['1', '2', '4.1', '4.2'] as const) {
        expect(simN.marine.actvScheduleCompletionRate(line), `seed ${seed} line ${line}`).toBeGreaterThanOrEqual(0.95);
        const lastSec = simN.marine.lastActvCallSecByLine.get(line) ?? -1;
        expect(lastSec, `seed ${seed} line ${line} final-hour service`).toBeGreaterThanOrEqual(14_400);
        expect(lastSec, `seed ${seed} line ${line} final-hour service`).toBeLessThanOrEqual(18_000);
      }
    }, 120_000);
  }

  it('sustains 24-hour marine flow from the default 11:30 opening with zero stranded craft or rio T-junction launch deadlocks (R19)', () => {
    const WARM_UP_S = 12 * 60;
    const simDef = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - WARM_UP_S, weather: 'clear', moseMode: 'auto' });
    simDef.warmUp(WARM_UP_S - 1);
    const lastPos = new Map<number, { x: number; y: number; still: number }>();
    const prevPose = new Map<number, { x: number; y: number; h: number }>();
    const blockedLaunch = new Map<number, BlockedLaunchState>();
    let maxUnderwayStillS = 0;
    let maxBlockedLaunchS = 0;
    let subTickHullOverlaps = 0;
    let inTransitClearanceViolations = 0;
    for (let t = 0; t < 24 * 3600; t += 1) {
      prevPose.clear();
      for (const v of simDef.marine.vessels) prevPose.set(v.id, { x: v.x, y: v.y, h: v.heading });
      simDef.step();
      const lvl = simDef.tide.lagoonLevelM;
      subTickHullOverlaps += countSubTickHullOverlaps(simDef.marine.vessels, prevPose, t < 600);
      for (const v of simDef.marine.vessels) {
        if (v.state === 'underway' && v.routeIndex < v.route.length) {
          const ed = v.route[v.routeIndex].edge;
          if (ed.clearance < 50 && ed.clearance - lvl < specFor(v.kind).airDraftM + 0.15 - 1e-6) {
            inTransitClearanceViolations += 1;
          }
        }
        const bl = trackDockedBlockedLaunch(v, blockedLaunch);
        if (bl > maxBlockedLaunchS) maxBlockedLaunchS = bl;
        if (v.state === 'underway' || v.state === 'waiting-rio') {
          const prev = lastPos.get(v.id);
          if (prev && Math.hypot(v.x - prev.x, v.y - prev.y) < 0.05) {
            prev.still += 1;
            if (prev.still > maxUnderwayStillS) maxUnderwayStillS = prev.still;
          } else {
            lastPos.set(v.id, { x: v.x, y: v.y, still: 0 });
          }
        } else {
          lastPos.delete(v.id);
        }
      }
    }
    expect(simDef.marine.totalCollisions, '11:30 opening collisions').toBe(0);
    expect(subTickHullOverlaps, '11:30 opening zero 60 Hz sub-tick interpolated vessel hull overlaps (R20)').toBe(0);
    expect(simDef.marine.clearanceViolations, '11:30 opening clearance').toBe(0);
    expect(inTransitClearanceViolations, '11:30 opening in-transit every-tick bridge clearance >= 150 mm (R20)').toBe(0);
    expect(simDef.marine.berthCapacityViolations, '11:30 opening berthCap').toBe(0);
    expect(simDef.marine.maxWaitSeconds, '11:30 opening maxWait').toBeLessThan(180);
    expect(maxBlockedLaunchS, '11:30 opening max docked legal-launch blocked seconds < 180 s (R20)').toBeLessThan(180);
    expect(simDef.marine.maxYieldSeconds, '11:30 opening maxYield').toBeLessThan(180);
    expect(simDef.marine.maxStallSeconds, '11:30 opening maxStall').toBeLessThan(180);
    expect(maxUnderwayStillS, '11:30 opening max stationary underway seconds').toBeLessThan(180);
    expect(simDef.marine.actvScheduleCompletionRate(), '11:30 opening ACTV rate').toBeGreaterThanOrEqual(0.95);
    for (const line of ['1', '2', '4.1', '4.2'] as const) {
      expect(simDef.marine.actvScheduleCompletionRate(line), `11:30 opening line ${line}`).toBeGreaterThanOrEqual(0.95);
    }
  }, 120_000);

  it('frees a gondola turned back at a rio mouth beside a gondola waiting to go up the same rio (node 230 rio-mouth cycle)', () => {
    // Node 230 joins three single-direction rii. With e237 and e398 closed, a gondola that came down Rio de la Veste (e269)
    // toward e237 is turned back up e269 at the node, beside a gondola waiting there to go up it: seed 42's state at 10:32:22,
    // when the rising tide had closed e237. Swinging round sweeps the waiting gondola, and that one can only leave through
    // the junction zone and rio lock the turning one holds, so each waits for the other. Both must get away up the rio.
    const rSim = new Sim(layout, { seed: 19, startTime: 10.5 * 3600, weather: 'clear', moseMode: 'auto' });
    const net = rSim.marine.net;
    const priv = rSim.marine as unknown as {
      nodeZone: Int32Array;
      releaseBerthSlot: (v: unknown) => void;
      tryAcquireJunction: (v: unknown, zoneId: number, exitDe: unknown) => boolean;
      acquireRioLock: (v: unknown, de: unknown) => boolean;
    };
    const N = 230;
    const arm = (edgeId: number) => net.adj[N].find((d) => d.edgeId === edgeId)!;
    rSim.marine.closedEdges.add(arm(237).edgeId);
    rSim.marine.closedEdges.add(arm(398).edgeId);
    const [turner, waiter] = rSim.marine.vessels.filter((v) => v.kind === 'gondola');
    const gSpec = specFor('gondola');
    const home = net.stazioById.get(waiter.homeId)!.canalNode;
    const legHome = () => net.findRoute(N, home, { airDraftM: gSpec.airDraftM, beamM: gSpec.beamM, lagoonLevelM: rSim.tide.lagoonLevelM, preferRio: true, closedEdges: rSim.marine.closedEdges })!;
    // The turner, as seed 42's v40: on e269 at s 0 but 1.1 m past the node point, still facing down the rio it came down,
    // holding the junction zone and the rio lock, its leg running on up e269 to the waiter's stazio.
    priv.releaseBerthSlot(turner);
    Object.assign(turner, { state: 'underway', nodeId: N, x: 72.93, y: -483.92, heading: 3.214, route: legHome(), routeIndex: 0, edgeProgressM: 0, dwellRemainingS: 0, idleGlideTarget: null });
    expect(turner.route[0].edgeId, 'the only way out of node 230 is up e269').toBe(269);
    expect(priv.tryAcquireJunction(turner, priv.nodeZone[N], turner.route[0]), 'turner holds the junction zone').toBe(true);
    expect(priv.acquireRioLock(turner, turner.route[0]), 'turner holds the rio lock').toBe(true);
    // The waiter, as seed 42's v24: waiting at node 230 to go home up e269, pulled aside north of the mouth.
    priv.releaseBerthSlot(waiter);
    Object.assign(waiter, { state: 'waiting-rio', nodeId: N, x: 71.5, y: -479.9, heading: 0.07, route: legHome(), routeIndex: 0, edgeProgressM: 0, dwellRemainingS: 0, idleGlideTarget: null, waitSeconds: 0 });
    const awayUpRio = (v: typeof turner): boolean => {
      if (v.state !== 'underway' || v.mergingOntoLane) return false;
      const i = v.route.findIndex((d) => d.edgeId === 269 && d.from === N);
      return i >= 0 && (v.routeIndex > i || (v.routeIndex === i && v.edgeProgressM >= 20));
    };
    let heldAtMouth = false;
    let turnerAway = -1;
    let waiterAway = -1;
    let subTickHullOverlaps = 0;
    const prevPose = new Map<number, { x: number; y: number; h: number }>();
    for (let t = 1; t <= 300 && (turnerAway < 0 || waiterAway < 0); t += 1) {
      prevPose.clear();
      for (const v of rSim.marine.vessels) prevPose.set(v.id, { x: v.x, y: v.y, h: v.heading });
      rSim.step();
      subTickHullOverlaps += countSubTickHullOverlaps(rSim.marine.vessels, prevPose, true);
      const de = turner.route[turner.routeIndex];
      if (turner.yieldingTo === waiter.id && de?.edgeId === 269 && de.from === N) heldAtMouth = true;
      if (turnerAway < 0 && awayUpRio(turner)) turnerAway = t;
      if (waiterAway < 0 && awayUpRio(waiter)) waiterAway = t;
    }
    expect(heldAtMouth, 'the turned-back gondola is held at the mouth by the waiting one (the cycle forms)').toBe(true);
    expect(turnerAway, 'the turned-back gondola gets away up the rio').toBeGreaterThan(0);
    expect(waiterAway, 'the waiting gondola gets away up the rio').toBeGreaterThan(0);
    expect(Math.max(turnerAway, waiterAway), 'both away up the rio within 180 s').toBeLessThan(180);
    expect(subTickHullOverlaps, 'zero 60 Hz sub-tick hull overlaps').toBe(0);
    expect(rSim.marine.totalCollisions, 'collisions').toBe(0);
  }, 60_000);

  it('keeps angle interpolation parity at +-pi and catches route-clearing launch-denial loops (R22)', () => {
    expect(lerpAngle(0, -Math.PI, 0.5)).toBeCloseTo(Math.PI / 2, 10);
    expect(lerpAngle(0.7, 0.7 - Math.PI, 0.5)).toBeCloseTo(0.7 + Math.PI / 2, 10);
    // Reproduce pre-fix Veritas 2 #76 starvation (111 denials over 331 s where each denial cleared `route = []` and reset `dwellRemainingS = 3`)
    const tracker = new Map<number, BlockedLaunchState>();
    const v = {
      id: 76,
      kind: 'wasteBarge',
      state: 'docked',
      nodeId: 12,
      route: [] as unknown[],
      dwellRemainingS: 1,
      berthSlotId: 10,
      stopsCompleted: 4,
      idleGlideTarget: null,
    };
    let peak = 0;
    trackDockedBlockedLaunch(v, tracker);
    for (let sec = 0; sec < 333; sec += 1) {
      v.dwellRemainingS = sec % 3 === 0 ? 3 : 3 - (sec % 3);
      const cur = trackDockedBlockedLaunch(v, tracker);
      if (cur > peak) peak = cur;
    }
    expect(peak, 'route-clearing retry-backoff loop must trip < 180 s gate').toBeGreaterThanOrEqual(331);
  });

  it('decouples 10 Hz physical vessel & pedestrian movement from 1 Hz strategy with exact determinism and zero mid-substep OBB overlaps (M4)', () => {
    expect(CONFIG.dt).toBe(1.0);
    expect(CONFIG.dtMove).toBe(0.1);
    expect(CONFIG.moveSubsteps).toBe(10);

    // 1. Exact bit-for-bit parity between 10x stepMove() and step() across 400 s on seeds 7 & 19 (catches mid-second hail & sub-9 boarding sync defects)
    let simA!: Sim;
    for (const seed of [7, 19] as const) {
      const a = new Sim(layout, { seed, startTime: 11.5 * 3600 });
      const b = new Sim(layout, { seed, startTime: 11.5 * 3600 });
      a.warmUp(60);
      b.warmUp(60);
      expect(a.checksum(), `seed ${seed} initial checksum`).toBe(b.checksum());

      for (let s = 1; s <= 400; s += 1) {
        for (let k = 0; k < CONFIG.moveSubsteps; k += 1) a.stepMove();
        b.step();
        if (s % 20 === 0 || s === 400) {
          expect(a.marine.checksum(), `seed ${seed} s=${s} marine checksum`).toBe(b.marine.checksum());
          expect(a.people.checksum(), `seed ${seed} s=${s} people checksum`).toBe(b.people.checksum());
          expect(a.economy.checksum(), `seed ${seed} s=${s} economy checksum`).toBe(b.economy.checksum());
          expect(a.checksum(), `seed ${seed} s=${s} full checksum`).toBe(b.checksum());
        }
      }
      expect(a.steps).toBe(b.steps);
      expect(a.moveSteps).toBe(b.moveSteps);
      expect(a.time).toBe(b.time);
      expect(a.marine.vessels.length).toBe(b.marine.vessels.length);
      for (let i = 0; i < a.marine.vessels.length; i += 1) {
        expect(a.marine.vessels[i].x).toBe(b.marine.vessels[i].x);
        expect(a.marine.vessels[i].y).toBe(b.marine.vessels[i].y);
        expect(a.marine.vessels[i].heading).toBe(b.marine.vessels[i].heading);
      }
      if (seed === 7) simA = a;
    }

    // 2. Live 10 Hz physical kinematics check over 300 s (3,000 movement sub-steps) at busy midday
    let maxVesselStepExcess = 0;
    let substepObbOverlaps = 0;
    let substep60HzOverlaps = 0;
    let maxPedHorizStep = 0;
    let maxPedVertStep = 0;
    let maxPedArchStep = 0;
    let pedStepCount = 0;
    let movingVesselSubsteps = 0;
    let corruptRouteIndices = 0;
    const prevVessel = new Map<number, { x: number; y: number; h: number }>();
    const prevPed = new Map<number, { x: number; y: number; z: number; state: string; edgeIdx: number }>();

    for (let step = 0; step < 3000; step += 1) {
      prevVessel.clear();
      for (const v of simA.marine.vessels) prevVessel.set(v.id, { x: v.x, y: v.y, h: v.heading });
      prevPed.clear();
      for (const p of simA.people.people) {
        if (p.state === 'walking' || p.state === 'porter-to-wharf' || p.state === 'porter-delivering') {
          const edgeIdx = p.pathIdx < p.path.length ? p.path[p.pathIdx] : -1;
          prevPed.set(p.id, { x: p.x, y: p.y, z: p.z, state: p.state, edgeIdx });
        }
      }

      simA.stepMove();

      // Vessel 10 Hz step bound & pairwise OBB overlap audit
      const vessels = simA.marine.vessels;
      const curMag = Math.abs(simA.tide.currentSpeedMs);
      for (let i = 0; i < vessels.length; i += 1) {
        const v = vessels[i];
        if (v.state === 'underway' && v.routeIndex > v.route.length) corruptRouteIndices += 1;
        const pv = prevVessel.get(v.id)!;
        const spec = specFor(v.kind);
        const d = Math.hypot(v.x - pv.x, v.y - pv.y);
        if (d > 0.05) movingVesselSubsteps += 1;
        const cap = (spec.maxSpeedMs + curMag) * CONFIG.dtMove + 0.005;
        if (d > cap && d - cap > maxVesselStepExcess) maxVesselStepExcess = d - cap;
        for (let j = i + 1; j < vessels.length; j += 1) {
          const u = vessels[j];
          if (Math.abs(v.x - u.x) > 32 || Math.abs(v.y - u.y) > 32) continue;
          const su = specFor(u.kind);
          if (hullsOverlap(v.x, v.y, v.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0)) {
            substepObbOverlaps += 1;
          }
        }
      }
      if (step < 600) {
        substep60HzOverlaps += countSubTickHullOverlaps(vessels, prevVessel, false);
      }

      // Pedestrian 10 Hz step bound (<= 0.20 m horizontally; <= 0.14 m vertically along active bridge arches)
      for (const p of simA.people.people) {
        if (p.state !== 'walking' && p.state !== 'porter-to-wharf' && p.state !== 'porter-delivering') continue;
        const pp = prevPed.get(p.id);
        if (!pp || pp.state !== p.state) continue;
        const curEdgeIdx = p.pathIdx < p.path.length ? p.path[p.pathIdx] : -1;
        const dh = Math.hypot(p.x - pp.x, p.y - pp.y);
        const dz = Math.abs(p.z - pp.z);
        if (dh > maxPedHorizStep) maxPedHorizStep = dh;
        if (dz > maxPedVertStep) maxPedVertStep = dz;
        if (curEdgeIdx >= 0 && curEdgeIdx === pp.edgeIdx && layout.streets.edges[curEdgeIdx]?.kind === 'bridge' && pp.z > 1.5 && p.z > 1.5) {
          if (dz > maxPedArchStep) maxPedArchStep = dz;
        }
        if (dh > 0.02) pedStepCount += 1;
      }
    }

    expect(corruptRouteIndices, 'zero stale subPlan routeIndex corruptions across 3,000 10 Hz sub-steps').toBe(0);
    expect(movingVesselSubsteps, 'vessels physically move across 10 Hz sub-steps').toBeGreaterThan(20_000);
    expect(pedStepCount, 'pedestrians physically walk across 10 Hz sub-steps').toBeGreaterThan(100_000);
    expect(maxVesselStepExcess, 'every 0.1 s vessel sub-step <= spec.maxSpeedMs * 0.1 s').toBe(0);
    expect(substepObbOverlaps, 'zero vessel OBB overlaps across all 3,000 10 Hz sub-steps').toBe(0);
    expect(substep60HzOverlaps, 'zero 60 Hz interpolated overlaps across 10 Hz sub-steps').toBe(0);
    expect(maxPedHorizStep, 'every 0.1 s pedestrian step <= 0.20 m horizontally').toBeLessThanOrEqual(0.20);
    expect(maxPedArchStep, 'every 0.1 s intra-bridge arch climb <= 0.30 m (vs 1.7 m at 1 Hz)').toBeLessThanOrEqual(0.30);
    expect(maxPedVertStep, 'every 0.1 s pedestrian vertical step <= 0.65 m even across abutments').toBeLessThanOrEqual(0.65);
  });
});
