// Venetian Marine Traffic & Canal Control Simulation:
// ACTV Vaporetti (Lines 1, 2, 4.1, 4.2), Gondolas, Traghetti, Water Taxis, Cargo Barges
// (Motozattere), Veritas Waste Barges and Emergency/Police Launches on one deterministic clock.
//
// Invariants:
// - Wide canals enforce keep-right starboard lanes, lane-entry clearance and safe headway spacing.
// - Narrow inner rii enforce single-direction edge reservation tokens so vessels never collide or deadlock.
// - Every edge transition checks live bridge air-draft clearance and Regatta closures before consuming distance.
// - Pier/wharf berth ownership is strictly enforced (occupants <= capacity at every tick).
// - Cargo barges execute 2-leg origin -> destination manifested runs with exact crate accounting.
// - Waste barges haul only staged bins (never fabricating bins at empty wharves).

import { angleDiff, clamp } from '../behaviour/geometry.ts';
import type { Canals } from '../../shared/layout.ts';
import { CONFIG } from '../config.ts';
import type { Rng } from '../rng.ts';
import type { TideSim } from '../water/tide.ts';
import { CanalNet, type DirectedEdge } from './net.ts';
import { specFor, stepHydrodynamics, type VesselClass } from './physics.ts';

export type HeadwayMode = 'normal' | 'peak' | 'reduced';
export type SpeedEnforcement = 'standard' | 'strict';
export type CargoCommodity = 'fresh' | 'beverage' | 'retail' | 'hotel';
export type CargoPhase = 'idle' | 'to-origin' | 'to-dest' | 'returning';
export type TaxiPhase = 'idle' | 'to-pickup' | 'to-dropoff';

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
  /** Stop list for scheduled lines (pier IDs). */
  stopIds: string[];
  stopCursor: number;
  direction: 1 | -1;

  /** Authoritative passenger manifest: tracked riders + separate ambient commuters. */
  trackedPassengerIds: Set<number>;
  ambientPassengers: number;
  passengers: number;
  maxPassengers: number;

  /** Manifested 2-leg cargo logistics state */
  cargoPhase: CargoPhase;
  cargoCrates: number;
  cargoCommodity?: CargoCommodity;
  stagedOrders: CargoOrder[];
  cargoManifest: CargoOrder[];
  originWharfId: string | null;
  destWharfId: string | null;

  /** Veritas refuse barge load */
  wasteBins: number;

  /** Tracked water-taxi & gondola booking state */
  taxiPhase: TaxiPhase;
  bookedPersonId: number | null;
  bookedPickupNode: number;
  bookedDropoffNode: number;
  activeFareEur: number;

  /** Total trips/stops completed today. */
  stopsCompleted: number;
  /** Whether currently holding a narrow-rio reservation edgeId (-1 if none). */
  heldRioEdge: number;
  /** Whether currently holding a pier/wharf berth key (null if none). */
  heldBerthKey: string | null;
  /** Vessel ID this craft is currently yielding to at a crossing (-1 if none). */
  yieldingTo: number;
  /** Consecutive seconds spent yielding in place. */
  yieldSeconds: number;
  /** Assigned home stazio/wharf id. */
  homeId: string;
  /** Target wharf id for active cargo/waste run. */
  targetWharfId: string | null;
}

export interface MarineCallbacks {
  onVaporettoDock?: (vessel: Vessel, pierId: string) => void;
  onCargoLoaded?: (vessel: Vessel, originWharfId: string, orders: readonly CargoOrder[]) => void;
  onCargoDelivered?: (vessel: Vessel, destWharfId: string, orders: readonly CargoOrder[]) => void;
  onWasteCollected?: (vessel: Vessel, wharfId: string, bins: number) => void;
  onTaxiPickup?: (vessel: Vessel, personId: number) => void;
  onTaxiDropoff?: (vessel: Vessel, personId: number, nodeId: number, fareEur: number) => void;
  onGondolaDropoff?: (vessel: Vessel, personId: number, nodeId: number, fareEur: number) => void;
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

const TERMINAL_PIERS = new Set(['piazzale-roma', 'sant-elena', 'tronchetto', 'fondamente-nove']);

/** Exact, zero-allocation 2D Oriented Bounding Box (SAT) hull overlap test between two vessels. */
export function hullsOverlap(
  ax: number,
  ay: number,
  aHeading: number,
  aLen: number,
  aBeam: number,
  bx: number,
  by: number,
  bHeading: number,
  bLen: number,
  bBeam: number,
  margin = 0,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const maxR = (aLen + bLen) * 0.5 + margin + 1;
  if (dx * dx + dy * dy >= maxR * maxR) return false;

  const haL = aLen * 0.5 + margin;
  const haW = aBeam * 0.5 + margin;
  const hbL = bLen * 0.5 + margin;
  const hbW = bBeam * 0.5 + margin;

  const ca = Math.cos(aHeading);
  const sa = Math.sin(aHeading);
  const cb = Math.cos(bHeading);
  const sb = Math.sin(bHeading);

  const cDot = Math.abs(ca * cb + sa * sb);
  const sDot = Math.abs(ca * sb - sa * cb);

  // Axis 1: a-forward (ca, sa)
  if (Math.abs(dx * ca + dy * sa) >= haL + cDot * hbL + sDot * hbW) return false;
  // Axis 2: a-right (-sa, ca)
  if (Math.abs(-dx * sa + dy * ca) >= haW + sDot * hbL + cDot * hbW) return false;
  // Axis 3: b-forward (cb, sb)
  if (Math.abs(dx * cb + dy * sb) >= cDot * haL + sDot * haW + hbL) return false;
  // Axis 4: b-right (-sb, cb)
  if (Math.abs(-dx * sb + dy * cb) >= sDot * haL + cDot * haW + hbW) return false;
  return true;
}

const CLASS_PRIORITY: Record<VesselClass, number> = {
  emergency: 7,
  vaporetto: 6,
  cargoBarge: 5,
  wasteBarge: 4,
  waterTaxi: 3,
  traghetto: 2,
  gondola: 1,
};

function hasRightOfWay(a: Vessel, b: Vessel): boolean {
  const pa = CLASS_PRIORITY[a.kind];
  const pb = CLASS_PRIORITY[b.kind];
  if (pa !== pb) return pa > pb;
  return a.id < b.id;
}

/** True when a channel is narrow enough to require single-direction traffic reservation tokens. */
function needsSingleDirLock(edge: { kind: string; width: number }): boolean {
  return edge.kind === 'rio' || edge.width < 18.5;
}

export class MarineSim {
  readonly net: CanalNet;
  readonly vessels: Vessel[] = [];
  private readonly vesselById = new Map<number, Vessel>();
  private readonly rng: Rng;
  private readonly cb: MarineCallbacks;

  headwayMode: HeadwayMode = 'normal';
  speedEnforcement: SpeedEnforcement = 'standard';
  regattaClosure = false;
  readonly closedEdges = new Set<number>();

  /** Pending wholesale cargo orders queued at Tronchetto / Rialto Mercato. */
  readonly pendingCargo: CargoOrder[] = [];
  /** Waste bins waiting at each waste wharf id (exact integers). */
  readonly wharfWaste = new Map<string, number>();

  /** Edge reservation state for narrow rii: edgeId -> { dir: 1 | -1, holders: Set<vesselId> }. */
  private readonly rioLocks = new Map<number, { dir: 1 | -1; holders: Set<number> }>();
  /** Pier/wharf berth occupancy: key -> Set<vesselId>. */
  private readonly berthLocks = new Map<string, Set<number>>();

  // Telemetry & audit metrics
  totalStopsCompleted = 0;
  totalActvScheduledCalls = 0;
  totalActvCompletedCalls = 0;
  readonly actvScheduledByLine = new Map<string, number>();
  readonly actvCompletedByLine = new Map<string, number>();
  totalCargoCratesDelivered = 0;
  cargoLoadsAtOrigin = 0;
  cargoLoadsAwayFromOrigin = 0;
  cargoUnloadsAtDest = 0;
  cargoUnloadsAwayFromDest = 0;
  openingWasteBins = 0;
  totalWasteBinsGenerated = 0;
  totalWasteBinsHauled = 0;
  totalWakeEnergy = 0;
  totalSpeedViolations = 0;
  totalBridgeReroutes = 0;
  totalCollisions = 0;
  berthCapacityViolations = 0;
  closedEdgeViolations = 0;
  clearanceViolations = 0;
  maxWaitSeconds = 0;
  maxYieldSeconds = 0;

  private nextOrderId = 1;
  private fineCooldown = new Map<number, number>();
  private taxiSpawnTimer = 0;

  constructor(canals: Canals, rng: Rng, _startLagoonLevelM: number, callbacks: MarineCallbacks = {}) {
    this.net = new CanalNet(canals);
    this.rng = rng;
    this.cb = callbacks;

    for (const w of canals.wharves) {
      if (w.kind === 'waste') {
        this.wharfWaste.set(w.id, 10);
        this.openingWasteBins += 10;
      }
    }

    this.spawnFleet();
  }

  /** Fraction of scheduled ACTV calls completed overall or for a specific line (acceptance criterion >= 0.95). */
  actvScheduleCompletionRate(line?: string): number {
    if (line !== undefined) {
      const sched = this.actvScheduledByLine.get(line) ?? 0;
      if (sched === 0) return 1;
      return (this.actvCompletedByLine.get(line) ?? 0) / sched;
    }
    if (this.totalActvScheduledCalls === 0) return 1;
    return this.totalActvCompletedCalls / this.totalActvScheduledCalls;
  }

  /** Toggle Grand Canal Regatta closure around Rialto to observe real-time rerouting. */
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
    const whole = Math.max(0, Math.floor(bins));
    if (whole === 0) return;
    this.wharfWaste.set(wharfId, (this.wharfWaste.get(wharfId) ?? 0) + whole);
    this.totalWasteBinsGenerated += whole;
  }

  /** Exact waste balance audit: opening + generated === staged + aboard + hauled. */
  wasteBalance(): { opening: number; generated: number; staged: number; aboard: number; hauled: number; discrepancy: number } {
    let staged = 0;
    for (const v of this.wharfWaste.values()) staged += v;
    let aboard = 0;
    for (const v of this.vessels) aboard += v.wasteBins;
    const lhs = this.openingWasteBins + this.totalWasteBinsGenerated;
    const rhs = staged + aboard + this.totalWasteBinsHauled;
    return {
      opening: this.openingWasteBins,
      generated: this.totalWasteBinsGenerated,
      staged,
      aboard,
      hauled: this.totalWasteBinsHauled,
      discrepancy: lhs - rhs,
    };
  }

  /** Authoritative passenger manifest boarding (guarantees vessel.passengers >= tracked riders). */
  boardTrackedPassenger(vessel: Vessel, personId: number): boolean {
    if (vessel.trackedPassengerIds.has(personId)) return true;
    if (vessel.trackedPassengerIds.size >= vessel.maxPassengers) return false;
    if (vessel.trackedPassengerIds.size + vessel.ambientPassengers >= vessel.maxPassengers && vessel.ambientPassengers > 0) {
      vessel.ambientPassengers -= 1;
    }
    vessel.trackedPassengerIds.add(personId);
    vessel.passengers = vessel.trackedPassengerIds.size + vessel.ambientPassengers;
    return true;
  }

  /** Authoritative passenger manifest alighting. */
  alightTrackedPassenger(vessel: Vessel, personId: number): void {
    vessel.trackedPassengerIds.delete(personId);
    vessel.passengers = vessel.trackedPassengerIds.size + vessel.ambientPassengers;
  }

  /** Cancel a pending water-taxi booking before pickup so the taxi returns idle and never hijacks the rider later. */
  cancelTaxiBooking(vessel: Vessel, personId: number): void {
    if (vessel.kind !== 'waterTaxi' || vessel.bookedPersonId !== personId) return;
    if (vessel.taxiPhase === 'to-pickup') {
      this.alightTrackedPassenger(vessel, personId);
      this.releaseRioLock(vessel);
      vessel.bookedPersonId = null;
      vessel.bookedPickupNode = -1;
      vessel.bookedDropoffNode = -1;
      vessel.activeFareEur = 0;
      vessel.taxiPhase = 'idle';
      vessel.route = [];
      vessel.routeIndex = 0;
      vessel.edgeProgressM = 0;
      vessel.state = 'idle';
    }
  }

  /** Dispatch a water taxi on demand for a real tracked person (2-leg pickup -> dropoff). */
  requestTrackedWaterTaxi(
    personId: number,
    fromNode: number,
    toNode: number,
    fareEur: number,
    lagoonLevelM: number,
  ): Vessel | null {
    if (fromNode === toNode) return null;
    const spec = specFor('waterTaxi');
    // Pick the closest idle water taxi that can legally reach fromNode and then toNode
    let chosen: Vessel | null = null;
    let chosenToPickup: DirectedEdge[] | null = null;
    let bestDist = Infinity;
    const fromPos = this.net.nodes[fromNode];
    for (const v of this.vessels) {
      if (v.kind !== 'waterTaxi' || v.state !== 'idle' || v.bookedPersonId !== null) continue;
      const d = Math.hypot(v.x - fromPos.x, v.y - fromPos.y);
      if (d < bestDist) {
        const toPickup = this.net.findRoute(v.nodeId, fromNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!toPickup) continue;
        bestDist = d;
        chosen = v;
        chosenToPickup = toPickup;
      }
    }
    if (!chosen || !chosenToPickup) return null;

    const trip = this.net.findRoute(fromNode, toNode, {
      airDraftM: spec.airDraftM,
      beamM: spec.beamM,
      lagoonLevelM,
      preferWide: true,
      closedEdges: this.closedEdges,
    });
    if (!trip || trip.length === 0) return null;

    const firstRoute = chosenToPickup.length === 0 ? trip : chosenToPickup;
    if (!this.isLaneEntryClear(chosen, firstRoute[0])) return null;
    if (needsSingleDirLock(firstRoute[0].edge) && !this.acquireRioLock(chosen, firstRoute[0])) return null;

    chosen.bookedPersonId = personId;
    chosen.bookedPickupNode = fromNode;
    chosen.bookedDropoffNode = toNode;
    chosen.activeFareEur = fareEur;

    const firstPose = this.net.sampleDirected(firstRoute[0], 0, this.starboardOf(firstRoute[0]));
    chosen.x = firstPose.x;
    chosen.y = firstPose.y;
    chosen.heading = firstPose.heading;

    if (chosenToPickup.length === 0) {
      // Already at pickup pier: board immediately and sail to dropoff!
      chosen.taxiPhase = 'to-dropoff';
      chosen.route = trip;
      chosen.routeIndex = 0;
      chosen.edgeProgressM = 0;
      this.boardTrackedPassenger(chosen, personId);
      chosen.state = 'underway';
      this.cb.onTaxiPickup?.(chosen, personId);
    } else {
      chosen.taxiPhase = 'to-pickup';
      chosen.route = chosenToPickup;
      chosen.routeIndex = 0;
      chosen.edgeProgressM = 0;
      chosen.state = 'underway';
    }
    return chosen;
  }

  /** Board a real tracked visitor onto an available docked gondola at a stazio for a scenic canal loop. */
  boardGondolaAtStazio(personId: number, stazioId: string, fareEur: number, lagoonLevelM: number): Vessel | null {
    const stazio = this.net.stazioById.get(stazioId);
    if (!stazio) return null;
    const gondola = this.vessels.find(
      (v) => v.kind === 'gondola' && v.state === 'docked' && v.homeId === stazioId && v.bookedPersonId === null,
    );
    if (!gondola) return null;
    if (!this.planGondolaLoop(gondola, lagoonLevelM)) return null;
    if (gondola.route.length === 0 || !this.isLaneEntryClear(gondola, gondola.route[0])) {
      gondola.route = [];
      return null;
    }
    if (needsSingleDirLock(gondola.route[0].edge) && !this.acquireRioLock(gondola, gondola.route[0])) {
      gondola.route = [];
      return null;
    }
    const firstPose = this.net.sampleDirected(gondola.route[0], 0, this.starboardOf(gondola.route[0]));
    gondola.x = firstPose.x;
    gondola.y = firstPose.y;
    gondola.heading = firstPose.heading;
    gondola.bookedPersonId = personId;
    gondola.activeFareEur = fareEur;
    gondola.ambientPassengers = 0;
    this.boardTrackedPassenger(gondola, personId);
    gondola.state = 'underway';
    gondola.waitSeconds = 0;
    return gondola;
  }

  /** Dispatch an ambient (visual-only, zero-fare) water taxi cruise when taxis are idle. */
  private dispatchAmbientWaterTaxi(fromNode: number, toNode: number, lagoonLevelM: number): boolean {
    const idle = this.vessels.find((v) => v.kind === 'waterTaxi' && v.state === 'idle' && v.bookedPersonId === null);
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
    if (!route || !trip || trip.length === 0) return false;
    const combined = [...route, ...trip];
    if (!this.isLaneEntryClear(idle, combined[0])) return false;
    if (needsSingleDirLock(combined[0].edge) && !this.acquireRioLock(idle, combined[0])) return false;
    const firstPose = this.net.sampleDirected(combined[0], 0, this.starboardOf(combined[0]));
    idle.x = firstPose.x;
    idle.y = firstPose.y;
    idle.heading = firstPose.heading;
    idle.taxiPhase = 'to-dropoff';
    idle.bookedPersonId = null;
    idle.activeFareEur = 0; // Ambient visual traffic never invents unbacked economic revenue
    idle.ambientPassengers = this.rng.int(1, 4);
    idle.passengers = idle.ambientPassengers;
    idle.route = combined;
    idle.routeIndex = 0;
    idle.edgeProgressM = 0;
    idle.state = 'underway';
    return true;
  }

  private spawnFleet(): void {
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
      const ambient = extras.ambientPassengers ?? 0;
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
        trackedPassengerIds: new Set(),
        ambientPassengers: ambient,
        passengers: ambient,
        maxPassengers,
        cargoPhase: 'idle',
        cargoCrates: 0,
        stagedOrders: [],
        cargoManifest: [],
        originWharfId: null,
        destWharfId: null,
        wasteBins: 0,
        taxiPhase: 'idle',
        bookedPersonId: null,
        bookedPickupNode: -1,
        bookedDropoffNode: -1,
        activeFareEur: 0,
        stopsCompleted: 0,
        heldRioEdge: -1,
        heldBerthKey: null,
        yieldingTo: -1,
        yieldSeconds: 0,
        homeId,
        targetWharfId: null,
        ...extras,
      };
      v.passengers = v.trackedPassengerIds.size + v.ambientPassengers;
      this.vessels.push(v);
      this.vesselById.set(v.id, v);
      return v;
    };

    // 1. ACTV Line 1 (Grand Canal omnibus — 10 boats distributed evenly along both directions)
    // Start docked at stopCursor without pre-advancing cursor so first scheduled call is NEVER skipped.
    const l1Valid = LINE_1_STOPS.filter((id) => this.net.pierById.has(id));
    for (let i = 0; i < 10; i += 1) {
      const idx = Math.floor((i * l1Valid.length) / 10);
      const pier = this.net.pierById.get(l1Valid[idx])!;
      const dir: 1 | -1 = i % 2 === 0 ? 1 : -1;
      makeVessel('vaporetto', `ACTV 1-${String(i + 1).padStart(2, '0')}`, pier.canalNode, pier.id, {
        line: '1',
        stopIds: l1Valid,
        stopCursor: idx,
        direction: dir,
        ambientPassengers: this.rng.int(18, 65),
        dwellRemainingS: 3 + i * 2.5,
      });
    }

    // 2. ACTV Line 2 (Express Grand Canal + Giudecca loop — 6 boats)
    const l2Valid = LINE_2_LOOP.filter((id) => this.net.pierById.has(id));
    for (let i = 0; i < 6; i += 1) {
      const idx = Math.floor((i * l2Valid.length) / 6);
      const pier = this.net.pierById.get(l2Valid[idx])!;
      makeVessel('vaporetto', `ACTV 2-${String(i + 1).padStart(2, '0')}`, pier.canalNode, pier.id, {
        line: '2',
        stopIds: l2Valid,
        stopCursor: idx,
        direction: i % 2 === 0 ? 1 : -1,
        ambientPassengers: this.rng.int(22, 78),
        dwellRemainingS: 4 + i * 3.5,
      });
    }

    // 3. ACTV Lines 4.1 & 4.2 (Lagoon circular — 6 boats)
    const l4Valid = LINE_4_LOOP.filter((id) => this.net.pierById.has(id));
    for (let i = 0; i < 6; i += 1) {
      const idx = Math.floor((i * l4Valid.length) / 6);
      const pier = this.net.pierById.get(l4Valid[idx])!;
      const dir: 1 | -1 = i % 2 === 0 ? 1 : -1;
      makeVessel('vaporetto', `ACTV ${dir === 1 ? '4.1' : '4.2'}-${i + 1}`, pier.canalNode, pier.id, {
        line: dir === 1 ? '4.1' : '4.2',
        stopIds: l4Valid,
        stopCursor: idx,
        direction: dir,
        ambientPassengers: this.rng.int(14, 52),
        dwellRemainingS: 5 + i * 4.0,
      });
    }

    // 4. Gondolas stationed at the 8 real Venetian stazi (24 boats)
    const gondolaStazi = this.net.canals.stazi.filter((s) => s.kind === 'gondola');
    for (let i = 0; i < 24; i += 1) {
      const st = gondolaStazi[i % gondolaStazi.length];
      makeVessel('gondola', `Gondola ${String(i + 1).padStart(2, '0')}`, st.canalNode, st.id, {
        state: 'docked',
        dwellRemainingS: 6 + i * 4.5,
        ambientPassengers: this.rng.int(2, 4),
      });
    }

    // 5. Traghetti shuttles crossing the Grand Canal (6 twin-oared ferries)
    const traghetti = this.net.canals.stazi.filter((s) => s.kind === 'traghetto');
    for (let i = 0; i < traghetti.length * 2; i += 1) {
      const st = traghetti[i % traghetti.length];
      makeVessel('traghetto', `Traghetto ${i + 1}`, i % 2 === 0 ? st.canalNode : (st.pairCanalNode ?? st.canalNode), st.id, {
        state: 'docked',
        dwellRemainingS: 10 + i * 6,
        ambientPassengers: this.rng.int(3, 10),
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
        dwellRemainingS: 4 + i * 3,
      });
    }

    // 7. Cargo Barges (Motozattere — 10 workboats based at Tronchetto, Santa Marta & Rialto Mercato)
    const hubs = this.net.canals.wharves.filter((w) => w.kind === 'hub' || w.kind === 'market');
    for (let i = 0; i < 10; i += 1) {
      const hub = hubs[i % hubs.length];
      makeVessel('cargoBarge', `Cargo ${String(i + 1).padStart(2, '0')}`, hub.canalNode, hub.id, {
        state: 'docked',
        dwellRemainingS: 8 + i * 7,
      });
    }

    // 8. Veritas Waste Barges (4 refuse craft)
    const tronchetto = this.net.wharfById.get('wharf-tronchetto') ?? hubs[0];
    for (let i = 0; i < 4; i += 1) {
      makeVessel('wasteBarge', `Veritas ${i + 1}`, tronchetto.canalNode, tronchetto.id, {
        state: 'docked',
        dwellRemainingS: 20 + i * 18,
      });
    }

    // 9. Emergency / Polizia Locale Patrol Launches (3 craft)
    const patrolHub = this.net.pierById.get('san-zaccaria') ?? this.net.canals.piers[0];
    for (let i = 0; i < 3; i += 1) {
      makeVessel('emergency', i === 0 ? '118 Ambulanza' : `Polizia ${i}`, patrolHub.canalNode, patrolHub.id, {
        state: 'docked',
        dwellRemainingS: 15 + i * 15,
      });
    }
  }

  private planGondolaLoop(v: Vessel, lagoonLevelM: number): boolean {
    const spec = specFor('gondola');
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
    if (!out || !back || out.length + back.length === 0) {
      this.totalBridgeReroutes += 1;
      return false;
    }
    v.route = [...out, ...back];
    v.routeIndex = 0;
    v.edgeProgressM = 0;
    return true;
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

      const lineKey = v.line ?? '1';
      this.totalActvScheduledCalls += 1;
      this.actvScheduledByLine.set(lineKey, (this.actvScheduledByLine.get(lineKey) ?? 0) + 1);

      const route = this.net.findRoute(v.nodeId, nextPier.canalNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: this.closedEdges,
      });
      if (!route || route.length === 0) {
        // Blocked by Regatta or extreme tide: reverse cleanly (scheduled call remains in denominator)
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
      if (!this.planGondolaLoop(v, lagoonLevelM)) return false;
      v.bookedPersonId = null;
      v.activeFareEur = 0; // Ambient scenic loop
      v.ambientPassengers = this.rng.int(2, 4);
      v.passengers = v.trackedPassengerIds.size + v.ambientPassengers;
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
      v.ambientPassengers = this.rng.int(3, 12);
      v.passengers = v.trackedPassengerIds.size + v.ambientPassengers;
      return true;
    }

    if (v.kind === 'cargoBarge') {
      // Phase 2: already loaded at origin -> sail to destination wharf
      if (v.cargoPhase === 'to-dest' && v.destWharfId) {
        const dest = this.net.wharfById.get(v.destWharfId);
        if (!dest) return false;
        const route = this.net.findRoute(v.nodeId, dest.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!route) {
          this.totalBridgeReroutes += 1;
          return false;
        }
        v.targetWharfId = dest.id;
        v.route = route;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }

      // Phase 1: staged orders waiting for pickup at wholesale origin wharf
      if (v.cargoPhase === 'to-origin' && v.originWharfId) {
        const origin = this.net.wharfById.get(v.originWharfId);
        if (!origin) return false;
        const route = this.net.findRoute(v.nodeId, origin.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!route) {
          this.totalBridgeReroutes += 1;
          return false;
        }
        v.targetWharfId = origin.id;
        v.route = route;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }

      // Idle barge: accept manifested business orders sharing the same (originWharfId, destWharfId)
      if (this.pendingCargo.length > 0) {
        const first = this.pendingCargo[0];
        const origin = this.net.wharfById.get(first.originWharfId);
        const dest = this.net.wharfById.get(first.destWharfId);
        if (origin && dest) {
          const toOrigin = this.net.findRoute(v.nodeId, origin.canalNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM,
            preferWide: true,
            closedEdges: this.closedEdges,
          });
          const originToDest = this.net.findRoute(origin.canalNode, dest.canalNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM,
            preferWide: true,
            closedEdges: this.closedEdges,
          });
          if (toOrigin && originToDest) {
            const batch: CargoOrder[] = [];
            let cap = CONFIG.marine.classes.cargoBarge.capacityCrates;
            for (let i = 0; i < this.pendingCargo.length && cap > 0; ) {
              const o = this.pendingCargo[i];
              if (o.originWharfId === first.originWharfId && o.destWharfId === first.destWharfId && o.crates <= cap) {
                batch.push(o);
                cap -= o.crates;
                this.pendingCargo.splice(i, 1);
              } else {
                i += 1;
              }
            }
            if (batch.length > 0) {
              v.originWharfId = origin.id;
              v.destWharfId = dest.id;
              if (v.nodeId === origin.canalNode) {
                // Already docked at the exact wholesale origin wharf: load cleanly and sail to destination!
                this.loadStagedOrdersAtOrigin(v, origin.id, batch);
                v.cargoPhase = 'to-dest';
                v.targetWharfId = dest.id;
                v.route = originToDest;
                v.routeIndex = 0;
                v.edgeProgressM = 0;
                return true;
              }
              // Must sail empty to the declared wholesale origin wharf BEFORE loading!
              v.stagedOrders = batch;
              v.cargoPhase = 'to-origin';
              v.targetWharfId = origin.id;
              v.route = toOrigin;
              v.routeIndex = 0;
              v.edgeProgressM = 0;
              return true;
            }
          } else {
            this.totalBridgeReroutes += 1;
            return false;
          }
        }
      }

      // If empty away from home hub and no orders wait, return cleanly to home wholesale hub
      const home = this.net.wharfById.get(v.homeId);
      if (home && v.nodeId !== home.canalNode) {
        const route = this.net.findRoute(v.nodeId, home.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (!route || route.length === 0) return false;
        v.cargoPhase = 'returning';
        v.targetWharfId = home.id;
        v.route = route;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }
      return false;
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
      // Dispatch ONLY when a waste wharf actually has staged bins >= 1 (never haul phantom bins!)
      const readyWharves = wasteWharves.filter((w) => Math.floor(this.wharfWaste.get(w.id) ?? 0) >= 1);
      if (readyWharves.length === 0) {
        // Never park an empty waste barge at a small remote waste wharf holding its berth — return to Tronchetto hub!
        if (home && v.nodeId !== home.canalNode) {
          const backHome = this.net.findRoute(v.nodeId, home.canalNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM,
            preferWide: true,
            closedEdges: this.closedEdges,
          });
          if (backHome && backHome.length > 0) {
            v.targetWharfId = home.id;
            v.route = backHome;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            return true;
          }
        }
        return false;
      }
      const target = readyWharves.reduce(
        (best, w) => ((this.wharfWaste.get(w.id) ?? 0) > (this.wharfWaste.get(best.id) ?? 0) ? w : best),
        readyWharves[0],
      );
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
        closedEdges: this.closedEdges,
      });
      if (!route || route.length === 0) return false;
      v.route = route;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      return true;
    }

    return false;
  }

  private loadStagedOrdersAtOrigin(v: Vessel, originWharfId: string, orders: CargoOrder[]): void {
    const origin = this.net.wharfById.get(originWharfId);
    if (origin && v.nodeId === origin.canalNode) this.cargoLoadsAtOrigin += 1;
    else this.cargoLoadsAwayFromOrigin += 1;
    v.cargoManifest = orders;
    v.stagedOrders = [];
    v.cargoCrates = orders.reduce((s, o) => s + o.crates, 0);
    v.cargoCommodity = orders[0]?.commodity;
    this.cb.onCargoLoaded?.(v, originWharfId, orders);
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
    if (!needsSingleDirLock(de.edge)) return true;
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

  private starboardOf(de: DirectedEdge): number {
    return needsSingleDirLock(de.edge) ? 0 : Math.min(8.5, de.edge.width * 0.5 * CONFIG.marine.laneOffsetFraction);
  }

  /** Ensure sufficient bow-to-stern hull clearance before entering directed edge `de` at s = 0. */
  private isLaneEntryClear(v: Vessel, de: DirectedEdge): boolean {
    const specV = specFor(v.kind);
    const entryPose = this.net.sampleDirected(de, 0, this.starboardOf(de));
    for (const u of this.vessels) {
      if (u.id === v.id || u.state !== 'underway') continue;
      const specU = specFor(u.kind);
      if (u.routeIndex < u.route.length) {
        const uDe = u.route[u.routeIndex];
        if (uDe.edgeId === de.edgeId && uDe.reversed === de.reversed) {
          const minClear = (specV.lengthM + specU.lengthM) * 0.5 + 2.5;
          if (u.edgeProgressM < minClear) return false;
        }
      }
      if (hullsOverlap(entryPose.x, entryPose.y, entryPose.heading, specV.lengthM, specV.beamM, u.x, u.y, u.heading, specU.lengthM, specU.beamM, 0.4)) {
        return false;
      }
    }
    return true;
  }

  /** Atomically back a vessel (and any stopped same-lane followers, up to depth 6) astern by `backStep` m
   *  to break crossing locks without ever creating a hull overlap. */
  private tryBackAstern(v: Vessel, backStep: number, maxDepth = 6): boolean {
    if (v.routeIndex >= v.route.length) return false;
    const baseDe = v.route[v.routeIndex];
    // Collect the same-lane chain of vessels that need to back up together
    const chain: { vessel: Vessel; nextProg: number; x: number; y: number }[] = [];
    const chainIds = new Set<number>();
    let cur: Vessel | null = v;
    for (let depth = 0; depth < maxDepth && cur; depth += 1) {
      if (cur.edgeProgressM <= 0.15) return false;
      const curDe = cur.route[cur.routeIndex];
      const nextProg = Math.max(0, cur.edgeProgressM - backStep);
      const backPose = this.net.sampleDirected(curDe, nextProg, this.starboardOf(curDe));
      chain.push({ vessel: cur, nextProg, x: backPose.x, y: backPose.y });
      chainIds.add(cur.id);

      const specC = specFor(cur.kind);
      let nextBlocker: Vessel | null = null;
      for (const other of this.vessels) {
        if (chainIds.has(other.id) || other.state !== 'underway') continue;
        const so = specFor(other.kind);
        if (hullsOverlap(backPose.x, backPose.y, cur.heading, specC.lengthM, specC.beamM, other.x, other.y, other.heading, so.lengthM, so.beamM, 0.05)) {
          // Only chain through a follower on the exact same directed lane
          if (other.routeIndex < other.route.length) {
            const oDe = other.route[other.routeIndex];
            if (oDe.edgeId === baseDe.edgeId && oDe.reversed === baseDe.reversed && other.edgeProgressM < cur.edgeProgressM) {
              if (!nextBlocker || other.edgeProgressM > nextBlocker.edgeProgressM) {
                nextBlocker = other;
              }
              continue;
            }
          }
          // Blocked by a non-chain vessel on another edge/lane: abort cleanly
          return false;
        }
      }
      cur = nextBlocker;
    }
    if (cur !== null) return false; // Chain exceeded maxDepth

    // Final pairwise verification among moved chain members (guaranteed zero overlap!)
    for (let i = 0; i < chain.length; i += 1) {
      const a = chain[i];
      const sa = specFor(a.vessel.kind);
      for (let j = i + 1; j < chain.length; j += 1) {
        const b = chain[j];
        const sb = specFor(b.vessel.kind);
        if (hullsOverlap(a.x, a.y, a.vessel.heading, sa.lengthM, sa.beamM, b.x, b.y, b.vessel.heading, sb.lengthM, sb.beamM, 0.08)) {
          return false;
        }
      }
    }

    // Commit atomic chain-astern step
    for (const item of chain) {
      item.vessel.edgeProgressM = item.nextProg;
      item.vessel.x = item.x;
      item.vessel.y = item.y;
    }
    return true;
  }

  /** Check whether placing `v` at `(nx, ny, nHeading)` requires yielding to another underway craft.
   *  Never freezes a vessel whose motion increases separation (clearing a crossing) or vessels
   *  passing port-to-port in opposite starboard lanes of the same wide two-way canal. */
  private findYieldBlocker(v: Vessel, nx: number, ny: number, nHeading: number): number {
    const specV = specFor(v.kind);
    const fx = Math.cos(nHeading);
    const fy = Math.sin(nHeading);
    const vDe = v.routeIndex < v.route.length ? v.route[v.routeIndex] : null;
    for (const u of this.vessels) {
      if (u.id === v.id || u.state !== 'underway') continue;
      const specU = specFor(u.kind);
      // Always prevent literal physical hull overlap (margin = 0.05) even on tight hairpin bends
      if (hullsOverlap(nx, ny, nHeading, specV.lengthM, specV.beamM, u.x, u.y, u.heading, specU.lengthM, specU.beamM, 0.05)) {
        return u.id;
      }
      // Two vessels on the same directed lane are controlled by longitudinal headway spacing (never lookout-yield to a boat behind us!)
      const uDe = u.routeIndex < u.route.length ? u.route[u.routeIndex] : null;
      if (vDe && uDe && vDe.edgeId === uDe.edgeId && vDe.reversed === uDe.reversed && u.edgeProgressM <= v.edgeProgressM) {
        continue;
      }
      // Two vessels passing port-to-port on opposite lanes of the same wide canal do NOT yield to each other
      if (vDe && uDe && vDe.edgeId === uDe.edgeId && vDe.reversed !== uDe.reversed && !needsSingleDirLock(vDe.edge)) {
        continue;
      }
      // For wider lookout margin (0.8 m per side = 1.6 m gap), ONLY yield if converging AND u lies ahead of v's bow!
      const curD2 = (u.x - v.x) * (u.x - v.x) + (u.y - v.y) * (u.y - v.y);
      const nextD2 = (u.x - nx) * (u.x - nx) + (u.y - ny) * (u.y - ny);
      if (nextD2 >= curD2) continue;
      const ahead = (u.x - v.x) * fx + (u.y - v.y) * fy;
      if (ahead <= 0) continue;
      const standOn = hasRightOfWay(v, u) || u.yieldingTo === v.id;
      if (standOn) continue;
      if (hullsOverlap(nx, ny, nHeading, specV.lengthM, specV.beamM, u.x, u.y, u.heading, specU.lengthM, specU.beamM, 0.8)) {
        return u.id;
      }
    }
    return -1;
  }

  step(timeS: number, secondsOfDay: number, dt: number, tide: TideSim): void {
    const hour = secondsOfDay / 3600;
    const currentVec = tide.currentVector();

    // Periodic ambient visual water-taxi cruising (keep at least 4 taxis free for tracked passenger hails!)
    this.taxiSpawnTimer += dt;
    if (this.taxiSpawnTimer >= 35) {
      this.taxiSpawnTimer = 0;
      const idleTaxis = this.vessels.filter((v) => v.kind === 'waterTaxi' && v.state === 'idle' && v.bookedPersonId === null).length;
      const demand = hour >= 7 && hour <= 22 ? 0.4 * tide.weather.outdoorAppeal : 0.1;
      if (idleTaxis > 4 && this.rng.chance(demand)) {
        const piers = this.net.canals.piers;
        const a = this.rng.pick(piers);
        const b = this.rng.pick(piers);
        if (a.id !== b.id) this.dispatchAmbientWaterTaxi(a.canalNode, b.canalNode, tide.lagoonLevelM);
      }
    }

    for (const v of this.vessels) {
      const spec = specFor(v.kind);

      // ---- Idle / Docked craft ------------------------------------------------------------
      if (v.state === 'idle' || v.state === 'docked') {
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = Math.max(0, v.wakeIntensity - dt * 0.4);
        const phase = timeS * 1.6 + v.id * 1.9;
        v.heaveM = Math.sin(phase) * tide.waveHeightM * 0.25;
        v.rollRad = Math.cos(phase * 0.9) * tide.waveHeightM * 0.08;
        v.pitchRad = 0;

        if (v.state === 'idle') continue;

        v.dwellRemainingS -= dt;
        if (v.dwellRemainingS > 0) continue;

        // Gondolas rest late at night (23:30–08:30) or in heavy storms; keep 1 gondola docked per stazio for real visitor hails
        if (v.kind === 'gondola' && v.bookedPersonId === null) {
          if (hour < 8.5 || hour > 23.5 || tide.weather.rain > 0.75) {
            v.dwellRemainingS = 60;
            continue;
          }
          const dockedAtSameStazio = this.vessels.filter(
            (g) => g.kind === 'gondola' && g.homeId === v.homeId && g.state === 'docked',
          ).length;
          if (dockedAtSameStazio <= 1) {
            v.dwellRemainingS = 35;
            continue;
          }
        }
        // Veritas waste barges rest overnight (21:00–05:30) ONLY once back at their Tronchetto home hub (never blocking remote wharves!)
        if (v.kind === 'wasteBarge' && (hour < 5.5 || hour > 21.0) && v.wasteBins === 0) {
          const home = this.net.wharfById.get(v.homeId);
          if (!home || v.nodeId === home.canalNode) {
            v.dwellRemainingS = 120;
            continue;
          }
        }

        const prevCursor = v.stopCursor;
        const prevDir = v.direction;
        if (this.planNextStop(v, tide.lagoonLevelM)) {
          // Verify lane entry clearance AND single-direction lock before casting off onto edge 0
          const canLaunch =
            v.route.length === 0 ||
            (this.isLaneEntryClear(v, v.route[0]) && (!needsSingleDirLock(v.route[0].edge) || this.acquireRioLock(v, v.route[0])));
          if (!canLaunch) {
            v.dwellRemainingS = 3;
            v.route = [];
            if (v.kind === 'vaporetto') {
              const lineKey = v.line ?? '1';
              this.totalActvScheduledCalls = Math.max(0, this.totalActvScheduledCalls - 1);
              this.actvScheduledByLine.set(lineKey, Math.max(0, (this.actvScheduledByLine.get(lineKey) ?? 1) - 1));
              v.stopCursor = prevCursor;
              v.direction = prevDir;
            }
            if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0) {
              this.pendingCargo.unshift(...v.stagedOrders);
              v.stagedOrders = [];
              v.cargoPhase = 'idle';
            }
            continue;
          }
          if (v.route.length === 0) {
            // Origin === destination (e.g. Rialto Mercato wharf delivering to Rialto Mercato): arrive cleanly without sailing!
            this.completeArrival(v, hour, tide.lagoonLevelM);
            continue;
          }
          this.releaseBerth(v);
          this.auditEdgeEntry(v, v.route[0], tide);
          const firstPose = this.net.sampleDirected(v.route[0], 0, this.starboardOf(v.route[0]));
          v.x = firstPose.x;
          v.y = firstPose.y;
          v.heading = firstPose.heading;
          v.yieldingTo = -1;
          v.state = 'underway';
          v.waitSeconds = 0;
        } else {
          v.dwellRemainingS = 18;
        }
        continue;
      }

      // ---- Waiting for a narrow rio token -------------------------------------------------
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
        if (
          this.net.canPass(de.edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges) &&
          this.isLaneEntryClear(v, de) &&
          this.acquireRioLock(v, de)
        ) {
          const pose = this.net.sampleDirected(de, v.edgeProgressM, this.starboardOf(de));
          v.x = pose.x;
          v.y = pose.y;
          v.heading = pose.heading;
          v.state = 'underway';
          v.waitSeconds = 0;
        } else if (v.waitSeconds > 70) {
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
          if (
            reroute &&
            reroute.length > 0 &&
            this.isLaneEntryClear(v, reroute[0]) &&
            (!needsSingleDirLock(reroute[0].edge) || this.acquireRioLock(v, reroute[0]))
          ) {
            this.auditEdgeEntry(v, reroute[0], tide);
            const pose = this.net.sampleDirected(reroute[0], 0, this.starboardOf(reroute[0]));
            v.route = reroute;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            v.x = pose.x;
            v.y = pose.y;
            v.heading = pose.heading;
            v.state = 'underway';
            v.waitSeconds = 0;
          } else if (v.waitSeconds > 90) {
            // Release any trapped passenger/order cleanly rather than deadlocking a narrow rio indefinitely
            if (v.kind === 'gondola' && v.bookedPersonId !== null) {
              const pid = v.bookedPersonId;
              const fare = v.activeFareEur;
              this.alightTrackedPassenger(v, pid);
              v.bookedPersonId = null;
              v.activeFareEur = 0;
              this.cb.onGondolaDropoff?.(v, pid, v.nodeId, fare);
            } else if (v.kind === 'waterTaxi' && v.bookedPersonId !== null) {
              const pid = v.bookedPersonId;
              this.alightTrackedPassenger(v, pid);
              v.bookedPersonId = null;
              v.taxiPhase = 'idle';
              v.activeFareEur = 0;
              this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0);
            }
            if (v.cargoCrates === 0 && v.stagedOrders.length === 0) {
              v.route = [];
              v.state = v.kind === 'waterTaxi' ? 'idle' : 'docked';
              v.dwellRemainingS = 15;
              v.waitSeconds = 0;
            }
          }
        }
        continue;
      }

      // ---- Waiting for a pier/wharf berth slot (strictly requires real berth token!) ------
      if (v.state === 'waiting-berth') {
        v.waitSeconds += dt;
        if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        const berthInfo = this.berthForVessel(v);
        if (!berthInfo || this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
          this.completeArrival(v, hour, tide.lagoonLevelM);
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
          this.completeArrival(v, hour, tide.lagoonLevelM);
        }
        continue;
      }

      const de = v.route[v.routeIndex];
      const edge = de.edge;

      // Dynamic bridge clearance + Regatta closure check before consuming ANY distance on edge
      if (v.edgeProgressM === 0) {
        if (!this.net.canPass(edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges)) {
          this.handleBlockedEdge(v, tide.lagoonLevelM);
          continue;
        }
        if (needsSingleDirLock(edge) && v.heldRioEdge !== de.edgeId) {
          if (!this.acquireRioLock(v, de)) {
            v.state = 'waiting-rio';
            v.waitSeconds = 0;
            continue;
          }
        }
      }

      // Target cruising speed
      let targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit);
      if (v.kind === 'emergency') {
        targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit * 1.55);
      } else if (v.kind === 'waterTaxi' && this.speedEnforcement === 'standard' && edge.kind !== 'rio') {
        targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit * (v.id % 3 === 0 ? 1.38 : 1.05));
      } else if (this.speedEnforcement === 'strict') {
        targetSpeed = Math.min(targetSpeed, edge.speedLimit * 0.92);
      }

      // Smooth approach braking toward destination
      const distLeftEdge = edge.length - v.edgeProgressM;
      if (v.routeIndex === v.route.length - 1 && distLeftEdge < 28) {
        targetSpeed = Math.min(targetSpeed, Math.max(0.75, (distLeftEdge / 28) * targetSpeed));
      }

      // Same-lane bow-to-stern spacing (handles ANY overlap including gap <= 0 with deterministic tie-break!)
      let maxAllowedProgress = Infinity;
      let minGap = Infinity;
      let leaderSpeed = targetSpeed;
      for (const other of this.vessels) {
        if (other.id === v.id || other.state !== 'underway' || other.routeIndex >= other.route.length) continue;
        const oDe = other.route[other.routeIndex];
        if (oDe.edgeId !== de.edgeId || oDe.reversed !== de.reversed) continue;
        const ahead =
          other.edgeProgressM > v.edgeProgressM ||
          (other.edgeProgressM === v.edgeProgressM && other.id < v.id);
        if (!ahead) continue;
        const minHullCenterDist = (specFor(other.kind).lengthM + spec.lengthM) * 0.5;
        const gap = other.edgeProgressM - v.edgeProgressM - minHullCenterDist;
        if (gap < minGap) {
          minGap = gap;
          leaderSpeed = other.groundSpeedMs;
          maxAllowedProgress = Math.max(v.edgeProgressM, other.edgeProgressM - minHullCenterDist - 2.5);
        }
      }
      if (minGap < CONFIG.marine.safeSpacingM * 2) {
        const factor = clamp((minGap - 5) / (CONFIG.marine.safeSpacingM * 1.8), 0, 1);
        targetSpeed = Math.min(targetSpeed, leaderSpeed * 0.9 + factor * targetSpeed * 0.25);
        if (minGap < 5.5) targetSpeed = 0;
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

      // Compute candidate advance along edge (clamped behind same-lane leader)
      const prevRouteIdx = v.routeIndex;
      const prevProgress = v.edgeProgressM;
      const prevNode = v.nodeId;
      const prevHeldRio = v.heldRioEdge;
      let nextProgress = Math.min(maxAllowedProgress, v.edgeProgressM + v.groundSpeedMs * dt);

      // Edge transition loop: EVERY transition verifies canPass, rio lock & lane entry BEFORE consuming distance!
      let blockedTransition = false;
      while (v.routeIndex < v.route.length && nextProgress >= v.route[v.routeIndex].edge.length) {
        const finished = v.route[v.routeIndex];
        const rem = nextProgress - finished.edge.length;
        v.nodeId = finished.to;
        if (needsSingleDirLock(finished.edge)) this.releaseRioLock(v);
        v.routeIndex += 1;

        if (v.routeIndex >= v.route.length) {
          nextProgress = 0;
          break;
        }

        const nextDe = v.route[v.routeIndex];
        // F2 fix: ALWAYS check live bridge clearance & Regatta closure BEFORE entering nextDe!
        if (!this.net.canPass(nextDe.edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges)) {
          v.edgeProgressM = 0;
          this.handleBlockedEdge(v, tide.lagoonLevelM);
          blockedTransition = true;
          break;
        }
        // F1 fix: verify lane-entry clearance on nextDe before entering!
        if (!this.isLaneEntryClear(v, nextDe)) {
          v.edgeProgressM = 0;
          nextProgress = 0;
          v.waterSpeedMs = 0;
          v.groundSpeedMs = 0;
          v.state = 'waiting-rio';
          v.waitSeconds = 0;
          blockedTransition = true;
          break;
        }
        if (needsSingleDirLock(nextDe.edge) && !this.acquireRioLock(v, nextDe)) {
          v.edgeProgressM = 0;
          nextProgress = 0;
          v.state = 'waiting-rio';
          v.waitSeconds = 0;
          blockedTransition = true;
          break;
        }
        nextProgress = rem;
      }

      if (blockedTransition) continue;

      // Compute candidate world pose and yield cleanly to stand-on vessels at crossings
      if (v.routeIndex < v.route.length) {
        const curDe = v.route[v.routeIndex];
        const pose = this.net.sampleDirected(curDe, nextProgress, this.starboardOf(curDe));
        const dh = angleDiff(pose.heading, v.heading);
        const candHeading = v.heading + dh * Math.min(1, dt * 8.0);
        const blockerId = this.findYieldBlocker(v, pose.x, pose.y, candHeading);
        if (blockerId !== -1) {
          v.yieldingTo = blockerId;
          v.yieldSeconds += dt;
          if (v.yieldSeconds > this.maxYieldSeconds) this.maxYieldSeconds = v.yieldSeconds;
          if (v.yieldSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.yieldSeconds;
          // Roll back edge transition AND rio lock atomically if transition was rejected by yield check
          if (v.heldRioEdge !== prevHeldRio) {
            this.releaseRioLock(v);
            if (prevHeldRio !== -1 && prevRouteIdx < v.route.length) {
              this.acquireRioLock(v, v.route[prevRouteIdx]);
            }
          }
          v.routeIndex = prevRouteIdx;
          v.edgeProgressM = prevProgress;
          v.nodeId = prevNode;
          v.waterSpeedMs = 0;
          v.groundSpeedMs = 0;

          // Real maritime "macchine indietro" (atomic chain-astern) if mutually locked at a crossing!
          const blocker = this.vesselById.get(blockerId);
          const mutualLock = blocker && (blocker.yieldingTo === v.id || blocker.yieldSeconds >= 3 || v.yieldSeconds >= 4);
          const shouldBack =
            blocker &&
            mutualLock &&
            (!hasRightOfWay(v, blocker) || v.yieldSeconds >= 6) &&
            prevProgress > 0.25;
          if (shouldBack) {
            this.tryBackAstern(v, 2.8 * dt, 6);
          }
        } else {
          if (v.routeIndex > prevRouteIdx) {
            for (let ri = prevRouteIdx + 1; ri <= v.routeIndex; ri += 1) {
              this.auditEdgeEntry(v, v.route[ri], tide);
            }
          }
          v.yieldingTo = -1;
          v.yieldSeconds = 0;
          v.edgeProgressM = nextProgress;
          v.x = pose.x;
          v.y = pose.y;
          v.heading = candHeading;
          v.rollRad += clamp(dh * 0.18, -0.08, 0.08);
        }
      } else {
        // Reached destination immediately: release locks & complete arrival (or enter waiting-berth) on this tick!
        const endPose = this.net.sampleDirected(de, de.edge.length, this.starboardOf(de));
        v.edgeProgressM = 0;
        v.x = endPose.x;
        v.y = endPose.y;
        this.releaseRioLock(v);
        const berthInfo = this.berthForVessel(v);
        if (berthInfo && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
          v.state = 'waiting-berth';
          v.waitSeconds = 0;
        } else {
          this.completeArrival(v, hour, tide.lagoonLevelM);
        }
      }
    }

    // Independent per-tick physical hull collision, berth capacity & edge legality audit
    this.auditInvariants(tide);
  }

  private handleBlockedEdge(v: Vessel, lagoonLevelM: number): void {
    const spec = specFor(v.kind);
    this.releaseRioLock(v);
    const endNode = v.route[v.route.length - 1]?.to ?? v.nodeId;
    const alt = this.net.findRoute(v.nodeId, endNode, {
      airDraftM: spec.airDraftM,
      beamM: spec.beamM,
      lagoonLevelM,
      preferWide: true,
      closedEdges: this.closedEdges,
    });
    this.totalBridgeReroutes += 1;
    if (alt && alt.length > 0 && this.net.canPass(alt[0].edge, spec.airDraftM, spec.beamM, lagoonLevelM, this.closedEdges)) {
      v.route = alt;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      return;
    }
    // No navigable path around extreme tide or Regatta closure: stop safely without entering blocked edge
    v.route = [];
    v.routeIndex = 0;
    v.edgeProgressM = 0;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    if (v.kind === 'vaporetto') {
      v.direction = v.direction === 1 ? -1 : 1;
    }
    if (v.kind === 'waterTaxi' && v.bookedPersonId !== null) {
      // Drop off / release stranded passenger cleanly if canal is completely cut off
      const pid = v.bookedPersonId;
      this.alightTrackedPassenger(v, pid);
      v.bookedPersonId = null;
      v.taxiPhase = 'idle';
      v.activeFareEur = 0;
      this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0);
    }
    v.state = v.kind === 'waterTaxi' ? 'idle' : 'docked';
    v.dwellRemainingS = 30;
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

  private completeArrival(v: Vessel, _hour: number, lagoonLevelM: number): void {
    v.stopsCompleted += 1;
    this.totalStopsCompleted += 1;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    v.yieldingTo = -1;
    v.yieldSeconds = 0;
    v.route = [];
    v.routeIndex = 0;
    v.edgeProgressM = 0;

    if (v.kind === 'vaporetto') {
      const pierId = v.stopIds[v.stopCursor];
      const lineKey = v.line ?? '1';
      this.totalActvCompletedCalls += 1;
      this.actvCompletedByLine.set(lineKey, (this.actvCompletedByLine.get(lineKey) ?? 0) + 1);
      v.state = 'docked';
      // Reduced headway adds longer layovers at multi-berth termini without congesting single-pontoon mid-canal stops
      const baseDwell = CONFIG.marine.classes.vaporetto.dwellSeconds;
      const dwell =
        this.headwayMode === 'peak'
          ? baseDwell * 0.72
          : this.headwayMode === 'reduced'
            ? TERMINAL_PIERS.has(pierId)
              ? baseDwell * 2.6
              : baseDwell * 1.1
            : baseDwell;
      v.dwellRemainingS = dwell;
      this.cb.onVaporettoDock?.(v, pierId);
      // Adjust ONLY ambient commuters, strictly preserving trackedPassengerIds manifest!
      const maxAmbient = Math.max(0, v.maxPassengers - v.trackedPassengerIds.size);
      const delta = this.rng.int(-14, 16);
      v.ambientPassengers = clamp(v.ambientPassengers + delta, Math.min(8, maxAmbient), maxAmbient);
      v.passengers = v.trackedPassengerIds.size + v.ambientPassengers;
      return;
    }

    if (v.kind === 'gondola') {
      if (v.bookedPersonId !== null) {
        const pid = v.bookedPersonId;
        const fare = v.activeFareEur;
        this.alightTrackedPassenger(v, pid);
        v.bookedPersonId = null;
        v.activeFareEur = 0;
        this.cb.onGondolaDropoff?.(v, pid, v.nodeId, fare);
      }
      v.state = 'docked';
      v.dwellRemainingS = CONFIG.marine.classes.gondola.dwellSeconds + this.rng.range(10, 40);
      return;
    }

    if (v.kind === 'traghetto') {
      v.state = 'docked';
      v.dwellRemainingS = CONFIG.marine.classes.traghetto.dwellSeconds;
      return;
    }

    if (v.kind === 'waterTaxi') {
      if (v.taxiPhase === 'to-pickup' && v.bookedPersonId !== null) {
        // Arrived at passenger pickup pier: board real passenger and launch leg 2 to dropoff!
        const spec = specFor('waterTaxi');
        const trip = this.net.findRoute(v.nodeId, v.bookedDropoffNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferWide: true,
          closedEdges: this.closedEdges,
        });
        if (trip && trip.length > 0) {
          this.boardTrackedPassenger(v, v.bookedPersonId);
          v.taxiPhase = 'to-dropoff';
          v.route = trip;
          v.routeIndex = 0;
          v.edgeProgressM = 0;
          this.cb.onTaxiPickup?.(v, v.bookedPersonId);
          if (this.isLaneEntryClear(v, trip[0]) && (!needsSingleDirLock(trip[0].edge) || this.acquireRioLock(v, trip[0]))) {
            const pose = this.net.sampleDirected(trip[0], 0, this.starboardOf(trip[0]));
            v.x = pose.x;
            v.y = pose.y;
            v.heading = pose.heading;
            v.state = 'underway';
          } else {
            v.state = 'waiting-rio';
            v.waitSeconds = 0;
          }
          return;
        }
        // Unable to route leg 2: release cleanly with 0 fare
        const pid = v.bookedPersonId;
        v.bookedPersonId = null;
        v.taxiPhase = 'idle';
        v.activeFareEur = 0;
        this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0);
        v.state = 'idle';
        return;
      }
      if (v.bookedPersonId !== null) {
        const pid = v.bookedPersonId;
        const fare = v.activeFareEur;
        this.alightTrackedPassenger(v, pid);
        v.bookedPersonId = null;
        v.activeFareEur = 0;
        this.cb.onTaxiDropoff?.(v, pid, v.nodeId, fare);
      }
      v.taxiPhase = 'idle';
      v.ambientPassengers = 0;
      v.passengers = v.trackedPassengerIds.size;
      v.state = 'idle';
      v.dwellRemainingS = CONFIG.marine.classes.waterTaxi.dwellSeconds;
      return;
    }

    if (v.kind === 'cargoBarge') {
      if (v.cargoPhase === 'to-origin' && v.originWharfId && v.stagedOrders.length > 0) {
        // Arrived at wholesale origin wharf: verify exact origin node, load crates, then dock briefly before sailing to dest!
        this.loadStagedOrdersAtOrigin(v, v.originWharfId, v.stagedOrders);
        v.cargoPhase = 'to-dest';
        v.state = 'docked';
        v.dwellRemainingS = Math.min(60, v.cargoCrates * 4);
        return;
      }
      if (v.cargoPhase === 'to-dest' && v.cargoCrates > 0 && v.destWharfId) {
        const dest = this.net.wharfById.get(v.destWharfId);
        if (dest && v.nodeId === dest.canalNode) this.cargoUnloadsAtDest += 1;
        else this.cargoUnloadsAwayFromDest += 1;
        const crates = v.cargoCrates;
        const manifest = v.cargoManifest;
        const destId = v.destWharfId;
        this.totalCargoCratesDelivered += crates;
        v.cargoCrates = 0;
        v.cargoManifest = [];
        v.cargoPhase = 'idle';
        v.originWharfId = null;
        v.destWharfId = null;
        if (manifest.length > 0) this.cb.onCargoDelivered?.(v, destId, manifest);
        v.state = 'docked';
        v.dwellRemainingS = Math.min(120, crates * CONFIG.marine.classes.cargoBarge.unloadSecondsPerCrate);
        return;
      }
      v.cargoPhase = 'idle';
      v.state = 'docked';
      v.dwellRemainingS = 25;
      return;
    }

    if (v.kind === 'wasteBarge') {
      if (v.wasteBins === 0 && v.targetWharfId) {
        // Strictly cap pickup at actual staged wharf bins (never fabricate bins!)
        const avail = Math.floor(this.wharfWaste.get(v.targetWharfId) ?? 0);
        const take = Math.min(CONFIG.marine.classes.wasteBarge.capacityBins, avail);
        this.wharfWaste.set(v.targetWharfId, avail - take);
        v.wasteBins = take;
        v.state = 'docked';
        v.dwellRemainingS = take > 0 ? Math.min(120, take * CONFIG.marine.classes.wasteBarge.loadSecondsPerBin) : 20;
      } else {
        const hauled = v.wasteBins;
        this.totalWasteBinsHauled += hauled;
        if (hauled > 0 && v.targetWharfId) this.cb.onWasteCollected?.(v, v.targetWharfId, hauled);
        v.wasteBins = 0;
        v.state = 'docked';
        v.dwellRemainingS = 40;
      }
      return;
    }

    v.state = 'docked';
    v.dwellRemainingS = 25;
  }

  /** Exact edge-entry legality audit (Regatta closures + live bridge air-draft clearance). */
  private auditEdgeEntry(v: Vessel, de: DirectedEdge, tide: TideSim): void {
    const edge = de.edge;
    if (this.closedEdges.has(edge.id)) this.closedEdgeViolations += 1;
    const spec = specFor(v.kind);
    if (edge.clearance < 50 && edge.clearance - tide.lagoonLevelM < spec.airDraftM + CONFIG.marine.bridgeSafetyMarginM - 1e-6) {
      this.clearanceViolations += 1;
    }
  }

  private auditInvariants(_tide: TideSim): void {
    // 1. Narrow-rio single-direction lock integrity
    for (const lock of this.rioLocks.values()) {
      if (lock.holders.size <= 1) continue;
      let expectedDir: number | null = null;
      for (const vid of lock.holders) {
        const v = this.vesselById.get(vid);
        if (!v || v.routeIndex >= v.route.length) continue;
        const dir = v.route[v.routeIndex].reversed ? -1 : 1;
        if (expectedDir === null) expectedDir = dir;
        else if (expectedDir !== dir) this.totalCollisions += 1;
      }
    }

    // 2. Berth capacity strictly respected (occupants <= capacity everywhere)
    for (const [key, set] of this.berthLocks.entries()) {
      const cap = key.startsWith('pier:')
        ? (this.net.pierById.get(key.slice(5))?.berths ?? 99)
        : key.startsWith('wharf:')
          ? (this.net.wharfById.get(key.slice(6))?.berths ?? 99)
          : 99;
      if (set.size > cap) this.berthCapacityViolations += 1;
    }

    // 3. Independent O(N^2) physical 2D OBB hull overlap & active closed-edge audit across ALL underway craft
    const underway: Vessel[] = [];
    for (const v of this.vessels) {
      if (v.state === 'underway') {
        underway.push(v);
        if (v.routeIndex < v.route.length && v.edgeProgressM > 0.01 && this.closedEdges.has(v.route[v.routeIndex].edge.id)) {
          this.closedEdgeViolations += 1;
        }
      }
    }
    for (let i = 0; i < underway.length; i += 1) {
      const a = underway[i];
      const sa = specFor(a.kind);
      for (let j = i + 1; j < underway.length; j += 1) {
        const b = underway[j];
        const sb = specFor(b.kind);
        if (hullsOverlap(a.x, a.y, a.heading, sa.lengthM, sa.beamM, b.x, b.y, b.heading, sb.lengthM, sb.beamM, 0)) {
          this.totalCollisions += 1;
        }
      }
    }
  }

  checksum(): number {
    let h = (
      Math.imul(this.totalStopsCompleted, 2654435761) ^
      Math.imul(this.totalCargoCratesDelivered, 1597334677) ^
      Math.imul(this.totalWasteBinsHauled, 2246822519) ^
      Math.imul(this.closedEdges.size, 3266489917) ^
      Math.imul(this.pendingCargo.length, 668265263) ^
      this.rng.checksum()
    ) >>> 0;
    for (const edgeId of this.closedEdges) h = (Math.imul(h ^ edgeId, 2654435761)) >>> 0;
    for (const [wid, bins] of this.wharfWaste) {
      h = (Math.imul(h ^ (bins * 31 + wid.length), 1597334677)) >>> 0;
    }
    const modeBits =
      (this.headwayMode === 'peak' ? 1 : this.headwayMode === 'reduced' ? 2 : 0) +
      (this.speedEnforcement === 'strict' ? 4 : 0) +
      (this.regattaClosure ? 8 : 0);
    h = (Math.imul(h ^ modeBits, 83492791)) >>> 0;
    for (const v of this.vessels) {
      h = (
        h ^
        Math.imul(Math.round(v.x * 10), 73856093) ^
        Math.imul(Math.round(v.y * 10), 19349663) ^
        Math.imul(v.id + v.passengers * 17 + v.cargoCrates * 53 + v.wasteBins * 97 + v.routeIndex * 131 + v.stopCursor * 199, 83492791)
      ) >>> 0;
    }
    return h >>> 0;
  }
}
