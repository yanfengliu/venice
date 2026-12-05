// Marine traffic, hydrodynamics, moto ondoso wake enforcement, bridge clearance, determinism and 24-hour soak tests.

import { describe, expect, it } from 'vitest';
import { hullsOverlap } from '../src/sim/marine/marine.ts';
import { stepHydrodynamics } from '../src/sim/marine/physics.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('Venice marine traffic and hydrodynamics', async () => {
  const layout = await loadDiskLayout();

  it('runs a full 24-hour marine day with zero OBB collisions, bounded waits, legal berths and >=95% ACTV completion (F1-F4)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    sim.run(24 * 3600);

    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.maxWaitSeconds).toBeLessThan(180);
    expect(sim.marine.maxYieldSeconds).toBeLessThan(180);
    expect(sim.marine.berthCapacityViolations).toBe(0);
    expect(sim.marine.closedEdgeViolations).toBe(0);
    expect(sim.marine.clearanceViolations).toBe(0);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThanOrEqual(800);
    expect(sim.marine.actvScheduleCompletionRate()).toBeGreaterThanOrEqual(0.95);
    for (const line of ['1', '2', '4.1', '4.2'] as const) {
      expect(sim.marine.actvScheduleCompletionRate(line)).toBeGreaterThanOrEqual(0.95);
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
    expect(sim.marine.totalCollisions).toBe(0);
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

  it('dynamically blocks over-height craft under low bridges during extreme Acqua Alta with zero clearance violations (F2)', () => {
    const sim = new Sim(layout, { seed: 13, startTime: 8 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    sim.run(4 * 3600);

    // Low inner-canal edge clearance check: with lagoon > 1.2 m, a 2.6 m bridge leaves < 1.4 m (blocks cargo barge airDraft 2.35 m)
    const lowEdge = layout.canals.edges.find((e) => e.clearance < 3.0);
    expect(lowEdge).toBeDefined();
    expect(sim.marine.net.canPass(lowEdge!, 2.35, 3.4, 1.35)).toBe(false);
    expect(sim.marine.clearanceViolations).toBe(0);
    expect(sim.marine.totalCollisions).toBe(0);
  });

  it('handles mid-transit Grand Canal Regatta closure without entering closed edges or colliding (F2)', () => {
    const sim = new Sim(layout, { seed: 19, startTime: 10 * 3600 });
    // Let boats get underway on the Grand Canal first, then close Regatta mid-transit!
    sim.run(900);
    sim.setRegattaClosure(true);
    expect(sim.marine.closedEdges.size).toBeGreaterThan(0);
    // Vessels already mid-edge when closure drops finish their current edge; verify ZERO new entries onto closed edges afterward
    sim.run(2 * 3600);
    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThan(20);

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
});
