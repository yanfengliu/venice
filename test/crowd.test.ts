// Crowds as someone who knows Venice sees them. The owner reported on 2026-12-09 that the city "doesn't look realistic
// enough" (docs/learning/defect-register.md); tools/studies/crowd.ts found what no real crowd does, and each check here
// keeps one of those fixed, measured the way the study measures it and from the app's own start (src/sim/start.ts):
// people standing on one another, one pace and one height for everyone, turning on the spot, sliding or jumping,
// walking the middle line of every street or into its walls, visitors who are indoors standing in the street, porters
// waiting about at 3 a.m., and visitors spread evenly over the campi instead of drawn to San Marco and the Rialto.
// Walkers off the middle line also keep clear of the bridges they pass and of the boarding ramps of passerelle in
// acqua alta: where a lane ran past a bridge's foot or off a ramp's side, the crowd layer found the feet unsupported,
// pulled the walker aside and drew them jumping or sunk into the timber.

import { beforeAll, describe, expect, it } from 'vitest';
import type { BridgeData, CampoPlace, Layout } from '../src/shared/layout.ts';
import { buildPasserellaRamps, PASSERELLA_HALF_W } from '../src/shared/passerelle.ts';
import { angleDiff } from '../src/sim/behaviour/geometry.ts';
import { CONFIG } from '../src/sim/config.ts';
import { isOnStreet, type Person, type PersonRole } from '../src/sim/people/people.ts';
import { SPOT_BRIDGE_CLEAR_M, SPOT_WALL_CLEAR_M, StandingSpots } from '../src/sim/people/spots.ts';
import { Sim } from '../src/sim/sim.ts';
import { coldSimAt, simAt } from '../src/sim/start.ts';
import { measurePace, measureStacking, STACKED_M } from '../tools/studies/crowd.ts';
import { loadDiskLayout } from './helpers/layout.ts';

const FOLLOW_STEPS = 1200;

/** What two minutes of following everyone in the street at 10 Hz showed. */
interface Followed {
  worstPairs: number;
  worstPairsAt: number;
  fastestTurnRad: number;
  fastestTurnId: number;
  longestStepM: number;
  longestStepId: number;
  /** Walkers on streets (not bridges, steps or passerelle), and those of them a fifth of a metre or more off the middle. */
  streetWalkers: number;
  offMiddle: number;
  /** Walkers on bridges, steps and passerelle, and those of them off the middle line. */
  bridgeWalkers: number;
  bridgeOffMiddle: number;
  /** Walkers off the middle line where the middle line is on open paving, and those of them still on open paving. */
  offOnPaving: number;
  offStillOnPaving: number;
  /** Street walkers beside a bridge (`BESIDE_BRIDGE_M`), and those of them whose lane took them nearer its deck than
   *  their middle line, at every step. */
  besideBridge: number;
  offBesideBridge: number;
  offBesideBridgeWho: string;
  /** Walkers on a deployed passerella's boarding ramp, and those of them off the middle line, at every step. */
  onRamp: number;
  offOnRamp: number;
  offOnRampWho: string;
}

/** A walker this far or more off the middle line is off it, for the bridge and ramp checks (m). */
const OFF_MIDDLE_M = 0.05;
/** Within this of a bridge deck (beside its sides or past its ends) a walker is beside the bridge (m). */
const BESIDE_BRIDGE_M = 0.5;

/** How far `(x, y)` is from the nearest bridge deck within `reachM` of it (0 on a deck; Infinity if none is that near),
 *  and which bridge that is. */
function bridgeDistance(layout: Layout, reachM: number): (x: number, y: number) => { m: number; id: number } {
  const cells = new Map<number, BridgeData[]>();
  const key = (cx: number, cy: number): number => (cx + 4096) * 8192 + (cy + 4096);
  for (const br of layout.streets.bridges) {
    const pad = br.width / 2 + reachM;
    for (let cx = Math.floor((Math.min(br.x0, br.x1) - pad) / 10); cx <= Math.floor((Math.max(br.x0, br.x1) + pad) / 10); cx += 1) {
      for (let cy = Math.floor((Math.min(br.y0, br.y1) - pad) / 10); cy <= Math.floor((Math.max(br.y0, br.y1) + pad) / 10); cy += 1) {
        const list = cells.get(key(cx, cy));
        if (list) list.push(br);
        else cells.set(key(cx, cy), [br]);
      }
    }
  }
  return (x, y) => {
    let best = { m: Infinity, id: -1 };
    for (const br of cells.get(key(Math.floor(x / 10), Math.floor(y / 10))) ?? []) {
      const dx = br.x1 - br.x0;
      const dy = br.y1 - br.y0;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const along = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
      const side = Math.abs((x - br.x0) * dy - (y - br.y0) * dx) / len;
      const m = Math.hypot(Math.max(0, -along, along - len), Math.max(0, side - br.width / 2));
      if (m <= reachM && m < best.m) best = { m, id: br.id };
    }
    return best;
  };
}

/** Whether `(x, y)` is on a passerella's boarding ramp as the crowd layer draws people walking it (out to its foot). */
function onBoardingRamp(layout: Layout): (x: number, y: number) => boolean {
  const ramps = buildPasserellaRamps(layout.streets);
  return (x, y) => {
    for (const r of ramps) {
      if (x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) continue;
      const along = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
      if (along < 0 || along > r.len) continue;
      if (Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len <= PASSERELLA_HALF_W + 0.15) return true;
    }
    return false;
  };
}

function isWalkingAStreet(p: Person): boolean {
  if (p.spotLeg !== 'none' || p.pathIdx >= p.path.length) return false;
  return p.state === 'walking' || p.state === 'porter-to-wharf' || p.state === 'porter-delivering';
}

function follow(sim: Sim, steps = FOLLOW_STEPS): Followed {
  const people = sim.people.people;
  const walkNet = sim.people.walkNet;
  const edges = walkNet.streets.edges;
  const fromBridge = bridgeDistance(sim.layout, BESIDE_BRIDGE_M + CONFIG.people.laneMaxOffsetM);
  const onRamp = onBoardingRamp(sim.layout);
  const f: Followed = {
    worstPairs: 0,
    worstPairsAt: -1,
    fastestTurnRad: 0,
    fastestTurnId: -1,
    longestStepM: 0,
    longestStepId: -1,
    streetWalkers: 0,
    offMiddle: 0,
    bridgeWalkers: 0,
    bridgeOffMiddle: 0,
    offOnPaving: 0,
    offStillOnPaving: 0,
    besideBridge: 0,
    offBesideBridge: 0,
    offBesideBridgeWho: '',
    onRamp: 0,
    offOnRamp: 0,
    offOnRampWho: '',
  };
  const last = new Map<number, [number, number, number]>();
  for (let step = 0; step < steps; step += 1) {
    sim.stepMove();
    const seen = new Set<number>();
    for (const p of people) {
      // Someone who went aboard or indoors is followed afresh when they are next in the street.
      if (!isOnStreet(p)) continue;
      seen.add(p.id);
      const before = last.get(p.id);
      last.set(p.id, [p.x, p.y, p.heading]);
      if (before === undefined) continue;
      const turn = Math.abs(angleDiff(p.heading, before[2]));
      if (turn > f.fastestTurnRad) {
        f.fastestTurnRad = turn;
        f.fastestTurnId = p.id;
      }
      const moved = Math.hypot(p.x - before[0], p.y - before[1]);
      if (moved > f.longestStepM) {
        f.longestStepM = moved;
        f.longestStepId = p.id;
      }
      if (!isWalkingAStreet(p)) continue;
      const ei = p.path[p.pathIdx];
      const e = edges[ei];
      if (e.kind === 'bridge' || e.kind === 'steps' || e.passerella === true || walkNet.edgeBridgeIdx[ei] !== -1) continue;
      const off = Math.hypot(p.laneX, p.laneY) >= OFF_MIDDLE_M;
      const at = fromBridge(p.x, p.y);
      if (at.m < BESIDE_BRIDGE_M) {
        f.besideBridge += 1;
        // (Drifting out from a bridge's foot along a street that carries on past its end is fine; a lane that takes
        // the walker toward the deck, beside its parapet or back at its end, is not.)
        if (off && at.m < fromBridge(p.x - p.laneX, p.y - p.laneY).m - 0.01) {
          f.offBesideBridge += 1;
          if (!f.offBesideBridgeWho) f.offBesideBridgeWho = `person ${p.id} ${at.m.toFixed(2)} m from bridge ${at.id} at step ${step}`;
        }
      }
      if (sim.tide.passerelleDeployed && onRamp(p.x, p.y)) {
        f.onRamp += 1;
        if (off) {
          f.offOnRamp += 1;
          if (!f.offOnRampWho) f.offOnRampWho = `person ${p.id} at ${p.x.toFixed(2)}, ${p.y.toFixed(2)} at step ${step}`;
        }
      }
    }
    for (const id of last.keys()) if (!seen.has(id)) last.delete(id);
    if (step % 10 === 9) {
      const pairs = measureStacking(people).pairs;
      if (pairs > f.worstPairs) {
        f.worstPairs = pairs;
        f.worstPairsAt = step;
      }
    }
    if (step % 100 !== 99) continue;
    for (const p of people) {
      if (!isWalkingAStreet(p)) continue;
      const e = edges[p.path[p.pathIdx]];
      const off = Math.hypot(p.laneX, p.laneY);
      if (e.kind === 'bridge' || e.kind === 'steps' || e.passerella === true || walkNet.edgeBridgeIdx[p.path[p.pathIdx]] !== -1) {
        f.bridgeWalkers += 1;
        if (off > 0) f.bridgeOffMiddle += 1;
        continue;
      }
      f.streetWalkers += 1;
      if (off >= 0.2) f.offMiddle += 1;
      if (off > 0.05 && sim.marine.isOpenGround(p.x - p.laneX, p.y - p.laneY, 0)) {
        f.offOnPaving += 1;
        if (sim.marine.isOpenGround(p.x, p.y, 0)) f.offStillOnPaving += 1;
      }
    }
  }
  return f;
}

describe('a crowd at 11:30 from the app start (seed 7), followed for two minutes at 10 Hz', () => {
  let sim: Sim;
  let opening: Person[];
  let indoors: Person[];
  let followed: Followed;

  beforeAll(async () => {
    const layout = await loadDiskLayout();
    sim = simAt(layout, { seed: 7, clockS: 11.5 * 3600 });
    opening = sim.people.people.map((p) => ({ ...p }));
    indoors = opening.filter((p) => p.inside);
    followed = follow(sim);
  }, 300_000);

  it('nobody stands on anybody: standing people keep STACKED_M apart, checked every second', () => {
    expect(measureStacking(opening).pairs, 'at the opening').toBe(0);
    expect(measureStacking(opening).standing).toBeGreaterThan(150);
    expect(followed.worstPairs, `pairs closer than ${STACKED_M} m (worst at step ${followed.worstPairsAt})`).toBe(0);
  });

  it('everyone walks at a pace of their own', () => {
    const pace = measurePace(opening);
    expect(pace.walkers).toBeGreaterThan(400);
    expect(pace.distinct, 'distinct walking speeds, to the cm/s').toBeGreaterThanOrEqual(20);
    expect(pace.commonestShare, 'share of walkers at the commonest speed').toBeLessThanOrEqual(0.1);
    expect(pace.p90 - pace.p10, 'spread of walking speeds (m/s)').toBeGreaterThanOrEqual(0.25);
  });

  it('people are of different heights, within the range real adults are', () => {
    const statures = opening.filter(isOnStreet).map((p) => p.stature).sort((a, b) => a - b);
    const { min, max } = CONFIG.people.statureRange;
    expect(new Set(statures.map((s) => s.toFixed(3))).size).toBeGreaterThanOrEqual(20);
    expect(statures[0]).toBeGreaterThanOrEqual(min);
    expect(statures[statures.length - 1]).toBeLessThanOrEqual(max);
    const at = (q: number): number => statures[Math.floor(q * (statures.length - 1))];
    expect(at(0.9) - at(0.1), 'spread of heights (share of the model height)').toBeGreaterThanOrEqual(0.05);
  });

  it('nobody turns faster than a person can: 300 degrees a second at most', () => {
    const limit = ((300 * Math.PI) / 180) * CONFIG.dtMove;
    expect(followed.fastestTurnRad, `person ${followed.fastestTurnId}`).toBeLessThanOrEqual(limit);
    expect(followed.fastestTurnRad, 'someone was followed turning').toBeGreaterThan(limit / 4);
  });

  it('nobody slides or jumps: no one in the street moves more than 0.20 m in a 0.1 s step', () => {
    expect(followed.longestStepM, `person ${followed.longestStepId}`).toBeLessThanOrEqual(0.2);
    expect(followed.longestStepM, 'someone was followed walking').toBeGreaterThan(0.1);
  });

  it('walkers keep to their side of the street, on the paving, and to the middle of bridges', () => {
    expect(followed.streetWalkers).toBeGreaterThan(2000);
    expect(followed.offMiddle / followed.streetWalkers, 'share of street walkers 0.2 m or more off the middle').toBeGreaterThanOrEqual(0.35);
    expect(followed.offOnPaving).toBeGreaterThan(1000);
    expect(followed.offStillOnPaving / followed.offOnPaving, 'share kept on open paving').toBeGreaterThanOrEqual(0.995);
    expect(followed.bridgeWalkers).toBeGreaterThan(100);
    expect(followed.bridgeOffMiddle, 'walkers off the middle of a bridge, steps or a passerella').toBe(0);
  });

  it('beside a bridge, a lane never takes a walker nearer its deck than the middle line', () => {
    expect(followed.besideBridge, 'walker steps beside a bridge').toBeGreaterThan(1000);
    expect(followed.offBesideBridge, `walker steps taken nearer a deck by their lane (first: ${followed.offBesideBridgeWho})`).toBe(0);
  });

  it('visitors inside a shop, café, bar or museum are not in the street', () => {
    // (Someone just gone in may still be walking back to the door from where they stood: they are in the street.)
    const gone = indoors.filter((p) => p.spotLeg === 'none');
    expect(gone.length).toBeGreaterThanOrEqual(40);
    for (const p of gone) {
      expect(p.state, `person ${p.id}`).toBe('visiting');
      expect(isOnStreet(p), `person ${p.id} is indoors but in the street`).toBe(false);
    }
  });
});

describe('a crowd in acqua alta at 09:00 (seed 7), the passerelle out, followed for a minute at 10 Hz', () => {
  let sim: Sim;
  let followed: Followed;

  beforeAll(async () => {
    const layout = await loadDiskLayout();
    sim = new Sim(layout, { seed: 7, startTime: 9 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    sim.setWeather('acqua-alta', true);
    sim.setMoseMode('lowered', true);
    sim.run(120);
    followed = follow(sim, 600);
  }, 300_000);

  it('walkers keep to the middle of a passerella\'s boarding ramps, as on the passerella', () => {
    expect(sim.tide.passerelleDeployed).toBe(true);
    expect(followed.onRamp, 'walker steps on a boarding ramp').toBeGreaterThan(100);
    expect(followed.offOnRamp, `walker steps off the middle on a boarding ramp (first: ${followed.offOnRampWho})`).toBe(0);
  });

  it('and beside a bridge a lane never takes them nearer its deck than the middle line', () => {
    expect(followed.besideBridge, 'walker steps beside a bridge').toBeGreaterThan(500);
    expect(followed.offBesideBridge, `walker steps taken nearer a deck by their lane (first: ${followed.offBesideBridgeWho})`).toBe(0);
  });
});

describe('the campi people choose', () => {
  let layout: Layout;
  let sim: Sim;
  let pick: (role: PersonRole, homeNode: number, u: number) => CampoPlace | null;

  beforeAll(async () => {
    layout = await loadDiskLayout();
    sim = coldSimAt(layout, { seed: 7, clockS: 11.5 * 3600 });
    const people = sim.people as unknown as { pickCampo(role: PersonRole, homeNode: number, u: number): CampoPlace | null };
    pick = (role, homeNode, u) => people.pickCampo(role, homeNode, u);
  }, 120_000);

  /** Shares of each campo over `n` evenly spread draws. */
  const shares = (role: PersonRole, homeNode: number, n: number): Map<string, number> => {
    const out = new Map<string, number>();
    for (let i = 0; i < n; i += 1) {
      const c = pick(role, homeNode, (i + 0.5) / n);
      if (c) out.set(c.id, (out.get(c.id) ?? 0) + 1 / n);
    }
    return out;
  };

  it('every campo has an appeal for visitors and for residents, and every appeal names a campo', () => {
    const ids = layout.places.campi.map((c) => c.id).sort();
    expect(ids.length).toBeGreaterThanOrEqual(12);
    expect(Object.keys(CONFIG.people.campoAppeal.visitor).sort()).toEqual(ids);
    expect(Object.keys(CONFIG.people.campoAppeal.resident).sort()).toEqual(ids);
  });

  it('visitors go to San Marco most and to the Rialto next or nearly', () => {
    for (const role of ['daytripper', 'overnight'] as const) {
      const ranked = [...shares(role, -1, 4000)].sort((a, b) => b[1] - a[1]);
      expect(ranked[0][0], role).toBe('piazza-san-marco');
      expect(ranked[0][1], role).toBeGreaterThanOrEqual(0.3);
      expect(ranked.slice(0, 3).map(([id]) => id), role).toContain('campo-san-bartolomeo');
    }
  });

  it('residents go to campi near home', () => {
    const walkNet = sim.people.walkNet;
    const campi = layout.places.campi;
    let ratio = 0;
    let n = 0;
    for (const p of sim.people.people) {
      if (p.role !== 'resident') continue;
      const hx = walkNet.x(p.homeNode);
      const hy = walkNet.y(p.homeNode);
      let chosen = 0;
      for (const [id, share] of shares('resident', p.homeNode, 200)) {
        const c = campi.find((k) => k.id === id)!;
        chosen += share * Math.hypot(c.x - hx, c.y - hy);
      }
      const all = campi.reduce((sum, c) => sum + Math.hypot(c.x - hx, c.y - hy), 0) / campi.length;
      ratio += chosen / all;
      n += 1;
    }
    expect(n).toBeGreaterThan(300);
    expect(ratio / n, 'distance to the chosen campo over the mean distance to them all').toBeLessThanOrEqual(0.8);
  });
});

describe('standing places', () => {
  it('every pier, wharf, stand and campo has room to stand on open paving, clear of bridges', async () => {
    const layout = await loadDiskLayout();
    const sim = coldSimAt(layout, { seed: 7, clockS: 11.5 * 3600 });
    const walkNet = sim.people.walkNet;
    const spots = new StandingSpots(walkNet, layout, (x, y, clearM) => sim.marine.isOpenGround(x, y, clearM));
    const nodes = new Map<number, string>();
    for (const p of layout.canals.piers) nodes.set(p.streetNode, p.id);
    for (const w of layout.canals.wharves) nodes.set(w.streetNode, w.id);
    for (const s of layout.canals.stazi) nodes.set(s.streetNode, s.id);
    for (const c of layout.places.campi) nodes.set(c.streetNode, c.id);
    expect(nodes.size).toBeGreaterThanOrEqual(50);
    const bridges = layout.streets.bridges;
    for (const [node, id] of nodes) {
      const xyz = spots.placesAt(node);
      expect(xyz.length / 3, `${id}: places`).toBeGreaterThanOrEqual(8);
      for (let i = 0; i < xyz.length; i += 3) {
        const [x, y] = [xyz[i], xyz[i + 1]];
        expect(sim.marine.isOpenGround(x, y, SPOT_WALL_CLEAR_M - 1e-6), `${id}: place ${i / 3} at ${x.toFixed(1)}, ${y.toFixed(1)} is off open paving`).toBe(true);
        for (const br of bridges) {
          const dx = br.x1 - br.x0;
          const dy = br.y1 - br.y0;
          const u = ((x - br.x0) * dx + (y - br.y0) * dy) / (dx * dx + dy * dy);
          if (u < 0 || u > 1) continue;
          const side = Math.abs((x - br.x0) * dy - (y - br.y0) * dx) / Math.hypot(dx, dy);
          expect(side, `${id}: place ${i / 3} beside bridge ${br.id}`).toBeGreaterThanOrEqual(br.width / 2 + SPOT_BRIDGE_CLEAR_M - 1e-6);
        }
      }
    }
  }, 120_000);
});

describe('a full standing place', () => {
  it('someone who found no free place at a spot takes one within a second of one coming free', async () => {
    const layout = await loadDiskLayout();
    const sim = coldSimAt(layout, { seed: 7, clockS: 11.5 * 3600 });
    const spots = (sim.people as unknown as { spots: StandingSpots }).spots;
    const p = sim.people.people.find((q) => q.state === 'visiting' && !q.inside && q.dwellRemainingS > 30 && q.spotLeg === 'none');
    if (!p) throw new Error('no one is out visiting at the start');
    const taken: number[] = [];
    for (let idx = spots.take(p.nodeId, 'near-first', 0); idx >= 0; idx = spots.take(p.nodeId, 'near-first', 0)) taken.push(idx);
    expect(taken.length).toBeGreaterThan(0);
    sim.stepMove();
    expect(p.spotLeg, 'with every place taken').toBe('node');
    expect(Math.hypot(p.x - sim.people.walkNet.x(p.nodeId), p.y - sim.people.walkNet.y(p.nodeId))).toBeLessThan(1.2);
    spots.release(p.nodeId, taken[0]);
    for (let k = 0; k < CONFIG.moveSubsteps; k += 1) sim.stepMove();
    expect(['out', 'at'], 'a second after a place came free').toContain(p.spotLeg);
  }, 120_000);
});

describe('at 03:00 (seed 7)', () => {
  it('the streets are empty: idle porters wait indoors and nobody else is about', async () => {
    const layout = await loadDiskLayout();
    const sim = simAt(layout, { seed: 7, clockS: 3 * 3600 });
    const people = sim.people.people;
    const porters = people.filter((p) => p.role === 'porter');
    expect(porters.length).toBe(CONFIG.people.porters);
    expect(porters.filter((p) => p.state === 'porter-idle' && !p.inside).map((p) => p.id), 'idle porters out of doors').toEqual([]);
    expect(people.filter(isOnStreet).length, 'people in the street').toBeLessThanOrEqual(5);
  }, 120_000);
});
