// Marine traffic, hydrodynamics, moto ondoso wake enforcement, bridge clearance, determinism and 24-hour soak tests.

import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/sim/config.ts';
import { hullsOverlap } from '../src/sim/marine/marine.ts';
import { specFor, stepHydrodynamics } from '../src/sim/marine/physics.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('Venice marine traffic and hydrodynamics', async () => {
  const layout = await loadDiskLayout();

  it('runs a full 24-hour marine day with zero OBB collisions, bounded waits, zero wait-pocket teleports, legal berths and >=95% ACTV completion (F1-F4, F37)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    const prevX = sim.marine.vessels.map((v) => v.x);
    const prevY = sim.marine.vessels.map((v) => v.y);
    const prevState = sim.marine.vessels.map((v) => v.state);
    let maxAnyStepExcess = 0;
    let maxSpeedMismatch = 0;
    let stationaryNonZeroSpeed = 0;
    let midGlideBoardings = 0;
    let zeroSpdMoves = 0;
    let dryDocked = 0;
    let maxPierDist = 0;
    // All 81 spawned vessels must start in verified open-water, bridge-clear, pontoon-clear single-row berth slots
    // with at least one navigable exit edge at normal tide (F0 — eliminates permanently trapped Bacino slots!)
    expect(sim.marine.vessels.length).toBe(81);
    expect(sim.marine.vessels.filter((v) => v.berthSlotId === -1).length).toBe(0);
    for (const v of sim.marine.vessels) {
      const sp = specFor(v.kind);
      const inc = layout.canals.edges.filter((e) => e.a === v.nodeId || e.b === v.nodeId);
      expect(inc.some((e) => e.clearance - 0.35 >= sp.airDraftM + 0.25), `${v.callsign} trapped at node ${v.nodeId}`).toBe(true);
    }
    const prevPersonState = new Map<number, string>();
    for (let s = 0; s < 24 * 3600; s += 1) {
      if (s < 3600) {
        for (const p of sim.people.people) prevPersonState.set(p.id, p.state);
      }
      sim.step();
      if (s < 3600) {
        for (const p of sim.people.people) {
          if (prevPersonState.get(p.id) === 'waiting-vaporetto' && p.state === 'riding-vaporetto') {
            const boat = sim.marine.vessels.find((x) => x.id === p.ridingVesselId);
            if (boat && boat.idleGlideTarget !== null) midGlideBoardings += 1;
          }
        }
      }
      for (let i = 0; i < sim.marine.vessels.length; i += 1) {
        const v = sim.marine.vessels[i];
        const spec = specFor(v.kind);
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
          if (v.kind === 'vaporetto' && v.state === 'docked') {
            const pier = layout.canals.piers.find((p) => p.canalNode === v.nodeId);
            if (pier) {
              const pd = Math.hypot(v.x - pier.x, v.y - pier.y);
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
    expect(zeroSpdMoves).toBe(0);
    expect(dryDocked).toBe(0);
    expect(maxPierDist).toBeLessThan(48);
    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.maxWaitSeconds).toBeLessThan(180);
    expect(sim.marine.maxYieldSeconds).toBeLessThan(180);
    expect(sim.marine.maxStallSeconds).toBeLessThan(180);
    expect(sim.marine.berthCapacityViolations).toBe(0);
    expect(sim.marine.unberthedCargoLoads).toBe(0);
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
});
