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

const PONTOON_CACHE = new WeakMap<Canals, readonly PontoonPose[]>();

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

function starboardOffsetForEdge(e: CanalEdge): number {
  if (e.width < 18) return 0;
  return Math.min(8.0, Math.max(2.6, e.width * 0.22));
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
  const cached = PONTOON_CACHE.get(canals);
  if (cached) return cached;

  // Build fast bbox-filtered island/cutout/building predicates
  const ringBox = (ring: readonly number[]) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const x = ring[i], y = ring[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    return { ring, x0, y0, x1, y1 };
  };
  const islands = land.islands.map((isl) => ({
    outer: ringBox(isl.poly.outer),
    holes: (isl.poly.holes ?? []).map(ringBox),
  }));
  const cutouts = land.canalCutouts.map((c) => ({
    outer: ringBox(c.outer),
    holes: (c.holes ?? []).map(ringBox),
  }));
  const inBoxed = (x: number, y: number, b: { ring: readonly number[]; x0: number; y0: number; x1: number; y1: number }) =>
    x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 && pointInFlatRing(x, y, b.ring);
  const bldgBoxes = (buildings ?? []).map((b) => ringBox(b.poly));

  // Sample every canal travel lane (both starboard lanes AND central median band on two-way canals)
  const lanes: { x: number; y: number; h: number; len: number; beam: number }[] = [];
  for (const e of canals.edges) {
    const st = starboardOffsetForEdge(e);
    const len = e.width >= 18 ? 23.8 : 13.8;
    const beam = e.width >= 18 ? 4.6 : 3.4;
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

  // Adjacency for finding canal orientation at each pier node
  const adj: { e: CanalEdge; rev: boolean }[][] = Array.from({ length: canals.nodes.length }, () => []);
  for (const e of canals.edges) {
    adj[e.a]?.push({ e, rev: false });
    adj[e.b]?.push({ e, rev: true });
  }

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

    const nearLanes = lanes.filter((l) => Math.abs(l.x - pier.x) < 115 && Math.abs(l.y - pier.y) < 115);
    const nearBldgs = bldgBoxes.filter(
      (b) => pier.x >= b.x0 - 105 && pier.x <= b.x1 + 105 && pier.y >= b.y0 - 105 && pier.y <= b.y1 + 105,
    );
    const nearIslands = islands.filter(
      (isl) => pier.x >= isl.outer.x0 - 115 && pier.x <= isl.outer.x1 + 115 && pier.y >= isl.outer.y0 - 115 && pier.y <= isl.outer.y1 + 115,
    );
    const nearCutouts = cutouts.filter(
      (c) => pier.x >= c.outer.x0 - 115 && pier.x <= c.outer.x1 + 115 && pier.y >= c.outer.y0 - 115 && pier.y <= c.outer.y1 + 115,
    );
    // Find nearest solid embankment shoreline point `(shoreX, shoreY)` so wide-basin piers
    // (Vallaresso, San Zaccaria, Palanca, Zattere, Fondamente Nove) snap flush onto their real quay!
    let shoreX = pier.x;
    let shoreY = pier.y;
    let shoreDist = Infinity;
    const scanRingShore = (ring: readonly number[]): void => {
      for (let i = 0; i < ring.length; i += 2) {
        const j = (i + 2) % ring.length;
        const ax = ring[i];
        const ay = ring[i + 1];
        const bx = ring[j];
        const by = ring[j + 1];
        if (Math.min(ax, bx) > pier.x + 85 || Math.max(ax, bx) < pier.x - 85) continue;
        if (Math.min(ay, by) > pier.y + 85 || Math.max(ay, by) < pier.y - 85) continue;
        const hit = closestOnSegment([pier.x, pier.y], [ax, ay], [bx, by]);
        if (hit.distance < shoreDist) {
          shoreDist = hit.distance;
          shoreX = hit.point[0];
          shoreY = hit.point[1];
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
    const inBldg = (x: number, y: number): boolean => nearBldgs.some((b) => inBoxed(x, y, b));

    // Helper: check if a candidate pontoon pose clears all lanes, buildings, and already-placed pontoons
    const poseOk = (x: number, y: number, h: number): boolean => {
      const cH = Math.cos(h);
      const sH = Math.sin(h);
      for (const dl of [-PONTOON_LENGTH_M * 0.5, 0, PONTOON_LENGTH_M * 0.5]) {
        for (const dw of [-PONTOON_WIDTH_M * 0.5, 0, PONTOON_WIDTH_M * 0.5]) {
          if (inBldg(x + cH * dl - sH * dw, y + sH * dl + cH * dw)) return false;
        }
      }
      for (let i = 0; i < nearLanes.length; i += 1) {
        const l = nearLanes[i];
        if (Math.abs(x - l.x) > 36 || Math.abs(y - l.y) > 36) continue;
        if (obbOverlap(x, y, h, PONTOON_LENGTH_M, PONTOON_WIDTH_M, l.x, l.y, l.h, l.len, l.beam, 0.85)) return false;
      }
      for (let i = 0; i < poses.length; i += 1) {
        const o = poses[i];
        if (Math.abs(x - o.x) > 20 || Math.abs(y - o.y) > 20) continue;
        if (obbOverlap(x, y, h, PONTOON_LENGTH_M, PONTOON_WIDTH_M, o.x, o.y, o.heading, o.lengthM, o.widthM, 0.5)) {
          return false;
        }
      }
      return true;
    };

    // Search quay-parallel orientations around (pier.x, pier.y) so EVERY pontoon lies flush along the stone embankment
    // (back edge against stone, front edge in open water — protruding only ~3 m, NEVER sticking out like a finger blocking berths!).
    const cn = canals.nodes[pier.canalNode];
    const peelGoal =
      inc.length === 1
        ? canals.nodes[bestEdge.rev ? bestEdge.e.a : bestEdge.e.b]
        : cn;
    const tx0 = Math.cos(baseH);
    const ty0 = Math.sin(baseH);
    const nx0 = -ty0;
    const ny0 = tx0;
    const headings = Array.from({ length: 12 }, (_, k) => (k * Math.PI) / 12);

    let bestQuay: { x: number; y: number; h: number; score: number } | null = null;
    let bestAny: { x: number; y: number; h: number; score: number } | null = null;
    const searchCenters: [number, number, number][] = [[pier.x, pier.y, 28]];
    if (shoreDist < 75 && shoreDist > 4) {
      searchCenters.push([shoreX, shoreY, 78]);
    }
    for (const [cx0, cy0, maxFromPier] of searchCenters) {
      for (let along = -26; along <= 26; along += 2.0) {
        for (let perp = -18; perp <= 18; perp += 1.5) {
          const x = cx0 + tx0 * along + nx0 * perp;
          const y = cy0 + ty0 * along + ny0 * perp;
          const distPier = Math.hypot(x - pier.x, y - pier.y);
          if (distPier > maxFromPier) continue;
          const centerWet = !isSolidLocal(x, y);
          for (let hi = 0; hi < headings.length; hi += 1) {
            const h = headings[hi];
            if (!poseOk(x, y, h)) continue;
            const cH = Math.cos(h);
            const sH = Math.sin(h);
            const bx = -sH;
            const by = cH;
            // Count how cleanly one long edge hugs the stone quay while the opposite long edge faces open water!
            let posSolid = 0;
            let negSolid = 0;
            let posWater = 0;
            let negWater = 0;
            for (const dl of [-4.5, 0, 4.5]) {
              if (isSolidLocal(x + cH * dl + bx * 2.3, y + sH * dl + by * 2.3)) posSolid += 1;
              else posWater += 1;
              if (isSolidLocal(x + cH * dl - bx * 2.3, y + sH * dl - by * 2.3)) negSolid += 1;
              else negWater += 1;
            }
            // Flush along quay = 3/3 solid on one flank AND 3/3 open water on the opposite flank!
            const flushQuay = (posSolid === 3 && negWater === 3) || (negSolid === 3 && posWater === 3);
            const partialQuay = (posSolid >= 2 && negWater === 3) || (negSolid >= 2 && posWater === 3);
            // Also check that the waterward side has open water 5.2 m out (so a 23.8 m vaporetto moors cleanly alongside!)
            const waterDir = posSolid >= negSolid ? -1 : 1;
            let berthOpen = true;
            for (const dl of [-10, 0, 10]) {
              const vx = x + cH * dl + bx * waterDir * 5.2;
              const vy = y + sH * dl + by * waterDir * 5.2;
              if (isSolidLocal(vx, vy)) {
                berthOpen = false;
                break;
              }
            }
            const distGoal = Math.hypot(x - peelGoal.x, y - peelGoal.y);
            const pierToGoal = Math.hypot(pier.x - peelGoal.x, pier.y - peelGoal.y);
            const seawardPenalty = distGoal < pierToGoal - 3.5 ? 25 : 0;
            const score =
              distPier +
              (centerWet ? 0 : 12) +
              (flushQuay ? -45 : partialQuay ? -22 : 10) +
              (berthOpen ? -15 : 15) +
              seawardPenalty;
            if ((flushQuay || partialQuay) && (!bestQuay || score < bestQuay.score)) {
              bestQuay = { x, y, h, score };
            }
            if (!bestAny || score < bestAny.score) {
              bestAny = { x, y, h, score };
            }
          }
        }
      }
    }
    const best = bestQuay ?? bestAny;
    poses.push({
      pierId: pier.id,
      canalNode: pier.canalNode,
      x: best ? best.x : pier.x,
      y: best ? best.y : pier.y,
      heading: best ? best.h : baseH,
      lengthM: PONTOON_LENGTH_M,
      widthM: PONTOON_WIDTH_M,
    });
  }

  PONTOON_CACHE.set(canals, poses);
  return poses;
}
