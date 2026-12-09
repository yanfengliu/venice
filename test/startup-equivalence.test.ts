// Start-up equivalence. The start-up speed work (street path search, pontoon placement, lane sampling, the berth,
// rail and shore-distance indexes) must not change a single simulation result, so this file pins the results of the
// simulation as it was before that work and checks every index against the plain scan it replaced.
//
// How the pinned values were derived: from the unmodified simulation at commit 107b3ce (the parent of the start-up
// work), by running the app's own start sequence (src/app/main.ts, createSimAt) for each seed, clock and weather:
//   new Sim(layout, { seed, startTime: clock - 12 min, weather, moseMode: 'auto' })
//   warmUp(12 * 60 - 1), then moveSubsteps - 1 x stepMove(false), then stepMove()   -> checksum A
//   3,600 x step()                                                                   -> checksum B
// The same run also compared full dumps of every vessel, person, business and tide field at both points.
// If one of these values changes, the simulation changed; do not update a value to make the test pass.

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  alongFlatPolyline,
  alongIndexedPolyline,
  bridgeArchOffset,
  hypot2,
  indexFlatPolyline,
  POLYLINE_SAMPLE,
} from '../src/shared/geo.ts';
import type { Streets } from '../src/shared/layout.ts';
import { resolvePontoons, vaporettoHullPontoonDistance, vaporettoHullPontoonGapExceeds } from '../src/shared/pontoons.ts';
import { clamp } from '../src/sim/behaviour/geometry.ts';
import { DEFERRED_PATH, WalkNet } from '../src/sim/city/walk-net.ts';
import { CONFIG } from '../src/sim/config.ts';
import { CanalNet, type DirectedEdge } from '../src/sim/marine/net.ts';
import { Rng } from '../src/sim/rng.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

type Weather = 'clear' | 'acqua-alta';

/** [seed, clock label, clock in seconds of day, weather, checksum A, checksum B] from commit 107b3ce. */
const PINNED: readonly (readonly [number, string, number, Weather, number, number])[] = [
  [7, '11:30', 11.5 * 3600, 'clear', 4168991756, 4041345809],
  [7, '11:30', 11.5 * 3600, 'acqua-alta', 1878682289, 580944313],
  [7, '08:30', 8.5 * 3600, 'clear', 650488256, 4011626373],
  [7, '08:30', 8.5 * 3600, 'acqua-alta', 2781305509, 2378523189],
  [7, '19:00', 19 * 3600, 'clear', 1488363082, 4028785318],
  [7, '19:00', 19 * 3600, 'acqua-alta', 4285124366, 658655238],
  [1, '11:30', 11.5 * 3600, 'clear', 3652122953, 3627655298],
  [1, '11:30', 11.5 * 3600, 'acqua-alta', 1030161982, 3989636594],
  [1, '08:30', 8.5 * 3600, 'clear', 1172540062, 3055793659],
  [1, '08:30', 8.5 * 3600, 'acqua-alta', 3030288978, 4004355611],
  [1, '19:00', 19 * 3600, 'clear', 920089823, 3772105887],
  [1, '19:00', 19 * 3600, 'acqua-alta', 3807398732, 4126250098],
  [2, '11:30', 11.5 * 3600, 'clear', 3135775730, 994559688],
  [2, '11:30', 11.5 * 3600, 'acqua-alta', 2465233603, 2954047125],
  [2, '08:30', 8.5 * 3600, 'clear', 772152999, 3852141138],
  [2, '08:30', 8.5 * 3600, 'acqua-alta', 2999155344, 1164914945],
  [2, '19:00', 19 * 3600, 'clear', 980779433, 594328478],
  [2, '19:00', 19 * 3600, 'acqua-alta', 3756364571, 3789172975],
  [3, '11:30', 11.5 * 3600, 'clear', 1943637264, 3866319328],
  [3, '11:30', 11.5 * 3600, 'acqua-alta', 3056674097, 2821732312],
  [3, '08:30', 8.5 * 3600, 'clear', 3610999935, 3559171809],
  [3, '08:30', 8.5 * 3600, 'acqua-alta', 3993179505, 2377585357],
  [3, '19:00', 19 * 3600, 'clear', 3173274664, 1244243895],
  [3, '19:00', 19 * 3600, 'acqua-alta', 1820903932, 1056646581],
];

/** Also from commit 107b3ce: sha256 of JSON.stringify of the 29 pontoon poses and of the 224 berth slots, and the
 *  checksum of a freshly constructed seed 7 / 11:18 / clear simulation. */
const PINNED_PONTOONS_SHA = '11e848f4eef0a3bbc0163d96b21e461315c3f3770f04a1b6d41c81b50988d10a';
const PINNED_BERTH_SLOTS_SHA = 'ee642fe8c531a8d18421a9299b6eb0dc899ea5af50cd79062747145e3644d091';
const PINNED_CONSTRUCTED_CHECKSUM = 865346618;

const WARM_S = 12 * 60;
const sha = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The app's start sequence (src/app/main.ts, createSimAt). */
function startedSim(layout: Awaited<ReturnType<typeof loadDiskLayout>>, seed: number, clockS: number, weather: Weather): Sim {
  const sim = new Sim(layout, { seed, startTime: clockS - WARM_S, weather, moseMode: 'auto' });
  sim.warmUp(WARM_S - 1);
  for (let k = 0; k < CONFIG.moveSubsteps - 1; k += 1) sim.stepMove(false);
  sim.stepMove();
  return sim;
}

describe('start-up results stay those of the simulation before the start-up speed work', async () => {
  const layout = await loadDiskLayout();

  it.each(PINNED)('seed %i at %s (%s s) in %s: checksum after start-up and after 3,600 more steps', (seed, _label, clockS, weather, a, b) => {
    const sim = startedSim(layout, seed, clockS, weather);
    expect(sim.checksum()).toBe(a);
    for (let k = 0; k < 3600; k += 1) sim.step();
    expect(sim.checksum()).toBe(b);
  });

  it('places the same pontoons and berth slots and constructs the same simulation', () => {
    const pontoons = resolvePontoons(layout.canals, layout.land, layout.buildings);
    expect(pontoons.length).toBe(29);
    expect(sha(pontoons)).toBe(PINNED_PONTOONS_SHA);
    // A second caller gets the first caller's result, not a second computation.
    expect(resolvePontoons(layout.canals, layout.land, layout.buildings)).toBe(pontoons);
    const sim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - WARM_S, weather: 'clear', moseMode: 'auto' });
    const slots = (sim.marine as unknown as { allBerthSlots: unknown[] }).allBerthSlots;
    expect(slots.length).toBe(224);
    expect(sha(slots)).toBe(PINNED_BERTH_SLOTS_SHA);
    expect(sim.checksum()).toBe(PINNED_CONSTRUCTED_CHECKSUM);
  });
});

describe('each start-up index gives the answer of the plain computation it replaced', async () => {
  const layout = await loadDiskLayout();
  const same = (got: number, want: number): boolean => Object.is(got, want);

  it('hypot2 returns the bits of Math.hypot for two arguments', () => {
    const rng = new Rng(20261208);
    const specials = [0, -0, 1, -1, NaN, Infinity, -Infinity, Number.MIN_VALUE, Number.MAX_VALUE, 2 ** -1022, 2 ** 1023, 1e-320, 3, 4, 1e154, 1e-154, 1.5e308];
    let bad = 0;
    for (const a of specials) {
      for (const b of specials) {
        if (!same(hypot2(a, b), Math.hypot(a, b))) bad += 1;
      }
    }
    for (let i = 0; i < 200_000; i += 1) {
      // Magnitudes over the whole exponent range, then the range the simulation uses (metres across the lagoon).
      const wide = i % 2 === 0;
      const a = (rng.next() - 0.5) * (wide ? 2 ** rng.int(-1070, 1020) : 8000);
      const b = (rng.next() - 0.5) * (wide ? 2 ** rng.int(-1070, 1020) : 8000);
      if (!same(hypot2(a, b), Math.hypot(a, b))) bad += 1;
    }
    expect(bad).toBe(0);
  });

  it('samples canal centrelines and lanes exactly as the unindexed polyline walk did', () => {
    const rng = new Rng(11);
    const net = new CanalNet(layout.canals);
    // The lane sampler as it was at commit 107b3ce.
    const reference = (de: DirectedEdge, sAlong: number, starboardOffsetM: number): { x: number; y: number; heading: number } => {
      const pts = de.edge.pts;
      const len = de.edge.length;
      const rawS = de.reversed ? Math.max(0, len - sAlong) : Math.min(len, sAlong);
      const sample = alongFlatPolyline(pts, rawS);
      const pBack = alongFlatPolyline(pts, Math.max(0, rawS - 10));
      const pFwd = alongFlatPolyline(pts, Math.min(len, rawS + 10));
      const dx = pFwd.x - pBack.x;
      const dy = pFwd.y - pBack.y;
      const rawH = dx * dx + dy * dy > 1e-4 ? Math.atan2(dy, dx) : sample.heading;
      const heading = de.reversed ? Math.atan2(-Math.sin(rawH), -Math.cos(rawH)) : rawH;
      const sx = Math.sin(heading);
      const sy = -Math.cos(heading);
      return { x: sample.x + sx * starboardOffsetM, y: sample.y + sy * starboardOffsetM, heading };
    };
    let bad = 0;
    let checked = 0;
    for (const e of layout.canals.edges) {
      const index = indexFlatPolyline(e.pts);
      for (const s of [0, -3, e.length, e.length + 5, e.length * 0.5, NaN, Infinity, rng.range(0, e.length), rng.range(0, e.length)]) {
        const want = alongFlatPolyline(e.pts, s);
        alongIndexedPolyline(index, s);
        checked += 1;
        if (!same(POLYLINE_SAMPLE.x, want.x) || !same(POLYLINE_SAMPLE.y, want.y) || !same(POLYLINE_SAMPLE.heading, want.heading)) bad += 1;
      }
    }
    // Runs of calls like the simulation's: the same point with several lateral offsets, then another point or edge.
    const edges = layout.canals.edges;
    for (let i = 0; i < 40_000; i += 1) {
      const e = edges[rng.int(0, edges.length - 1)];
      const reversed = rng.chance(0.5);
      const de: DirectedEdge = { edgeId: e.id, from: reversed ? e.b : e.a, to: reversed ? e.a : e.b, reversed, edge: e };
      const s = rng.chance(0.1) ? [0, e.length, -1, e.length + 2][rng.int(0, 3)] : rng.range(0, e.length);
      for (const off of [0, rng.range(-20, 20), 4.2, -4.2]) {
        const got = net.sampleDirected(de, s, off);
        const want = reference(de, s, off);
        checked += 1;
        if (!same(got.x, want.x) || !same(got.y, want.y) || !same(got.heading, want.heading)) bad += 1;
      }
    }
    expect(checked).toBeGreaterThan(160_000);
    expect(bad).toBe(0);
  });

  /** The street A* as it was at commit 107b3ce (array-of-objects adjacency, swap-based heap, Math.hypot). */
  function referencePath(
    net: WalkNet,
    streets: Streets,
    startNode: number,
    endNode: number,
    avoidFlood: boolean,
    lagoonLevelM: number,
    passerelleDeployed: boolean,
  ): number[] | null {
    if (startNode === endNode) return [];
    if (!net.sameIsland(startNode, endNode)) return null;
    const floodCosts = avoidFlood && lagoonLevelM > 0.78;
    const n = streets.nodes.length / 3;
    const dist = new Float64Array(n);
    const prevNode = new Int32Array(n);
    const prevEdge = new Int32Array(n);
    const seen = new Uint8Array(n);
    const closed = new Uint8Array(n);
    const heapN: number[] = [startNode];
    const heapF: number[] = [0];
    const nodes = streets.nodes;
    const endX = nodes[endNode * 3];
    const endY = nodes[endNode * 3 + 1];
    seen[startNode] = 1;
    dist[startNode] = 0;
    prevNode[startNode] = -1;
    let heapLen = 1;
    let expanded = 0;
    const MAX_EXPAND = n + 64;
    while (heapLen > 0 && expanded < MAX_EXPAND) {
      const u = heapN[0];
      heapLen -= 1;
      if (heapLen > 0) {
        heapN[0] = heapN[heapLen];
        heapF[0] = heapF[heapLen];
        let i = 0;
        for (;;) {
          let best = i;
          const l = (i << 1) + 1;
          const r = l + 1;
          if (l < heapLen && heapF[l] < heapF[best]) best = l;
          if (r < heapLen && heapF[r] < heapF[best]) best = r;
          if (best === i) break;
          const tn = heapN[i];
          heapN[i] = heapN[best];
          heapN[best] = tn;
          const tf = heapF[i];
          heapF[i] = heapF[best];
          heapF[best] = tf;
          i = best;
        }
      }
      if (closed[u] === 1) continue;
      closed[u] = 1;
      expanded += 1;
      if (u === endNode) break;
      const du = dist[u];
      const adjU = net.adj[u];
      for (let ai = 0; ai < adjU.length; ai += 1) {
        const a = adjU[ai];
        const to = a.to;
        if (closed[to] === 1) continue;
        let cost = a.edge.length;
        if (floodCosts && net.isEdgeUnprotectedFlood(a.edgeIdx, lagoonLevelM, passerelleDeployed)) cost *= 2.8;
        const nd = du + cost;
        if (seen[to] !== 1 || nd < dist[to]) {
          seen[to] = 1;
          dist[to] = nd;
          prevNode[to] = u;
          prevEdge[to] = a.edgeIdx;
          const h = Math.hypot(nodes[to * 3] - endX, nodes[to * 3 + 1] - endY);
          let i = heapLen;
          heapLen += 1;
          heapN[i] = to;
          heapF[i] = nd + h;
          while (i > 0) {
            const p = (i - 1) >> 1;
            if (heapF[p] <= heapF[i]) break;
            const tn = heapN[p];
            heapN[p] = heapN[i];
            heapN[i] = tn;
            const tf = heapF[p];
            heapF[p] = heapF[i];
            heapF[i] = tf;
            i = p;
          }
        }
      }
    }
    if (seen[endNode] !== 1 || prevNode[endNode] === -1) return null;
    const path: number[] = [];
    let cur = endNode;
    while (cur !== startNode) {
      path.push(prevEdge[cur]);
      cur = prevNode[cur];
    }
    path.reverse();
    return path;
  }

  it('finds the same street routes as the original search, dry and flooded, direct and deferred', () => {
    const rng = new Rng(5);
    const streets = layout.streets;
    const nodeCount = streets.nodes.length / 3;
    const net = new WalkNet(streets);
    let routed = 0;
    for (let i = 0; i < 260; i += 1) {
      const a = rng.int(0, nodeCount - 1);
      const b = i % 13 === 0 ? a : rng.int(0, nodeCount - 1);
      // Dry, then three tide levels above the first flood thresholds, with and without passerelle.
      const cases: [boolean, number, boolean][] = [
        [false, 0.35, false],
        [true, 0.35, false],
        [true, 0.95, false],
        [true, 1.25, true],
        [true, 1.7, false],
      ];
      const [avoidFlood, level, passerelle] = cases[i % cases.length];
      const want = referencePath(net, streets, a, b, avoidFlood, level, passerelle);
      expect(net.findPath(a, b, avoidFlood, level, passerelle)).toEqual(want);
      if (want && want.length > 0) routed += 1;
      // Again from the cache.
      expect(net.findPath(a, b, avoidFlood, level, passerelle)).toEqual(want);
    }
    expect(routed).toBeGreaterThan(100);
    // A deferred search stands for the dry route and resolves to it, whichever call resolves it.
    const deferredNet = new WalkNet(streets);
    for (let i = 0; i < 120; i += 1) {
      const a = rng.int(0, nodeCount - 1);
      const b = rng.int(0, nodeCount - 1);
      const want = referencePath(deferredNet, streets, a, b, false, 0, false);
      const first = deferredNet.findPathDeferred(a, b);
      const resolved = i % 2 === 0 ? deferredNet.resolveDeferredPath(a, b) : deferredNet.findPath(a, b);
      expect(resolved).toEqual(want);
      if (first !== DEFERRED_PATH) expect(first).toEqual(want);
      expect(deferredNet.findPath(a, b)).toEqual(want);
    }
  });

  it('finds the same street routes when some edge lengths are not numbers (the unordered-heap path)', () => {
    const rng = new Rng(9);
    const streets: Streets = structuredClone(layout.streets);
    for (let i = 0; i < 40; i += 1) streets.edges[rng.int(0, streets.edges.length - 1)].length = NaN;
    const nodeCount = streets.nodes.length / 3;
    const net = new WalkNet(streets);
    for (let i = 0; i < 120; i += 1) {
      const a = rng.int(0, nodeCount - 1);
      const b = rng.int(0, nodeCount - 1);
      const flooded = i % 3 === 0;
      const want = referencePath(net, streets, a, b, flooded, 1.3, false);
      expect(net.findPath(a, b, flooded, 1.3, false)).toEqual(want);
    }
  });

  it('decides the pontoon gap limit exactly as measuring the gap and comparing does', () => {
    const rng = new Rng(3);
    let bad = 0;
    let over = 0;
    for (let i = 0; i < 60_000; i += 1) {
      const px = rng.range(-2000, 2000);
      const py = rng.range(-1500, 1500);
      const ph = rng.range(-4, 4);
      const pLen = rng.chance(0.5) ? 10 : 20;
      const reach = rng.chance(0.7) ? 30 : 90;
      const vx = px + rng.range(-reach, reach);
      const vy = py + rng.range(-reach, reach);
      const vh = rng.chance(0.3) ? ph + rng.range(-0.3, 0.3) : rng.range(-4, 4);
      const limit = [8.35, 0, 2, 20, 8.35, NaN, Infinity, -1][i % 8];
      const want = vaporettoHullPontoonDistance(vx, vy, vh, px, py, ph, pLen, 3) > limit;
      if (want) over += 1;
      if (vaporettoHullPontoonGapExceeds(vx, vy, vh, px, py, ph, pLen, 3, limit) !== want) bad += 1;
    }
    for (const v of [NaN, Infinity, -Infinity]) {
      for (let slot = 0; slot < 8; slot += 1) {
        const args: [number, number, number, number, number, number, number, number] = [10, 5, 0.3, 14, 9, 0.1, 10, 3];
        args[slot] = v;
        if (vaporettoHullPontoonGapExceeds(...args, 8.35) !== vaporettoHullPontoonDistance(...args) > 8.35) bad += 1;
      }
    }
    expect(over).toBeGreaterThan(5000);
    expect(bad).toBe(0);
  });

  it('measures shore distances and rail clearance exactly as the full scans did', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - WARM_S, weather: 'clear', moseMode: 'auto' });
    type Deck = {
      x0: number; y0: number; dx: number; dy: number; len2: number; halfW: number; baseZ: number; arch: number;
      deckThick: number; segs: number; minX: number; maxX: number; minY: number; maxY: number;
    };
    type RailSpan = {
      ax: number; ay: number; dx: number; dy: number; len2: number; za: number; zb: number;
      minX: number; maxX: number; minY: number; maxY: number;
    };
    const marine = sim.marine as unknown as {
      canalNodeShoreDist: Float32Array;
      bridgeDecks: Deck[];
      bridgeGrid: Map<number, Deck[]>;
      railSpans: RailSpan[];
      isHullClearOfBridges: (x: number, y: number, h: number, len: number, beam: number, airDraft: number, level: number) => boolean;
    };

    // Shore distance: the nearest street node by a scan over all of them.
    const sNodes = layout.streets.nodes;
    expect(marine.canalNodeShoreDist.length).toBe(layout.canals.nodes.length);
    for (let i = 0; i < layout.canals.nodes.length; i += 1) {
      const cn = layout.canals.nodes[i];
      let bestD2 = Infinity;
      for (let k = 0; k < sNodes.length; k += 3) {
        const ddx = sNodes[k] - cn.x;
        const ddy = sNodes[k + 1] - cn.y;
        const d2 = ddx * ddx + ddy * ddy;
        if (d2 < bestD2) bestD2 = d2;
      }
      expect(same(marine.canalNodeShoreDist[i], Math.fround(Math.sqrt(bestD2)))).toBe(true);
    }

    // Bridge and rail clearance as it was at commit 107b3ce: every rail span is read for a hull in the corridor.
    const reference = (x: number, y: number, heading: number, lengthM: number, beamM: number, airDraftM: number, lagoonLevelM: number): boolean => {
      if (marine.bridgeDecks.length === 0 && marine.railSpans.length === 0) return true;
      const hl = lengthM * 0.5 + 0.15;
      const hb = beamM * 0.5 + 0.15;
      const reach = hl + hb + 1.5;
      const brList =
        reach <= 24
          ? marine.bridgeGrid.get(((Math.floor(x / 80) + 4096) << 13) | (Math.floor(y / 80) + 4096))
          : marine.bridgeDecks;
      const inRailBox =
        marine.railSpans.length > 0 && x + reach >= -1650 && x - reach <= -1120 && y + reach >= 350 && y - reach <= 1010;
      if ((!brList || brList.length === 0) && !inRailBox) return true;
      const topZ = lagoonLevelM + airDraftM + 0.2;
      const c = Math.cos(heading);
      const s = Math.sin(heading);
      const lSteps = Math.max(6, Math.ceil((hl * 2) / 1.6));
      if (brList) {
        for (let i = 0; i < brList.length; i += 1) {
          const br = brList[i];
          if (x + reach < br.minX || x - reach > br.maxX || y + reach < br.minY || y - reach > br.maxY) continue;
          const halfLimit = br.halfW + 0.3;
          for (let li = 0; li <= lSteps; li += 1) {
            const fl = -hl + (li / lSteps) * (hl * 2);
            for (const fb of [-hb, -hb * 0.5, 0, hb * 0.5, hb]) {
              const px = x + c * fl - s * fb;
              const py = y + s * fl + c * fb;
              const uRaw = ((px - br.x0) * br.dx + (py - br.y0) * br.dy) / br.len2;
              if (uRaw < -0.02 || uRaw > 1.02) continue;
              const u = clamp(uRaw, 0, 1);
              const bx = br.x0 + br.dx * u;
              const by = br.y0 + br.dy * u;
              const ddx = px - bx;
              const ddy = py - by;
              if (ddx * ddx + ddy * ddy <= halfLimit * halfLimit) {
                const segF = u * br.segs;
                const i0 = Math.min(br.segs - 1, Math.floor(segF));
                const frac = segF - i0;
                const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
                const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
                const soffit = z0 + (z1 - z0) * frac - br.deckThick;
                if (topZ >= soffit) return false;
              }
            }
          }
        }
      }
      if (inRailBox) {
        const railHalfLimit = 1.7;
        for (let i = 0; i < marine.railSpans.length; i += 1) {
          const rs = marine.railSpans[i];
          if (x + reach < rs.minX || x - reach > rs.maxX || y + reach < rs.minY || y - reach > rs.maxY) continue;
          for (let li = 0; li <= lSteps; li += 1) {
            const fl = -hl + (li / lSteps) * (hl * 2);
            for (const fb of [-hb, -hb * 0.5, 0, hb * 0.5, hb]) {
              const px = x + c * fl - s * fb;
              const py = y + s * fl + c * fb;
              const u = clamp(((px - rs.ax) * rs.dx + (py - rs.ay) * rs.dy) / rs.len2, 0, 1);
              const rx = rs.ax + rs.dx * u;
              const ry = rs.ay + rs.dy * u;
              const ddx = px - rx;
              const ddy = py - ry;
              if (ddx * ddx + ddy * ddy <= railHalfLimit * railHalfLimit) {
                const soffit = rs.za + (rs.zb - rs.za) * u - 0.3;
                if (topZ >= soffit) return false;
              }
            }
          }
        }
      }
      return true;
    };
    expect(marine.railSpans.length).toBeGreaterThan(1000);
    const rng = new Rng(17);
    const hulls: [number, number, number][] = [[23.8, 4.2, 3.1], [14.5, 3.4, 2.35], [11.5, 1.7, 1.65], [10.8, 1.4, 1.55], [9.6, 2.5, 2.1], [60, 12, 5]];
    let bad = 0;
    let fouled = 0;
    for (let i = 0; i < 12_000; i += 1) {
      let x: number;
      let y: number;
      if (i % 3 === 0) {
        // On or beside a rail span.
        const rs = marine.railSpans[rng.int(0, marine.railSpans.length - 1)];
        const t = rng.next();
        x = rs.ax + rs.dx * t + rng.range(-4, 4);
        y = rs.ay + rs.dy * t + rng.range(-4, 4);
      } else if (i % 3 === 1) {
        // Anywhere in and just around the corridor box.
        x = rng.range(-1700, -1070);
        y = rng.range(300, 1060);
      } else {
        x = rng.range(-3000, 3000);
        y = rng.range(-2000, 2000);
      }
      const [len, beam, air] = hulls[rng.int(0, hulls.length - 1)];
      const level = [1.65, 0.3, -0.4, 3.5, 8][rng.int(0, 4)];
      const heading = rng.range(-4, 4);
      const want = reference(x, y, heading, len, beam, air, level);
      if (!want) fouled += 1;
      if (marine.isHullClearOfBridges(x, y, heading, len, beam, air, level) !== want) bad += 1;
    }
    // Positions and headings that are not numbers (a hull of unbounded length never returns from either version).
    for (const [x, y, heading, len] of [[NaN, 600, 0, 23.8], [-1400, NaN, 0, 23.8], [-1400, 600, NaN, 23.8], [Infinity, 600, 0, 23.8], [-1400, -Infinity, 0, 23.8], [-1400, 600, 0, 400]]) {
      if (marine.isHullClearOfBridges(x, y, heading, len, 4.2, 3.1, 1.65) !== reference(x, y, heading, len, 4.2, 3.1, 1.65)) bad += 1;
    }
    expect(fouled).toBeGreaterThan(500);
    expect(bad).toBe(0);
  });
});
