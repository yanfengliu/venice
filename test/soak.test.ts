// Full 24-hour integrated Venice city soak test: lagoon tides, MOSE, marine fleet, thousands of
// pedestrians, handcart porters, businesses and municipal ledger running together across a full day.

import { describe, expect, it } from 'vitest';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('24-hour integrated Venice city soak', async () => {
  const layout = await loadDiskLayout();

  it('completes a full 24-hour day with zero collisions, exact conservation and healthy urban economy', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    sim.run(24 * 3600);

    // Marine invariants
    expect(sim.marine.totalCollisions).toBe(0);
    expect(sim.marine.maxWaitSeconds).toBeLessThan(180);
    expect(sim.marine.totalStopsCompleted).toBeGreaterThanOrEqual(800);

    // Exact person conservation
    expect(sim.people.totalSpawned).toBe(sim.people.people.length + sim.people.totalDeparted);
    expect(sim.people.totalDeparted).toBeGreaterThan(400);
    expect(sim.people.totalBusinessVisits).toBeGreaterThan(1500);
    expect(sim.people.totalVaporettoBoardings).toBeGreaterThan(80);
    expect(sim.people.totalPorterDeliveries).toBeGreaterThan(15);

    // Exact crate & accounting conservation
    const crates = sim.economy.crateConservationAudit(sim.marine);
    expect(crates.ordered).toBeGreaterThan(50);
    expect(crates.discrepancy).toBe(0);

    const expectedTreasury = sim.economy.initialTreasuryEur + sim.economy.totalMunicipalRevEur - sim.economy.totalMunicipalExpEur;
    expect(Math.abs(sim.economy.treasuryEur - expectedTreasury)).toBeLessThan(1e-5);
    expect(sim.economy.totalCityGdpEur()).toBeGreaterThan(80_000);
  });
});
