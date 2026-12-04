// Closed-loop Venetian economy, discrete-choice human behavior, cargo crate conservation,
// double-entry municipal accounting and policy elasticity tests.

import { describe, expect, it } from 'vitest';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('Venice economy, logistics and human behavior', async () => {
  const layout = await loadDiskLayout();

  it('conserves every cargo crate end-to-end from Tronchetto/Rialto barges to handcart porters to businesses', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 7 * 3600 });
    sim.run(12 * 3600);

    const audit = sim.economy.crateConservationAudit(sim.marine);
    expect(audit.ordered).toBeGreaterThan(20);
    expect(audit.delivered).toBeGreaterThan(5);
    expect(audit.discrepancy).toBe(0);
    expect(sim.people.totalPorterDeliveries).toBeGreaterThan(0);
  });

  it('maintains exact double-entry municipal treasury balance and strict person conservation', () => {
    const sim = new Sim(layout, { seed: 11, startTime: 7.5 * 3600 });
    sim.run(10 * 3600);

    // Exact double-entry municipal accounting
    const expectedTreasury = sim.economy.initialTreasuryEur + sim.economy.totalMunicipalRevEur - sim.economy.totalMunicipalExpEur;
    expect(Math.abs(sim.economy.treasuryEur - expectedTreasury)).toBeLessThan(1e-6);
    expect(sim.economy.totalBusinessRevenueEur).toBeGreaterThan(10_000);
    expect(sim.economy.accessFeeRevenueEur).toBeGreaterThan(500);
    expect(sim.economy.totalCityGdpEur()).toBeGreaterThan(20_000);

    // Exact person conservation: totalSpawned === active + departed
    expect(sim.people.totalSpawned).toBe(sim.people.people.length + sim.people.totalDeparted);
    expect(sim.people.totalBusinessVisits).toBeGreaterThan(500);
    expect(sim.people.totalVaporettoBoardings).toBeGreaterThan(20);
  });

  it('responds measurably to Venetian Day-Tripper Access Fee (Contributo di Accesso) policy', () => {
    const free = new Sim(layout, { seed: 17, startTime: 7.5 * 3600, accessFeeEur: 0 });
    const highFee = new Sim(layout, { seed: 17, startTime: 7.5 * 3600, accessFeeEur: 20 });
    free.run(7 * 3600);
    highFee.run(7 * 3600);

    expect(free.economy.accessFeeRevenueEur).toBe(0);
    expect(highFee.economy.accessFeeRevenueEur).toBeGreaterThan(2000);
    expect(highFee.people.totalSpawned).toBeLessThan(free.people.totalSpawned);
  });

  it('keeps full integrated Venice simulation bit-for-bit deterministic over 6 hours', () => {
    const a = new Sim(layout, { seed: 29, startTime: 8 * 3600 });
    const b = new Sim(layout, { seed: 29, startTime: 8 * 3600 });
    a.run(6 * 3600);
    b.run(6 * 3600);
    expect(a.checksum()).toBe(b.checksum());
    expect(a.economy.treasuryEur).toBe(b.economy.treasuryEur);
    expect(a.people.totalSpawned).toBe(b.people.totalSpawned);
  });
});
