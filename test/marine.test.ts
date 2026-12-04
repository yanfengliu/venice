// Marine traffic, hydrodynamics, moto ondoso wake enforcement, bridge clearance, determinism and 24-hour soak tests.

import { describe, expect, it } from 'vitest';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('Venice marine traffic and hydrodynamics', async () => {
  const layout = await loadDiskLayout();

  it('runs a full 24-hour marine day with zero collisions, bounded waits and strong ACTV/cargo throughput', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    sim.run(24 * 3600);

    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.maxWaitSeconds).toBeLessThan(180);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThanOrEqual(800);
    expect(sim.marine.totalCargoCratesDelivered).toBeGreaterThanOrEqual(250);
    expect(sim.marine.totalWasteBinsHauled).toBeGreaterThanOrEqual(40);
    expect(sim.marine.totalWakeEnergy).toBeGreaterThan(100);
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

  it('dynamically blocks over-height craft under low bridges during extreme Acqua Alta and reroutes cleanly', () => {
    const sim = new Sim(layout, { seed: 13, startTime: 8 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    sim.run(4 * 3600);

    // Low inner-canal edge clearance check: with lagoon > 1.2 m, a 2.6 m bridge leaves < 1.4 m (blocks cargo barge airDraft 2.35 m)
    const lowEdge = layout.canals.edges.find((e) => e.clearance < 3.0);
    expect(lowEdge).toBeDefined();
    expect(sim.marine.net.canPass(lowEdge!, 2.35, 3.4, 1.35)).toBe(false);
    expect(sim.marine.totalCollisions).toBe(0);
  });

  it('handles Grand Canal Regatta closure without deadlocking or colliding', () => {
    const sim = new Sim(layout, { seed: 19, startTime: 10 * 3600 });
    sim.setRegattaClosure(true);
    expect(sim.marine.closedEdges.size).toBeGreaterThan(0);
    sim.run(2 * 3600);
    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThan(20);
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
