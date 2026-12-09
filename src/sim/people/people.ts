// Individual Venetian Pedestrian, Tourist, Resident & Handcart Porter (Facchino) Simulation.
//
// Invariants:
// - Strict person conservation: totalSpawned === people.length + totalDeparted.
// - Discrete-choice behavior from src/sim/behaviour/ governs activity, venue and transport mode
//   (walk, ACTV vaporetto, water taxi, gondola) with real vessel boarding and atomic cent payments.
// - Two-pass crowd occupancy gives symmetric order-independent walking speeds on every edge.
// - Handcart porters physically travel to exact wharf and business street nodes (0 remote completions).
// - Zero-length trips (such as departing from one's arrival portal) run through the same arrival handler.

import type { Layout, Pier, Stazio } from '../../shared/layout.ts';
import { chooseNextActivity, chooseTravelMode, chooseVenueIndex, type ActivityGoal } from '../behaviour/choice.ts';
import { clamp } from '../behaviour/geometry.ts';
import { DEFERRED_PATH, WalkNet } from '../city/walk-net.ts';
import { CONFIG } from '../config.ts';
import type { BusinessState, EconomySim, WharfCrateTask } from '../economy/economy.ts';
import type { MarineSim, Vessel } from '../marine/marine.ts';
import type { Rng } from '../rng.ts';
import type { TideSim } from '../water/tide.ts';

export type PersonRole = 'resident' | 'overnight' | 'daytripper' | 'worker' | 'porter';

export type PersonState =
  | 'walking'
  | 'visiting'
  | 'waiting-vaporetto'
  | 'riding-vaporetto'
  | 'waiting-taxi'
  | 'riding-taxi'
  | 'riding-gondola'
  | 'porter-idle'
  | 'porter-to-wharf'
  | 'porter-delivering';

export interface Person {
  id: number;
  name: string;
  role: PersonRole;
  outfit: number; // 0..23 deterministic palette row
  x: number;
  y: number;
  z: number;
  heading: number;
  speedMs: number;
  /** Authoritative wallet in exact integer euro-cents (budgetEur kept synchronized). */
  budgetCents: number;
  budgetEur: number;
  hunger: number; // 0..1
  fatigue: number; // 0..1
  stopsDone: number;
  /** Navigation & activity state */
  state: PersonState;
  nodeId: number;
  path: number[];
  pathIdx: number;
  edgeProgressM: number;
  goal: ActivityGoal;
  targetBizId: string | null;
  /** Venue ID where this person was actually admitted via `serveCustomer` (1:1 with `currentCustomers`, F35). */
  checkedInBizId: string | null;
  homeNode: number;
  homeHotelId: string | null;
  /** Pending Venetian hotel to check into upon arrival (for afternoon overnight arrivals, F12). */
  pendingCheckinHotelId: string | null;
  /** Morning checkout hour for departing overnight guests (null if staying multi-night, F12). */
  checkoutHour: number | null;
  /** Simulated day index on or after which `checkoutHour` triggers (F12). */
  checkoutDay: number;
  /** Last simulated day index whose hotel night this guest already paid (F12). */
  hotelNightPaidDay: number;
  portalNode: number;
  dwellRemainingS: number;
  /** Transit / water-taxi / gondola transfer state */
  pendingMode: 'walk' | 'vaporetto' | 'waterTaxi' | 'gondola';
  waitPierId: string | null;
  destPierId: string | null;
  waitStazioId: string | null;
  ridingVesselId: number;
  /** Porter handcart cargo task */
  cartTask: WharfCrateTask | null;
  /** True ONLY after porter physically reached the wharf and moved crates onto their handcart (F8). */
  cartPickedUp: boolean;
  assignedWharfId: string | null;
}

const FIRST_NAMES = [
  'Marco', 'Giulia', 'Matteo', 'Sofia', 'Luca', 'Chiara', 'Lorenzo', 'Elena', 'Alessandro', 'Francesca',
  'Emma', 'Noah', 'Liam', 'Olivia', 'Hiro', 'Yuki', 'Claire', 'Pierre', 'Hannah', 'Lukas', 'Mei', 'Wei',
];

const F64_BUF = new ArrayBuffer(8);
const F64_VIEW = new Float64Array(F64_BUF);
const I32_VIEW = new Int32Array(F64_BUF);

const STATE_CODES: Record<PersonState, number> = {
  walking: 1,
  visiting: 2,
  'waiting-vaporetto': 3,
  'riding-vaporetto': 4,
  'waiting-taxi': 5,
  'riding-taxi': 6,
  'riding-gondola': 7,
  'porter-idle': 8,
  'porter-to-wharf': 9,
  'porter-delivering': 10,
};

export class PeopleSim {
  readonly walkNet: WalkNet;
  readonly people: Person[] = [];
  private readonly layout: Layout;
  private readonly rng: Rng;
  private readonly economy: EconomySim;
  private readonly marine: MarineSim;

  totalSpawned = 0;
  totalDeparted = 0;
  totalVaporettoBoardings = 0;
  totalTaxiRides = 0;
  totalGondolaRides = 0;
  totalHotelBookings = 0;
  totalHotelCheckinsLive = 0;
  totalHotelCheckouts = 0;
  totalHotelRollovers = 0;
  totalPorterDeliveries = 0;
  porterDeliveriesAtDoor = 0;
  porterDeliveriesWrongNode = 0;
  totalBusinessVisits = 0;
  /** Exact sum of integer cents debited from all people's wallets (including departed visitors). */
  totalBuyerSpendCents = 0;
  peakActivePeople = 0;

  private nextPersonId = 1;
  private arrivalAccumulator = 0;
  private hotelArrivalAccumulator = 0;
  private lastSecondsOfDay = -1;
  private dayIndex = 0;
  private readonly centroComp: number;
  private readonly mainPiers: readonly Pier[];
  private readonly gondolaStazi: readonly Stazio[];
  private readonly edgeGeoLengths: Float64Array;
  private readonly edgeHeadingAB: Float64Array;
  private readonly edgeHeadingBA: Float64Array;
  private readonly edgeWalkMult: Float64Array;
  private readonly edgePorterMult: Float64Array;
  private readonly edgeWalkStamp: Int32Array;
  private readonly edgePorterStamp: Int32Array;
  private slowTickStamp = 0;

  constructor(layout: Layout, rng: Rng, economy: EconomySim, marine: MarineSim, startSecondsOfDay: number) {
    this.layout = layout;
    this.walkNet = new WalkNet(layout.streets);
    const nEdges = layout.streets.edges.length;
    this.edgeGeoLengths = new Float64Array(nEdges);
    this.edgeHeadingAB = new Float64Array(nEdges);
    this.edgeHeadingBA = new Float64Array(nEdges);
    this.edgeWalkMult = new Float64Array(nEdges);
    this.edgePorterMult = new Float64Array(nEdges);
    this.edgeWalkStamp = new Int32Array(nEdges);
    this.edgePorterStamp = new Int32Array(nEdges);
    for (let i = 0; i < nEdges; i += 1) {
      const e = layout.streets.edges[i];
      const dx = this.walkNet.x(e.b) - this.walkNet.x(e.a);
      const dy = this.walkNet.y(e.b) - this.walkNet.y(e.a);
      this.edgeGeoLengths[i] = Math.max(0.5, Math.hypot(dx, dy));
      this.edgeHeadingAB[i] = Math.atan2(dy, dx);
      this.edgeHeadingBA[i] = Math.atan2(-dy, -dx);
    }
    this.rng = rng;
    this.economy = economy;
    this.marine = marine;

    const santaLucia = layout.streets.portals.find((p) => p.id === 'santa-lucia') ?? layout.streets.portals[0];
    this.centroComp = this.walkNet.component[santaLucia.streetNode];
    this.mainPiers = layout.canals.piers.filter((p) => this.walkNet.component[p.streetNode] === this.centroComp);
    this.gondolaStazi = layout.canals.stazi.filter(
      (s) => s.kind === 'gondola' && this.walkNet.component[s.streetNode] === this.centroComp,
    );

    this.seedInitialPopulation(startSecondsOfDay);
    this.lastSecondsOfDay = startSecondsOfDay;
  }

  private nearestStreetNodeAny(x: number, y: number): number {
    let bestCentro = this.layout.streets.portals[0].streetNode;
    let bestCentroD = Infinity;
    let bestAny = bestCentro;
    let bestAnyD = Infinity;
    for (let i = 0; i < this.walkNet.nodeCount; i += 1) {
      const d = Math.hypot(this.walkNet.x(i) - x, this.walkNet.y(i) - y);
      if (d < bestAnyD) {
        bestAnyD = d;
        bestAny = i;
      }
      if (this.walkNet.component[i] === this.centroComp && d < bestCentroD) {
        bestCentroD = d;
        bestCentro = i;
      }
    }
    // Prefer Centro Storico ONLY when it sits right beside the boat (<= 80 m); otherwise disembark on the nearest bank (F13)
    return bestCentroD <= bestAnyD + 20 && bestCentroD <= 80 ? bestCentro : bestAny;
  }

  private nearestCentroStreetNode(x: number, y: number): number {
    return this.nearestStreetNodeAny(x, y);
  }

  private randomCentroNode(): number {
    for (let tries = 0; tries < 25; tries += 1) {
      const idx = this.rng.int(0, this.walkNet.nodeCount - 1);
      if (this.walkNet.component[idx] === this.centroComp) return idx;
    }
    return this.layout.streets.portals[0].streetNode;
  }

  private debitWallet(p: Person, cents: number): void {
    const c = Math.max(0, Math.round(cents));
    p.budgetCents = Math.max(0, p.budgetCents - c);
    p.budgetEur = p.budgetCents / 100;
    this.totalBuyerSpendCents += c;
  }

  private spawnPerson(role: PersonRole, startNode: number, homeNode: number, portalNode: number, extra: Partial<Person> = {}): Person {
    const id = this.nextPersonId++;
    const x = this.walkNet.x(startNode);
    const y = this.walkNet.y(startNode);
    const z = this.walkNet.elev(startNode);
    const isResident = role === 'resident' || role === 'worker' || role === 'porter';
    const budgetCents =
      extra.budgetCents ??
      Math.round(
        (role === 'overnight'
          ? this.rng.range(480, 920)
          : role === 'daytripper'
            ? this.rng.range(65, 240)
            : this.rng.range(35, 120)) * 100,
      );

    const p: Person = {
      id,
      name: `${this.rng.pick(FIRST_NAMES)} #${id}`,
      role,
      outfit: role === 'porter' ? 22 : role === 'worker' ? 21 : isResident ? this.rng.int(0, 9) : this.rng.int(10, 20),
      x,
      y,
      z,
      heading: this.rng.range(0, Math.PI * 2),
      speedMs: 0,
      budgetCents,
      budgetEur: budgetCents / 100,
      hunger: this.rng.range(0.15, 0.55),
      fatigue: this.rng.range(0.05, 0.35),
      stopsDone: 0,
      state: role === 'porter' ? 'porter-idle' : 'visiting',
      nodeId: startNode,
      path: [],
      pathIdx: 0,
      edgeProgressM: 0,
      goal: 'campo',
      targetBizId: null,
      checkedInBizId: null,
      homeNode,
      homeHotelId: null,
      pendingCheckinHotelId: null,
      checkoutHour: null,
      checkoutDay: this.dayIndex,
      hotelNightPaidDay: this.dayIndex,
      portalNode,
      dwellRemainingS: this.rng.range(5, 120),
      pendingMode: 'walk',
      waitPierId: null,
      destPierId: null,
      waitStazioId: null,
      ridingVesselId: -1,
      cartTask: null,
      cartPickedUp: false,
      assignedWharfId: null,
      ...extra,
    };
    p.budgetEur = p.budgetCents / 100;
    this.people.push(p);
    this.totalSpawned += 1;
    if (this.people.length > this.peakActivePeople) this.peakActivePeople = this.people.length;
    return p;
  }

  private seedInitialPopulation(startSecondsOfDay: number): void {
    const hour = startSecondsOfDay / 3600;
    const allHotels = this.economy.byKind.get('hotel') ?? [];
    const centroHotels = allHotels.filter((b) => this.walkNet.component[b.site.streetNode] === this.centroComp);
    const hotels = centroHotels.length > 0 ? centroHotels : allHotels;

    const centroWharves = this.layout.canals.wharves.filter(
      (w) => (w.kind === 'wharf' || w.kind === 'market') && this.walkNet.component[w.streetNode] === this.centroComp,
    );
    const giudeccaWharf = this.layout.canals.wharves.find((w) => w.id === 'wharf-giudecca');
    const tronchettoWharf = this.layout.canals.wharves.find((w) => w.id === 'wharf-tronchetto');

    // 1. Dedicated Venetian handcart porters (Facchini): 4 on Giudecca + 2 on Tronchetto + 42 in Centro Storico
    // so 100% of freight-served islands (including Tronchetto businesses) have local porters (F7)!
    const giudeccaCount = giudeccaWharf ? 4 : 0;
    const tronchettoCount = tronchettoWharf && this.walkNet.component[tronchettoWharf.streetNode] !== this.centroComp ? 2 : 0;
    for (let i = 0; i < CONFIG.people.porters; i += 1) {
      const w =
        i < giudeccaCount && giudeccaWharf
          ? giudeccaWharf
          : i < giudeccaCount + tronchettoCount && tronchettoWharf
            ? tronchettoWharf
            : centroWharves[(i - giudeccaCount - tronchettoCount) % Math.max(1, centroWharves.length)];
      const node = w ? w.streetNode : this.randomCentroNode();
      this.spawnPerson('porter', node, node, node, {
        assignedWharfId: w?.id ?? null,
        state: 'porter-idle',
        dwellRemainingS: this.rng.range(2, 15),
      });
    }

    // 2. Venetian local residents
    for (let i = 0; i < CONFIG.people.residents; i += 1) {
      const home = this.randomCentroNode();
      const start = hour >= 7 && hour <= 21 ? this.randomCentroNode() : home;
      this.spawnPerson('resident', start, home, home, {
        dwellRemainingS: this.rng.range(3, 90),
      });
    }

    // 3. Overnight hotel guests checked into real OSM Venetian hotels (paying room rate + Imposta di Soggiorno!)
    const centroPortals = this.layout.streets.portals.filter((pt) => this.walkNet.component[pt.streetNode] === this.centroComp);
    for (let i = 0; i < CONFIG.people.overnightGuests; i += 1) {
      const hotel = hotels.length > 0 ? hotels[i % hotels.length] : null;
      const home = hotel && this.walkNet.component[hotel.site.streetNode] === this.centroComp ? hotel.site.streetNode : this.randomCentroNode();
      const portal = centroPortals.length > 0 ? centroPortals[i % centroPortals.length].streetNode : home;
      const start = hour >= 8.5 && hour <= 21.5 ? this.randomCentroNode() : home;
      // ~35% of morning overnight guests check out between 08:30 and 11:30; ~65% stay multi-night (F12)
      const departingToday = i % 3 === 0;
      const guest = this.spawnPerson('overnight', start, home, portal, {
        homeHotelId: null,
        checkoutHour: departingToday ? this.rng.range(8.5, 11.5) : null,
        checkoutDay: 0,
        hotelNightPaidDay: 0,
        dwellRemainingS: this.rng.range(5, 110),
      });
      if (hotel) {
        const booking = this.economy.bookHotelNight(hotel, guest.budgetCents, this.marine, true);
        if (booking.ok) {
          guest.homeHotelId = hotel.site.id;
          this.debitWallet(guest, booking.totalChargedCents);
          this.totalHotelBookings += 1;
        }
      }
    }

    // 4. Seed initial daytime tourists if starting mid-day so Piazza San Marco & Rialto bustle immediately
    if (hour >= 8 && hour <= 18) {
      const initialTrippers = Math.round(280 * this.economy.dayTripperDemandMultiplier());
      const portals = this.layout.streets.portals.filter((p) => this.walkNet.component[p.streetNode] === this.centroComp);
      for (let i = 0; i < initialTrippers; i += 1) {
        const portal = portals[i % Math.max(1, portals.length)];
        const campo = this.rng.pick(this.layout.places.campi);
        const start = this.walkNet.component[campo.streetNode] === this.centroComp ? campo.streetNode : this.randomCentroNode();
        const tripper = this.spawnPerson('daytripper', start, portal.streetNode, portal.streetNode, {
          stopsDone: this.rng.int(0, 2),
          dwellRemainingS: this.rng.range(3, 60),
        });
        const feeCents = this.economy.recordAccessFee(tripper.budgetCents);
        if (feeCents > 0) this.debitWallet(tripper, feeCents);
      }
    }
  }

  /** Called by MarineSim whenever an ACTV vaporetto docks at pierId. */
  onVaporettoDocked(vessel: Vessel, pierId: string): void {
    const pier = this.marine.net.pierById.get(pierId);
    if (!pier) return;

    // 1. Alight tracked passengers whose destination pier is here
    for (const p of this.people) {
      if (p.state === 'riding-vaporetto' && p.ridingVesselId === vessel.id && p.destPierId === pierId) {
        this.marine.alightTrackedPassenger(vessel, p.id);
        p.ridingVesselId = -1;
        p.nodeId = pier.streetNode;
        p.x = this.walkNet.x(p.nodeId);
        p.y = this.walkNet.y(p.nodeId);
        p.z = this.walkNet.elev(p.nodeId);
        p.destPierId = null;
        p.waitPierId = null;
        p.pendingMode = 'walk';
        const targetNode = this.targetNodeFor(p);
        const path = this.walkNet.findPath(p.nodeId, targetNode);
        if (path && path.length > 0) {
          p.path = path;
          p.pathIdx = 0;
          p.edgeProgressM = 0;
          p.state = 'walking';
        } else if (path && path.length === 0) {
          // Pier shares the destination's streetNode: route through handleWalkArrival on this tick so checkout runs (F35)
          p.path = [];
          p.pathIdx = 0;
          p.edgeProgressM = 0;
          p.state = 'walking';
        } else {
          p.state = 'visiting';
          p.dwellRemainingS = 15;
        }
      }
    }

    // 2. Board waiting passengers using authoritative vessel passenger manifest & atomic fare payment
    for (const p of this.people) {
      if (p.state !== 'waiting-vaporetto' || p.waitPierId !== pierId) continue;
      if (vessel.trackedPassengerIds.size >= vessel.maxPassengers) break;
      if (p.destPierId && vessel.stopIds.includes(p.destPierId)) {
        const isRes = p.role === 'resident' || p.role === 'worker' || p.role === 'porter';
        const chargedCents = this.economy.recordTransitFare(isRes, p.budgetCents);
        if (chargedCents <= 0) {
          // Cannot afford vaporetto fare: cancel pier wait and walk cleanly
          p.waitPierId = null;
          p.destPierId = null;
          p.pendingMode = 'walk';
          p.state = 'visiting';
          p.dwellRemainingS = 5;
          continue;
        }
        if (this.marine.boardTrackedPassenger(vessel, p.id)) {
          this.debitWallet(p, chargedCents);
          p.state = 'riding-vaporetto';
          p.ridingVesselId = vessel.id;
          p.waitPierId = null;
          this.totalVaporettoBoardings += 1;
        }
      }
    }
  }

  /** Called by MarineSim when a hailed water taxi arrives at the pickup pier for `personId`. */
  onTaxiPickup(vessel: Vessel, personId: number): void {
    const p = this.people.find((item) => item.id === personId);
    const validWait =
      p &&
      ((p.state === 'waiting-taxi' && p.ridingVesselId === vessel.id) ||
        (p.pendingMode === 'waterTaxi' && p.ridingVesselId === -1));
    if (!validWait) {
      // Rider already abandoned wait or boarded another vessel: keep manifests clean!
      this.marine.alightTrackedPassenger(vessel, personId);
      return;
    }
    const charged = this.economy.recordTaxiFare(vessel.activeFareEur, p.budgetCents);
    if (charged > 0) {
      this.debitWallet(p, charged);
      this.totalTaxiRides += 1;
    }
    p.state = 'riding-taxi';
    p.ridingVesselId = vessel.id;
    p.waitPierId = null;
  }

  /** Called by MarineSim when a water taxi completes or aborts dropoff of `personId`. */
  onTaxiDropoff(vessel: Vessel, personId: number, canalNode: number, _fareEur: number, completed = true): void {
    const p = this.people.find((item) => item.id === personId);
    if (!p) return;
    const wasAboard = p.state === 'riding-taxi';
    const destPier = p.destPierId ? this.marine.net.pierById.get(p.destPierId) : null;
    p.ridingVesselId = -1;
    p.pendingMode = 'walk';
    p.waitPierId = null;
    p.destPierId = null;
    if (completed) {
      if (destPier && this.walkNet.component[destPier.streetNode] === this.centroComp) {
        p.nodeId = destPier.streetNode;
      } else {
        const cn = this.marine.net.nodes[canalNode];
        p.nodeId = this.nearestCentroStreetNode(cn ? cn.x : vessel.x, cn ? cn.y : vessel.y);
      }
      p.x = this.walkNet.x(p.nodeId);
      p.y = this.walkNet.y(p.nodeId);
      p.z = this.walkNet.elev(p.nodeId);
    } else if (wasAboard) {
      // Interrupted while aboard: disembark on the bank beside the taxi's ACTUAL canal node, NEVER teleport to destPier (F13)
      const cn = this.marine.net.nodes[canalNode];
      p.nodeId = this.nearestCentroStreetNode(cn ? cn.x : vessel.x, cn ? cn.y : vessel.y);
      p.x = this.walkNet.x(p.nodeId);
      p.y = this.walkNet.y(p.nodeId);
      p.z = this.walkNet.elev(p.nodeId);
    }
    // If !completed && !wasAboard (e.g. cancelled while waiting-taxi): leave p.nodeId untouched (0 m jump, F13)!

    const targetNode = this.targetNodeFor(p);
    const path = this.walkNet.findPath(p.nodeId, targetNode);
    if (path && path.length > 0) {
      p.path = path;
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'walking';
    } else if (path && path.length === 0) {
      // Zero-length walk after disembarking: run handleWalkArrival on this tick so checkout/departure executes (F35)
      p.path = [];
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'walking';
    } else {
      p.state = 'visiting';
      p.dwellRemainingS = 15;
    }
  }

  /** Called by MarineSim when a gondola scenic loop returns or aborts with `personId`. */
  onGondolaDropoff(vessel: Vessel, personId: number, canalNode: number, _fareEur: number, completed = true): void {
    const p = this.people.find((item) => item.id === personId);
    if (!p) return;
    const wasAboard = p.state === 'riding-gondola';
    const st = p.waitStazioId ? this.marine.net.stazioById.get(p.waitStazioId) : null;
    p.ridingVesselId = -1;
    p.pendingMode = 'walk';
    p.waitStazioId = null;
    if (completed) {
      if (st && canalNode === st.canalNode && this.walkNet.component[st.streetNode] === this.centroComp) {
        p.nodeId = st.streetNode;
      } else {
        const cn = this.marine.net.nodes[canalNode];
        p.nodeId = this.nearestCentroStreetNode(cn ? cn.x : vessel.x, cn ? cn.y : vessel.y);
      }
      p.x = this.walkNet.x(p.nodeId);
      p.y = this.walkNet.y(p.nodeId);
      p.z = this.walkNet.elev(p.nodeId);
    } else if (wasAboard) {
      // Interrupted mid-canal: disembark onto the bank beside the gondola's ACTUAL canal node, NEVER teleport to stazio (F13)
      const cn = this.marine.net.nodes[canalNode];
      p.nodeId = this.nearestCentroStreetNode(cn ? cn.x : vessel.x, cn ? cn.y : vessel.y);
      p.x = this.walkNet.x(p.nodeId);
      p.y = this.walkNet.y(p.nodeId);
      p.z = this.walkNet.elev(p.nodeId);
    }
    p.stopsDone += 1;
    p.state = 'visiting';
    p.dwellRemainingS = this.rng.range(180, 480);
  }

  private targetNodeFor(p: Person): number {
    if (p.pendingCheckinHotelId) {
      const h = this.economy.byId.get(p.pendingCheckinHotelId);
      if (h) return h.site.streetNode;
    }
    if (p.goal === 'depart') return p.portalNode;
    if (p.goal === 'home') return p.homeNode;
    if (p.targetBizId) {
      const b = this.economy.byId.get(p.targetBizId);
      if (b) return b.site.streetNode;
    }
    const campo = this.rng.pick(this.layout.places.campi);
    return this.walkNet.component[campo.streetNode] === this.centroComp ? campo.streetNode : p.homeNode;
  }

  private nearestMainPier(x: number, y: number): Pier | null {
    if (this.mainPiers.length === 0) return null;
    let best = this.mainPiers[0];
    let bestD = Infinity;
    for (const pier of this.mainPiers) {
      const d = Math.hypot(pier.x - x, pier.y - y);
      if (d < bestD) {
        bestD = d;
        best = pier;
      }
    }
    return best;
  }

  private nearestGondolaStazio(x: number, y: number): Stazio | null {
    if (this.gondolaStazi.length === 0) return null;
    let best: Stazio | null = null;
    let bestD = 360;
    for (const st of this.gondolaStazi) {
      const d = Math.hypot(st.x - x, st.y - y);
      if (d < bestD) {
        bestD = d;
        best = st;
      }
    }
    return best;
  }

  /** Shared arrival handler for both completed walks and zero-length trips (e.g. already at departure portal).
   *  Returns true if the person departed Venice and was removed from `this.people`. */
  private handleWalkArrival(p: Person, index: number, hour: number, tide: TideSim): boolean {
    // 1. Arrived at boarding pier for vaporetto
    if (p.pendingMode === 'vaporetto' && p.waitPierId && p.destPierId) {
      p.state = 'waiting-vaporetto';
      p.dwellRemainingS = 0;
      return false;
    }

    // 2. Arrived at boarding pier to hail real water taxi
    if (p.pendingMode === 'waterTaxi' && p.waitPierId && p.destPierId) {
      const orig = this.marine.net.pierById.get(p.waitPierId);
      const dest = this.marine.net.pierById.get(p.destPierId);
      const fareEur = CONFIG.marine.classes.waterTaxi.baseFareEur;
      if (orig && dest && p.budgetCents >= Math.round(fareEur * 100)) {
        const taxi = this.marine.requestTrackedWaterTaxi(p.id, orig.canalNode, dest.canalNode, fareEur, tide.lagoonLevelM);
        if (taxi) {
          if (p.state !== 'riding-taxi') {
            p.state = 'waiting-taxi';
            p.ridingVesselId = taxi.id;
            p.dwellRemainingS = 0;
          }
          return false;
        }
      }
      // No idle taxi available right now: gracefully walk to final destination instead
      p.pendingMode = 'walk';
      p.waitPierId = null;
      p.destPierId = null;
      const walkPath = this.walkNet.findPath(p.nodeId, this.targetNodeFor(p), tide.lagoonLevelM > 0.80, tide.lagoonLevelM, tide.passerelleDeployed);
      if (walkPath && walkPath.length > 0) {
        p.path = walkPath;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = 'walking';
        return false;
      }
    }

    // 3. Arrived at gondola stazio to board a real gondola scenic loop
    if (p.pendingMode === 'gondola' && p.waitStazioId) {
      const fareEur = hour >= 19 || hour < 8 ? CONFIG.marine.classes.gondola.nightFareEur : CONFIG.marine.classes.gondola.dayFareEur;
      if (p.budgetCents >= Math.round(fareEur * 100)) {
        const gondola = this.marine.boardGondolaAtStazio(p.id, p.waitStazioId, fareEur, tide.lagoonLevelM);
        if (gondola) {
          const charged = this.economy.recordGondolaFare(fareEur, p.budgetCents);
          if (charged > 0) {
            this.debitWallet(p, charged);
            this.totalGondolaRides += 1;
          }
          p.state = 'riding-gondola';
          p.ridingVesselId = gondola.id;
          return false;
        }
      }
      p.pendingMode = 'walk';
      p.waitStazioId = null;
    }

    // 4. Departing visitor (day-tripper OR checked-out overnight guest) leaving Venice via portal
    if (p.goal === 'depart' && (p.role === 'daytripper' || (p.role === 'overnight' && p.homeHotelId === null)) && p.nodeId === p.portalNode) {
      if (p.checkedInBizId) {
        const prev = this.economy.byId.get(p.checkedInBizId);
        if (prev) prev.currentCustomers = Math.max(0, prev.currentCustomers - 1);
        p.checkedInBizId = null;
      }
      this.people.splice(index, 1);
      this.totalDeparted += 1;
      return true;
    }

    // 4b. Arriving overnight guest checking into their real Venetian hotel (live room revenue + hotel tax, F12)
    if (p.pendingCheckinHotelId) {
      const hotel = this.economy.byId.get(p.pendingCheckinHotelId);
      if (hotel && p.nodeId === hotel.site.streetNode) {
        const booking = this.economy.bookHotelNight(hotel, p.budgetCents, this.marine, true);
        p.pendingCheckinHotelId = null;
        if (booking.ok) {
          this.debitWallet(p, booking.totalChargedCents);
          this.totalHotelBookings += 1;
          this.totalHotelCheckinsLive += 1;
          p.homeHotelId = hotel.site.id;
          p.homeNode = hotel.site.streetNode;
          // Paid for tonight's stay (dayIndex + 1 covers tonight's midnight rollover) and scheduled real checkout (F12)
          p.hotelNightPaidDay = this.dayIndex + 1;
          p.checkoutHour = this.rng.range(8.5, 11.5);
          p.checkoutDay = this.dayIndex + (this.rng.next() < 0.5 ? 1 : 2);
        }
        p.stopsDone += 1;
        p.state = 'visiting';
        p.dwellRemainingS = this.rng.range(480, 1200);
        return false;
      }
    }

    // 5. Arrived at a business: execute atomic checkout validating open hours, stock & buyer funds!
    if (p.targetBizId) {
      const biz = this.economy.byId.get(p.targetBizId);
      if (biz && p.nodeId === biz.site.streetNode) {
        const res = this.economy.serveCustomer(biz, hour, p.budgetCents, this.marine);
        if (res.ok) {
          if (res.totalChargedCents > 0) this.debitWallet(p, res.totalChargedCents);
          this.totalBusinessVisits += 1;
          if (biz.site.kind === 'restaurant' || biz.site.kind === 'bacaro' || biz.site.kind === 'cafe' || biz.site.kind === 'market') {
            p.hunger = Math.max(0, p.hunger - 0.55);
          }
          // Release any stale check-in defensively before admitting to new venue (1:1 occupancy invariant, F35)
          if (p.checkedInBizId && p.checkedInBizId !== biz.site.id) {
            const old = this.economy.byId.get(p.checkedInBizId);
            if (old) old.currentCustomers = Math.max(0, old.currentCustomers - 1);
            p.checkedInBizId = null;
          }
          if (p.checkedInBizId !== biz.site.id) {
            biz.currentCustomers += 1;
            p.checkedInBizId = biz.site.id;
          }
        } else {
          p.targetBizId = null;
        }
      }
    }

    p.stopsDone += 1;
    p.state = 'visiting';
    p.dwellRemainingS =
      p.goal === 'home'
        ? this.rng.range(900, 2400)
        : p.goal === 'restaurant' || p.goal === 'museum'
          ? this.rng.range(900, 2100)
          : this.rng.range(360, 1080);
    return false;
  }

  /** Returns true if the person departed Venice immediately (zero-length departure). */
  private planNextGoal(p: Person, index: number, hour: number, tide: TideSim): boolean {
    // Release occupancy ONLY if this person was actually admitted via serveCustomer (F35)
    if (p.checkedInBizId) {
      const prev = this.economy.byId.get(p.checkedInBizId);
      if (prev) prev.currentCustomers = Math.max(0, prev.currentCustomers - 1);
      p.checkedInBizId = null;
    }
    p.targetBizId = null;
    p.pendingMode = 'walk';
    p.waitPierId = null;
    p.destPierId = null;
    p.waitStazioId = null;

    // Newly arrived overnight guest heading straight to their hotel for check-in (F12)
    if (p.pendingCheckinHotelId) {
      const h = this.economy.byId.get(p.pendingCheckinHotelId);
      if (h) {
        p.goal = 'home';
        const destNode = h.site.streetNode;
        if (p.nodeId === destNode) return this.handleWalkArrival(p, index, hour, tide);
        const path = this.walkNet.findPath(p.nodeId, destNode, tide.lagoonLevelM > 0.78, tide.lagoonLevelM, tide.passerelleDeployed);
        if (path && path.length > 0) {
          p.path = path;
          p.pathIdx = 0;
          p.edgeProgressM = 0;
          p.state = 'walking';
          return false;
        }
      }
      p.pendingCheckinHotelId = null;
    }

    // Morning hotel checkout & departure for departing overnight guests (08:30–11:30 on checkoutDay, F12)
    if (p.role === 'overnight' && p.checkoutHour !== null && this.dayIndex >= p.checkoutDay && hour >= p.checkoutHour && p.homeHotelId !== null) {
      const hotel = this.economy.byId.get(p.homeHotelId);
      if (hotel) {
        this.economy.checkoutHotelGuest(hotel);
        this.totalHotelCheckouts += 1;
      }
      p.homeHotelId = null;
      p.checkoutHour = null;
      p.goal = 'depart';
      const destNode = p.portalNode;
      if (p.nodeId === destNode) return this.handleWalkArrival(p, index, hour, tide);
      const path = this.walkNet.findPath(p.nodeId, destNode, tide.lagoonLevelM > 0.78, tide.lagoonLevelM, tide.passerelleDeployed);
      if (path && path.length > 0) {
        p.path = path;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = 'walking';
        return false;
      }
    }

    // Checked-out overnight guest finishing trip to departure portal
    if (p.role === 'overnight' && p.homeHotelId === null && p.pendingCheckinHotelId === null) {
      p.goal = 'depart';
      const destNode = p.portalNode;
      if (p.nodeId === destNode) return this.handleWalkArrival(p, index, hour, tide);
      const path = this.walkNet.findPath(p.nodeId, destNode, tide.lagoonLevelM > 0.78, tide.lagoonLevelM, tide.passerelleDeployed);
      if (path && path.length > 0) {
        p.path = path;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = 'walking';
        return false;
      }
    }

    const goal = chooseNextActivity(
      {
        hour,
        isResident: p.role === 'resident' || p.role === 'worker',
        isDayTripper: p.role === 'daytripper',
        hunger: p.hunger,
        fatigue: p.fatigue,
        budgetEur: p.budgetEur,
        outdoorAppeal: tide.weather.outdoorAppeal,
        stopsDone: p.stopsDone,
      },
      this.rng.next(),
    );
    p.goal = goal;

    let destNode = p.homeNode;
    if (goal === 'depart') {
      destNode = p.portalNode;
    } else if (goal === 'home') {
      destNode = p.homeNode;
    } else if (goal === 'campo') {
      const c = this.rng.pick(this.layout.places.campi);
      destNode = this.walkNet.component[c.streetNode] === this.centroComp ? c.streetNode : this.randomCentroNode();
    } else {
      // Discrete-choice venue selection across open, affordable businesses of that kind
      const pool = (this.economy.byKind.get(goal) ?? []).filter(
        (b) =>
          this.economy.isOpen(b, hour) &&
          this.walkNet.component[b.site.streetNode] === this.centroComp &&
          p.budgetCents >= Math.round(b.currentPriceEur * 100),
      );
      if (pool.length > 0) {
        const sample: BusinessState[] = [];
        for (let k = 0; k < Math.min(6, pool.length); k += 1) sample.push(this.rng.pick(pool));
        const idx = chooseVenueIndex(
          sample.map((b) => ({
            distanceM: Math.hypot(b.site.x - p.x, b.site.y - p.y),
            priceEur: b.currentPriceEur,
            queueRatio: b.currentCustomers / Math.max(1, b.site.capacity),
            inStock: b.stockUnits >= 1 || b.site.kind === 'museum',
            prestige: b.site.priceTier,
          })),
          p.budgetEur,
          this.rng.next(),
        );
        const chosen = sample[Math.max(0, idx)];
        p.targetBizId = chosen.site.id;
        destNode = chosen.site.streetNode;
      } else {
        p.goal = 'campo';
        destNode = this.randomCentroNode();
      }
    }

    // Valid zero-length trip (e.g. broke day-tripper already at departure portal): route through arrival handler!
    if (p.nodeId === destNode) {
      return this.handleWalkArrival(p, index, hour, tide);
    }

    // The direct walking route is only needed when the person ends up walking the whole way, or when the tide is
    // high enough for some street to flood. Below both levels (no flood avoidance, no street under water) the
    // search is put off until it is known to be needed; boat trips then never pay for it. Same routes, same cache.
    const deferWalkSearch = !(tide.lagoonLevelM > 0.78) && tide.lagoonLevelM <= this.walkNet.minFloodThresholdM;
    let walkPath = deferWalkSearch
      ? this.walkNet.findPathDeferred(p.nodeId, destNode)
      : this.walkNet.findPath(p.nodeId, destNode, tide.lagoonLevelM > 0.78, tide.lagoonLevelM, tide.passerelleDeployed);
    const straightDist = Math.hypot(this.walkNet.x(destNode) - p.x, this.walkNet.y(destNode) - p.y);
    const origPier = this.nearestMainPier(p.x, p.y);
    const destPier = this.nearestMainPier(this.walkNet.x(destNode), this.walkNet.y(destNode));
    const canVap =
      Boolean(origPier && destPier && origPier.id !== destPier.id && straightDist > 520) &&
      Math.hypot(origPier!.x - p.x, origPier!.y - p.y) < 420;

    const isResident = p.role === 'resident' || p.role === 'worker';
    const nearStazio =
      !isResident && hour >= 8.5 && hour <= 22.5 && (goal === 'campo' || goal === 'museum' || goal === 'artisan')
        ? this.nearestGondolaStazio(p.x, p.y)
        : null;
    const gondolaFare = hour >= 19 || hour < 8 ? CONFIG.marine.classes.gondola.nightFareEur : CONFIG.marine.classes.gondola.dayFareEur;
    // A deferred route cannot be flooded: the tide is at or below every street's flood threshold.
    const hasUnprotectedFlood =
      walkPath && walkPath !== DEFERRED_PATH
        ? this.walkNet.pathHasUnprotectedFlood(walkPath, tide.lagoonLevelM, tide.passerelleDeployed)
        : false;

    const mode = chooseTravelMode(
      {
        walkDistM: straightDist,
        vaporettoFareEur: isResident ? CONFIG.marine.classes.vaporetto.residentFareEur : CONFIG.marine.classes.vaporetto.fareEur,
        taxiFareEur: CONFIG.marine.classes.waterTaxi.baseFareEur,
        gondolaFareEur: gondolaFare,
        budgetEur: p.budgetEur,
        fatigue: p.fatigue,
        outdoorAppeal: tide.weather.outdoorAppeal,
        isTourist: !isResident,
        hasVaporettoOption: canVap,
        hasGondolaOption: Boolean(nearStazio),
        floodedRoute: hasUnprotectedFlood,
      },
      this.rng.next(),
    );

    if (mode === 'gondola' && nearStazio) {
      const toStazio = this.walkNet.findPath(p.nodeId, nearStazio.streetNode, true, tide.lagoonLevelM, tide.passerelleDeployed);
      if (toStazio) {
        p.pendingMode = 'gondola';
        p.waitStazioId = nearStazio.id;
        if (toStazio.length === 0) return this.handleWalkArrival(p, index, hour, tide);
        p.path = toStazio;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = 'walking';
        return false;
      }
    }

    if (mode === 'waterTaxi' && origPier && destPier && origPier.id !== destPier.id) {
      const toPier = this.walkNet.findPath(p.nodeId, origPier.streetNode, true, tide.lagoonLevelM, tide.passerelleDeployed);
      if (toPier) {
        p.pendingMode = 'waterTaxi';
        p.waitPierId = origPier.id;
        p.destPierId = destPier.id;
        if (toPier.length === 0) return this.handleWalkArrival(p, index, hour, tide);
        p.path = toPier;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = 'walking';
        return false;
      }
    }

    if (mode === 'vaporetto' && origPier && destPier && origPier.id !== destPier.id) {
      const toPier = this.walkNet.findPath(p.nodeId, origPier.streetNode, true, tide.lagoonLevelM, tide.passerelleDeployed);
      if (toPier) {
        p.pendingMode = 'vaporetto';
        p.waitPierId = origPier.id;
        p.destPierId = destPier.id;
        p.path = toPier;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = toPier.length === 0 ? 'waiting-vaporetto' : 'walking';
        return false;
      }
    }

    if (walkPath === DEFERRED_PATH) walkPath = this.walkNet.resolveDeferredPath(p.nodeId, destNode);
    if (walkPath && walkPath.length > 0) {
      p.path = walkPath;
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'walking';
    } else {
      p.state = 'visiting';
      p.dwellRemainingS = this.rng.range(45, 160);
    }
    return false;
  }

  private stepPorterSlow(p: Person, dt: number, tide: TideSim): void {
    if (p.state !== 'porter-idle') return;
    p.speedMs = 0;
    p.dwellRemainingS -= dt;
    if (p.dwellRemainingS > 0) return;

    // Only claim tasks whose wharf AND target business lie on the porter's walkable island component!
    const task = this.economy.claimWharfTask(p.assignedWharfId ?? undefined, (t) => {
      const w = this.marine.net.wharfById.get(t.wharfId);
      const b = this.economy.byId.get(t.businessId);
      if (!w || !b) return false;
      return this.walkNet.sameIsland(p.nodeId, w.streetNode) && this.walkNet.sameIsland(w.streetNode, b.site.streetNode);
    });
    if (!task) {
      p.dwellRemainingS = 12;
      return;
    }
    const wharf = this.marine.net.wharfById.get(task.wharfId);
    if (!wharf) {
      this.economy.requeueWharfTask(task, false);
      p.dwellRemainingS = 12;
      return;
    }
    const path = this.walkNet.findPath(p.nodeId, wharf.streetNode, tide.lagoonLevelM > 0.85, tide.lagoonLevelM, tide.passerelleDeployed);
    if (path === null) {
      // Unreachable route: never pretend arrival — requeue task cleanly!
      this.economy.requeueWharfTask(task, false);
      p.dwellRemainingS = 15;
      return;
    }
    p.cartTask = task;
    p.cartPickedUp = false;
    if (path.length > 0) {
      p.path = path;
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'porter-to-wharf';
    } else {
      // Confirmed p.nodeId === wharf.streetNode: physically pick up and start delivery
      this.startPorterDeliveryLeg(p, tide);
    }
  }

  private stepPorterMove(p: Person, dtMove: number, tide: TideSim): void {
    this.advanceWalker(p, dtMove, tide, true);
    if (p.pathIdx >= p.path.length) {
      if (p.state === 'porter-to-wharf') {
        this.startPorterDeliveryLeg(p, tide);
      } else if (p.state === 'porter-delivering' && p.cartTask) {
        const biz = this.economy.byId.get(p.cartTask.businessId);
        if (biz && p.nodeId === biz.site.streetNode) {
          this.economy.completePorterDelivery(p.cartTask);
          this.totalPorterDeliveries += 1;
          this.porterDeliveriesAtDoor += 1;
          p.cartTask = null;
          p.cartPickedUp = false;
          p.state = 'porter-idle';
          p.dwellRemainingS = 18;
        } else {
          // Never complete away from business door: retain and retry routing!
          this.porterDeliveriesWrongNode += 1;
          this.economy.requeueWharfTask(p.cartTask, p.cartPickedUp);
          p.cartTask = null;
          p.cartPickedUp = false;
          p.state = 'porter-idle';
          p.dwellRemainingS = 15;
        }
      }
    }
  }

  private startPorterDeliveryLeg(p: Person, tide: TideSim): void {
    if (!p.cartTask) {
      p.state = 'porter-idle';
      return;
    }
    const wharf = this.marine.net.wharfById.get(p.cartTask.wharfId);
    const biz = this.economy.byId.get(p.cartTask.businessId);
    if (!wharf || !biz || p.nodeId !== wharf.streetNode) {
      // Never transfer physical custody away from the wharf street node (F8)
      this.economy.requeueWharfTask(p.cartTask, p.cartPickedUp);
      p.cartTask = null;
      p.cartPickedUp = false;
      p.state = 'porter-idle';
      p.dwellRemainingS = 15;
      return;
    }
    const path = this.walkNet.findPath(p.nodeId, biz.site.streetNode, tide.lagoonLevelM > 0.85, tide.lagoonLevelM, tide.passerelleDeployed);
    if (path === null) {
      // Failed route: NEVER pick up or complete remotely — requeue task cleanly at wharf!
      this.economy.requeueWharfTask(p.cartTask, p.cartPickedUp);
      p.cartTask = null;
      p.cartPickedUp = false;
      p.state = 'porter-idle';
      p.dwellRemainingS = 20;
      return;
    }
    // Porter is physically at wharf.streetNode with a valid walking route -> transfer crates onto handcart (F8)!
    if (!p.cartPickedUp) {
      this.economy.pickupWharfTask(p.cartTask);
      p.cartPickedUp = true;
    }
    if (path.length > 0) {
      p.path = path;
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'porter-delivering';
    } else if (p.nodeId === biz.site.streetNode) {
      // Literally standing at the exact business streetNode (e.g. Rialto Mercato directly on Rialto wharf!)
      this.economy.completePorterDelivery(p.cartTask);
      this.totalPorterDeliveries += 1;
      this.porterDeliveriesAtDoor += 1;
      p.cartTask = null;
      p.cartPickedUp = false;
      p.state = 'porter-idle';
      p.dwellRemainingS = 18;
    } else {
      this.economy.requeueWharfTask(p.cartTask, p.cartPickedUp);
      p.cartTask = null;
      p.cartPickedUp = false;
      p.state = 'porter-idle';
      p.dwellRemainingS = 15;
    }
  }

  private edgeSpeedMult(edgeIdx: number, tide: TideSim, isPorter: boolean): number {
    const stamp = this.slowTickStamp;
    if (isPorter) {
      if (this.edgePorterStamp[edgeIdx] !== stamp) {
        this.edgePorterMult[edgeIdx] = this.walkNet.speedMultiplier(edgeIdx, tide.lagoonLevelM, tide.passerelleDeployed, true);
        this.edgePorterStamp[edgeIdx] = stamp;
      }
      return this.edgePorterMult[edgeIdx];
    }
    if (this.edgeWalkStamp[edgeIdx] !== stamp) {
      this.edgeWalkMult[edgeIdx] = this.walkNet.speedMultiplier(edgeIdx, tide.lagoonLevelM, tide.passerelleDeployed, false);
      this.edgeWalkStamp[edgeIdx] = stamp;
    }
    return this.edgeWalkMult[edgeIdx];
  }

  private advanceWalker(p: Person, dt: number, tide: TideSim, isPorter: boolean): void {
    const pathLen = p.path.length;
    if (p.pathIdx >= pathLen) {
      p.speedMs = 0;
      return;
    }
    const baseSpeed = isPorter
      ? CONFIG.people.walkSpeedPorterMs
      : p.role === 'resident' || p.role === 'worker'
        ? CONFIG.people.walkSpeedResidentMs
        : CONFIG.people.walkSpeedTouristMs;

    const edgeIdx = p.path[p.pathIdx];
    // Reads the symmetric Pass-1 edgeOccupancy snapshot (cached per 1 Hz second across all 10 Hz movement sub-steps!)
    const spd = baseSpeed * this.edgeSpeedMult(edgeIdx, tide, isPorter);
    p.speedMs = spd;
    const nextProg = p.edgeProgressM + spd * dt;
    const curLen = this.edgeGeoLengths[edgeIdx];
    const edges = this.walkNet.streets.edges;
    const nodes = this.walkNet.streets.nodes;
    if (nextProg < curLen) {
      p.edgeProgressM = nextProg;
      const curEdge = edges[edgeIdx];
      const fromA = curEdge.a === p.nodeId;
      const a3 = (fromA ? curEdge.a : curEdge.b) * 3;
      const b3 = (fromA ? curEdge.b : curEdge.a) * 3;
      const t = nextProg / curLen;
      p.x = nodes[a3] + (nodes[b3] - nodes[a3]) * t;
      p.y = nodes[a3 + 1] + (nodes[b3 + 1] - nodes[a3 + 1]) * t;
      p.z = this.walkNet.elevationOnEdge(edgeIdx, fromA ? t : 1 - t, tide.passerelleDeployed);
      p.heading = fromA ? this.edgeHeadingAB[edgeIdx] : this.edgeHeadingBA[edgeIdx];
      return;
    }

    p.edgeProgressM = nextProg;
    while (p.pathIdx < pathLen && p.edgeProgressM >= this.edgeGeoLengths[p.path[p.pathIdx]]) {
      const doneIdx = p.path[p.pathIdx];
      const doneEdge = edges[doneIdx];
      p.edgeProgressM -= this.edgeGeoLengths[doneIdx];
      p.nodeId = doneEdge.a === p.nodeId ? doneEdge.b : doneEdge.a;
      p.pathIdx += 1;
    }

    if (p.pathIdx < pathLen) {
      const curIdx = p.path[p.pathIdx];
      const curEdge = edges[curIdx];
      const fromA = curEdge.a === p.nodeId;
      const a3 = (fromA ? curEdge.a : curEdge.b) * 3;
      const b3 = (fromA ? curEdge.b : curEdge.a) * 3;
      const t = clamp(p.edgeProgressM / this.edgeGeoLengths[curIdx], 0, 1);
      p.x = nodes[a3] + (nodes[b3] - nodes[a3]) * t;
      p.y = nodes[a3 + 1] + (nodes[b3 + 1] - nodes[a3 + 1]) * t;
      p.z = this.walkNet.elevationOnEdge(curIdx, fromA ? t : 1 - t, tide.passerelleDeployed);
      p.heading = fromA ? this.edgeHeadingAB[curIdx] : this.edgeHeadingBA[curIdx];
    } else {
      const n3 = p.nodeId * 3;
      p.x = nodes[n3];
      p.y = nodes[n3 + 1];
      p.z = this.walkNet.elev(p.nodeId);
    }
  }

  /** Execute one full 1 Hz strategic & physical second (bit-identical to beginSecond + 10x stepMove). */
  step(secondsOfDay: number, dt: number, tide: TideSim): void {
    this.beginSecond(secondsOfDay, dt, tide);
    this.stepFullSecond(secondsOfDay, dt / CONFIG.moveSubsteps, CONFIG.moveSubsteps, tide);
  }

  /** Fast exact execution of `nSub` consecutive `dtMove` sub-steps within one 1 Hz second (100% bit-identical to `nSub` calls to `stepMove`). */
  stepFullSecond(secEndSod: number, dtMove: number, nSub: number, tide: TideSim): void {
    const secStartSod = secEndSod - nSub * dtMove;
    const edges = this.walkNet.streets.edges;
    const nodes = this.walkNet.streets.nodes;
    const passDep = tide.passerelleDeployed;
    const crossing: Person[] = [];

    // 1. Advance interior walkers that stay strictly on one edge for all `nSub` sub-steps in O(1) with exact IEEE-754 accumulation;
    //    collect only the ~5% of walkers/porters that cross an edge boundary or arrive during this second.
    for (let i = this.people.length - 1; i >= 0; i -= 1) {
      const p = this.people[i];
      const isPorter = p.role === 'porter';
      if (isPorter) {
        if (p.state !== 'porter-to-wharf' && p.state !== 'porter-delivering') continue;
      } else if (p.state !== 'walking') {
        continue;
      }
      const pathLen = p.path.length;
      if (p.pathIdx >= pathLen) {
        crossing.push(p);
        continue;
      }
      const edgeIdx = p.path[p.pathIdx];
      const baseSpeed = isPorter
        ? CONFIG.people.walkSpeedPorterMs
        : p.role === 'resident' || p.role === 'worker'
          ? CONFIG.people.walkSpeedResidentMs
          : CONFIG.people.walkSpeedTouristMs;
      const spd = baseSpeed * this.edgeSpeedMult(edgeIdx, tide, isPorter);
      const step = spd * dtMove;
      const curLen = this.edgeGeoLengths[edgeIdx];
      let prog = p.edgeProgressM;
      if (prog + step * nSub + 1e-9 < curLen) {
        for (let k = 0; k < nSub; k += 1) prog += step;
        p.speedMs = spd;
        p.edgeProgressM = prog;
        const curEdge = edges[edgeIdx];
        const fromA = curEdge.a === p.nodeId;
        const a3 = (fromA ? curEdge.a : curEdge.b) * 3;
        const b3 = (fromA ? curEdge.b : curEdge.a) * 3;
        const t = prog / curLen;
        p.x = nodes[a3] + (nodes[b3] - nodes[a3]) * t;
        p.y = nodes[a3 + 1] + (nodes[b3 + 1] - nodes[a3 + 1]) * t;
        p.z = this.walkNet.elevationOnEdge(edgeIdx, fromA ? t : 1 - t, passDep);
        p.heading = fromA ? this.edgeHeadingAB[edgeIdx] : this.edgeHeadingBA[edgeIdx];
      } else {
        crossing.push(p);
      }
    }

    // 2. Run the ~5% edge-crossing walkers/porters through all `nSub` sub-steps in exact reverse-array & sub-step order
    //    so every arrival, departure splice, and RNG draw matches `nSub x stepMove()` bit-for-bit!
    if (crossing.length > 0) {
      for (let sub = 0; sub < nSub; sub += 1) {
        const subSod = ((secStartSod + (sub + 1) * dtMove) % CONFIG.daySeconds + CONFIG.daySeconds) % CONFIG.daySeconds;
        const hour = subSod / 3600;
        for (let ci = 0; ci < crossing.length; ci += 1) {
          const p = crossing[ci];
          if (p.role === 'porter') {
            if (p.state === 'porter-to-wharf' || p.state === 'porter-delivering') {
              this.stepPorterMove(p, dtMove, tide);
            }
          } else if (p.state === 'walking') {
            this.advanceWalker(p, dtMove, tide, false);
            if (p.pathIdx >= p.path.length) {
              const liveIdx = this.people.indexOf(p);
              if (liveIdx >= 0 && this.handleWalkArrival(p, liveIdx, hour, tide)) {
                p.state = 'visiting';
              }
            }
          }
        }
      }
    }

    // 3. Sync riding passengers once at the final sub-step end-of-second boat pose (identical to sub = nSub - 1)
    for (let i = this.people.length - 1; i >= 0; i -= 1) {
      const p = this.people[i];
      if (p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola') {
        const boat = this.marine.vessel(p.ridingVesselId);
        if (boat) {
          p.x = boat.x;
          p.y = boat.y;
          p.z = tide.lagoonLevelM + 1.1;
          p.heading = boat.heading;
          p.speedMs = boat.groundSpeedMs;
        } else {
          p.state = 'visiting';
          p.dwellRemainingS = 5;
        }
      }
    }
  }

  /** 1 Hz strategic/behavioral tick: midnight hotel billing, symmetric crowd density, arrivals, discrete-choice planning & waits. */
  beginSecond(secondsOfDay: number, dt: number, tide: TideSim): void {
    const hour = secondsOfDay / 3600;

    // Detect midnight rollover for multi-night hotel billing (F12)
    if (this.lastSecondsOfDay >= 0 && secondsOfDay < this.lastSecondsOfDay - 3600) {
      this.dayIndex += 1;
      // Night audit: bill continuing multi-night guests occupying rooms for the new night (room rate + Imposta di Soggiorno).
      // Any guest whose midnight renewal fails (insufficient funds or closed hotel) checks out immediately and NEVER holds an unpaid room (F12)!
      for (const p of this.people) {
        if (p.role === 'overnight' && p.homeHotelId && p.hotelNightPaidDay < this.dayIndex) {
          const departingThisMorning = p.checkoutHour !== null && this.dayIndex >= p.checkoutDay;
          if (departingThisMorning) continue;
          const hotel = this.economy.byId.get(p.homeHotelId);
          if (hotel) {
            const rollover = this.economy.bookHotelNight(hotel, p.budgetCents, this.marine, false);
            if (rollover.ok) {
              this.debitWallet(p, rollover.totalChargedCents);
              this.totalHotelBookings += 1;
              this.totalHotelRollovers += 1;
              p.hotelNightPaidDay = this.dayIndex;
            } else {
              this.economy.checkoutHotelGuest(hotel);
              this.totalHotelCheckouts += 1;
              p.homeHotelId = null;
              p.checkoutHour = null;
              p.goal = 'depart';
            }
          }
        }
      }
    }
    this.lastSecondsOfDay = secondsOfDay;

    // ---- Pass 1: Build symmetric, array-order-independent crowd occupancy snapshot ----------
    this.slowTickStamp += 1;
    this.walkNet.clearOccupancy();
    for (let i = 0; i < this.people.length; i += 1) {
      const p = this.people[i];
      if ((p.state === 'walking' || p.state === 'porter-to-wharf' || p.state === 'porter-delivering') && p.pathIdx < p.path.length) {
        this.walkNet.addOccupancy(p.path[p.pathIdx]);
      }
    }

    // ---- Afternoon/evening overnight hotel guest arrivals (13:30–20:30, live check-ins, F12) -
    if (hour >= 13.5 && hour <= 20.5 && this.people.length < CONFIG.people.maxAgents) {
      const centroHotels = (this.economy.byKind.get('hotel') ?? []).filter(
        (h) => this.walkNet.component[h.site.streetNode] === this.centroComp && h.occupiedRooms < h.site.capacity,
      );
      const portals = this.layout.streets.portals.filter((pt) => this.walkNet.component[pt.streetNode] === this.centroComp);
      if (centroHotels.length > 0 && portals.length > 0) {
        // ~150 new overnight arrivals across the 7-hour check-in window (balancing morning checkouts)
        this.hotelArrivalAccumulator += (150 / (7 * 3600)) * dt;
        while (this.hotelArrivalAccumulator >= 1 && this.people.length < CONFIG.people.maxAgents) {
          this.hotelArrivalAccumulator -= 1;
          const portal = this.rng.next() < 0.65 ? portals.find((pt) => pt.id === 'santa-lucia') ?? portals[0] : this.rng.pick(portals);
          const hotel = this.rng.pick(centroHotels);
          this.spawnPerson('overnight', portal.streetNode, hotel.site.streetNode, portal.streetNode, {
            homeHotelId: null,
            pendingCheckinHotelId: hotel.site.id,
            checkoutHour: null,
            hotelNightPaidDay: this.dayIndex,
            dwellRemainingS: 3,
          });
        }
      }
    }

    // ---- Arrival waves of day-trippers through Santa Lucia, Piazzale Roma & Ferries --------
    if (hour >= 7.0 && hour <= 16.5 && this.people.length < CONFIG.people.maxAgents) {
      const peakShape = Math.exp(-Math.pow((hour - 10.6) / 2.6, 2));
      const dailyTarget =
        CONFIG.people.dailyDayTrippers * this.economy.dayTripperDemandMultiplier() * (0.55 + 0.45 * tide.weather.outdoorAppeal);
      const ratePerS = (dailyTarget / 16_560) * peakShape;
      this.arrivalAccumulator += ratePerS * dt;
      const portals = this.layout.streets.portals.filter((pt) => this.walkNet.component[pt.streetNode] === this.centroComp);
      while (this.arrivalAccumulator >= 1 && this.people.length < CONFIG.people.maxAgents && portals.length > 0) {
        this.arrivalAccumulator -= 1;
        const r = this.rng.next();
        const portal =
          r < 0.55
            ? portals.find((pt) => pt.id === 'santa-lucia') ?? portals[0]
            : r < 0.8
              ? portals.find((pt) => pt.id === 'piazzale-roma') ?? portals[0]
              : this.rng.pick(portals);
        const tripper = this.spawnPerson('daytripper', portal.streetNode, portal.streetNode, portal.streetNode, {
          dwellRemainingS: 3,
        });
        const feeCents = this.economy.recordAccessFee(tripper.budgetCents);
        if (feeCents > 0) this.debitWallet(tripper, feeCents);
      }
    }

    // ---- Pass 2 (1 Hz): Strategic decisions, dwell timers, waits & porter task claiming ----
    for (let i = this.people.length - 1; i >= 0; i -= 1) {
      const p = this.people[i];

      if (p.role === 'porter') {
        this.stepPorterSlow(p, dt, tide);
        continue;
      }

      p.hunger = clamp(p.hunger + dt * 0.000085, 0, 1);
      p.fatigue = clamp(p.fatigue + dt * (p.state === 'walking' ? 0.00009 : -0.00005), 0, 1);

      if (p.state === 'waiting-taxi') {
        p.speedMs = 0;
        p.dwellRemainingS += dt;
        const boat = this.marine.vessel(p.ridingVesselId);
        if (!boat || boat.bookedPersonId !== p.id || p.dwellRemainingS > 600) {
          if (boat && boat.bookedPersonId === p.id) {
            this.marine.cancelTaxiBooking(boat, p.id);
          }
          p.ridingVesselId = -1;
          p.pendingMode = 'walk';
          p.waitPierId = null;
          p.destPierId = null;
          p.state = 'visiting';
          p.dwellRemainingS = 10;
        }
        continue;
      }

      if (p.state === 'waiting-vaporetto') {
        p.speedMs = 0;
        p.dwellRemainingS += dt;
        if (p.dwellRemainingS > 720) {
          p.waitPierId = null;
          p.destPierId = null;
          p.pendingMode = 'walk';
          p.dwellRemainingS = 0;
          const path = this.walkNet.findPath(p.nodeId, this.targetNodeFor(p), tide.lagoonLevelM > 0.78, tide.lagoonLevelM, tide.passerelleDeployed);
          if (path && path.length > 0) {
            p.path = path;
            p.pathIdx = 0;
            p.edgeProgressM = 0;
            p.state = 'walking';
          } else if (path && path.length === 0) {
            p.path = [];
            p.pathIdx = 0;
            p.edgeProgressM = 0;
            p.state = 'walking';
          } else {
            p.state = 'visiting';
            p.dwellRemainingS = 20;
          }
        }
        continue;
      }

      if (p.state === 'visiting') {
        p.speedMs = 0;
        p.dwellRemainingS -= dt;
        if (p.dwellRemainingS <= 0) {
          this.planNextGoal(p, i, hour, tide);
        }
      }
    }
  }

  /** 10 Hz physical pedestrian & porter movement sub-step (dtMove = 0.1 s, ~0.12 m/step across calli & bridges). */
  stepMove(secondsOfDay: number, dtMove: number, tide: TideSim): void {
    const hour = secondsOfDay / 3600;
    for (let i = this.people.length - 1; i >= 0; i -= 1) {
      const p = this.people[i];

      if (p.role === 'porter') {
        if (p.state === 'porter-to-wharf' || p.state === 'porter-delivering') {
          this.stepPorterMove(p, dtMove, tide);
        }
        continue;
      }

      if (p.state === 'walking') {
        this.advanceWalker(p, dtMove, tide, false);
        if (p.pathIdx < p.path.length) continue;
        if (this.handleWalkArrival(p, i, hour, tide)) continue;
        // Fall through so anyone immediately boarding a taxi/gondola syncs pose to the vessel (matches stepFullSecond Pass 3)!
      }

      if (p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola') {
        const boat = this.marine.vessel(p.ridingVesselId);
        if (boat) {
          p.x = boat.x;
          p.y = boat.y;
          p.z = tide.lagoonLevelM + 1.1;
          p.heading = boat.heading;
          p.speedMs = boat.groundSpeedMs;
        } else {
          p.state = 'visiting';
          p.dwellRemainingS = 5;
        }
      }
    }
  }

  checksum(): number {
    let h = (
      Math.imul(this.totalSpawned, 2654435761) ^
      Math.imul(this.totalDeparted, 1597334677) ^
      Math.imul(this.totalPorterDeliveries, 73856093) ^
      Math.imul(this.totalBuyerSpendCents, 2246822519) ^
      this.rng.checksum()
    ) >>> 0;
    for (let i = 0; i < this.people.length; i += 1) {
      const p = this.people[i];
      let ph = Math.imul(p.path.length, 2654435761);
      for (let k = 0; k < p.path.length; k += 1) {
        ph = Math.imul(ph ^ (p.path[k] + k * 7), 16777619);
      }
      // F39: Hash exact IEEE-754 float64 bits of checkoutHour (zero quantization blind spot!)
      let coLo = -1;
      let coHi = 0;
      if (p.checkoutHour !== null) {
        F64_VIEW[0] = p.checkoutHour;
        coLo = I32_VIEW[0];
        coHi = I32_VIEW[1];
      }
      const coBits = (coLo ^ Math.imul(coHi, 2246822519) ^ Math.imul(p.checkoutDay, 3266489917)) | 0;
      h = (
        Math.imul(
          h ^
            ph ^
            Math.imul(Math.round(p.x * 10), 19349663) ^
            Math.imul(Math.round(p.y * 10), 83492791) ^
            Math.imul(coBits ^ (p.hotelNightPaidDay * 997), 1597334677) ^
            (p.budgetCents + p.nodeId * 31 + p.pathIdx * 13 + STATE_CODES[p.state] * 97 + (p.checkedInBizId ? 5 : 0)),
          2654435761,
        )
      ) >>> 0;
    }
    return h >>> 0;
  }
}
