// Full 24-hour integrated Venice city soak test: lagoon tides, MOSE, marine fleet, thousands of
// pedestrians, handcart porters, businesses and municipal ledger running together across a full day.

import { describe, expect, it } from 'vitest';
import { obbEdgeDistance, resolvePontoons } from '../src/shared/pontoons.ts';
import { CONFIG } from '../src/sim/config.ts';
import { specFor } from '../src/sim/marine/physics.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('24-hour integrated Venice city soak', async () => {
  const layout = await loadDiskLayout();
  const pontoonByPierId = new Map(resolvePontoons(layout.canals, layout.land, layout.buildings).map((pt) => [pt.pierId, pt]));

  it('completes a full 24-hour day with zero collisions, exact conservation, reconciled manifests and healthy urban economy', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 5 * 3600, weather: 'clear', moseMode: 'auto' });
    const t0HotelRev = sim.economy.businesses
      .filter((b) => b.site.kind === 'hotel')
      .reduce((s, b) => s + b.revenueCents, 0);
    const t0HotelTax = sim.economy.hotelTaxRevenueCents;

    // Verify F5 passenger manifest, F8 physical porter custody, and F35 venue occupancy continuously across 24 simulated hours
    for (let h = 0; h < 24; h += 1) {
      sim.run(3600);
      const ridersByVessel = new Map<number, number>();
      const occByBiz = new Map<string, number>();
      let onCartsPhysical = 0;
      for (const p of sim.people.people) {
        if (
          (p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola') &&
          p.ridingVesselId !== -1
        ) {
          ridersByVessel.set(p.ridingVesselId, (ridersByVessel.get(p.ridingVesselId) ?? 0) + 1);
        }
        if (p.checkedInBizId) occByBiz.set(p.checkedInBizId, (occByBiz.get(p.checkedInBizId) ?? 0) + 1);
        if (p.state === 'porter-delivering' && p.cartTask) onCartsPhysical += p.cartTask.crates;
      }
      expect(sim.economy.cratesOnHandcarts).toBe(onCartsPhysical);
      for (const b of sim.economy.businesses) {
        expect(b.currentCustomers).toBe(occByBiz.get(b.site.id) ?? 0);
      }
      for (const v of sim.marine.vessels) {
        const trackedRiders = ridersByVessel.get(v.id) ?? 0;
        expect(v.trackedPassengerIds.size).toBe(trackedRiders);
        expect(v.passengers).toBe(v.trackedPassengerIds.size + v.ambientPassengers);
        expect(v.passengers).toBeGreaterThanOrEqual(trackedRiders);
        // Docked vessels holding a pier or wharf berth must stay moored beside that actual facility (F0/F32)
        if (v.state === 'docked' && v.heldBerthKey?.startsWith('pier:') && v.idleGlideTarget === null) {
          const pt = pontoonByPierId.get(v.heldBerthKey.slice(5));
          if (pt) {
            const sp = specFor(v.kind);
            expect(obbEdgeDistance(v.x, v.y, v.heading, sp.lengthM, sp.beamM, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM)).toBeLessThanOrEqual(8.5);
          }
        } else if (v.state === 'docked' && v.heldBerthKey?.startsWith('wharf:')) {
          const w = sim.marine.net.wharfById.get(v.heldBerthKey.slice(6));
          if (w) expect(Math.hypot(v.x - w.x, v.y - w.y)).toBeLessThan(40);
        }
      }
    }

    // Marine invariants (F1-F4, F31)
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
      const lastSec = sim.marine.lastActvCallSecByLine.get(line) ?? -1;
      expect(lastSec, `ACTV line ${line} active in final hour`).toBeGreaterThanOrEqual(14_400);
      expect(lastSec, `ACTV line ${line} active in final hour`).toBeLessThanOrEqual(18_000);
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

    // Exact double-entry general ledger, zero wholesale rounding error & live hotel activity (F10-F12)
    const ledger = sim.economy.ledgerAudit();
    expect(ledger.trialBalanceDiscrepancyCents).toBe(0);
    expect(ledger.treasuryDiscrepancyCents).toBe(0);
    expect(ledger.inventoryDiscrepancyCents).toBe(0);
    expect(sim.people.totalBuyerSpendCents).toBe(ledger.customerReceiptsCents);
    let expectedWholesaleCents = 0;
    for (const b of sim.economy.businesses) {
      if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
      expectedWholesaleCents += Math.round((b.unitsReceived / CONFIG.economy.unitsPerCrate) * CONFIG.economy.crateCostEur[b.commodity] * 100);
    }
    expect(sim.economy.accountCreditsCents('wholesale_payable')).toBe(expectedWholesaleCents);
    const endHotelRev = sim.economy.businesses
      .filter((b) => b.site.kind === 'hotel')
      .reduce((s, b) => s + b.revenueCents, 0);
    expect(sim.people.totalHotelCheckinsLive).toBeGreaterThan(50);
    expect(sim.people.totalHotelCheckouts).toBeGreaterThan(50);
    expect(sim.people.totalHotelRollovers).toBeGreaterThan(50);
    // F12: zero over-capacity hotels, zero live check-ins lacking checkoutHour, zero unpaid continuing rooms!
    for (const h of sim.economy.businesses) {
      if (h.site.kind === 'hotel') expect(h.occupiedRooms).toBeLessThanOrEqual(h.site.capacity);
    }
    const unpaidContinuing = sim.people.people.filter(
      (p) =>
        p.role === 'overnight' &&
        p.homeHotelId !== null &&
        p.hotelNightPaidDay < 1 &&
        !(p.checkoutHour !== null && p.checkoutDay <= 1),
    );
    expect(unpaidContinuing.length).toBe(0);
    expect(endHotelRev).toBeGreaterThan(t0HotelRev + 200_000);
    expect(sim.economy.hotelTaxRevenueCents).toBeGreaterThan(t0HotelTax + 10_000);
    expect(sim.economy.hotelTaxRevenueEur).toBeGreaterThan(500);
    expect(sim.economy.totalCityGdpEur()).toBeGreaterThan(80_000);
  });
});
