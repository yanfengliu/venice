// Full 24-hour integrated Venice city soak test: lagoon tides, MOSE, marine fleet, thousands of
// pedestrians, handcart porters, businesses and municipal ledger running together across a full day.

import { describe, expect, it } from 'vitest';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('24-hour integrated Venice city soak', async () => {
  const layout = await loadDiskLayout();

  it('completes a full 24-hour day with zero collisions, exact conservation, reconciled manifests and healthy urban economy', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });

    // Verify F5 passenger manifest coherence continuously across 24 simulated hours (sampled hourly)
    for (let h = 0; h < 24; h += 1) {
      sim.run(3600);
      const ridersByVessel = new Map<number, number>();
      for (const p of sim.people.people) {
        if (
          (p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola') &&
          p.ridingVesselId !== -1
        ) {
          ridersByVessel.set(p.ridingVesselId, (ridersByVessel.get(p.ridingVesselId) ?? 0) + 1);
        }
      }
      for (const v of sim.marine.vessels) {
        const trackedRiders = ridersByVessel.get(v.id) ?? 0;
        expect(v.trackedPassengerIds.size).toBe(trackedRiders);
        expect(v.passengers).toBe(v.trackedPassengerIds.size + v.ambientPassengers);
        expect(v.passengers).toBeGreaterThanOrEqual(trackedRiders);
      }
    }

    // Marine invariants (F1-F4)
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

    // Exact person conservation & active multimodal ridership (F5, F13)
    expect(sim.people.totalSpawned).toBe(sim.people.people.length + sim.people.totalDeparted);
    expect(sim.people.totalDeparted).toBeGreaterThan(400);
    expect(sim.people.totalBusinessVisits).toBeGreaterThan(1500);
    expect(sim.people.totalVaporettoBoardings).toBeGreaterThan(80);
    expect(sim.people.totalTaxiRides).toBeGreaterThan(20);
    expect(sim.people.totalGondolaRides).toBeGreaterThan(20);
    expect(sim.people.totalPorterDeliveries).toBeGreaterThan(15);
    expect(sim.people.porterDeliveriesWrongNode).toBe(0);

    // Exact crate, unit & waste conservation + verified logistics handoffs (F6-F9)
    const crates = sim.economy.crateConservationAudit(sim.marine);
    expect(crates.ordered).toBeGreaterThan(50);
    expect(crates.discrepancy).toBe(0);
    expect(crates.marineDiscrepancy).toBe(0);
    expect(sim.marine.cargoLoadsAwayFromOrigin).toBe(0);
    expect(sim.marine.cargoUnloadsAwayFromDest).toBe(0);

    const units = sim.economy.unitConservationAudit();
    expect(units.discrepancy).toBe(0);

    const waste = sim.marine.wasteBalance();
    expect(waste.discrepancy).toBe(0);
    expect(waste.hauled).toBeGreaterThan(200);

    // Exact double-entry general ledger & buyer spend reconciliation (F10-F12)
    const ledger = sim.economy.ledgerAudit();
    expect(ledger.trialBalanceDiscrepancyCents).toBe(0);
    expect(ledger.treasuryDiscrepancyCents).toBe(0);
    expect(ledger.inventoryDiscrepancyCents).toBe(0);
    expect(sim.people.totalBuyerSpendCents).toBe(ledger.customerReceiptsCents);
    expect(sim.economy.hotelTaxRevenueEur).toBeGreaterThan(500);
    expect(sim.economy.totalCityGdpEur()).toBeGreaterThan(80_000);
  });
});
