// Venetian Marine Traffic & Canal Control Simulation:
// ACTV Vaporetti (Lines 1, 2, 4.1, 4.2), Gondolas, Traghetti, Water Taxis, Cargo Barges
// (Motozattere), Veritas Waste Barges and Emergency/Police Launches on one deterministic clock.
//
// Invariants:
// - Wide canals (Grand Canal, Giudecca, main) enforce keep-right starboard lanes + safe spacing.
// - Narrow inner rii enforce single-direction edge reservation tokens so vessels never collide or deadlock.
// - Bridge clearances are checked dynamically against live tide height; blocked craft reroute cleanly.

import { angleDiff, clamp } from '../behaviour/geometry.ts';
import type { Canals, Wharf } from '../../shared/layout.ts';
import { CONFIG } from '../config.ts';
import type { Rng } from '../rng.ts';
import type { TideSim } from '../water/tide.ts';
import { CanalNet, type DirectedEdge } from './net.ts';
import { specFor, stepHydrodynamics, type VesselClass } from './physics.ts';

export type HeadwayMode = 'normal' | 'peak' | 'reduced';
export type SpeedEnforcement = 'standard' | 'strict';
export type CargoCommodity = 'fresh' | 'beverage' | 'retail' | 'hotel';

export interface CargoOrder {
  id: number;
  commodity: CargoCommodity;
  crates: number;
  originWharfId: string;
  destWharfId: string;
  businessId: string;
}

export interface Vessel {
  id: number;
  callsign: string;
  kind: VesselClass;
  /** Optional ACTV line name ('1', '2', '4.1', '4.2'). */
  line?: string;
  /** Current map position (x east, y north) and heading (rad from east). */
  x: number;
  y: number;
  heading: number;
  heaveM: number;
  pitchRad: number;
  rollRad: number;
  waterSpeedMs: number;
  groundSpeedMs: number;
  wakeIntensity: number;

  /** Navigation state */
  state: 'docked' | 'underway' | 'waiting-rio' | 'waiting-berth' | 'idle';
  dwellRemainingS: number;
  waitSeconds: number;
  /** Current stop/origin node and remaining route edges. */
  nodeId: number;
  route: DirectedEdge[];
  routeIndex: number;
  edgeProgressM: number;
  /** Stop list for scheduled lines (pier IDs) or loop waypoints (canal node IDs). */
  stopIds: string[];
  stopCursor: number;
  direction: 1 | -1;

  /** Operational & economic state */
  passengers: number;
  maxPassengers: number;
  cargoCrates: number;
  cargoCommodity?: CargoCommodity;
  cargoManifest: CargoOrder[];
  wasteBins: number;
  /** For gondolas/taxis: fare earned on active trip. */
  activeFareEur: number;
  /** Total trips/stops completed today. */
  stopsCompleted: number;
  /** Whether currently holding a narrow-rio reservation edgeId (-1 if none). */
  heldRioEdge: number;
  /** Whether currently holding a pier/wharf berth key (null if none). */
  heldBerthKey: string | null;
  /** Assigned home stazio/wharf id. */
  homeId: string;
  /** Target wharf id for active cargo/waste run. */
  targetWharfId: string | null;
}

export interface MarineCallbacks {
  onVaporettoDock?: (vessel: Vessel, pierId: string) => void;
  onCargoDelivered?: (vessel: Vessel, wharfId: string, orders: readonly CargoOrder[]) => void;
  onWasteCollected?: (vessel: Vessel, wharfId: string, bins: number) => void;
  onGondolaRideComplete?: (vessel: Vessel, fareEur: number) => void;
  onTaxiRideComplete?: (vessel: Vessel, fareEur: number) => void;
  onSpeedFine?: (vessel: Vessel, fineEur: number) => void;
  onWakeErosion?: (costEur: number) => void;
  onLog?: (text: string) => void;
}

const LINE_1_STOPS = [
  'piazzale-roma',
  'ferrovia',
  'riva-di-biasio',
  'san-marcuola',
  'san-stae',
  'ca-doro',
  'rialto-mercato',
  'rialto',
  'san-silvestro',
  'sant-angelo',
  'san-toma',
  'ca-rezzonico',
  'accademia',
  'giglio',
  'salute',
  'san-marco-vallaresso',
  'san-zaccaria',
  'arsenale',
  'giardini',
  'sant-elena',
];

const LINE_2_LOOP = [
  'tronchetto',
  'piazzale-roma',
  'ferrovia',
  'san-marcuola',
  'rialto',
  'san-toma',
  'accademia',
  'san-marco-vallaresso',
  'san-zaccaria',
  'san-giorgio',
  'zitelle',
  'redentore',
  'palanca',
  'zattere',
  'san-basilio',
];

const LINE_4_LOOP = [
  'piazzale-roma',
  'ferrovia',
  'guglie',
  'fondamente-nove',
  'sant-elena',
  'giardini',
  'arsenale',
  'san-zaccaria',
  'zitelle',
  'redentore',
  'palanca',
  'zattere',
];

export class MarineSim {
  readonly net: CanalNet;
  readonly vessels: Vessel[] = [];
  private readonly rng: Rng;
  private readonly cb: MarineCallbacks;

  headwayMode: HeadwayMode = 'normal';
  speedEnforcement: SpeedEnforcement = 'standard';
  regattaClosure = false;
  readonly closedEdges = new Set<number>();

  /** Pending wholesale cargo orders queued at Tronchetto / Rialto Mercato. */
  readonly pendingCargo: CargoOrder[] = [];
  /** Waste bins waiting at each waste wharf id. */
  readonly wharfWaste = new Map<string, number>();

  /** Edge reservation state for narrow rii: edgeId -> { dir: 1 | -1, holders: Set<vesselId> }. */
  private readonly rioLocks = new Map<number, { dir: 1 | -1; holders: Set<number> }>();
  /** Pier/wharf berth occupancy: key -> Set<vesselId>. */
  private readonly berthLocks = new Map<string, Set<number>>();

  // Telemetry metrics
  totalStopsCompleted = 0;
  totalCargoCratesDelivered = 0;
  totalWasteBinsHauled = 0;
  totalWakeEnergy = 0;
  totalSpeedViolations = 0;
  totalBridgeReroutes = 0;
  totalCollisions = 0;
  maxWaitSeconds = 0;
  private nextOrderId = 1;
  private fineCooldown = new Map<number, number>();
  private taxiSpawnTimer = 0;

  constructor(canals: Canals, rng: Rng, startLagoonLevelM: number, callbacks: MarineCallbacks = {}) {
    this.net = new CanalNet(canals);
    this.rng = rng;
    this.cb = callbacks;

    for (const w of canals.wharves) {
      if (w.kind === 'waste') this.wharfWaste.set(w.id, 10);
    }

    this.spawnFleet(startLagoonLevelM);
  }

  /** Toggle Grand Canal Regatta closure around Rialto to observe real-time rerouting! */
  setRegattaClosure(closed: boolean): void {
    this.regattaClosure = closed;
    this.closedEdges.clear();
    if (closed) {
      const rialto = this.net.pierById.get('rialto');
      if (rialto) {
        for (const e of this.net.edges) {
          if (e.kind !== 'grand') continue;
          const na = this.net.nodes[e.a];
          const nb = this.net.nodes[e.b];
          const mx = (na.x + nb.x) / 2;
          const my = (na.y + nb.y) / 2;
          if (Math.hypot(mx - rialto.x, my - rialto.y) < 160) this.closedEdges.add(e.id);
        }
      }
      this.cb.onLog?.(`Regata Storica: closed ${this.closedEdges.size} Grand Canal segments near Rialto`);
    } else {
      this.cb.onLog?.('Grand Canal reopened to full marine traffic');
    }
  }

  setHeadwayMode(mode: HeadwayMode): void {
    this.headwayMode = mode;
    this.cb.onLog?.(`ACTV vaporetto service set to ${mode}`);
  }

  setSpeedEnforcement(mode: SpeedEnforcement): void {
    this.speedEnforcement = mode;
    this.cb.onLog?.(`Polizia Locale anti-wake enforcement set to ${mode}`);
  }

  /** Queue a real logistics order from Tronchetto/Rialto to a sestiere wharf for a business. */
  enqueueCargoOrder(commodity: CargoCommodity, crates: number, destWharfId: string, businessId: string): number {
    const id = this.nextOrderId++;
    const originWharfId = commodity === 'fresh' && this.rng.chance(0.45) ? 'wharf-rialto-mercato' : 'wharf-tronchetto';
    this.pendingCargo.push({ id, commodity, crates, originWharfId, destWharfId, businessId });
    return id;
  }

  addWharfWaste(wharfId: string, bins: number): void {
    this.wharfWaste.set(wharfId, (this.wharfWaste.get(wharfId) ?? 0) + bins);
  }

  /** Dispatch a water taxi on demand from a pier/node to another pier/node. */
  requestWaterTaxi(fromNode: number, toNode: number, passengers: number, fareEur: number, lagoonLevelM: number): boolean {
    const idle = this.vessels.find((v) => v.kind === 'waterTaxi' && v.state === 'idle');
    if (!idle) return false;
    const spec = specFor('waterTaxi');
    const route = this.net.findRoute(idle.nodeId, fromNode, {
      airDraftM: spec.airDraftM,
      beamM: spec.beamM,
      lagoonLevelM,
      preferWide: true,
      closedEdges: this.closedEdges,
    });
    const trip = this.net.findRoute(fromNode, toNode, {
      airDraftM: spec.airDraftM,
      beamM: spec.beamM,
      lagoonLevelM,
      preferWide: true,
      closedEdges: this.closedEdges,
    });
    if (!route || !trip) return false;
    idle.route = [...route, ...trip];
    idle.routeIndex = 0;
    idle.edgeProgressM = 0;
    idle.passengers = Math.min(idle.maxPassengers, passengers);
    idle.activeFareEur = fareEur;
    idle.state = 'underway';
    return true;
  }

  private spawnFleet(lagoonLevelM: number): void {
    let nextId = 1;
    const makeVessel = (
      kind: VesselClass,
      callsign: string,
      nodeId: number,
      homeId: string,
      extras: Partial<Vessel> = {},
    ): Vessel => {
      const node = this.net.nodes[nodeId];
      const cls = CONFIG.marine.classes[kind];
      const maxPassengers = 'capacity' in cls ? cls.capacity : 0;
      const v: Vessel = {
        id: nextId++,
        callsign,
        kind,
        x: node.x,
        y: node.y,
        heading: 0,
        heaveM: 0,
        pitchRad: 0,
        rollRad: 0,
        waterSpeedMs: 0,
        groundSpeedMs: 0,
        wakeIntensity: 0,
        state: 'docked',
        dwellRemainingS: 5,
        waitSeconds: 0,
        nodeId,
        route: [],
        routeIndex: 0,
        edgeProgressM: 0,
        stopIds: [],
        stopCursor: 0,
        direction: 1,
        passengers: 0,
        maxPassengers,
        cargoCrates: 0,
        cargoManifest: [],
        wasteBins: 0,
        activeFareEur: 0,
        stopsCompleted: 0,
        heldRioEdge: -1,
        heldBerthKey: null,
        homeId,
        targetWharfId: null,
        ...extras,
      };
      this.vessels.push(v);
      return v;
    };

    // 1. ACTV Line 1 (Grand Canal omnibus — 10 boats distributed evenly along both directions)
    const l1Valid = LINE_1_STOPS.filter((id) => this.net.pierById.has(id));
    for (let i = 0; i < 10; i += 1) {
      const idx = Math.floor((i * l1Valid.length) / 10);
      const pier = this.net.pierById.get(l1Valid[idx])!;
      const dir: 1 | -1 = i % 2 === 0 ? 1 : -1;
      const v = makeVessel('vaporetto', `ACTV 1-${String(i + 1).padStart(2, '0')}`, pier.canalNode, pier.id, {
        line: '1',
        stopIds: l1Valid,
        stopCursor: idx,
        direction: dir,
        passengers: this.rng.int(18, 65),
        dwellRemainingS: this.rng.range(4, 25),
      });
      this.planNextStop(v, lagoonLevelM);
    }

    // 2. ACTV Line 2 (Express Grand Canal + Giudecca loop — 6 boats)
    const l2Valid = LINE_2_LOOP.filter((id) => this.net.pierById.has(id));
    for (let i = 0; i < 6; i += 1) {
      const idx = Math.floor((i * l2Valid.length) / 6);
      const pier = this.net.pierById.get(l2Valid[idx])!;
      const v = makeVessel('vaporetto', `ACTV 2-${String(i + 1).padStart(2, '0')}`, pier.canalNode, pier.id, {
        line: '2',
        stopIds: l2Valid,
        stopCursor: idx,
        direction: i % 2 === 0 ? 1 : -1,
        passengers: this.rng.int(22, 78),
        dwellRemainingS: this.rng.range(5, 22),
      });
      this.planNextStop(v, lagoonLevelM);
    }

    // 3. ACTV Lines 4.1 & 4.2 (Lagoon / Murano / Fondamente Nove circular — 6 boats)
    const l4Valid = LINE_4_LOOP.filter((id) => this.net.pierById.has(id));
    for (let i = 0; i < 6; i += 1) {
      const idx = Math.floor((i * l4Valid.length) / 6);
      const pier = this.net.pierById.get(l4Valid[idx])!;
      const dir: 1 | -1 = i % 2 === 0 ? 1 : -1;
      const v = makeVessel('vaporetto', `ACTV ${dir === 1 ? '4.1' : '4.2'}-${i + 1}`, pier.canalNode, pier.id, {
        line: dir === 1 ? '4.1' : '4.2',
        stopIds: l4Valid,
        stopCursor: idx,
        direction: dir,
        passengers: this.rng.int(14, 52),
        dwellRemainingS: this.rng.range(6, 28),
      });
      this.planNextStop(v, lagoonLevelM);
    }

    // 4. Gondolas stationed at the 8 real Venetian stazi (24 boats)
    const gondolaStazi = this.net.canals.stazi.filter((s) => s.kind === 'gondola');
    for (let i = 0; i < 24; i += 1) {
      const st = gondolaStazi[i % gondolaStazi.length];
      makeVessel('gondola', `Gondola ${String(i + 1).padStart(2, '0')}`, st.canalNode, st.id, {
        state: 'docked',
        dwellRemainingS: this.rng.range(2, 40),
        passengers: this.rng.int(2, 4),
      });
    }

    // 5. Traghetti shuttles crossing the Grand Canal (6 twin-oared ferries)
    const traghetti = this.net.canals.stazi.filter((s) => s.kind === 'traghetto');
    for (let i = 0; i < traghetti.length * 2; i += 1) {
      const st = traghetti[i % traghetti.length];
      makeVessel('traghetto', `Traghetto ${i + 1}`, i % 2 === 0 ? st.canalNode : (st.pairCanalNode ?? st.canalNode), st.id, {
        state: 'docked',
        dwellRemainingS: this.rng.range(8, 30),
        passengers: this.rng.int(3, 10),
      });
    }

    // 6. Water Taxis (Motoscafi — 12 craft)
    const taxiNodes = ['piazzale-roma', 'ferrovia', 'san-marco-vallaresso', 'rialto', 'tronchetto', 'fondamente-nove']
      .map((id) => this.net.pierById.get(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
    for (let i = 0; i < 12; i += 1) {
      const p = taxiNodes[i % taxiNodes.length];
      makeVessel('waterTaxi', `Taxi ${String(i + 1).padStart(2, '0')}`, p.canalNode, p.id, {
        state: 'idle',
        dwellRemainingS: this.rng.range(3, 25),
      });
    }

    // 7. Cargo Barges (Motozattere — 10 workboats based at Tronchetto & Santa Marta)
    const hubs = this.net.canals.wharves.filter((w) => w.kind === 'hub' || w.kind === 'market');
    for (let i = 0; i < 10; i += 1) {
      const hub = hubs[i % hubs.length];
      makeVessel('cargoBarge', `Cargo ${String(i + 1).padStart(2, '0')}`, hub.canalNode, hub.id, {
        state: 'docked',
        dwellRemainingS: this.rng.range(5, 35),
      });
    }

    // 8. Veritas Waste Barges (4 refuse craft)
    const tronchetto = this.net.wharfById.get('wharf-tronchetto') ?? hubs[0];
    for (let i = 0; i < 4; i += 1) {
      makeVessel('wasteBarge', `Veritas ${i + 1}`, tronchetto.canalNode, tronchetto.id, {
        state: 'docked',
        dwellRemainingS: this.rng.range(15, 60),
      });
    }

    // 9. Emergency / Polizia Locale Patrol Launches (3 craft)
    const patrolHub = this.net.pierById.get('san-zaccaria') ?? this.net.canals.piers[0];
    for (let i = 0; i < 3; i += 1) {
      makeVessel('emergency', i === 0 ? '118 Ambulanza' : `Polizia ${i}`, patrolHub.canalNode, patrolHub.id, {
        state: 'docked',
        dwellRemainingS: this.rng.range(10, 40),
      });
    }
  }

  private planNextStop(v: Vessel, lagoonLevelM: number): boolean {
    const spec = specFor(v.kind);
    if (v.kind === 'vaporetto' && v.stopIds.length > 1) {
      let nextIdx = v.stopCursor + v.direction;
      if (v.line === '1') {
        if (nextIdx >= v.stopIds.length) {
          v.direction = -1;
          nextIdx = v.stopIds.length - 2;
        } else if (nextIdx < 0) {
          v.direction = 1;
          nextIdx = 1;
        }
      } else {
        nextIdx = (nextIdx + v.stopIds.length) % v.stopIds.length;
      }
      const nextPier = this.net.pierById.get(v.stopIds[nextIdx]);
      if (!nextPier) return false;
      const route = this.net.findRoute(v.nodeId, nextPier.canalNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: this.closedEdges,
      });
      if (!route) {
        // If blocked (e.g. Regatta closure on Line 1), reverse cleanly rather than getting stuck
        v.direction = v.direction === 1 ? -1 : 1;
        this.totalBridgeReroutes += 1;
        return false;
      }
      v.stopCursor = nextIdx;
      v.route = route;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      return true;
    }

    if (v.kind === 'gondola') {
      // Pick a scenic Venetian loop: out to an inner-canal or nearby Grand Canal waypoint and back to home stazio
      const stazio = this.net.stazioById.get(v.homeId);
      if (!stazio) return false;
      const candidates = this.net.nodes.filter((n) => {
        const d = Math.hypot(n.x - stazio.x, n.y - stazio.y);
        return d >= 110 && d <= 420;
      });
      if (candidates.length === 0) return false;
      const target = this.rng.pick(candidates);
      const out = this.net.findRoute(v.nodeId, target.id, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferRio: true,
        closedEdges: this.closedEdges,
      });
      const back = out
        ? this.net.findRoute(target.id, stazio.canalNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM,
            preferRio: true,
            closedEdges: this.closedEdges,
          })
        : null;
      if (!out || !back) {
        this.totalBridgeReroutes += 1;
        return false;
      }
      v.route = [...out, ...back];
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      v.passengers = this.rng.int(2, 5);
      return true;
    }

    if (v.kind === 'traghetto') {
      const st = this.net.stazioById.get(v.homeId);
      if (!st || st.pairCanalNode === undefined) return false;
      const dest = v.nodeId === st.canalNode ? st.pairCanalNode : st.canalNode;
      const route = this.net.findRoute(v.nodeId, dest, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        closedEdges: this.closedEdges,
      });
      if (!route || route.length === 0) return false;
      v.route = route;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      v.passengers = this.rng.int(3, 12);
      return true;
    }

    if (v.kind === 'cargoBarge') {
      // If at hub with pending cargo orders, batch up to capacityCrates for the first destination wharf
      if (v.cargoCrates === 0) {
        if (this.pendingCargo.length > 0) {
          const first = this.pendingCargo[0];
          const dest = this.net.wharfById.get(first.destWharfId);
          if (dest) {
            const batch: CargoOrder[] = [];
            let cap = CONFIG.marine.classes.cargoBarge.capacityCrates;
            for (let i = 0; i < this.pendingCargo.length && cap > 0; ) {
              const o = this.pendingCargo[i];
              if (o.destWharfId === first.destWharfId && o.crates <= cap) {
                batch.push(o);
                cap -= o.crates;
                this.pendingCargo.splice(i, 1);
              } else {
                i += 1;
              }
            }
            if (batch.length > 0) {
              const route = this.net.findRoute(v.nodeId, dest.canalNode, {
                airDraftM: spec.airDraftM,
                beamM: spec.beamM,
                lagoonLevelM,
                preferWide: true,
                closedEdges: this.closedEdges,
              });
              if (route) {
                v.cargoManifest = batch;
                v.cargoCrates = batch.reduce((s, o) => s + o.crates, 0);
                v.cargoCommodity = batch[0].commodity;
                v.targetWharfId = dest.id;
                v.route = route;
                v.routeIndex = 0;
                v.edgeProgressM = 0;
                return true;
              }
              // Restore orders if temporarily blocked
              this.pendingCargo.unshift(...batch);
              this.totalBridgeReroutes += 1;
              return false;
            }
          }
        }
        // Ambient background wholesale run (e.g. dawn Rialto Mercato / sestiere supply) when no explicit orders wait
        const destWharves = this.net.canals.wharves.filter((w) => w.kind === 'market' || w.kind === 'wharf');
        const dest: Wharf = this.rng.pick(destWharves);
        const route = this.net.findRoute(v.nodeId, dest.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!route) return false;
        v.cargoCrates = this.rng.int(6, 16);
        v.cargoCommodity = this.rng.pick(['fresh', 'beverage', 'retail', 'hotel']);
        v.cargoManifest = [];
        v.targetWharfId = dest.id;
        v.route = route;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      } else {
        // Return empty to home freight hub (Tronchetto / Santa Marta)
        const home = this.net.wharfById.get(v.homeId);
        if (!home) return false;
        const route = this.net.findRoute(v.nodeId, home.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!route) return false;
        v.targetWharfId = home.id;
        v.route = route;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }
    }

    if (v.kind === 'wasteBarge') {
      const home = this.net.wharfById.get(v.homeId);
      const wasteWharves = this.net.canals.wharves.filter((w) => w.kind === 'waste');
      if (v.wasteBins > 0 && home) {
        const route = this.net.findRoute(v.nodeId, home.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!route) return false;
        v.targetWharfId = home.id;
        v.route = route;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }
      if (wasteWharves.length === 0) return false;
      const target = wasteWharves.reduce((best, w) => ((this.wharfWaste.get(w.id) ?? 0) > (this.wharfWaste.get(best.id) ?? 0) ? w : best), wasteWharves[0]);
      const route = this.net.findRoute(v.nodeId, target.canalNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: this.closedEdges,
      });
      if (!route) return false;
      v.targetWharfId = target.id;
      v.route = route;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      return true;
    }

    if (v.kind === 'emergency') {
      const patrolStops = ['san-zaccaria', 'rialto', 'ferrovia', 'fondamente-nove', 'zattere', 'arsenale']
        .map((id) => this.net.pierById.get(id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));
      const dest = this.rng.pick(patrolStops);
      const route = this.net.findRoute(v.nodeId, dest.canalNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
      });
      if (!route || route.length === 0) return false;
      v.route = route;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      return true;
    }

    return false;
  }

  private releaseRioLock(v: Vessel): void {
    if (v.heldRioEdge === -1) return;
    const lock = this.rioLocks.get(v.heldRioEdge);
    if (lock) {
      lock.holders.delete(v.id);
      if (lock.holders.size === 0) this.rioLocks.delete(v.heldRioEdge);
    }
    v.heldRioEdge = -1;
  }

  private acquireRioLock(v: Vessel, de: DirectedEdge): boolean {
    if (de.edge.kind !== 'rio') return true;
    const dir: 1 | -1 = de.reversed ? -1 : 1;
    const lock = this.rioLocks.get(de.edgeId);
    if (!lock) {
      this.rioLocks.set(de.edgeId, { dir, holders: new Set([v.id]) });
      v.heldRioEdge = de.edgeId;
      return true;
    }
    if (lock.dir === dir) {
      lock.holders.add(v.id);
      v.heldRioEdge = de.edgeId;
      return true;
    }
    return false;
  }

  private releaseBerth(v: Vessel): void {
    if (!v.heldBerthKey) return;
    const set = this.berthLocks.get(v.heldBerthKey);
    set?.delete(v.id);
    v.heldBerthKey = null;
  }

  private tryAcquireBerth(v: Vessel, key: string, maxBerths: number): boolean {
    let set = this.berthLocks.get(key);
    if (!set) {
      set = new Set();
      this.berthLocks.set(key, set);
    }
    if (set.has(v.id)) return true;
    if (set.size >= maxBerths) return false;
    set.add(v.id);
    v.heldBerthKey = key;
    return true;
  }

  step(timeS: number, secondsOfDay: number, dt: number, tide: TideSim): void {
    const hour = secondsOfDay / 3600;
    const currentVec = tide.currentVector();

    // Periodic ambient water-taxi demand (hotels <-> Santa Lucia / San Marco / Fondamente Nove)
    this.taxiSpawnTimer += dt;
    if (this.taxiSpawnTimer >= 22) {
      this.taxiSpawnTimer = 0;
      const demand = hour >= 7 && hour <= 22 ? 0.65 * tide.weather.outdoorAppeal : 0.15;
      if (this.rng.chance(demand)) {
        const piers = this.net.canals.piers;
        const a = this.rng.pick(piers);
        const b = this.rng.pick(piers);
        if (a.id !== b.id) {
          this.requestWaterTaxi(a.canalNode, b.canalNode, this.rng.int(1, 5), CONFIG.marine.classes.waterTaxi.baseFareEur + this.rng.int(10, 45), tide.lagoonLevelM);
        }
      }
    }

    // Track headway throttling (reduced service parks half of the vaporetto fleet longer at terminals)
    const dwellMult = this.headwayMode === 'peak' ? 0.72 : this.headwayMode === 'reduced' ? 2.4 : 1.0;

    // Group active vessels by (edgeId, reversed) for same-lane safe bow-to-stern spacing
    const laneGroups = new Map<string, Vessel[]>();
    for (const v of this.vessels) {
      if (v.state === 'underway' && v.routeIndex < v.route.length) {
        const de = v.route[v.routeIndex];
        const key = `${de.edgeId}:${de.reversed ? 1 : 0}`;
        let list = laneGroups.get(key);
        if (!list) {
          list = [];
          laneGroups.set(key, list);
        }
        list.push(v);
      }
    }

    for (const v of this.vessels) {
      const spec = specFor(v.kind);

      // Update idle/docked craft
      if (v.state === 'idle' || v.state === 'docked') {
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = Math.max(0, v.wakeIntensity - dt * 0.4);
        // Gentle moored bobbing on lagoon waves
        const phase = timeS * 1.6 + v.id * 1.9;
        v.heaveM = Math.sin(phase) * tide.waveHeightM * 0.25;
        v.rollRad = Math.cos(phase * 0.9) * tide.waveHeightM * 0.08;
        v.pitchRad = 0;

        if (v.state === 'idle') continue;

        v.dwellRemainingS -= dt;
        if (v.dwellRemainingS > 0) continue;

        // Gondolas rest late at night (23:30–08:30) or in heavy storms
        if (v.kind === 'gondola' && (hour < 8.5 || hour > 23.5 || tide.weather.rain > 0.75)) {
          v.dwellRemainingS = 60;
          continue;
        }
        // Veritas waste barges run primarily 05:30–14:30
        if (v.kind === 'wasteBarge' && (hour < 5.5 || hour > 15.0) && v.wasteBins === 0) {
          v.dwellRemainingS = 120;
          continue;
        }

        if (this.planNextStop(v, tide.lagoonLevelM)) {
          this.releaseBerth(v);
          v.state = 'underway';
          v.waitSeconds = 0;
        } else {
          v.dwellRemainingS = 20;
        }
        continue;
      }

      // Waiting for a narrow rio token
      if (v.state === 'waiting-rio') {
        v.waitSeconds += dt;
        if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = 0;
        const de = v.route[v.routeIndex];
        if (!de) {
          v.state = 'docked';
          v.dwellRemainingS = 10;
          continue;
        }
        if (this.acquireRioLock(v, de)) {
          v.state = 'underway';
          v.waitSeconds = 0;
        } else if (v.waitSeconds > 75) {
          // Deadlock breaker: replan alternative canal route avoiding busy narrow rio
          const altClosed = new Set(this.closedEdges);
          altClosed.add(de.edgeId);
          const endNode = v.route[v.route.length - 1].to;
          const reroute = this.net.findRoute(v.nodeId, endNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM: tide.lagoonLevelM,
            preferWide: true,
            closedEdges: altClosed,
          });
          if (reroute && reroute.length > 0) {
            v.route = reroute;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            v.state = 'underway';
            v.waitSeconds = 0;
          } else {
            // Abandon scenic/taxi leg cleanly and return to docked idle
            v.route = [];
            v.state = v.kind === 'waterTaxi' ? 'idle' : 'docked';
            v.dwellRemainingS = 15;
            v.waitSeconds = 0;
          }
        }
        continue;
      }

      // Waiting for a pier/wharf berth slot
      if (v.state === 'waiting-berth') {
        v.waitSeconds += dt;
        if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        const berthInfo = this.berthForVessel(v);
        if (!berthInfo || this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap) || v.waitSeconds > 45) {
          this.completeArrival(v, hour, dwellMult);
        }
        continue;
      }

      // ---- Underway along route -----------------------------------------------------------
      if (v.routeIndex >= v.route.length) {
        this.releaseRioLock(v);
        const berthInfo = this.berthForVessel(v);
        if (berthInfo && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
          v.state = 'waiting-berth';
          v.waitSeconds = 0;
        } else {
          this.completeArrival(v, hour, dwellMult);
        }
        continue;
      }

      const de = v.route[v.routeIndex];
      const edge = de.edge;

      // Dynamic live bridge clearance check before entering a bridged edge!
      if (v.edgeProgressM === 0) {
        if (!this.net.canPass(edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges)) {
          this.releaseRioLock(v);
          const endNode = v.route[v.route.length - 1].to;
          const alt = this.net.findRoute(v.nodeId, endNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM: tide.lagoonLevelM,
            preferWide: true,
            closedEdges: this.closedEdges,
          });
          this.totalBridgeReroutes += 1;
          if (alt && alt.length > 0) {
            v.route = alt;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            continue;
          }
          // Blocked by extreme tide: dock safely until tide drops
          v.route = [];
          v.state = v.kind === 'waterTaxi' ? 'idle' : 'docked';
          v.dwellRemainingS = 35;
          continue;
        }
        if (edge.kind === 'rio' && v.heldRioEdge !== de.edgeId) {
          if (!this.acquireRioLock(v, de)) {
            v.state = 'waiting-rio';
            v.waitSeconds = 0;
            continue;
          }
        }
      }

      // Target cruising speed: respect canal limit unless speeding water taxi / emergency
      let targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit);
      if (v.kind === 'emergency') {
        targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit * 1.55);
      } else if (v.kind === 'waterTaxi' && this.speedEnforcement === 'standard' && edge.kind !== 'rio') {
        // Under standard enforcement, some private taxis push 35% above the Grand Canal limit (generating moto ondoso!)
        targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit * (v.id % 3 === 0 ? 1.38 : 1.05));
      } else if (this.speedEnforcement === 'strict') {
        targetSpeed = Math.min(targetSpeed, edge.speedLimit * 0.92);
      }

      // Slow smoothly on final approach to destination pier/wharf
      const distLeftEdge = edge.length - v.edgeProgressM;
      if (v.routeIndex === v.route.length - 1 && distLeftEdge < 28) {
        targetSpeed = Math.min(targetSpeed, Math.max(0.75, (distLeftEdge / 28) * targetSpeed));
      }

      // Same-lane bow-to-stern spacing (IDM-like gap control)
      const laneKey = `${de.edgeId}:${de.reversed ? 1 : 0}`;
      const peers = laneGroups.get(laneKey);
      if (peers && peers.length > 1) {
        let minGap = Infinity;
        let leaderSpeed = targetSpeed;
        for (const other of peers) {
          if (other.id === v.id) continue;
          const gap = other.edgeProgressM - v.edgeProgressM - (specFor(other.kind).lengthM + spec.lengthM) * 0.5;
          if (gap > -2 && gap < minGap) {
            minGap = gap;
            leaderSpeed = other.groundSpeedMs;
          }
        }
        if (minGap < CONFIG.marine.safeSpacingM * 2) {
          const factor = clamp((minGap - 4) / (CONFIG.marine.safeSpacingM * 1.8), 0, 1);
          targetSpeed = Math.min(targetSpeed, leaderSpeed * 0.9 + factor * targetSpeed * 0.25);
          if (minGap < 4.5) targetSpeed = 0;
        }
      }

      const hydro = stepHydrodynamics({
        kind: v.kind,
        waterSpeedMs: v.waterSpeedMs,
        targetSpeedMs: targetSpeed,
        headingRad: v.heading,
        currentVec,
        edge,
        waveHeightM: tide.waveHeightM,
        timeS,
        vesselId: v.id,
        dt,
      });

      v.waterSpeedMs = hydro.waterSpeedMs;
      v.groundSpeedMs = hydro.groundSpeedMs;
      v.heaveM = hydro.heaveM;
      v.pitchRad = hydro.pitchRad;
      v.rollRad = hydro.rollRad;
      v.wakeIntensity = clamp(hydro.wakeEnergy * 1.4, 0, 1);
      this.totalWakeEnergy += hydro.wakeEnergy;

      if (hydro.wakeEnergy > 0.25) {
        this.cb.onWakeErosion?.(hydro.wakeEnergy * CONFIG.marine.wakeErosionCostEur * 0.01);
      }

      if (hydro.speeding) {
        this.totalSpeedViolations += 1;
        const lastFined = this.fineCooldown.get(v.id) ?? -9999;
        const catchProb = this.speedEnforcement === 'strict' ? 0.14 : 0.03;
        if (timeS - lastFined > 900 && this.rng.chance(catchProb * dt)) {
          this.fineCooldown.set(v.id, timeS);
          this.cb.onSpeedFine?.(v, CONFIG.marine.speedFineEur);
          this.cb.onLog?.(`${v.callsign} fined €${CONFIG.marine.speedFineEur} for canal wake speeding`);
        }
      }

      // Advance along edge polyline with starboard lane offset on wide canals
      v.edgeProgressM += v.groundSpeedMs * dt;
      const starboard = edge.kind === 'rio' ? 0 : Math.min(18, edge.width * 0.5 * CONFIG.marine.laneOffsetFraction);

      while (v.routeIndex < v.route.length && v.edgeProgressM >= v.route[v.routeIndex].edge.length) {
        const finished = v.route[v.routeIndex];
        v.edgeProgressM -= finished.edge.length;
        v.nodeId = finished.to;
        if (finished.edge.kind === 'rio') this.releaseRioLock(v);
        v.routeIndex += 1;
        if (v.routeIndex < v.route.length) {
          const nextDe = v.route[v.routeIndex];
          if (nextDe.edge.kind === 'rio') {
            if (!this.acquireRioLock(v, nextDe)) {
              v.edgeProgressM = 0;
              v.state = 'waiting-rio';
              v.waitSeconds = 0;
              break;
            }
          }
        }
      }

      if (v.routeIndex < v.route.length) {
        const curDe = v.route[v.routeIndex];
        const curStarboard = curDe.edge.kind === 'rio' ? 0 : Math.min(18, curDe.edge.width * 0.5 * CONFIG.marine.laneOffsetFraction);
        const pose = this.net.sampleDirected(curDe, v.edgeProgressM, curStarboard);
        v.x = pose.x;
        v.y = pose.y;
        const dh = angleDiff(pose.heading, v.heading);
        v.heading += dh * Math.min(1, dt * 3.5);
        // Subtle outward turning heel
        v.rollRad += clamp(dh * 0.18, -0.08, 0.08);
      } else {
        const endPose = this.net.sampleDirected(de, de.edge.length, starboard);
        v.x = endPose.x;
        v.y = endPose.y;
      }
    }

    // Deterministic collision audit on narrow rii (wide canals are lane-separated starboard/port)
    this.auditNarrowCollisions();
  }

  private berthForVessel(v: Vessel): { key: string; cap: number } | null {
    if (v.kind === 'vaporetto') {
      const pierId = v.stopIds[v.stopCursor];
      const pier = this.net.pierById.get(pierId);
      return pier ? { key: `pier:${pier.id}`, cap: pier.berths } : null;
    }
    if ((v.kind === 'cargoBarge' || v.kind === 'wasteBarge') && v.targetWharfId) {
      const w = this.net.wharfById.get(v.targetWharfId);
      return w ? { key: `wharf:${w.id}`, cap: w.berths } : null;
    }
    return null;
  }

  private completeArrival(v: Vessel, hour: number, dwellMult: number): void {
    v.stopsCompleted += 1;
    this.totalStopsCompleted += 1;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    v.route = [];
    v.routeIndex = 0;
    v.edgeProgressM = 0;

    if (v.kind === 'vaporetto') {
      const pierId = v.stopIds[v.stopCursor];
      v.state = 'docked';
      v.dwellRemainingS = CONFIG.marine.classes.vaporetto.dwellSeconds * dwellMult;
      this.cb.onVaporettoDock?.(v, pierId);
      // Ambient passenger turnover when people sim is not overriding it
      const delta = this.rng.int(-14, 16);
      v.passengers = clamp(v.passengers + delta, 8, v.maxPassengers);
      return;
    }

    if (v.kind === 'gondola') {
      const fare = hour >= 19 || hour < 8 ? CONFIG.marine.classes.gondola.nightFareEur : CONFIG.marine.classes.gondola.dayFareEur;
      this.cb.onGondolaRideComplete?.(v, fare);
      v.state = 'docked';
      v.dwellRemainingS = CONFIG.marine.classes.gondola.dwellSeconds + this.rng.range(10, 45);
      return;
    }

    if (v.kind === 'traghetto') {
      v.state = 'docked';
      v.dwellRemainingS = CONFIG.marine.classes.traghetto.dwellSeconds;
      return;
    }

    if (v.kind === 'waterTaxi') {
      if (v.activeFareEur > 0) {
        this.cb.onTaxiRideComplete?.(v, v.activeFareEur);
        v.activeFareEur = 0;
      }
      v.passengers = 0;
      v.state = 'idle';
      v.dwellRemainingS = CONFIG.marine.classes.waterTaxi.dwellSeconds;
      return;
    }

    if (v.kind === 'cargoBarge') {
      if (v.cargoCrates > 0 && v.targetWharfId) {
        const crates = v.cargoCrates;
        this.totalCargoCratesDelivered += crates;
        if (v.cargoManifest.length > 0) {
          this.cb.onCargoDelivered?.(v, v.targetWharfId, v.cargoManifest);
        }
        v.cargoCrates = 0;
        v.cargoManifest = [];
        v.state = 'docked';
        v.dwellRemainingS = Math.min(180, crates * CONFIG.marine.classes.cargoBarge.unloadSecondsPerCrate);
      } else {
        v.state = 'docked';
        v.dwellRemainingS = 35;
      }
      return;
    }

    if (v.kind === 'wasteBarge') {
      if (v.wasteBins === 0 && v.targetWharfId) {
        const avail = Math.floor(this.wharfWaste.get(v.targetWharfId) ?? 0);
        const take = Math.min(CONFIG.marine.classes.wasteBarge.capacityBins, Math.max(4, avail));
        this.wharfWaste.set(v.targetWharfId, Math.max(0, avail - take));
        v.wasteBins = take;
        v.state = 'docked';
        v.dwellRemainingS = Math.min(150, take * CONFIG.marine.classes.wasteBarge.loadSecondsPerBin);
      } else {
        const hauled = v.wasteBins;
        this.totalWasteBinsHauled += hauled;
        if (hauled > 0 && v.targetWharfId) this.cb.onWasteCollected?.(v, v.targetWharfId, hauled);
        v.wasteBins = 0;
        v.state = 'docked';
        v.dwellRemainingS = 50;
      }
      return;
    }

    v.state = 'docked';
    v.dwellRemainingS = 25;
  }

  private auditNarrowCollisions(): void {
    // Check that no narrow-rio lock is simultaneously held by opposing directions
    for (const lock of this.rioLocks.values()) {
      if (lock.holders.size <= 1) continue;
      let expectedDir: number | null = null;
      for (const vid of lock.holders) {
        const v = this.vessels.find((x) => x.id === vid);
        if (!v || v.routeIndex >= v.route.length) continue;
        const dir = v.route[v.routeIndex].reversed ? -1 : 1;
        if (expectedDir === null) expectedDir = dir;
        else if (expectedDir !== dir) this.totalCollisions += 1;
      }
    }
  }

  checksum(): number {
    let h = (Math.imul(this.totalStopsCompleted, 2654435761) ^ Math.imul(this.totalCargoCratesDelivered, 1597334677)) >>> 0;
    for (const v of this.vessels) {
      h = (h ^ Math.imul(Math.round(v.x * 10), 73856093) ^ Math.imul(Math.round(v.y * 10), 19349663) ^ Math.imul(v.id, 83492791)) >>> 0;
    }
    return h >>> 0;
  }
}
