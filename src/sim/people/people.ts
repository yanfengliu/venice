// Individual Venetian Pedestrian, Tourist, Resident & Handcart Porter (Facchino) Simulation.
//
// Invariants:
// - Strict person conservation: totalSpawned === people.length + totalDeparted.
// - Discrete-choice behavior from src/sim/behaviour/ governs activity, venue and transport mode.
// - Handcart porters physically carry real cargo crates from rive di carico over stepped bridges to businesses.

import type { Layout, Pier } from '../../shared/layout.ts';
import { chooseNextActivity, chooseTravelMode, chooseVenueIndex, type ActivityGoal } from '../behaviour/choice.ts';
import { clamp } from '../behaviour/geometry.ts';
import { WalkNet } from '../city/walk-net.ts';
import { CONFIG } from '../config.ts';
import type { BusinessState, EconomySim, WharfCrateTask } from '../economy/economy.ts';
import type { MarineSim, Vessel } from '../marine/marine.ts';
import type { Rng } from '../rng.ts';
import type { TideSim } from '../water/tide.ts';

export type PersonRole = 'resident' | 'overnight' | 'daytripper' | 'worker' | 'porter';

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
  /** Physiological & economic traits */
  budgetEur: number;
  hunger: number; // 0..1
  fatigue: number; // 0..1
  stopsDone: number;
  /** Navigation & activity state */
  state: 'walking' | 'visiting' | 'waiting-vaporetto' | 'riding-vaporetto' | 'porter-idle' | 'porter-to-wharf' | 'porter-delivering';
  nodeId: number;
  path: number[];
  pathIdx: number;
  edgeProgressM: number;
  goal: ActivityGoal;
  targetBizId: string | null;
  homeNode: number;
  portalNode: number;
  dwellRemainingS: number;
  /** Vaporetto transit transfer */
  waitPierId: string | null;
  destPierId: string | null;
  ridingVesselId: number;
  /** Porter handcart cargo task */
  cartTask: WharfCrateTask | null;
  assignedWharfId: string | null;
}

const FIRST_NAMES = [
  'Marco', 'Giulia', 'Matteo', 'Sofia', 'Luca', 'Chiara', 'Lorenzo', 'Elena', 'Alessandro', 'Francesca',
  'Emma', 'Noah', 'Liam', 'Olivia', 'Hiro', 'Yuki', 'Claire', 'Pierre', 'Hannah', 'Lukas', 'Mei', 'Wei',
];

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
  totalPorterDeliveries = 0;
  totalBusinessVisits = 0;
  peakActivePeople = 0;

  private nextPersonId = 1;
  private arrivalAccumulator = 0;
  private readonly centroComp: number;
  private readonly mainPiers: readonly Pier[];

  constructor(layout: Layout, rng: Rng, economy: EconomySim, marine: MarineSim, startSecondsOfDay: number) {
    this.layout = layout;
    this.walkNet = new WalkNet(layout.streets);
    this.rng = rng;
    this.economy = economy;
    this.marine = marine;

    const santaLucia = layout.streets.portals.find((p) => p.id === 'santa-lucia') ?? layout.streets.portals[0];
    this.centroComp = this.walkNet.component[santaLucia.streetNode];
    this.mainPiers = layout.canals.piers.filter((p) => this.walkNet.component[p.streetNode] === this.centroComp);

    this.seedInitialPopulation(startSecondsOfDay);
  }

  private randomCentroNode(): number {
    for (let tries = 0; tries < 25; tries += 1) {
      const idx = this.rng.int(0, this.walkNet.nodeCount - 1);
      if (this.walkNet.component[idx] === this.centroComp) return idx;
    }
    return this.layout.streets.portals[0].streetNode;
  }

  private spawnPerson(role: PersonRole, startNode: number, homeNode: number, portalNode: number, extra: Partial<Person> = {}): Person {
    const id = this.nextPersonId++;
    const x = this.walkNet.x(startNode);
    const y = this.walkNet.y(startNode);
    const z = this.walkNet.elev(startNode);
    const isResident = role === 'resident' || role === 'worker' || role === 'porter';
    const budgetEur =
      role === 'overnight'
        ? this.rng.range(140, 420)
        : role === 'daytripper'
          ? this.rng.range(45, 190)
          : this.rng.range(25, 95);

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
      budgetEur,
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
      homeNode,
      portalNode,
      dwellRemainingS: this.rng.range(5, 120),
      waitPierId: null,
      destPierId: null,
      ridingVesselId: -1,
      cartTask: null,
      assignedWharfId: null,
      ...extra,
    };
    this.people.push(p);
    this.totalSpawned += 1;
    if (this.people.length > this.peakActivePeople) this.peakActivePeople = this.people.length;
    return p;
  }

  private seedInitialPopulation(startSecondsOfDay: number): void {
    const hour = startSecondsOfDay / 3600;
    const hotels = (this.economy.byKind.get('hotel') ?? []).filter((b) => this.walkNet.component[b.site.streetNode] === this.centroComp);
    const wharves = this.layout.canals.wharves.filter(
      (w) => (w.kind === 'wharf' || w.kind === 'market') && this.walkNet.component[w.streetNode] === this.centroComp,
    );

    // 1. Dedicated Venetian handcart porters (Facchini) stationed at rive di carico
    for (let i = 0; i < CONFIG.people.porters; i += 1) {
      const w = wharves[i % Math.max(1, wharves.length)];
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

    // 3. Overnight hotel guests checked into real OSM Venetian hotels
    for (let i = 0; i < CONFIG.people.overnightGuests; i += 1) {
      const hotel = hotels.length > 0 ? hotels[i % hotels.length] : null;
      const home = hotel ? hotel.site.streetNode : this.randomCentroNode();
      const start = hour >= 8.5 && hour <= 21.5 ? this.randomCentroNode() : home;
      this.spawnPerson('overnight', start, home, home, {
        dwellRemainingS: this.rng.range(5, 110),
      });
    }

    // 4. Seed initial daytime tourists if starting mid-day so Piazza San Marco & Rialto bustle immediately
    if (hour >= 8 && hour <= 18) {
      const initialTrippers = Math.round(280 * this.economy.dayTripperDemandMultiplier());
      const portals = this.layout.streets.portals.filter((p) => this.walkNet.component[p.streetNode] === this.centroComp);
      for (let i = 0; i < initialTrippers; i += 1) {
        const portal = portals[i % Math.max(1, portals.length)];
        const campo = this.rng.pick(this.layout.places.campi);
        const start = this.walkNet.component[campo.streetNode] === this.centroComp ? campo.streetNode : this.randomCentroNode();
        this.spawnPerson('daytripper', start, portal.streetNode, portal.streetNode, {
          stopsDone: this.rng.int(0, 2),
          dwellRemainingS: this.rng.range(3, 60),
        });
      }
    }
  }

  /** Called by MarineSim whenever an ACTV vaporetto docks at pierId. */
  onVaporettoDocked(vessel: Vessel, pierId: string): void {
    const pier = this.marine.net.pierById.get(pierId);
    if (!pier) return;

    // 1. Alight passengers whose destination pier is here
    for (const p of this.people) {
      if (p.state === 'riding-vaporetto' && p.ridingVesselId === vessel.id && p.destPierId === pierId) {
        p.ridingVesselId = -1;
        p.nodeId = pier.streetNode;
        p.x = this.walkNet.x(p.nodeId);
        p.y = this.walkNet.y(p.nodeId);
        p.z = this.walkNet.elev(p.nodeId);
        p.destPierId = null;
        p.waitPierId = null;
        vessel.passengers = Math.max(0, vessel.passengers - 1);
        // Walk the last stretch from destination pier to target business/campo
        const targetNode = this.targetNodeFor(p);
        const path = this.walkNet.findPath(p.nodeId, targetNode);
        if (path && path.length > 0) {
          p.path = path;
          p.pathIdx = 0;
          p.edgeProgressM = 0;
          p.state = 'walking';
        } else {
          p.state = 'visiting';
          p.dwellRemainingS = 20;
        }
      }
    }

    // 2. Board passengers waiting at this pier whose destination pier is served by this line
    for (const p of this.people) {
      if (p.state !== 'waiting-vaporetto' || p.waitPierId !== pierId) continue;
      if (vessel.passengers >= vessel.maxPassengers) break;
      if (p.destPierId && vessel.stopIds.includes(p.destPierId)) {
        const isRes = p.role === 'resident' || p.role === 'worker' || p.role === 'porter';
        const fare = this.economy.recordTransitFare(isRes);
        p.budgetEur = Math.max(0, p.budgetEur - fare);
        p.state = 'riding-vaporetto';
        p.ridingVesselId = vessel.id;
        p.waitPierId = null;
        vessel.passengers += 1;
        this.totalVaporettoBoardings += 1;
      }
    }
  }

  private targetNodeFor(p: Person): number {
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

  private planNextGoal(p: Person, hour: number, tide: TideSim): void {
    // Release occupancy at previous business
    if (p.targetBizId) {
      const prev = this.economy.byId.get(p.targetBizId);
      if (prev) prev.currentCustomers = Math.max(0, prev.currentCustomers - 1);
      p.targetBizId = null;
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
      // Discrete-choice venue selection across open businesses of that kind
      const pool = (this.economy.byKind.get(goal) ?? []).filter(
        (b) => this.economy.isOpen(b, hour) && this.walkNet.component[b.site.streetNode] === this.centroComp,
      );
      if (pool.length > 0) {
        // Sample up to 6 candidates for fast realistic bounded-rationality choice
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

    const straightDist = Math.hypot(this.walkNet.x(destNode) - p.x, this.walkNet.y(destNode) - p.y);
    const origPier = this.nearestMainPier(p.x, p.y);
    const destPier = this.nearestMainPier(this.walkNet.x(destNode), this.walkNet.y(destNode));
    const canVap =
      Boolean(origPier && destPier && origPier.id !== destPier.id && straightDist > 520) &&
      Math.hypot(origPier!.x - p.x, origPier!.y - p.y) < 420;

    const isResident = p.role === 'resident' || p.role === 'worker';
    const mode = chooseTravelMode(
      {
        walkDistM: straightDist,
        vaporettoFareEur: isResident ? CONFIG.marine.classes.vaporetto.residentFareEur : CONFIG.marine.classes.vaporetto.fareEur,
        taxiFareEur: CONFIG.marine.classes.waterTaxi.baseFareEur,
        gondolaFareEur: CONFIG.marine.classes.gondola.dayFareEur,
        budgetEur: p.budgetEur,
        fatigue: p.fatigue,
        outdoorAppeal: tide.weather.outdoorAppeal,
        isTourist: !isResident,
        hasVaporettoOption: canVap,
        hasGondolaOption: false,
        floodedRoute: tide.lagoonLevelM > 0.92 && !tide.passerelleDeployed,
      },
      this.rng.next(),
    );

    if (mode === 'vaporetto' && origPier && destPier) {
      const toPier = this.walkNet.findPath(p.nodeId, origPier.streetNode, true, tide.lagoonLevelM);
      if (toPier) {
        p.waitPierId = origPier.id;
        p.destPierId = destPier.id;
        p.path = toPier;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = toPier.length === 0 ? 'waiting-vaporetto' : 'walking';
        return;
      }
    }

    const path = this.walkNet.findPath(p.nodeId, destNode, tide.lagoonLevelM > 0.85, tide.lagoonLevelM);
    if (path && path.length > 0) {
      p.path = path;
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'walking';
    } else {
      // Already at destination or unreachable fallback
      p.state = 'visiting';
      p.dwellRemainingS = this.rng.range(45, 160);
    }
  }

  private stepPorter(p: Person, dt: number, tide: TideSim): void {
    if (p.state === 'porter-idle') {
      p.speedMs = 0;
      p.dwellRemainingS -= dt;
      if (p.dwellRemainingS > 0) return;
      const task = this.economy.claimWharfTask(p.assignedWharfId ?? undefined);
      if (!task) {
        p.dwellRemainingS = 12;
        return;
      }
      p.cartTask = task;
      const wharf = this.marine.net.wharfById.get(task.wharfId);
      const wharfNode = wharf && this.walkNet.component[wharf.streetNode] === this.centroComp ? wharf.streetNode : p.nodeId;
      const path = this.walkNet.findPath(p.nodeId, wharfNode, tide.lagoonLevelM > 0.9, tide.lagoonLevelM);
      if (path && path.length > 0) {
        p.path = path;
        p.pathIdx = 0;
        p.edgeProgressM = 0;
        p.state = 'porter-to-wharf';
      } else {
        // Already standing at wharf: start pushing handcart to business!
        this.startPorterDeliveryLeg(p, tide);
      }
      return;
    }

    this.advanceWalker(p, dt, tide, true);
    if (p.pathIdx >= p.path.length) {
      if (p.state === 'porter-to-wharf') {
        this.startPorterDeliveryLeg(p, tide);
      } else if (p.state === 'porter-delivering' && p.cartTask) {
        this.economy.completePorterDelivery(p.cartTask);
        this.totalPorterDeliveries += 1;
        p.cartTask = null;
        p.state = 'porter-idle';
        p.dwellRemainingS = 18;
      }
    }
  }

  private startPorterDeliveryLeg(p: Person, tide: TideSim): void {
    if (!p.cartTask) {
      p.state = 'porter-idle';
      return;
    }
    const biz = this.economy.byId.get(p.cartTask.businessId);
    const destNode = biz && this.walkNet.component[biz.site.streetNode] === this.centroComp ? biz.site.streetNode : p.nodeId;
    const path = this.walkNet.findPath(p.nodeId, destNode, tide.lagoonLevelM > 0.9, tide.lagoonLevelM);
    if (path && path.length > 0) {
      p.path = path;
      p.pathIdx = 0;
      p.edgeProgressM = 0;
      p.state = 'porter-delivering';
    } else {
      // Business right on wharf edge (e.g. Rialto Mercato!)
      this.economy.completePorterDelivery(p.cartTask);
      this.totalPorterDeliveries += 1;
      p.cartTask = null;
      p.state = 'porter-idle';
      p.dwellRemainingS = 18;
    }
  }

  private advanceWalker(p: Person, dt: number, tide: TideSim, isPorter: boolean): void {
    if (p.pathIdx >= p.path.length) {
      p.speedMs = 0;
      return;
    }
    const baseSpeed = isPorter
      ? CONFIG.people.walkSpeedPorterMs
      : p.role === 'resident' || p.role === 'worker'
        ? CONFIG.people.walkSpeedResidentMs
        : CONFIG.people.walkSpeedTouristMs;

    const edgeIdx = p.path[p.pathIdx];
    const edge = this.walkNet.streets.edges[edgeIdx];
    const mult = this.walkNet.speedMultiplier(edgeIdx, tide.lagoonLevelM, tide.passerelleDeployed, isPorter);
    p.speedMs = baseSpeed * mult;
    p.edgeProgressM += p.speedMs * dt;

    while (p.pathIdx < p.path.length && p.edgeProgressM >= this.walkNet.streets.edges[p.path[p.pathIdx]].length) {
      const doneEdge = this.walkNet.streets.edges[p.path[p.pathIdx]];
      p.edgeProgressM -= doneEdge.length;
      p.nodeId = doneEdge.a === p.nodeId ? doneEdge.b : doneEdge.a;
      p.pathIdx += 1;
    }

    if (p.pathIdx < p.path.length) {
      const curIdx = p.path[p.pathIdx];
      const curEdge = this.walkNet.streets.edges[curIdx];
      const from = p.nodeId;
      const to = curEdge.a === from ? curEdge.b : curEdge.a;
      const t = clamp(p.edgeProgressM / Math.max(0.5, curEdge.length), 0, 1);
      const ax = this.walkNet.x(from);
      const ay = this.walkNet.y(from);
      const bx = this.walkNet.x(to);
      const by = this.walkNet.y(to);
      p.x = ax + (bx - ax) * t;
      p.y = ay + (by - ay) * t;
      p.z = this.walkNet.elevationOnEdge(curIdx, curEdge.a === from ? t : 1 - t);
      p.heading = Math.atan2(by - ay, bx - ax);
      this.walkNet.addOccupancy(curIdx);
    } else {
      p.x = this.walkNet.x(p.nodeId);
      p.y = this.walkNet.y(p.nodeId);
      p.z = this.walkNet.elev(p.nodeId);
      // Use edge variable so unused check stays clean
      void edge;
    }
  }

  step(secondsOfDay: number, dt: number, tide: TideSim): void {
    const hour = secondsOfDay / 3600;
    this.walkNet.clearOccupancy();

    // ---- Arrival waves of day-trippers through Santa Lucia, Piazzale Roma & Ferries --------
    // Peaks between 08:30 and 13:30, responsive to weather & Venetian Access Fee!
    if (hour >= 7.0 && hour <= 16.5 && this.people.length < CONFIG.people.maxAgents) {
      const peakShape = Math.exp(-Math.pow((hour - 10.6) / 2.6, 2));
      const dailyTarget = CONFIG.people.dailyDayTrippers * this.economy.dayTripperDemandMultiplier() * (0.55 + 0.45 * tide.weather.outdoorAppeal);
      // Gaussian integral over 7..16.5h is ~4.6 hours (~16,560 s)
      const ratePerS = (dailyTarget / 16_560) * peakShape;
      this.arrivalAccumulator += ratePerS * dt;
      const portals = this.layout.streets.portals.filter((pt) => this.walkNet.component[pt.streetNode] === this.centroComp);
      while (this.arrivalAccumulator >= 1 && this.people.length < CONFIG.people.maxAgents && portals.length > 0) {
        this.arrivalAccumulator -= 1;
        // 55% rail (Santa Lucia), 25% bus (Piazzale Roma), 20% lagoon ferries
        const r = this.rng.next();
        const portal =
          r < 0.55
            ? portals.find((pt) => pt.id === 'santa-lucia') ?? portals[0]
            : r < 0.8
              ? portals.find((pt) => pt.id === 'piazzale-roma') ?? portals[0]
              : this.rng.pick(portals);
        const fee = this.economy.recordAccessFee();
        const tripper = this.spawnPerson('daytripper', portal.streetNode, portal.streetNode, portal.streetNode, {
          dwellRemainingS: 3,
        });
        tripper.budgetEur = Math.max(10, tripper.budgetEur - fee);
      }
    }

    // ---- Advance all people -----------------------------------------------------------------
    const vesselById = new Map<number, Vessel>();
    for (const v of this.marine.vessels) vesselById.set(v.id, v);

    for (let i = this.people.length - 1; i >= 0; i -= 1) {
      const p = this.people[i];

      if (p.role === 'porter') {
        this.stepPorter(p, dt, tide);
        continue;
      }

      // Hunger & fatigue evolution
      p.hunger = clamp(p.hunger + dt * 0.000085, 0, 1);
      p.fatigue = clamp(p.fatigue + dt * (p.state === 'walking' ? 0.00009 : -0.00005), 0, 1);

      if (p.state === 'riding-vaporetto') {
        const boat = vesselById.get(p.ridingVesselId);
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
        continue;
      }

      if (p.state === 'waiting-vaporetto') {
        p.speedMs = 0;
        p.dwellRemainingS += dt;
        // If waiting > 12 min (e.g. strike/reduced headway), walk instead
        if (p.dwellRemainingS > 720) {
          p.waitPierId = null;
          p.destPierId = null;
          p.dwellRemainingS = 0;
          const path = this.walkNet.findPath(p.nodeId, this.targetNodeFor(p), tide.lagoonLevelM > 0.85, tide.lagoonLevelM);
          if (path && path.length > 0) {
            p.path = path;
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
          this.planNextGoal(p, hour, tide);
        }
        continue;
      }

      // Walking along street/bridge path
      this.advanceWalker(p, dt, tide, false);
      if (p.pathIdx >= p.path.length) {
        // Arrived at intermediate pier to catch vaporetto?
        if (p.waitPierId && p.destPierId) {
          p.state = 'waiting-vaporetto';
          p.dwellRemainingS = 0;
          continue;
        }

        // Day-tripper departing Venice via portal?
        if (p.goal === 'depart' && p.role === 'daytripper') {
          this.people.splice(i, 1);
          this.totalDeparted += 1;
          continue;
        }

        // Arrived at a business! Execute real economic purchase
        if (p.targetBizId) {
          const biz = this.economy.byId.get(p.targetBizId);
          if (biz) {
            const paid = this.economy.serveCustomer(biz, this.marine);
            if (paid > 0) {
              p.budgetEur = Math.max(0, p.budgetEur - paid);
              this.totalBusinessVisits += 1;
              if (biz.site.kind === 'restaurant' || biz.site.kind === 'bacaro' || biz.site.kind === 'cafe' || biz.site.kind === 'market') {
                p.hunger = Math.max(0, p.hunger - 0.55);
              }
            }
            biz.currentCustomers += 1;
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
      }
    }
  }

  checksum(): number {
    let h = (Math.imul(this.totalSpawned, 2654435761) ^ Math.imul(this.totalDeparted, 1597334677) ^ Math.imul(this.totalPorterDeliveries, 73856093)) >>> 0;
    for (let i = 0; i < this.people.length; i += 7) {
      const p = this.people[i];
      h = (h ^ Math.imul(Math.round(p.x * 10), 19349663) ^ Math.imul(Math.round(p.y * 10), 83492791)) >>> 0;
    }
    return h >>> 0;
  }
}
