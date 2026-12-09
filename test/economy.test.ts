// Closed-loop Venetian economy, discrete-choice human behavior, cargo crate & unit & waste conservation,
// double-entry general ledger accounting, walk-net tide caching and policy elasticity tests (F6-F13, F17-F20, F27).

import { describe, expect, it } from 'vitest';
import { project } from '../src/shared/geo.ts';
import { WalkNet } from '../src/sim/city/walk-net.ts';
import { CONFIG } from '../src/sim/config.ts';
import { Sim } from '../src/sim/sim.ts';
import { createOpsPanel } from '../src/ui/ops.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('Venice economy, logistics and human behavior', async () => {
  const layout = await loadDiskLayout();

  it('conserves every cargo crate, inventory unit and waste bin end-to-end with verified origin/destination handoffs and physical porter custody (F6-F9, F11)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 7 * 3600 });
    let maxCustodyDiff = 0;
    let sawPorterWalkingToWharf = false;
    for (let s = 0; s < 12 * 3600; s += 1) {
      sim.step();
      if (s % 120 === 0) {
        // F8: cratesOnHandcarts MUST equal ONLY crates on porters who physically picked up at the wharf (porter-delivering)
        const onCartsPhysical = sim.people.people
          .filter((p) => p.state === 'porter-delivering' && p.cartTask)
          .reduce((acc, p) => acc + p.cartTask!.crates, 0);
        if (sim.people.people.some((p) => p.state === 'porter-to-wharf' && p.cartTask)) {
          sawPorterWalkingToWharf = true;
        }
        maxCustodyDiff = Math.max(maxCustodyDiff, Math.abs(onCartsPhysical - sim.economy.cratesOnHandcarts));
      }
    }
    expect(maxCustodyDiff).toBe(0);
    expect(sawPorterWalkingToWharf).toBe(true);

    const crates = sim.economy.crateConservationAudit(sim.marine);
    expect(crates.ordered).toBeGreaterThan(20);
    expect(crates.delivered).toBeGreaterThan(5);
    expect(crates.discrepancy).toBe(0);
    expect(crates.marineDiscrepancy).toBe(0);
    expect(sim.marine.cargoLoadsAtOrigin).toBeGreaterThan(0);
    expect(sim.marine.cargoLoadsAwayFromOrigin).toBe(0);
    expect(sim.marine.unberthedCargoLoads).toBe(0);
    expect(sim.marine.cargoUnloadsAtDest).toBeGreaterThan(0);
    expect(sim.marine.cargoUnloadsAwayFromDest).toBe(0);
    expect(sim.people.totalPorterDeliveries).toBeGreaterThan(0);
    expect(sim.people.porterDeliveriesAtDoor).toBeGreaterThan(0);
    expect(sim.people.porterDeliveriesWrongNode).toBe(0);

    // F11: wholesale_payable matches exact configured crate costs to 0 cents (zero unit-cost rounding shortfall!)
    let expectedWholesaleCents = 0;
    for (const b of sim.economy.businesses) {
      if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
      const deliveredCrates = b.unitsReceived / CONFIG.economy.unitsPerCrate;
      expectedWholesaleCents += Math.round(deliveredCrates * CONFIG.economy.crateCostEur[b.commodity] * 100);
    }
    expect(sim.economy.accountCreditsCents('wholesale_payable')).toBe(expectedWholesaleCents);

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

    // Run 12 hours (07:30 -> 19:30) and verify integrated ledger, live hotel check-ins/check-outs, buyer-spend, taxis and gondolas (F10-F13)
    const runSim = new Sim(layout, { seed: 11, startTime: 7.5 * 3600 });
    const t0HotelRev = runSim.economy.businesses
      .filter((b) => b.site.kind === 'hotel')
      .reduce((s, b) => s + b.revenueCents, 0);
    const t0HotelTax = runSim.economy.hotelTaxRevenueCents;
    runSim.run(12 * 3600);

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
    // F12: hotel bookings, check-outs, room revenue and hotel tax actively accrue DURING the simulated day (not only at t=0!)
    expect(runSim.people.totalHotelCheckouts).toBeGreaterThan(20);
    expect(runSim.people.totalHotelCheckinsLive).toBeGreaterThan(20);
    expect(hotelRev).toBeGreaterThan(t0HotelRev + 100_000);
    expect(runSim.economy.hotelTaxRevenueCents).toBeGreaterThan(t0HotelTax + 5_000);
    expect(runSim.economy.totalCityGdpEur()).toBeGreaterThan(20_000);

    // Exact person conservation & active real water-taxi / gondola rides
    expect(runSim.people.totalSpawned).toBe(runSim.people.people.length + runSim.people.totalDeparted);
    expect(runSim.people.totalBusinessVisits).toBeGreaterThan(500);
    expect(runSim.people.totalVaporettoBoardings).toBeGreaterThan(20);
    expect(runSim.people.totalTaxiRides).toBeGreaterThan(5);
    expect(runSim.people.totalGondolaRides).toBeGreaterThan(5);
  });

  it('never teleports riders on interrupted taxi/gondola trips and keeps venue occupancy 1:1 with checked-in patrons (F13, F35)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 10 * 3600 });
    const orig = layout.canals.piers.find((p) => p.id === 'riva-di-biasio')!;
    const dest = layout.canals.piers.find((p) => p.id === 'rialto')!;
    const rider = sim.people.people.find((p) => p.role === 'overnight')!;
    rider.nodeId = orig.streetNode;
    rider.x = sim.people.walkNet.x(orig.streetNode);
    rider.y = sim.people.walkNet.y(orig.streetNode);
    rider.state = 'waiting-taxi';
    rider.pendingMode = 'waterTaxi';
    rider.waitPierId = orig.id;
    rider.destPierId = dest.id;
    const taxi = sim.marine.requestTrackedWaterTaxi(rider.id, orig.canalNode, dest.canalNode, 65, sim.tide.lagoonLevelM);
    expect(taxi).not.toBeNull();
    rider.ridingVesselId = taxi!.id;

    // Close Regatta before pickup: unboarded rider MUST NOT teleport to Rialto (0 m jump on abort!)
    sim.setRegattaClosure(true);
    sim.run(240);
    // If taxi aborted before pickup, rider started walking from orig.streetNode (not teleported 866 m to Rialto!)
    expect(Math.hypot(rider.x - sim.people.walkNet.x(dest.streetNode), rider.y - sim.people.walkNet.y(dest.streetNode))).toBeGreaterThan(200);

    // Interrupted gondola dropoff places rider on the bank beside the gondola's actual canalNode, NEVER teleporting 587 m to stazio!
    const gondola = sim.marine.vessels.find((v) => v.kind === 'gondola')!;
    const st = layout.canals.stazi.find((s) => s.id === gondola.homeId)!;
    const farNode = layout.canals.nodes.find((n) => Math.hypot(n.x - st.x, n.y - st.y) > 450)!;
    const gRider = sim.people.people.find((p) => p.role === 'daytripper' && p.id !== rider.id)!;
    gRider.state = 'riding-gondola';
    gRider.ridingVesselId = gondola.id;
    gRider.waitStazioId = st.id;
    sim.people.onGondolaDropoff(gondola, gRider.id, farNode.id, 0, false);
    expect(Math.hypot(gRider.x - farNode.x, gRider.y - farNode.y)).toBeLessThan(120);
    expect(Math.hypot(gRider.x - st.x, gRider.y - st.y)).toBeGreaterThan(300);

    // F35: alighting onto a pier that shares a café's streetNode never decrements another paying customer's occupancy
    const f35Sim = new Sim(layout, { seed: 7, startTime: 11 * 3600 });
    const sharedPier = layout.canals.piers.find((p) =>
      f35Sim.economy.businesses.some((b) => b.site.streetNode === p.streetNode && b.site.kind !== 'hotel'),
    )!;
    const sharedBiz = f35Sim.economy.businesses.find((b) => b.site.streetNode === sharedPier.streetNode && b.site.kind !== 'hotel')!;
    const patron = f35Sim.people.people.find((p) => p.role === 'overnight')!;
    const transitRider = f35Sim.people.people.find((p) => p.role === 'daytripper' && p.id !== patron.id)!;
    // Patron checks in legitimately
    sharedBiz.currentCustomers = 1;
    patron.checkedInBizId = sharedBiz.site.id;
    patron.targetBizId = sharedBiz.site.id;
    patron.state = 'visiting';
    patron.dwellRemainingS = 9999;
    // Transit rider targets sharedBiz with €0 budget (cannot be admitted), alights at sharedPier, then expires dwell
    transitRider.budgetCents = 0;
    transitRider.budgetEur = 0;
    transitRider.targetBizId = sharedBiz.site.id;
    transitRider.checkedInBizId = null;
    transitRider.destPierId = sharedPier.id;
    const vap = f35Sim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    f35Sim.marine.boardTrackedPassenger(vap, transitRider.id);
    transitRider.state = 'riding-vaporetto';
    transitRider.ridingVesselId = vap.id;
    f35Sim.people.onVaporettoDocked(vap, sharedPier.id);
    // Run 30 ticks so zero-length walk arrival fails checkout (insufficient funds) and dwell expires
    transitRider.dwellRemainingS = 1;
    f35Sim.run(30);
    // Original patron MUST STILL be counted in sharedBiz.currentCustomers (never decremented to 0 by un-admitted rider!)
    expect(sharedBiz.currentCustomers).toBeGreaterThanOrEqual(1);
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

    // F17 (exact flood-threshold cache invalidation): crossing ANY street flood threshold by 1 mm MUST invalidate cached route!
    let threshTested = false;
    for (let ei = 0; ei < layout.streets.edges.length && !threshTested; ei += 1) {
      const e = layout.streets.edges[ei];
      if (e.kind === 'bridge' || e.passerella) continue;
      const t = e.elevation + 0.04;
      if (t <= 0.85 || t >= 1.35) continue;
      const below = walk.findPath(e.a, e.b, true, t - 0.001, true);
      const above = walk.findPath(e.a, e.b, true, t + 0.001, true);
      if (below && above && below.length === 1 && below[0] === ei && (above.length !== 1 || above[0] !== ei)) {
        threshTested = true;
      }
    }
    expect(threshTested).toBe(true);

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
    // F7: every stock-using business across ALL islands (Centro Storico, Giudecca, Tronchetto) has >= 1 seeded porter on its walking component!
    const porterComps = new Set(
      sim.people.people.filter((p) => p.role === 'porter').map((p) => sim.people.walkNet.component[p.nodeId]),
    );
    for (const b of sim.economy.businesses) {
      if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
      expect(porterComps.has(sim.people.walkNet.component[b.site.streetNode]), `${b.site.id} has local porter`).toBe(true);
    }
    // F12: hotel booking transaction atomically enforces room capacity (never pushes Danieli 64 -> 65!)
    const danieli = sim.economy.byId.get('hotel-danieli')!;
    const prevOcc = danieli.occupiedRooms;
    danieli.occupiedRooms = danieli.site.capacity;
    const overBook = sim.economy.bookHotelNight(danieli, 999_999, sim.marine, true);
    expect(overBook.ok).toBe(false);
    expect(danieli.occupiedRooms).toBe(danieli.site.capacity);
    danieli.occupiedRooms = prevOcc;
    sim.run(180);
    const narrowIdx = layout.streets.edges.findIndex((e) => e.kind === 'calle' && e.length >= 18 && e.width <= 3.5);
    expect(narrowIdx).toBeGreaterThanOrEqual(0);
    const narrowEdge = layout.streets.edges[narrowIdx];
    // (Not walking to or from a standing place, whose stroll is not a street's pace.)
    const walkers = sim.people.people.filter((p) => p.role !== 'porter' && p.state === 'walking' && p.spotLeg === 'none').slice(0, 6);
    expect(walkers.length).toBe(6);
    const along = Math.atan2(
      sim.people.walkNet.y(narrowEdge.b) - sim.people.walkNet.y(narrowEdge.a),
      sim.people.walkNet.x(narrowEdge.b) - sim.people.walkNet.x(narrowEdge.a),
    );
    for (const w of walkers) {
      w.nodeId = narrowEdge.a;
      w.path = [narrowIdx];
      w.pathIdx = 0;
      w.edgeProgressM = 2.0;
      // Facing their way, so nobody slows to turn.
      w.heading = along;
    }
    sim.step();
    // Everyone has a pace of their own; the crowding on a shared street must slow them all alike.
    const shares = walkers.map((w) => w.speedMs / w.paceMs);
    expect(shares[0]).toBeGreaterThan(0);
    expect(new Set(walkers.map((w) => w.paceMs)).size, 'the walkers have paces of their own').toBeGreaterThan(1);
    for (let i = 1; i < shares.length; i += 1) {
      expect(Math.abs(shares[i] - shares[0])).toBeLessThan(1e-9);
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
    a.setMoseMode('auto');

    // F27: weather presets sharing length & first letter ('clear' vs 'caigo'), reversed person path & reversed vessel route MUST change checksum!
    a.setWeather('caigo');
    expect(a.checksum()).not.toBe(base);
    a.setWeather('clear');

    const walker = a.people.people.find((p) => p.path.length >= 3)!;
    expect(walker).toBeDefined();
    const baseWalk = a.checksum();
    walker.path.reverse();
    expect(a.checksum()).not.toBe(baseWalk);
    walker.path.reverse();

    const boat = a.marine.vessels.find((v) => v.route.length >= 3)!;
    expect(boat).toBeDefined();
    const baseBoat = a.checksum();
    boat.route.reverse();
    expect(a.checksum()).not.toBe(baseBoat);
    boat.route.reverse();

    // F39: mutating a guest's scheduled checkoutHour even by 1 second (10:00:00.5 vs 10:00:01.5) MUST change checksum!
    const guest = a.people.people.find((p) => p.role === 'overnight')!;
    expect(guest).toBeDefined();
    const origCo = guest.checkoutHour;
    guest.checkoutHour = 10 + 0.5 / 3600;
    const hHalf = a.checksum();
    guest.checkoutHour = 10 + 1.5 / 3600;
    const hOneHalf = a.checksum();
    expect(hHalf).not.toBe(hOneHalf);
    guest.checkoutHour = origCo;

    // F42: eventLogSeq keeps advancing monotonically past the 60-entry log cap and Ops panel invalidates on Sim replacement (time jump)
    for (let i = 0; i < 65; i += 1) a.log(`cap-fill-${i}`);
    expect(a.eventLog.length).toBe(60);
    const seqBefore = a.eventLogSeq;
    a.setAccessFee(20);
    expect(a.eventLog.length).toBe(60);
    expect(a.eventLogSeq).toBe(seqBefore + 1);
    a.setAccessFee(5);

    // Mount real createOpsPanel on a minimal DOM stub and verify Sim replacement with identical eventLogSeq=6 refreshes the log immediately
    interface FakeNode {
      textContent: string;
      className: string;
      innerHTML: string;
      dataset: Record<string, string>;
      children: FakeNode[];
      classList: { toggle(c: string, force?: boolean): boolean; contains(c: string): boolean };
      appendChild(n: FakeNode): FakeNode;
      append(...nodes: FakeNode[]): void;
      replaceChildren(...nodes: FakeNode[]): void;
      addEventListener(): void;
      querySelector(sel: string): FakeNode | null;
      querySelectorAll(sel: string): FakeNode[];
    }
    const mkNode = (): FakeNode => {
      const classes = new Set<string>();
      const stats = new Map<string, FakeNode>();
      const node: FakeNode = {
        textContent: '',
        className: '',
        innerHTML: '',
        dataset: {},
        children: [],
        classList: {
          toggle(c: string, force?: boolean): boolean {
            const on = force === undefined ? !classes.has(c) : force;
            if (on) classes.add(c);
            else classes.delete(c);
            return on;
          },
          contains(c: string): boolean {
            return classes.has(c);
          },
        },
        appendChild(n: FakeNode): FakeNode {
          node.children.push(n);
          return n;
        },
        append(...nodes: FakeNode[]): void {
          node.children.push(...nodes);
        },
        replaceChildren(...nodes: FakeNode[]): void {
          node.children = [...nodes];
        },
        addEventListener(): void {},
        querySelector(sel: string): FakeNode | null {
          let m = stats.get(sel);
          if (!m) {
            m = mkNode();
            stats.set(sel, m);
          }
          return m;
        },
        querySelectorAll(): FakeNode[] {
          return [];
        },
      };
      return node;
    };
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createElement: () => mkNode(),
      createDocumentFragment: () => mkNode(),
      createTextNode: (t: string) => {
        const n = mkNode();
        n.textContent = t;
        return n;
      },
    };
    try {
      const root = mkNode();
      const panel = createOpsPanel(root as unknown as HTMLElement, {
        onWeather: () => {},
        onMose: () => {},
        onAccessFee: () => {},
        onHeadway: () => {},
        onEnforce: () => {},
        onRegatta: () => {},
      });
      panel.setVisible(true);
      const simA = new Sim(layout, { seed: 7, startTime: 8 * 3600 });
      const simB = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 });
      while (simA.eventLogSeq < 4) simA.log(`alpha-${simA.eventLogSeq}`);
      simA.setAccessFee(10);
      simA.setAccessFee(20);
      while (simB.eventLogSeq < 4) simB.log(`beta-${simB.eventLogSeq}`);
      simB.setHeadwayMode('peak');
      simB.setSpeedEnforcement('strict');
      expect(simA.eventLogSeq).toBe(6);
      expect(simB.eventLogSeq).toBe(6);
      panel.update(simA);
      const logNode = panel.el.querySelector('[data-stat="log"]') as unknown as FakeNode;
      const flattenText = (n: FakeNode): string =>
        n.textContent + n.children.map((c) => flattenText(c)).join('|');
      expect(flattenText(logNode)).toContain('€20');
      panel.update(simB);
      const afterText = flattenText(logNode);
      expect(afterText).toContain('strict');
      expect(afterText).not.toContain('€20');
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }

    const vap = a.marine.vessels.find((v) => v.kind === 'vaporetto' && v.stopIds.length > 2)!;
    const baseStops = a.checksum();
    vap.stopIds.reverse();
    expect(a.checksum()).not.toBe(baseStops);
    vap.stopIds.reverse();
  });
});
