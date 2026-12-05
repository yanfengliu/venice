// Closed-loop Venetian economy, discrete-choice human behavior, cargo crate & unit & waste conservation,
// double-entry general ledger accounting, walk-net tide caching and policy elasticity tests (F6-F13, F17-F20, F27).

import { describe, expect, it } from 'vitest';
import { project } from '../src/shared/geo.ts';
import { WalkNet } from '../src/sim/city/walk-net.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('Venice economy, logistics and human behavior', async () => {
  const layout = await loadDiskLayout();

  it('conserves every cargo crate, inventory unit and waste bin end-to-end with verified origin/destination handoffs (F6-F9)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 7 * 3600 });
    sim.run(12 * 3600);

    const crates = sim.economy.crateConservationAudit(sim.marine);
    expect(crates.ordered).toBeGreaterThan(20);
    expect(crates.delivered).toBeGreaterThan(5);
    expect(crates.discrepancy).toBe(0);
    expect(crates.marineDiscrepancy).toBe(0);
    expect(sim.marine.cargoLoadsAtOrigin).toBeGreaterThan(0);
    expect(sim.marine.cargoLoadsAwayFromOrigin).toBe(0);
    expect(sim.marine.cargoUnloadsAtDest).toBeGreaterThan(0);
    expect(sim.marine.cargoUnloadsAwayFromDest).toBe(0);
    expect(sim.people.totalPorterDeliveries).toBeGreaterThan(0);
    expect(sim.people.porterDeliveriesAtDoor).toBeGreaterThan(0);
    expect(sim.people.porterDeliveriesWrongNode).toBe(0);

    const units = sim.economy.unitConservationAudit();
    expect(units.received).toBeGreaterThan(0);
    expect(units.sold).toBeGreaterThan(0);
    expect(units.discrepancy).toBe(0);

    const waste = sim.marine.wasteBalance();
    expect(waste.generated).toBeGreaterThan(50);
    expect(waste.hauled).toBeGreaterThan(20);
    expect(waste.discrepancy).toBe(0);
  });

  it('never fabricates waste bins when a waste barge visits an empty refuse wharf (F9)', () => {
    const sim = new Sim(layout, { seed: 5, startTime: 6 * 3600 });
    // Clear all staged waste bins and reset initial waste accounting so literally zero bins exist in Venice
    for (const k of sim.marine.wharfWaste.keys()) sim.marine.wharfWaste.set(k, 0);
    sim.marine.openingWasteBins = 0;
    sim.marine.totalWasteBinsGenerated = 0;
    const before = sim.marine.wasteBalance();
    expect(before.discrepancy).toBe(0);
    expect(before.staged).toBe(0);
    sim.run(30 * 60);
    const after = sim.marine.wasteBalance();
    expect(after.discrepancy).toBe(0);
    expect(after.hauled).toBeLessThanOrEqual(after.generated);
  });

  it('enforces atomic checkout, balanced double-entry ledger, opening-stock COGS and hotel night taxes (F10-F12)', () => {
    const sim = new Sim(layout, { seed: 11, startTime: 7.5 * 3600 });

    // Unit-level atomic checkout guard on a restaurant
    const rest = sim.economy.businesses.find((b) => b.site.kind === 'restaurant' && b.stockUnits > 0)!;
    const stockBefore = rest.stockUnits;
    const revBefore = rest.revenueCents;
    // Closed at 03:00 -> rejected without touching stock or cash
    expect(sim.economy.serveCustomer(rest, 3.0, 50_000, sim.marine).ok).toBe(false);
    // Insufficient buyer funds at open hour -> rejected without touching stock or cash
    expect(sim.economy.serveCustomer(rest, 13.0, 50, sim.marine).ok).toBe(false);
    expect(rest.stockUnits).toBe(stockBefore);
    expect(rest.revenueCents).toBe(revBefore);

    // Valid sale of opening inventory recognizes positive COGS and keeps ledger balanced to 0 cents
    const sale = sim.economy.serveCustomer(rest, 13.0, 50_000, sim.marine);
    expect(sale.ok).toBe(true);
    expect(rest.stockUnits).toBe(stockBefore - 1);
    expect(rest.cogsCents).toBeGreaterThan(0);
    expect(sim.economy.ledgerAudit().trialBalanceDiscrepancyCents).toBe(0);
    expect(sim.economy.ledgerAudit().inventoryDiscrepancyCents).toBe(0);

    // Run 10 hours and verify integrated ledger, buyer-spend reconciliation, hotels, taxis and gondolas (F10-F13)
    const runSim = new Sim(layout, { seed: 11, startTime: 7.5 * 3600 });
    runSim.run(10 * 3600);

    const ledger = runSim.economy.ledgerAudit();
    expect(ledger.totalDebitsCents).toBeGreaterThan(0);
    expect(ledger.trialBalanceDiscrepancyCents).toBe(0);
    expect(ledger.treasuryDiscrepancyCents).toBe(0);
    expect(ledger.inventoryDiscrepancyCents).toBe(0);
    expect(runSim.people.totalBuyerSpendCents).toBe(ledger.customerReceiptsCents);

    expect(runSim.economy.totalBusinessRevenueEur).toBeGreaterThan(10_000);
    expect(runSim.economy.accessFeeRevenueEur).toBeGreaterThan(500);
    expect(runSim.economy.hotelTaxRevenueEur).toBeGreaterThan(100);
    const hotelRev = runSim.economy.businesses
      .filter((b) => b.site.kind === 'hotel')
      .reduce((s, b) => s + b.revenueCents, 0);
    expect(hotelRev).toBeGreaterThan(500_000);
    expect(runSim.economy.totalCityGdpEur()).toBeGreaterThan(20_000);

    // Exact person conservation & active real water-taxi / gondola rides
    expect(runSim.people.totalSpawned).toBe(runSim.people.people.length + runSim.people.totalDeparted);
    expect(runSim.people.totalBusinessVisits).toBeGreaterThan(500);
    expect(runSim.people.totalVaporettoBoardings).toBeGreaterThan(20);
    expect(runSim.people.totalTaxiRides).toBeGreaterThan(5);
    expect(runSim.people.totalGondolaRides).toBeGreaterThan(5);
  });

  it('resolves full-island walks, invalidates tide-band path cache on flood, lifts bridges/passerelle, and runs symmetric crowds & zero-length portal exits (F7, F17-F20)', () => {
    const walk = new WalkNet(layout.streets);

    // F7: long same-island route from Santa Lucia across Centro Storico to San Zaccaria resolves (>2,000 expansions, never silently null!)
    const sl = layout.streets.portals.find((p) => p.id === 'santa-lucia')!.streetNode;
    const sz = layout.streets.portals.find((p) => p.id === 'san-zaccaria-ferry')!.streetNode;
    expect(walk.sameIsland(sl, sz)).toBe(true);
    const fullWalk = walk.findPath(sl, sz, false, 0.35, false);
    expect(fullWalk).not.toBeNull();
    expect(fullWalk!.length).toBeGreaterThan(30);

    // F17: tide-keyed cache updates route when Acqua Alta floods low San Marco streets
    const [smX, smY] = project(45.4342, 12.3385);
    let lowNode = -1;
    let bestLowD = Infinity;
    for (let i = 0; i < walk.nodeCount; i += 1) {
      if (walk.elev(i) < 0.90 && walk.sameIsland(sl, i)) {
        const d = Math.hypot(walk.x(i) - smX, walk.y(i) - smY);
        if (d < bestLowD) {
          bestLowD = d;
          lowNode = i;
        }
      }
    }
    expect(lowNode).toBeGreaterThanOrEqual(0);
    const dryPath = walk.findPath(sl, lowNode, true, 0.35, false);
    const floodPath = walk.findPath(sl, lowNode, true, 1.35, false);
    expect(dryPath).not.toBeNull();
    expect(floodPath).not.toBeNull();
    // Flood-avoiding path must have fewer or equal unprotected flooded edges than the cached dry route
    const countFlood = (p: readonly number[]) => p.filter((e) => walk.isEdgeUnprotectedFlood(e, 1.35, false)).length;
    expect(countFlood(floodPath!)).toBeLessThanOrEqual(countFlood(dryPath!));

    // F20: Ponte di Rialto walking elevation matches rendered arch (> 6.5 m) and deployed passerelle lifts to 1.48 m
    const rialtoBr = layout.streets.bridges.find((b) => b.style === 'rialto')!;
    const rmx = (rialtoBr.x0 + rialtoBr.x1) * 0.5;
    const rmy = (rialtoBr.y0 + rialtoBr.y1) * 0.5;
    let rialtoEdgeIdx = -1;
    let bestBrD = Infinity;
    for (let i = 0; i < layout.streets.edges.length; i += 1) {
      const e = layout.streets.edges[i];
      if (e.kind !== 'bridge') continue;
      const mx = (walk.x(e.a) + walk.x(e.b)) * 0.5;
      const my = (walk.y(e.a) + walk.y(e.b)) * 0.5;
      const d = Math.hypot(mx - rmx, my - rmy);
      if (d < bestBrD) {
        bestBrD = d;
        rialtoEdgeIdx = i;
      }
    }
    expect(rialtoEdgeIdx).toBeGreaterThanOrEqual(0);
    expect(walk.elevationOnEdge(rialtoEdgeIdx, 0.5, false)).toBeGreaterThan(6.5);

    const passEdgeIdx = layout.streets.edges.findIndex((e) => e.passerella);
    expect(passEdgeIdx).toBeGreaterThanOrEqual(0);
    expect(walk.elevationOnEdge(passEdgeIdx, 0.5, true)).toBeGreaterThanOrEqual(1.47);
    expect(walk.elevationOnEdge(passEdgeIdx, 0.5, false)).toBeLessThan(1.0);

    // F18: two-pass crowd occupancy gives symmetric order-independent walking speeds on a shared crowded edge
    const sim = new Sim(layout, { seed: 31, startTime: 10 * 3600 });
    sim.run(180);
    const narrowIdx = layout.streets.edges.findIndex((e) => e.kind === 'calle' && e.length >= 18 && e.width <= 3.5);
    expect(narrowIdx).toBeGreaterThanOrEqual(0);
    const narrowEdge = layout.streets.edges[narrowIdx];
    const walkers = sim.people.people.filter((p) => p.role !== 'porter' && p.state === 'walking').slice(0, 6);
    expect(walkers.length).toBe(6);
    for (const w of walkers) {
      w.nodeId = narrowEdge.a;
      w.path = [narrowIdx];
      w.pathIdx = 0;
      w.edgeProgressM = 2.0;
    }
    sim.step();
    const speeds = walkers.map((w) => w.speedMs);
    expect(speeds[0]).toBeGreaterThan(0);
    for (let i = 1; i < speeds.length; i += 1) {
      expect(Math.abs(speeds[i] - speeds[0])).toBeLessThan(1e-9);
    }

    // F19: broke day-tripper already at departure portal exits cleanly via planNextGoal zero-length arrival handler
    const portal = layout.streets.portals[0];
    const visitor = sim.people.people.find((p) => p.role === 'daytripper' && p.state === 'walking')!;
    expect(visitor).toBeDefined();
    visitor.nodeId = portal.streetNode;
    visitor.portalNode = portal.streetNode;
    visitor.budgetCents = 0;
    visitor.budgetEur = 0;
    visitor.pendingMode = 'walk';
    visitor.waitPierId = null;
    visitor.destPierId = null;
    visitor.waitStazioId = null;
    visitor.state = 'visiting';
    visitor.dwellRemainingS = 0;
    const departedBefore = sim.people.totalDeparted;
    sim.step();
    expect(sim.people.totalDeparted).toBeGreaterThan(departedBefore);
    expect(sim.people.people.some((p) => p.id === visitor.id)).toBe(false);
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

  it('keeps simulation bit-for-bit deterministic and reflects state mutations in checksum (F27)', () => {
    const a = new Sim(layout, { seed: 29, startTime: 8 * 3600 });
    const b = new Sim(layout, { seed: 29, startTime: 8 * 3600 });
    a.run(6 * 3600);
    b.run(6 * 3600);
    expect(a.checksum()).toBe(b.checksum());
    expect(a.economy.treasuryEur).toBe(b.economy.treasuryEur);
    expect(a.people.totalSpawned).toBe(b.people.totalSpawned);

    // F27: mutating stock, person budget, Regatta closure or MOSE mode MUST change checksum
    const base = a.checksum();
    const shop = a.economy.businesses.find((x) => x.stockUnits > 5)!;
    const origStock = shop.stockUnits;
    shop.stockUnits = 0;
    expect(a.checksum()).not.toBe(base);
    shop.stockUnits = origStock;

    const person = a.people.people[0];
    const origBudget = person.budgetCents;
    person.budgetCents = origBudget + 137;
    expect(a.checksum()).not.toBe(base);
    person.budgetCents = origBudget;

    a.setRegattaClosure(true);
    expect(a.checksum()).not.toBe(base);
    a.setRegattaClosure(false);

    a.setMoseMode('raised');
    expect(a.checksum()).not.toBe(base);
  });
});
