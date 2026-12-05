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
import { bridgeArchOffset, pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData, CanalEdge, Canals, Land, Streets } from '../../shared/layout.ts';
import { elevationAt, railElevationAt, subdividePolyline } from '../../shared/sestieri.ts';
import { CONFIG } from '../config.ts';
import type { Rng } from '../rng.ts';
import type { TideSim } from '../water/tide.ts';
import { CanalNet, type DirectedEdge } from './net.ts';
import { specFor, stepHydrodynamics, type VesselClass } from './physics.ts';

const HASH_F64 = new Float64Array(1);
const HASH_U32 = new Uint32Array(HASH_F64.buffer);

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
  /** Whether currently holding a multi-way junction interlocking zone ID (-1 if none, F31). */
  heldJunctionZone: number;
  /** Vessel ID this craft is currently yielding to at a crossing (-1 if none). */
  yieldingTo: number;
  /** Consecutive seconds spent yielding in place. */
  yieldSeconds: number;
  /** Cooldown (s) holding astern after backing clear for a crossing vessel so pinwheels never oscillate (F31). */
  yieldHoldS: number;
  /** Remaining astern distance (m) to pull back cleanly from a junction before holding clear (F31). */
  backRemainingM: number;
  /** Distance (m) actually achieved during the current astern pull-back (only hold if >= 4 m, F31). */
  backedThisCycle: number;
  /** Consecutive seconds spent stalled (<0.05 m/s) while underway (F31). */
  stallSeconds: number;
  /** True when a vaporetto has already logged its next scheduled stop and is waiting to launch (F4). */
  scheduledLegPending: boolean;
  /** Elapsed seconds since this ACTV vaporetto last completed a scheduled pier call (uncheatable by micro-moves, F4). */
  sinceLastCallS: number;
  /** Generous transit + dwell budget (s) for the current ACTV leg before overdue scheduled calls accrue (F4). */
  expectedLegBudgetS: number;
  /** Optional smooth off-fairway mooring glide target when a water taxi settles into idle (<= maxSpeedMs, F34). */
  idleGlideTarget: { x: number; y: number; heading: number } | null;
  /** True while smoothly merging from a moored berth, eviction start or waiting pocket onto the starboard lane (F34/F37). */
  mergingOntoLane: boolean;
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
  onTaxiDropoff?: (vessel: Vessel, personId: number, nodeId: number, fareEur: number, completed: boolean) => void;
  onGondolaDropoff?: (vessel: Vessel, personId: number, nodeId: number, fareEur: number, completed: boolean) => void;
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
  /** FIFO waiting queues per berth key so waiting vessels never starve (F31). */
  private readonly berthWaiters = new Map<string, number[]>();
  /** Edge IDs requiring single-direction token locks (narrow rii + dead-end quay spurs, F31). */
  private readonly singleDirEdges = new Set<number>();
  /** Union-Find multi-way junction zone per canal node (-1 for degree < 3; edges < 44 m merged so hold-and-wait is impossible, F31). */
  private nodeZone: Int32Array = new Int32Array(0);
  /** Active junction interlocking holders: zoneId -> Set<vesselId> (non-conflicting movements pass in parallel, F31). */
  private readonly junctionLocks = new Map<number, Set<number>>();
  /** FIFO waiting queues per junction zone so no arm starves. */
  private readonly junctionWaiters = new Map<number, number[]>();
  /** Exact geometric stop distance `s` before a junction node (disjoint from all other arms, F31). */
  private readonly edgeSafeStopS = new Map<number, number>();
  /** Exact geometric exit distance `s` past a junction node (disjoint from all other arms, F31). */
  private readonly edgeSafeExitS = new Map<number, number>();
  /** Vessels already mid-edge when a Regatta closure dropped, permitted to exit that single edge (F33). */
  private readonly grandfatheredClosedEdge = new Map<number, number>();
  /** Precomputed passing-lane hull clearance samples near each canal node so berths NEVER block fairways (F1). */
  private readonly nearbyLaneSamples = new Map<number, { x: number; y: number; h: number; len: number; beam: number }[]>();
  /** Exact land islands, canal cutouts and building spatial hash so berth/waiting pockets NEVER touch land or buildings (F0). */
  private readonly landIslands: {
    outer: { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number; slabs: Float64Array[] };
    holes: { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number; slabs: Float64Array[] }[];
  }[] = [];
  private readonly landCutouts: {
    outer: { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number; slabs: Float64Array[] };
    holes: { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number; slabs: Float64Array[] }[];
  }[] = [];
  private readonly buildingGrid = new Map<string, { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number }[]>();
  private readonly hasTerrainIndex: boolean;
  /** Precomputed rendered bridge deck geometry matching src/render/static/bridges.ts so moored/waiting hulls never clip decks (F2). */
  private readonly bridgeDecks: {
    x0: number;
    y0: number;
    dx: number;
    dy: number;
    len2: number;
    halfW: number;
    baseZ: number;
    arch: number;
    deckThick: number;
    segs: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }[] = [];
  private readonly railSpans: {
    ax: number;
    ay: number;
    dx: number;
    dy: number;
    len2: number;
    za: number;
    zb: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }[] = [];
  /** Minimum distance (m) from each canal node to the nearest solid street node so occupied craft never disembark mid-lagoon (F13). */
  private readonly canalNodeShoreDist: Float32Array;
  private lastLagoonLevelM: number;

  // Telemetry & audit metrics
  totalStopsCompleted = 0;
  totalActvScheduledCalls = 0;
  totalActvCompletedCalls = 0;
  readonly actvScheduledByLine = new Map<string, number>();
  readonly actvCompletedByLine = new Map<string, number>();
  readonly lastActvCallSecByLine = new Map<string, number>();
  totalCargoCratesDelivered = 0;
  cargoLoadsAtOrigin = 0;
  cargoLoadsAwayFromOrigin = 0;
  unberthedCargoLoads = 0;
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
  maxStallSeconds = 0;

  private nextOrderId = 1;
  private fineCooldown = new Map<number, number>();
  private taxiSpawnTimer = 0;

  constructor(
    canals: Canals,
    rng: Rng,
    startLagoonLevelM: number,
    callbacks: MarineCallbacks = {},
    land?: Land,
    buildings?: readonly BuildingData[],
    streets?: Streets,
  ) {
    this.net = new CanalNet(canals);
    this.rng = rng;
    this.cb = callbacks;
    this.hasTerrainIndex = Boolean(land);
    this.lastLagoonLevelM = startLagoonLevelM;
    this.canalNodeShoreDist = new Float32Array(canals.nodes.length);
    if (streets) {
      for (const br of streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len2 = dx * dx + dy * dy;
        if (len2 < 1) continue;
        const halfW = br.width * 0.5;
        const bmx = (br.x0 + br.x1) * 0.5;
        const bmy = (br.y0 + br.y1) * 0.5;
        const isMajor =
          br.style === 'rialto' || br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione';
        this.bridgeDecks.push({
          x0: br.x0,
          y0: br.y0,
          dx,
          dy,
          len2,
          halfW,
          baseZ: elevationAt(bmx, bmy),
          arch: br.arch,
          deckThick: br.style === 'rialto' ? 1.0 : 0.42,
          segs: isMajor ? 10 : 6,
          minX: Math.min(br.x0, br.x1) - halfW - 1,
          maxX: Math.max(br.x0, br.x1) + halfW + 1,
          minY: Math.min(br.y0, br.y1) - halfW - 1,
          maxY: Math.max(br.y0, br.y1) + halfW + 1,
        });
      }
      for (const rawRail of streets.rails) {
        const rail = subdividePolyline(rawRail, 4);
        for (let k = 0; k < rail.length - 2; k += 2) {
          const ax = rail[k];
          const ay = rail[k + 1];
          const bx = rail[k + 2];
          const by = rail[k + 3];
          // Only retain rail segments inside the Santa Lucia canal-crossing corridor so isHullClearOfBridges stays O(1)
          const rMinX = Math.min(ax, bx) - 2.2;
          const rMaxX = Math.max(ax, bx) + 2.2;
          const rMinY = Math.min(ay, by) - 2.2;
          const rMaxY = Math.max(ay, by) + 2.2;
          if (rMaxX < -1650 || rMinX > -1120 || rMaxY < 350 || rMinY > 1010) continue;
          const dx = bx - ax;
          const dy = by - ay;
          const len2 = dx * dx + dy * dy;
          if (len2 < 1e-4) continue;
          this.railSpans.push({
            ax,
            ay,
            dx,
            dy,
            len2,
            za: railElevationAt(ax, ay),
            zb: railElevationAt(bx, by),
            minX: rMinX,
            maxX: rMaxX,
            minY: rMinY,
            maxY: rMaxY,
          });
        }
      }
      const sNodes = streets.nodes;
      for (let i = 0; i < canals.nodes.length; i += 1) {
        const cn = canals.nodes[i];
        let bestD2 = Infinity;
        for (let k = 0; k < sNodes.length; k += 3) {
          const ddx = sNodes[k] - cn.x;
          const ddy = sNodes[k + 1] - cn.y;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < bestD2) bestD2 = d2;
        }
        this.canalNodeShoreDist[i] = Math.sqrt(bestD2);
      }
    }
    if (land) {
      const SLAB = 16;
      const makeBP = (ring: readonly number[], withSlabs = false) => {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < ring.length; i += 2) {
          const x = ring[i];
          const y = ring[i + 1];
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        const slabs: Float64Array[] = [];
        if (withSlabs && ring.length >= 6 && maxY >= minY) {
          const count = Math.floor((maxY - minY) / SLAB) + 1;
          const buckets: number[][] = Array.from({ length: count }, () => []);
          for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
            const xi = ring[i];
            const yi = ring[i + 1];
            const xj = ring[j];
            const yj = ring[j + 1];
            if (yi === yj) continue;
            const loY = yi < yj ? yi : yj;
            const hiY = yi < yj ? yj : yi;
            const b0 = Math.max(0, Math.floor((loY - minY) / SLAB));
            const b1 = Math.min(count - 1, Math.floor((hiY - minY) / SLAB));
            for (let b = b0; b <= b1; b += 1) {
              buckets[b].push(xi, yi, xj, yj);
            }
          }
          for (let b = 0; b < count; b += 1) slabs.push(Float64Array.from(buckets[b]));
        }
        return { ring, minX, maxX, minY, maxY, slabs };
      };
      for (const isl of land.islands) {
        this.landIslands.push({
          outer: makeBP(isl.poly.outer, true),
          holes: (isl.poly.holes ?? []).map((h) => makeBP(h, true)),
        });
      }
      for (const cut of land.canalCutouts) {
        this.landCutouts.push({
          outer: makeBP(cut.outer, true),
          holes: (cut.holes ?? []).map((h) => makeBP(h, true)),
        });
      }
      if (buildings) {
        const CELL = 80;
        for (const b of buildings) {
          const bp = makeBP(b.poly);
          const gx0 = Math.floor((bp.minX - 2) / CELL);
          const gx1 = Math.floor((bp.maxX + 2) / CELL);
          const gy0 = Math.floor((bp.minY - 2) / CELL);
          const gy1 = Math.floor((bp.maxY + 2) / CELL);
          for (let gx = gx0; gx <= gx1; gx += 1) {
            for (let gy = gy0; gy <= gy1; gy += 1) {
              const key = `${gx},${gy}`;
              let list = this.buildingGrid.get(key);
              if (!list) {
                list = [];
                this.buildingGrid.set(key, list);
              }
              list.push(bp);
            }
          }
        }
      }
    }

    for (const w of canals.wharves) {
      if (w.kind === 'waste') {
        this.wharfWaste.set(w.id, 10);
        this.openingWasteBins += 10;
      }
    }

    this.buildJunctionZones();
    this.buildLaneSampleIndex();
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
    this.grandfatheredClosedEdge.clear();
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
      // Vessels already mid-edge when closure drops may finish exiting that single edge without violating (F33)
      for (const v of this.vessels) {
        if (v.state === 'underway' && v.routeIndex < v.route.length && v.edgeProgressM > 0.01) {
          const eid = v.route[v.routeIndex].edge.id;
          if (this.closedEdges.has(eid)) this.grandfatheredClosedEdge.set(v.id, eid);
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

  /** Cancel a pending water-taxi booking before pickup: if mid-edge, smoothly finish the current edge
   *  to its end node before going idle so redispatch NEVER teleports the hull (F34). */
  cancelTaxiBooking(vessel: Vessel, personId: number): void {
    if (vessel.kind !== 'waterTaxi' || vessel.bookedPersonId !== personId) return;
    if (vessel.taxiPhase === 'to-pickup') {
      this.alightTrackedPassenger(vessel, personId);
      vessel.bookedPersonId = null;
      vessel.bookedPickupNode = -1;
      vessel.bookedDropoffNode = -1;
      vessel.activeFareEur = 0;
      vessel.taxiPhase = 'idle';
      if (vessel.state === 'underway' && vessel.routeIndex < vessel.route.length && vessel.edgeProgressM > 0.1) {
        // Sail cleanly to the end of the current edge, then become idle right at curDe.to!
        vessel.route = [vessel.route[vessel.routeIndex]];
        vessel.routeIndex = 0;
        return;
      }
      this.releaseRioLock(vessel);
      this.releaseJunction(vessel);
      vessel.route = [];
      vessel.routeIndex = 0;
      vessel.edgeProgressM = 0;
      vessel.state = 'idle';
      this.startBerthGlide(vessel);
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
    const trip = this.net.findRoute(fromNode, toNode, {
      airDraftM: spec.airDraftM,
      beamM: spec.beamM,
      lagoonLevelM,
      preferWide: true,
      closedEdges: this.closedEdges,
    });
    if (!trip || trip.length === 0) return null;

    // Pick the closest idle water taxi whose departure edge and junction are currently clear
    let chosen: Vessel | null = null;
    let chosenToPickup: DirectedEdge[] | null = null;
    let bestDist = Infinity;
    const fromPos = this.net.nodes[fromNode];
    for (const v of this.vessels) {
      if (v.kind !== 'waterTaxi' || v.state !== 'idle' || v.bookedPersonId !== null || v.idleGlideTarget !== null) continue;
      const d = Math.hypot(v.x - fromPos.x, v.y - fromPos.y);
      if (d >= bestDist) continue;
      const toPickup = this.net.findRoute(v.nodeId, fromNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: this.closedEdges,
      });
      if (!toPickup) continue;
      const candRoute = toPickup.length === 0 ? trip : toPickup;
      const firstEdge = candRoute[0];
      if (!this.isLaneEntryClear(v, firstEdge)) continue;
      // F34: Verify the straight glide chord from moored berth (v.x, v.y) onto firstEdge@0 clears every other vessel
      // AND does not pull directly across the bow of an oncoming craft arriving at `firstEdge.from`!
      const fp = this.net.sampleDirected(firstEdge, 0, this.starboardOf(firstEdge));
      const gDist = Math.hypot(fp.x - v.x, fp.y - v.y);
      let chordClear = true;
      for (const u of this.vessels) {
        if (u.id === v.id || u.state !== 'underway') continue;
        if (Math.hypot(fp.x - u.x, fp.y - u.y) < 28) {
          const uDe = u.route[u.routeIndex];
          if (uDe && uDe.to === firstEdge.from) {
            chordClear = false;
            break;
          }
        }
      }
      if (chordClear && gDist > 1.5) {
        const gH = Math.atan2(fp.y - v.y, fp.x - v.x);
        const steps = Math.max(2, Math.ceil(gDist / 4));
        for (let k = 1; k < steps && chordClear; k += 1) {
          const t = k / steps;
          const gx = v.x + (fp.x - v.x) * t;
          const gy = v.y + (fp.y - v.y) * t;
          for (const u of this.vessels) {
            if (u.id === v.id) continue;
            const su = specFor(u.kind);
            if (Math.abs(gx - u.x) > 30 || Math.abs(gy - u.y) > 30) continue;
            if (hullsOverlap(gx, gy, gH, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.25)) {
              chordClear = false;
              break;
            }
          }
        }
      }
      if (!chordClear) continue;
      if (this.isSingleDir(firstEdge.edge)) {
        const lock = this.rioLocks.get(firstEdge.edgeId);
        const dir: 1 | -1 = firstEdge.reversed ? -1 : 1;
        if (lock && lock.dir !== dir) continue;
      }
      bestDist = d;
      chosen = v;
      chosenToPickup = toPickup;
    }
    if (!chosen || !chosenToPickup) return null;

    const firstRoute = chosenToPickup.length === 0 ? trip : chosenToPickup;
    chosen.route = firstRoute;
    chosen.routeIndex = 0;
    chosen.edgeProgressM = 0;
    const { zoneId: launchZone, exitDe: launchExit } = this.launchJunctionFor(chosen, firstRoute);
    if (launchZone !== -1 && !this.tryAcquireJunction(chosen, launchZone, launchExit)) {
      chosen.route = [];
      return null;
    }
    if (this.isSingleDir(firstRoute[0].edge) && !this.acquireRioLock(chosen, firstRoute[0])) {
      this.releaseJunction(chosen);
      chosen.route = [];
      return null;
    }

    chosen.idleGlideTarget = null;
    chosen.bookedPersonId = personId;
    chosen.bookedPickupNode = fromNode;
    chosen.bookedDropoffNode = toNode;
    chosen.activeFareEur = fareEur;

    // F34: Never snap coordinates synchronously without advancing time; the first underway tick
    // glides smoothly from the moored berth pocket onto the starboard canal lane at <= maxSpeedMs!
    if (chosenToPickup.length === 0) {
      // Already at pickup pier: board immediately and sail to dropoff!
      chosen.taxiPhase = 'to-dropoff';
      chosen.route = trip;
      chosen.routeIndex = 0;
      chosen.edgeProgressM = 0;
      chosen.mergingOntoLane = true;
      this.boardTrackedPassenger(chosen, personId);
      chosen.state = 'underway';
      this.cb.onTaxiPickup?.(chosen, personId);
    } else {
      chosen.taxiPhase = 'to-pickup';
      chosen.route = chosenToPickup;
      chosen.routeIndex = 0;
      chosen.edgeProgressM = 0;
      chosen.mergingOntoLane = true;
      chosen.state = 'underway';
    }
    return chosen;
  }

  /** Board a real tracked visitor onto an available docked gondola at a stazio for a scenic canal loop. */
  boardGondolaAtStazio(personId: number, stazioId: string, fareEur: number, lagoonLevelM: number): Vessel | null {
    const stazio = this.net.stazioById.get(stazioId);
    if (!stazio) return null;
    const spec = specFor('gondola');
    for (const gondola of this.vessels) {
      if (
        gondola.kind !== 'gondola' ||
        gondola.state !== 'docked' ||
        gondola.homeId !== stazioId ||
        gondola.nodeId !== stazio.canalNode ||
        gondola.bookedPersonId !== null
      ) {
        continue;
      }
      if (!this.planGondolaLoop(gondola, lagoonLevelM)) continue;
      if (gondola.route.length === 0 || !this.isLaneEntryClear(gondola, gondola.route[0])) {
        gondola.route = [];
        continue;
      }
      const firstPose = this.net.sampleDirected(gondola.route[0], 0, this.starboardOf(gondola.route[0]));
      const dToStart = Math.hypot(firstPose.x - gondola.x, firstPose.y - gondola.y);
      let chordClear = true;
      if (dToStart > spec.maxSpeedMs) {
        const steps = Math.max(2, Math.ceil(dToStart / 2.5));
        for (let k = 1; k <= steps; k += 1) {
          const frac = k / steps;
          const cx = gondola.x + (firstPose.x - gondola.x) * frac;
          const cy = gondola.y + (firstPose.y - gondola.y) * frac;
          if (
            this.findYieldBlocker(gondola, cx, cy, firstPose.heading) !== -1 ||
            !this.isHullInOpenWater(cx, cy, firstPose.heading, spec.lengthM, spec.beamM, 0.35)
          ) {
            chordClear = false;
            break;
          }
        }
      }
      if (!chordClear) {
        gondola.route = [];
        continue;
      }
      const { zoneId: launchZone, exitDe: launchExit } = this.launchJunctionFor(gondola, gondola.route);
      if (launchZone !== -1 && !this.tryAcquireJunction(gondola, launchZone, launchExit)) {
        gondola.route = [];
        continue;
      }
      if (this.isSingleDir(gondola.route[0].edge) && !this.acquireRioLock(gondola, gondola.route[0])) {
        this.releaseJunction(gondola);
        gondola.route = [];
        continue;
      }
      gondola.bookedPersonId = personId;
      gondola.activeFareEur = fareEur;
      gondola.ambientPassengers = 0;
      gondola.mergingOntoLane = true;
      this.boardTrackedPassenger(gondola, personId);
      gondola.state = 'underway';
      gondola.waitSeconds = 0;
      return gondola;
    }
    return null;
  }

  /** Dispatch an ambient (visual-only, zero-fare) water taxi cruise when taxis are idle. */
  private dispatchAmbientWaterTaxi(fromNode: number, toNode: number, lagoonLevelM: number): boolean {
    const idle = this.vessels.find(
      (v) => v.kind === 'waterTaxi' && v.state === 'idle' && v.bookedPersonId === null && v.idleGlideTarget === null,
    );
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
    const firstPose = this.net.sampleDirected(combined[0], 0, this.starboardOf(combined[0]));
    if (!this.isLaneEntryClear(idle, combined[0]) || !this.canStartMerge(idle, firstPose, 1, lagoonLevelM)) {
      return false;
    }
    idle.route = combined;
    idle.routeIndex = 0;
    idle.edgeProgressM = 0;
    const { zoneId: launchZone, exitDe: launchExit } = this.launchJunctionFor(idle, combined);
    if (launchZone !== -1 && !this.tryAcquireJunction(idle, launchZone, launchExit)) {
      idle.route = [];
      return false;
    }
    if (this.isSingleDir(combined[0].edge) && !this.acquireRioLock(idle, combined[0])) {
      this.releaseJunction(idle);
      idle.route = [];
      return false;
    }
    idle.idleGlideTarget = null;
    idle.mergingOntoLane = true;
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
        heldJunctionZone: -1,
        yieldingTo: -1,
        yieldSeconds: 0,
        yieldHoldS: 0,
        backRemainingM: 0,
        backedThisCycle: 0,
        stallSeconds: 0,
        scheduledLegPending: false,
        sinceLastCallS: 0,
        expectedLegBudgetS: 420,
        idleGlideTarget: null,
        mergingOntoLane: false,
        homeId,
        targetWharfId: null,
        ...extras,
      };
      v.passengers = v.trackedPassengerIds.size + v.ambientPassengers;
      this.vessels.push(v);
      this.vesselById.set(v.id, v);
      // Acquire initial berth token for docked vaporetti / cargo / waste barges (F3)
      if (v.state === 'docked') {
        const initBerth = this.berthForVessel(v) ?? (v.kind === 'cargoBarge' || v.kind === 'wasteBarge' ? (() => {
          const w = this.net.wharfById.get(v.homeId);
          return w ? { key: `wharf:${w.id}`, cap: w.berths } : null;
        })() : null);
        if (initBerth) this.tryAcquireBerth(v, initBerth.key, initBerth.cap);
      }
      this.placeAtBerth(v);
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
      if (n.kind === 'pier' || (this.net.adj[n.id]?.length ?? 0) < 3) return false;
      const d = Math.hypot(n.x - stazio.x, n.y - stazio.y);
      return d >= 110 && d <= 420;
    });
    if (candidates.length === 0) return false;
    // Avoid ultra-long (> 180 m) single-direction rii whose single-boat transit exceeds 2+ minutes
    const baseClosed = new Set(this.closedEdges);
    for (const e of this.net.edges) {
      if (e.length > 180 && this.isSingleDir(e)) baseClosed.add(e.id);
    }
    // Try up to 12 random destinations to find a true canal circuit (NEVER a 180° U-turn on ANY edge!)
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const target = this.rng.pick(candidates);
      if (target.id === v.nodeId) continue;
      const out = this.net.findRoute(v.nodeId, target.id, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferRio: true,
        closedEdges: baseClosed,
      });
      if (!out || out.length === 0) continue;
      const lastOut = out[out.length - 1];
      const noUturnClosed = new Set(baseClosed);
      noUturnClosed.add(lastOut.edgeId);
      const back = this.net.findRoute(target.id, stazio.canalNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferRio: true,
        closedEdges: noUturnClosed,
      });
      if (!back || back.length === 0) continue;
      v.route = [...out, ...back];
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      return true;
    }
    this.totalBridgeReroutes += 1;
    return false;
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
        // Blocked by Regatta or extreme tide: reverse cleanly and pause before retry (scheduled call remains in denominator)
        v.direction = v.direction === 1 ? -1 : 1;
        v.dwellRemainingS = 30;
        this.totalBridgeReroutes += 1;
        return false;
      }
      v.stopCursor = nextIdx;
      v.route = route;
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      let routeLenM = 0;
      for (let ri = 0; ri < route.length; ri += 1) routeLenM += route[ri].edge.length;
      const dwellAllow = this.headwayMode === 'reduced' ? 105 : 45;
      v.expectedLegBudgetS = Math.max(300, dwellAllow + routeLenM / 1.45 + 240);
      return true;
    }

    if (v.kind === 'waterTaxi' && v.bookedPersonId !== null && v.trackedPassengerIds.has(v.bookedPersonId)) {
      // Occupied taxi holding mid-lagoon after a closure: sail to dropoff or nearest shoreline (<= 75 m, F13)!
      const toDest = this.net.findRoute(v.nodeId, v.bookedDropoffNode, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: this.closedEdges,
      });
      if (toDest && toDest.length > 0) {
        v.route = toDest;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }
      const toShore = this.findNearestShoreRoute(v, lagoonLevelM);
      if (toShore && toShore.length > 0) {
        v.bookedDropoffNode = toShore[toShore.length - 1].to;
        v.activeFareEur = 0;
        v.route = toShore;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return true;
      }
      if (this.canalNodeShoreDist[v.nodeId] <= 75) {
        const pid = v.bookedPersonId;
        this.alightTrackedPassenger(v, pid);
        v.bookedPersonId = null;
        v.taxiPhase = 'idle';
        v.activeFareEur = 0;
        this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0, false);
        v.state = 'idle';
      }
      return false;
    }

    if (v.kind === 'gondola') {
      // F13: Never silently erase a booked passenger OR eject them > 75 m from shore mid-lagoon!
      if (v.bookedPersonId !== null) {
        if (v.trackedPassengerIds.has(v.bookedPersonId) && this.canalNodeShoreDist[v.nodeId] > 75) {
          const toShore = this.findNearestShoreRoute(v, lagoonLevelM);
          if (toShore && toShore.length > 0) {
            v.activeFareEur = 0;
            v.route = toShore;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            return true;
          }
          // All exits out of mid-lagoon node are still closed: keep rider safely aboard until an exit opens!
          return false;
        }
        const pid = v.bookedPersonId;
        this.alightTrackedPassenger(v, pid);
        v.bookedPersonId = null;
        v.activeFareEur = 0;
        this.cb.onGondolaDropoff?.(v, pid, v.nodeId, 0, false);
      }
      // If an earlier interruption displaced this gondola away from its home stazio, deadhead it back home first (F13)!
      const homeStazio = this.net.stazioById.get(v.homeId);
      if (homeStazio && v.nodeId !== homeStazio.canalNode) {
        const homeRoute = this.net.findRoute(v.nodeId, homeStazio.canalNode, {
          airDraftM: spec.airDraftM,
          beamM: spec.beamM,
          lagoonLevelM,
          preferRio: true,
          closedEdges: this.closedEdges,
        });
        if (!homeRoute || homeRoute.length === 0) return false;
        v.route = homeRoute;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        v.ambientPassengers = 0;
        v.passengers = v.trackedPassengerIds.size;
        return true;
      }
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
                // F3: cargo loading at origin strictly requires holding an active berth token at that origin wharf!
                const originBerthKey = `wharf:${origin.id}`;
                if (v.heldBerthKey !== originBerthKey && !this.tryAcquireBerth(v, originBerthKey, origin.berths)) {
                  this.pendingCargo.unshift(...batch);
                  return false;
                }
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
      const untargeted = readyWharves.filter(
        (w) => !this.vessels.some((u) => u.id !== v.id && u.kind === 'wasteBarge' && u.wasteBins === 0 && u.targetWharfId === w.id),
      );
      const pool = untargeted.length > 0 ? untargeted : readyWharves;
      const target = pool.reduce(
        (best, w) => ((this.wharfWaste.get(w.id) ?? 0) > (this.wharfWaste.get(best.id) ?? 0) ? w : best),
        pool[0],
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
    if (v.heldBerthKey !== `wharf:${originWharfId}`) this.unberthedCargoLoads += 1;
    v.cargoManifest = orders;
    v.stagedOrders = [];
    v.cargoCrates = orders.reduce((s, o) => s + o.crates, 0);
    v.cargoCommodity = orders[0]?.commodity;
    this.cb.onCargoLoaded?.(v, originWharfId, orders);
  }

  /** Precompute passing-lane sample hulls near every canal node so `placeAtBerth` keeps docked/idle
   *  vessels 100% clear of EVERY passing canal lane on straightaways, curves and junctions (F1). */
  private buildLaneSampleIndex(): void {
    const allSamples: { edgeId: number; a: number; b: number; x: number; y: number; h: number; len: number; beam: number }[] = [];
    for (const edge of this.net.edges) {
      const wide = !needsSingleDirLock(edge);
      const off = wide ? Math.min(8.5, edge.width * 0.5 * CONFIG.marine.laneOffsetFraction) : 0;
      const probeLen = wide ? 23.8 : 14.5;
      const probeBeam = wide ? 4.2 : 3.4;
      const steps = Math.max(2, Math.ceil(edge.length / 7));
      const dirs: DirectedEdge[] = wide
        ? [
            { edgeId: edge.id, edge, from: edge.a, to: edge.b, reversed: false },
            { edgeId: edge.id, edge, from: edge.b, to: edge.a, reversed: true },
          ]
        : [{ edgeId: edge.id, edge, from: edge.a, to: edge.b, reversed: false }];
      for (const de of dirs) {
        for (let s = 0; s <= steps; s += 1) {
          const d = (s / steps) * edge.length;
          const pose = this.net.sampleDirected(de, d, off);
          allSamples.push({ edgeId: edge.id, a: edge.a, b: edge.b, x: pose.x, y: pose.y, h: pose.heading, len: probeLen, beam: probeBeam });
        }
      }
    }
    for (let nid = 0; nid < this.net.nodes.length; nid += 1) {
      const cn = this.net.nodes[nid];
      if (!cn) continue;
      const bucket: { x: number; y: number; h: number; len: number; beam: number }[] = [];
      for (const smp of allSamples) {
        if (Math.abs(smp.x - cn.x) > 96 || Math.abs(smp.y - cn.y) > 96) continue;
        bucket.push({ x: smp.x, y: smp.y, h: smp.h, len: smp.len, beam: smp.beam });
      }
      this.nearbyLaneSamples.set(nid, bucket);
    }
  }

  /** Exact Y-slab accelerated ray-cast point-in-polygon check (100% mathematically identical to `pointInFlatRing`). */
  private pointInBP(
    x: number,
    y: number,
    bp: { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number; slabs: Float64Array[] },
  ): boolean {
    if (x < bp.minX || x > bp.maxX || y < bp.minY || y > bp.maxY) return false;
    const b = Math.floor((y - bp.minY) / 16);
    if (b < 0 || b >= bp.slabs.length) return false;
    const segs = bp.slabs[b];
    let inside = false;
    for (let i = 0; i < segs.length; i += 4) {
      const xi = segs[i];
      const yi = segs[i + 1];
      const xj = segs[i + 2];
      const yj = segs[i + 3];
      if ((yi > y) !== (yj > y) && x < xi + ((y - yi) / (yj - yi)) * (xj - xi)) {
        inside = !inside;
      }
    }
    return inside;
  }

  /** Exact analytic open-water and building-clearance check matching the 3D Venice terrain stencil (F0). */
  private isPointInOpenWater(x: number, y: number, bldgPad = 0.2): boolean {
    if (!this.hasTerrainIndex) return true;
    const gx = Math.floor(x / 80);
    const gy = Math.floor(y / 80);
    const bList = this.buildingGrid.get(`${gx},${gy}`);
    if (bList) {
      for (let i = 0; i < bList.length; i += 1) {
        const bp = bList[i];
        if (x < bp.minX - bldgPad || x > bp.maxX + bldgPad || y < bp.minY - bldgPad || y > bp.maxY + bldgPad) continue;
        if (pointInFlatRing(x, y, bp.ring)) return false;
        if (bldgPad > 0) {
          const r = bp.ring;
          for (let j = 0, k = r.length - 2; j < r.length; k = j, j += 2) {
            const ax = r[k];
            const ay = r[k + 1];
            const bx = r[j];
            const by = r[j + 1];
            const dx = bx - ax;
            const dy = by - ay;
            const l2 = dx * dx + dy * dy;
            const t = l2 > 1e-6 ? clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1) : 0;
            const px = ax + dx * t;
            const py = ay + dy * t;
            if ((x - px) * (x - px) + (y - py) * (y - py) <= bldgPad * bldgPad) return false;
          }
        }
      }
    }
    let inIsland = false;
    for (let i = 0; i < this.landIslands.length; i += 1) {
      const isl = this.landIslands[i];
      if (!this.pointInBP(x, y, isl.outer)) continue;
      let inHole = false;
      for (let h = 0; h < isl.holes.length; h += 1) {
        if (this.pointInBP(x, y, isl.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) {
        inIsland = true;
        break;
      }
    }
    if (!inIsland) return true;
    for (let i = 0; i < this.landCutouts.length; i += 1) {
      const cut = this.landCutouts[i];
      if (!this.pointInBP(x, y, cut.outer)) continue;
      let inHole = false;
      for (let h = 0; h < cut.holes.length; h += 1) {
        if (this.pointInBP(x, y, cut.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) return true;
    }
    return false;
  }

  /** Return true iff a dense hull perimeter/interior grid stays strictly outside every building footprint (F0). */
  private isHullClearOfBuildings(x: number, y: number, heading: number, lengthM: number, beamM: number, bldgPad = 0.35): boolean {
    if (!this.hasTerrainIndex) return true;
    const hl = lengthM * 0.5 + 0.15;
    const hb = beamM * 0.5 + 0.15;
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    const lSteps = Math.max(6, Math.ceil((hl * 2) / 1.6));
    for (let li = 0; li <= lSteps; li += 1) {
      const fl = -hl + (li / lSteps) * (hl * 2);
      for (const fb of [-hb, -hb * 0.5, 0, hb * 0.5, hb]) {
        const px = x + c * fl - s * fb;
        const py = y + s * fl + c * fb;
        const gx = Math.floor(px / 80);
        const gy = Math.floor(py / 80);
        const bList = this.buildingGrid.get(`${gx},${gy}`);
        if (!bList) continue;
        for (let i = 0; i < bList.length; i += 1) {
          const bp = bList[i];
          if (px < bp.minX - bldgPad || px > bp.maxX + bldgPad || py < bp.minY - bldgPad || py > bp.maxY + bldgPad) continue;
          if (pointInFlatRing(px, py, bp.ring)) return false;
          if (bldgPad > 0) {
            const r = bp.ring;
            for (let j = 0, k = r.length - 2; j < r.length; k = j, j += 2) {
              const ax = r[k];
              const ay = r[k + 1];
              const bx = r[j];
              const by = r[j + 1];
              const dx = bx - ax;
              const dy = by - ay;
              const l2 = dx * dx + dy * dy;
              const t = l2 > 1e-6 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
              const qx = ax + dx * t;
              const qy = ay + dy * t;
              if ((px - qx) * (px - qx) + (py - qy) * (py - qy) <= bldgPad * bldgPad) return false;
            }
          }
        }
      }
    }
    return true;
  }

  /** Return true iff a dense oriented vessel hull grid sits strictly in open water
   *  and clear of every bank and building footprint (<= 1.6 m spacing + 0.45 m pad so corners cannot poke in, F0). */
  private isHullInOpenWater(x: number, y: number, heading: number, lengthM: number, beamM: number, bldgPad = 0.45): boolean {
    if (!this.hasTerrainIndex) return true;
    const hl = lengthM * 0.5 + 0.15;
    const hb = beamM * 0.5 + 0.15;
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    const lSteps = Math.max(6, Math.ceil((hl * 2) / 1.6));
    const effPad = Math.max(bldgPad, 0.45);
    for (let li = 0; li <= lSteps; li += 1) {
      const fl = -hl + (li / lSteps) * (hl * 2);
      for (const fb of [-hb, -hb * 0.5, 0, hb * 0.5, hb]) {
        const px = x + c * fl - s * fb;
        const py = y + s * fl + c * fb;
        if (!this.isPointInOpenWater(px, py, effPad)) return false;
      }
    }
    return true;
  }

  /** Exact piecewise-linear bridge deck clearance check matching src/render/static/bridges.ts so docked
   *  or waiting hulls NEVER intersect overhead bridge decks (F2, e.g. Arsenale / Ponte San Biasio). */
  private isHullClearOfBridges(
    x: number,
    y: number,
    heading: number,
    lengthM: number,
    beamM: number,
    airDraftM: number,
    lagoonLevelM = this.lastLagoonLevelM,
  ): boolean {
    if (this.bridgeDecks.length === 0 && this.railSpans.length === 0) return true;
    const hl = lengthM * 0.5 + 0.15;
    const hb = beamM * 0.5 + 0.15;
    const reach = hl + hb + 1.5;
    const topZ = lagoonLevelM + airDraftM + 0.2;
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    const lSteps = Math.max(6, Math.ceil((hl * 2) / 1.6));
    for (let i = 0; i < this.bridgeDecks.length; i += 1) {
      const br = this.bridgeDecks[i];
      if (x + reach < br.minX || x - reach > br.maxX || y + reach < br.minY || y - reach > br.maxY) continue;
      const halfLimit = br.halfW + 0.3;
      for (let li = 0; li <= lSteps; li += 1) {
        const fl = -hl + (li / lSteps) * (hl * 2);
        for (const fb of [-hb, -hb * 0.5, 0, hb * 0.5, hb]) {
          const px = x + c * fl - s * fb;
          const py = y + s * fl + c * fb;
          const uRaw = ((px - br.x0) * br.dx + (py - br.y0) * br.dy) / br.len2;
          if (uRaw < -0.02 || uRaw > 1.02) continue;
          const u = clamp(uRaw, 0, 1);
          const bx = br.x0 + br.dx * u;
          const by = br.y0 + br.dy * u;
          const ddx = px - bx;
          const ddy = py - by;
          if (ddx * ddx + ddy * ddy <= halfLimit * halfLimit) {
            const segF = u * br.segs;
            const i0 = Math.min(br.segs - 1, Math.floor(segF));
            const frac = segF - i0;
            const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
            const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
            const soffit = z0 + (z1 - z0) * frac - br.deckThick;
            if (topZ >= soffit) return false;
          }
        }
      }
    }
    if (this.railSpans.length > 0 && x + reach >= -1650 && x - reach <= -1120 && y + reach >= 350 && y - reach <= 1010) {
      const railHalfLimit = 1.7;
      for (let i = 0; i < this.railSpans.length; i += 1) {
        const rs = this.railSpans[i];
        if (x + reach < rs.minX || x - reach > rs.maxX || y + reach < rs.minY || y - reach > rs.maxY) continue;
        for (let li = 0; li <= lSteps; li += 1) {
          const fl = -hl + (li / lSteps) * (hl * 2);
          for (const fb of [-hb, -hb * 0.5, 0, hb * 0.5, hb]) {
            const px = x + c * fl - s * fb;
            const py = y + s * fl + c * fb;
            const u = clamp(((px - rs.ax) * rs.dx + (py - rs.ay) * rs.dy) / rs.len2, 0, 1);
            const rx = rs.ax + rs.dx * u;
            const ry = rs.ay + rs.dy * u;
            const ddx = px - rx;
            const ddy = py - ry;
            if (ddx * ddx + ddy * ddy <= railHalfLimit * railHalfLimit) {
              const soffit = rs.za + (rs.zb - rs.za) * u - 0.3;
              if (topZ >= soffit) return false;
            }
          }
        }
      }
    }
    return true;
  }

  /** Route a mid-lagoon occupied vessel safely to the nearest reachable shoreline canal node (<= 75 m from land, F13). */
  private findNearestShoreRoute(v: Vessel, lagoonLevelM: number): DirectedEdge[] | null {
    const spec = specFor(v.kind);
    const cur = this.net.nodes[v.nodeId];
    if (!cur) return null;
    const candidates: { id: number; d: number }[] = [];
    for (let i = 0; i < this.net.nodes.length; i += 1) {
      if (i === v.nodeId || this.canalNodeShoreDist[i] > 75) continue;
      const n = this.net.nodes[i];
      candidates.push({ id: i, d: Math.hypot(n.x - cur.x, n.y - cur.y) });
    }
    candidates.sort((a, b) => a.d - b.d);
    const limit = Math.min(candidates.length, 16);
    for (let i = 0; i < limit; i += 1) {
      const route = this.net.findRoute(v.nodeId, candidates[i].id, {
        airDraftM: spec.airDraftM,
        beamM: spec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: this.closedEdges,
      });
      if (route && route.length > 0) return route;
    }
    return null;
  }

  /** Move an idle water taxi 1 hop away when it blocks a docked or underway vessel's lane (e.g. narrow Guglie canal). */
  private evictIdleTaxiFromLane(taxi: Vessel, lagoonLevelM: number, preferEdgeId = -1): boolean {
    const spec = specFor(taxi.kind);
    const edges = [...(this.net.adj[taxi.nodeId] ?? [])].sort((a, b) => {
      if (a.edgeId === preferEdgeId && b.edgeId !== preferEdgeId) return -1;
      if (b.edgeId === preferEdgeId && a.edgeId !== preferEdgeId) return 1;
      return b.edge.width - a.edge.width;
    });
    for (const de of edges) {
      if (!this.net.canPass(de.edge, spec.airDraftM, spec.beamM, lagoonLevelM, this.closedEdges)) continue;
      if (de.edge.length < 18) continue;
      const off = this.starboardOf(de);
      const maxS = Math.min(22, de.edge.length * 0.45);
      // Pick the nearest clear forward position along `de` within 20 m; keep (taxi.x, taxi.y) unchanged if > 1 tick
      // away so `glidingOntoLane` pulls smoothly forward away from any vessel behind us at <= maxSpeedMs (F34)!
      let chosenS = -1;
      let chosenPose: { x: number; y: number; heading: number } | null = null;
      for (let s = 0; s <= maxS; s += 2) {
        const pose = this.net.sampleDirected(de, s, off);
        const d = Math.hypot(pose.x - taxi.x, pose.y - taxi.y);
        if (d > 20) continue;
        if (!this.isHullInOpenWater(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, 0.45)) continue;
        if (!this.isHullClearOfBridges(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)) continue;
        let overlaps = false;
        const midX = (taxi.x + pose.x) * 0.5;
        const midY = (taxi.y + pose.y) * 0.5;
        const moveH = d > 0.5 ? Math.atan2(pose.y - taxi.y, pose.x - taxi.x) : pose.heading;
        if (d > spec.maxSpeedMs * 0.92 && !this.isHullInOpenWater(midX, midY, moveH, spec.lengthM, spec.beamM, 0.3)) continue;
        for (const u of this.vessels) {
          if (u.id === taxi.id) continue;
          const us = specFor(u.kind);
          if (hullsOverlap(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, us.lengthM, us.beamM, 1.0)) {
            overlaps = true;
            break;
          }
          if (d > spec.maxSpeedMs * 0.92 && hullsOverlap(midX, midY, moveH, spec.lengthM, spec.beamM, u.x, u.y, u.heading, us.lengthM, us.beamM, 0.25)) {
            overlaps = true;
            break;
          }
          // Also ensure no vessel is immediately ahead on `de` within 22 m of `s`
          if (u.routeIndex < u.route.length) {
            const uDe = u.route[u.routeIndex];
            if (uDe.edgeId === de.edgeId && uDe.reversed === de.reversed && u.edgeProgressM >= s && u.edgeProgressM < s + 22) {
              overlaps = true;
              break;
            }
          }
        }
        if (overlaps) continue;
        // Also verify the forward chord (s -> s+6) stays clear of any stationary/crossing vessel
        const fwd = this.net.sampleDirected(de, Math.min(de.edge.length, s + 6), off);
        if (this.findYieldBlocker(taxi, fwd.x, fwd.y, fwd.heading) !== -1) continue;
        chosenS = s;
        chosenPose = pose;
        break;
      }
      if (chosenS === -1 || !chosenPose) continue;
      const { zoneId, exitDe } = this.launchJunctionFor(taxi, [de]);
      if (zoneId !== -1 && !this.tryAcquireJunction(taxi, zoneId, exitDe)) continue;
      if (this.isSingleDir(de.edge) && !this.acquireRioLock(taxi, de)) {
        this.releaseJunction(taxi);
        continue;
      }
      taxi.route = [de];
      taxi.routeIndex = 0;
      taxi.edgeProgressM = chosenS;
      // F34: Keep (taxi.x, taxi.y, taxi.heading) untouched so `glidingOntoLane` moves strictly <= maxSpeedMs * dt
      // without ever double-moving inside a single tick!
      taxi.mergingOntoLane = true;
      taxi.state = 'underway';
      taxi.taxiPhase = 'idle';
      taxi.waitSeconds = 0;
      taxi.stallSeconds = 0;
      return true;
    }
    return false;
  }

  /** Verify at least the first merge step from `(v.x, v.y)` toward `pose` is unobstructed before leaving a wait pocket (F31, F37). */
  private canStartMerge(
    v: Vessel,
    pose: { x: number; y: number; heading: number },
    dt: number,
    lagoonLevelM: number,
  ): boolean {
    const spec = specFor(v.kind);
    const dx = pose.x - v.x;
    const dy = pose.y - v.y;
    const d = Math.hypot(dx, dy);
    const maxGlide = spec.maxSpeedMs * dt;
    if (d <= maxGlide) {
      return (
        this.findYieldBlocker(v, pose.x, pose.y, pose.heading) === -1 &&
        this.isHullInOpenWater(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, 0.25) &&
        this.isHullClearOfBridges(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)
      );
    }
    const baseAng = Math.atan2(dy, dx);
    const dh = angleDiff(pose.heading, v.heading);
    const smoothH = v.heading + clamp(dh, -0.5 * dt, 0.5 * dt);
    const headings = [pose.heading, smoothH, v.heading];
    for (const frac of [1.0, 0.6]) {
      const stepLen = maxGlide * frac;
      for (const da of [0, 0.45, -0.45, 0.9, -0.9]) {
        const ang = baseAng + da;
        const sx = v.x + Math.cos(ang) * stepLen;
        const sy = v.y + Math.sin(ang) * stepLen;
        if (Math.hypot(pose.x - sx, pose.y - sy) >= d - 0.15) continue;
        for (const sh of headings) {
          if (
            this.findYieldBlocker(v, sx, sy, sh) === -1 &&
            this.isHullInOpenWater(sx, sy, sh, spec.lengthM, spec.beamM, 0.25) &&
            this.isHullClearOfBridges(sx, sy, sh, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** Transition a vessel cleanly onto a target lane pose without EVER teleporting > maxSpeedMs * dt (F34, F37). */
  private launchOntoLane(v: Vessel, pose: { x: number; y: number; heading: number }, dt: number): void {
    const spec = specFor(v.kind);
    const d = Math.hypot(pose.x - v.x, pose.y - v.y);
    v.idleGlideTarget = null;
    if (d <= spec.maxSpeedMs * dt) {
      v.x = pose.x;
      v.y = pose.y;
      v.heading = pose.heading;
      v.mergingOntoLane = false;
    } else {
      v.mergingOntoLane = true;
    }
  }

  /** Advance a smooth speed-capped mooring / waiting-pocket glide (`idleGlideTarget`) strictly at <= 0.92 * maxSpeedMs (F34, F37). */
  private stepIdleGlide(v: Vessel, dt: number, lagoonLevelM: number): void {
    if (!v.idleGlideTarget) return;
    const spec = specFor(v.kind);
    const tgt = v.idleGlideTarget;
    const dx = tgt.x - v.x;
    const dy = tgt.y - v.y;
    const distM = Math.hypot(dx, dy);
    const maxStep = spec.maxSpeedMs * 0.92 * dt;
    const preferParallel = spec.lengthM >= 14 || distM <= 14;
    const isClearAt = (px: number, py: number, ph: number): boolean => {
      for (const u of this.vessels) {
        if (u.id === v.id) continue;
        const su = specFor(u.kind);
        if (Math.abs(px - u.x) > 34 || Math.abs(py - u.y) > 34) continue;
        if (hullsOverlap(px, py, ph, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.25)) {
          return false;
        }
      }
      return (
        this.isHullInOpenWater(px, py, ph, spec.lengthM, spec.beamM, 0.15) &&
        this.isHullClearOfBridges(px, py, ph, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)
      );
    };
    if (distM <= maxStep) {
      if (isClearAt(tgt.x, tgt.y, tgt.heading)) {
        v.x = tgt.x;
        v.y = tgt.y;
        v.heading = tgt.heading;
        v.groundSpeedMs = distM / Math.max(0.01, dt);
        v.waterSpeedMs = v.groundSpeedMs;
        v.idleGlideTarget = null;
        return;
      }
      // Try partial closing step with parallel or current heading before giving up on the berth pocket
      for (const frac of [0.6, 0.35]) {
        const nx = v.x + dx * frac;
        const ny = v.y + dy * frac;
        for (const tryH of [tgt.heading, v.heading]) {
          if (isClearAt(nx, ny, tryH)) {
            v.x = nx;
            v.y = ny;
            v.heading = tryH;
            v.groundSpeedMs = (distM * frac) / Math.max(0.01, dt);
            v.waterSpeedMs = v.groundSpeedMs;
            return;
          }
        }
      }
      if (v.state === 'docked' || v.state === 'idle') {
        this.startBerthGlide(v);
      }
      return;
    }
    const baseAng = Math.atan2(dy, dx);
    let moved = false;
    glideSearch: for (const stepM of [maxStep, maxStep * 0.55]) {
      for (const angOff of [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.6, -1.6]) {
        const tryAng = baseAng + angOff;
        const nx = v.x + Math.cos(tryAng) * stepM;
        const ny = v.y + Math.sin(tryAng) * stepM;
        const headings = preferParallel ? [tgt.heading, v.heading, tryAng] : [tryAng, tgt.heading, v.heading];
        for (const tryH of headings) {
          if (isClearAt(nx, ny, tryH)) {
            v.x = nx;
            v.y = ny;
            v.heading = tryH;
            v.groundSpeedMs = stepM / Math.max(0.01, dt);
            v.waterSpeedMs = v.groundSpeedMs;
            moved = true;
            break glideSearch;
          }
        }
      }
    }
    if (!moved && (v.state === 'docked' || v.state === 'idle' || v.waitSeconds % 4 === 0)) {
      // Boxed in along current glide path: retarget to a fresh unobstructed off-fairway berth (F31, F37)
      this.startBerthGlide(v);
    }
  }

  /** Smoothly glide a settling vessel from arrival lane end to an unobstructed off-fairway berth at <= maxSpeedMs (F34, F37). */
  private startBerthGlide(v: Vessel): void {
    const spec = specFor(v.kind);
    const oldX = v.x;
    const oldY = v.y;
    const oldH = v.heading;
    this.placeAtBerth(v, { x: oldX, y: oldY });
    const tx = v.x;
    const ty = v.y;
    const th = v.heading;
    const d = Math.hypot(tx - oldX, ty - oldY);
    if (d <= spec.maxSpeedMs * 0.92) {
      v.idleGlideTarget = null;
      return;
    }
    v.x = oldX;
    v.y = oldY;
    v.heading = oldH;
    v.idleGlideTarget = { x: tx, y: ty, heading: th };
  }

  /** Tuck a docked or idle vessel cleanly into an off-fairway open-water berth pocket beside its node/pier/wharf/stazio,
   *  strictly clear of EVERY passing starboard travel lane, every other vessel hull, dry land, buildings and bridges (F0, F1, F2, F32). */
  private placeAtBerth(v: Vessel, glideFrom?: { x: number; y: number }): void {
    v.idleGlideTarget = null;
    v.mergingOntoLane = false;
    const spec = specFor(v.kind);
    const cn = this.net.nodes[v.nodeId];
    if (!cn) return;
    const adj = this.net.adj[v.nodeId] ?? [];
    let bestEdge = adj[0];
    for (const a of adj) {
      if (!bestEdge || a.edge.width > bestEdge.edge.width) bestEdge = a;
    }
    const basePose = bestEdge ? this.net.sampleDirected(bestEdge, 0, 0) : { x: cn.x, y: cn.y, heading: 0 };
    const h0 = basePose.heading;
    const berthObj =
      (v.heldBerthKey?.startsWith('pier:') ? this.net.pierById.get(v.heldBerthKey.slice(5)) : undefined) ??
      (v.heldBerthKey?.startsWith('wharf:') ? this.net.wharfById.get(v.heldBerthKey.slice(6)) : undefined) ??
      (v.kind === 'vaporetto' ? this.net.canals.piers.find((p) => p.canalNode === v.nodeId) : undefined) ??
      (v.kind === 'cargoBarge' || v.kind === 'wasteBarge'
        ? this.net.canals.wharves.find((w) => w.canalNode === v.nodeId)
        : undefined) ??
      (v.kind === 'gondola' || v.kind === 'traghetto'
        ? this.net.canals.stazi.find((s) => s.canalNode === v.nodeId)
        : undefined);
    const laneSamples = this.nearbyLaneSamples.get(v.nodeId) ?? [];

    const glideChordClear = (cx: number, cy: number): boolean => {
      if (!glideFrom) return true;
      const gdx = cx - glideFrom.x;
      const gdy = cy - glideFrom.y;
      const gd = Math.hypot(gdx, gdy);
      if (gd <= 0.5) return true;
      const gh = Math.atan2(gdy, gdx);
      const steps = Math.max(2, Math.ceil(gd / 3.5));
      for (let k = 1; k < steps; k += 1) {
        const t = k / steps;
        const gx = glideFrom.x + gdx * t;
        const gy = glideFrom.y + gdy * t;
        if (!this.isHullInOpenWater(gx, gy, gh, spec.lengthM, spec.beamM, 0.15)) return false;
        for (const u of this.vessels) {
          if (u.id === v.id) continue;
          const su = specFor(u.kind);
          if (Math.abs(gx - u.x) > 32 || Math.abs(gy - u.y) > 32) continue;
          if (hullsOverlap(gx, gy, gh, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.2)) {
            return false;
          }
        }
      }
      return true;
    };

    const isClear = (cx: number, cy: number, ch: number, checkLanes: boolean, checkWater: boolean, checkChord = Boolean(glideFrom)): boolean => {
      if (checkWater && !this.isHullInOpenWater(cx, cy, ch, spec.lengthM, spec.beamM, 0.2)) return false;
      if (!this.isHullClearOfBridges(cx, cy, ch, spec.lengthM, spec.beamM, spec.airDraftM)) return false;
      for (const u of this.vessels) {
        if (u.id === v.id) continue;
        const su = specFor(u.kind);
        if (Math.abs(cx - u.x) > 36 || Math.abs(cy - u.y) > 36) continue;
        if (hullsOverlap(cx, cy, ch, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.45)) {
          return false;
        }
      }
      if (checkLanes) {
        for (const ls of laneSamples) {
          if (Math.abs(cx - ls.x) > 32 || Math.abs(cy - ls.y) > 32) continue;
          if (hullsOverlap(cx, cy, ch, spec.lengthM, spec.beamM, ls.x, ls.y, ls.h, ls.len, ls.beam, 0.45)) {
            return false;
          }
        }
      }
      if (checkChord && !glideChordClear(cx, cy)) return false;
      return true;
    };

    // Build candidate berth poses following curved incident edges AND radial pockets around the current quay,
    // strictly inside the 96 m radius covered by `nearbyLaneSamples` so no berth ever lands blind on a lane (F0, F1, F32).
    const candidates: { x: number; y: number; h: number; score: number }[] = [];
    const targetX = berthObj ? berthObj.x : cn.x;
    const targetY = berthObj ? berthObj.y : cn.y;
    const nearCur = v.kind === 'waterTaxi' && !berthObj && Math.hypot(v.x - cn.x, v.y - cn.y) < 35;
    const addCand = (x: number, y: number, h: number): void => {
      if (Math.hypot(x - cn.x, y - cn.y) > 62) return;
      const distTarget = Math.hypot(x - targetX, y - targetY);
      if (berthObj && (v.kind === 'vaporetto' || v.kind === 'cargoBarge' || v.kind === 'wasteBarge') && distTarget > 38) return;
      const score = glideFrom
        ? Math.hypot(x - glideFrom.x, y - glideFrom.y)
        : nearCur
          ? distTarget * 0.45 + Math.hypot(x - v.x, y - v.y) * 0.55
          : distTarget;
      candidates.push({ x, y, h, score });
    };

    const laneOff = bestEdge ? this.starboardOf(bestEdge) : 0;
    const minLat = laneOff + spec.beamM * 0.5 + 2.4;
    const latSteps = [minLat, minLat + 2.5, minLat + 5.5, minLat + 9.5, minLat + 14.5, minLat + 21.0];
    const longStep = spec.lengthM + 2.5;

    // 1. Curved bank-following berth slots along incident edges (exact proven off-fairway spacing!)
    for (const a of adj) {
      const aLane = this.starboardOf(a);
      const aMinLat = aLane + spec.beamM * 0.5 + 2.4;
      for (const lat of [aMinLat, aMinLat + 3.0, aMinLat + 7.0, aMinLat + 12.5, aMinLat + 19.0]) {
        for (const side of [1, -1]) {
          for (let s = 0; s <= Math.min(a.edge.length, 55); s += Math.max(7, longStep * 0.5)) {
            const p = this.net.sampleDirected(a, s, side * lat);
            addCand(p.x, p.y, p.heading);
          }
        }
      }
    }
    // 2. Straight tangent + radial bankside pockets near node (handles wide basins, junctions & spur tips)
    const tx = Math.cos(h0);
    const ty = Math.sin(h0);
    const nx = Math.sin(h0);
    const ny = -Math.cos(h0);
    for (const lat of latSteps) {
      for (const side of [1, -1]) {
        for (const k of [0, 1, -1, 2, -2]) {
          addCand(cn.x + nx * side * lat + tx * k * longStep, cn.y + ny * side * lat + ty * k * longStep, h0);
        }
      }
    }
    // 3. Quay-tip perpendicular/parallel open-water mooring slots right beside the pontoon
    if (berthObj) {
      for (const ang of [h0, h0 + Math.PI * 0.5, h0 + Math.PI * 0.25, h0 - Math.PI * 0.25]) {
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const pax = Math.sin(ang);
        const pay = -Math.cos(ang);
        for (const dLat of [0, 3, -3, 6, -6, 10, -10, 14, -14, 18, -18]) {
          for (const dLong of [0, 6, -6, 12, -12, 18, -18]) {
            addCand(berthObj.x + pax * dLat + ca * dLong, berthObj.y + pay * dLat + sa * dLong, ang);
          }
        }
      }
    }

    candidates.sort((a, b) => a.score - b.score);

    // Pass 1 (strictest): full hull in open water + clear of ALL passing canal lanes, bridges AND all other vessels
    for (const c of candidates) {
      if (isClear(c.x, c.y, c.h, true, true)) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    if (glideFrom) {
      // If no straight-chord berth fit in Pass 1, retry Pass 1 without chord restriction before Pass 1b
      for (const c of candidates) {
        if (isClear(c.x, c.y, c.h, true, true, false)) {
          v.x = c.x;
          v.y = c.y;
          v.heading = c.h;
          return;
        }
      }
    }
    // Pass 1b (fine 2 m open-water search BEFORE any partial-dry fallback so tight basins like Guglie node 68 stay 100% wet, F0!):
    const searchHeadings: number[] = [h0, h0 + Math.PI * 0.5];
    for (const a of adj) {
      const ah = this.net.sampleDirected(a, 0, 0).heading;
      if (searchHeadings.every((eh) => Math.abs(angleDiff(eh, ah)) > 0.15 && Math.abs(angleDiff(eh, ah + Math.PI)) > 0.15)) {
        searchHeadings.push(ah);
      }
    }
    const fallbackCands: { x: number; y: number; h: number; score: number }[] = [];
    const maxDistObj = berthObj && (v.kind === 'vaporetto' || v.kind === 'cargoBarge' || v.kind === 'wasteBarge') ? 46 : Infinity;
    for (let dx = -46; dx <= 46; dx += 2) {
      for (let dy = -46; dy <= 46; dy += 2) {
        if (dx * dx + dy * dy > 48 * 48) continue;
        const x = cn.x + dx;
        const y = cn.y + dy;
        const dt = Math.hypot(x - targetX, y - targetY);
        if (dt > maxDistObj) continue;
        if (!this.isPointInOpenWater(x, y, 0.1)) continue;
        for (let hi = 0; hi < searchHeadings.length; hi += 1) {
          fallbackCands.push({ x, y, h: searchHeadings[hi], score: dt + hi * 0.35 });
        }
      }
    }
    fallbackCands.sort((a, b) => a.score - b.score);
    for (const c of fallbackCands) {
      if (isClear(c.x, c.y, c.h, true, true)) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    // Pass 2: center in open water + zero building/bridge overlap + ALWAYS clear of ALL passing lanes & vessels!
    for (const c of candidates) {
      if (
        this.isPointInOpenWater(c.x, c.y, 0.1) &&
        this.isHullClearOfBuildings(c.x, c.y, c.h, spec.lengthM, spec.beamM, 0.1) &&
        isClear(c.x, c.y, c.h, true, false)
      ) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    for (const c of fallbackCands) {
      if (
        this.isPointInOpenWater(c.x, c.y, 0.1) &&
        this.isHullClearOfBuildings(c.x, c.y, c.h, spec.lengthM, spec.beamM, 0.1) &&
        isClear(c.x, c.y, c.h, true, false)
      ) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    // Pass 3 (dead-end spur/stazio tips only — no through traffic): full hull in open water + clear of all vessels
    if (adj.length === 1) {
      for (const c of candidates) {
        if (isClear(c.x, c.y, c.h, false, true)) {
          v.x = c.x;
          v.y = c.y;
          v.heading = c.h;
          return;
        }
      }
    }
    // Pass 4 (through-canal safety net — NEVER block passing lanes!): zero building overlap + clear of lanes & vessels
    for (const c of candidates) {
      if (
        this.isHullClearOfBuildings(c.x, c.y, c.h, spec.lengthM, spec.beamM, 0.15) &&
        isClear(c.x, c.y, c.h, true, false)
      ) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    // Pass 5 (last resort): center in open water + zero building overlap + clear of all other vessels
    for (const c of candidates) {
      if (
        this.isPointInOpenWater(c.x, c.y, 0.05) &&
        this.isHullClearOfBuildings(c.x, c.y, c.h, spec.lengthM, spec.beamM, 0.1) &&
        isClear(c.x, c.y, c.h, false, false)
      ) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    v.x = cn.x;
    v.y = cn.y;
    v.heading = h0;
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

  /** True iff any vessel currently holding `edgeId`'s rio lock plans a 180° U-turn back onto `edgeId`. */
  private rioHasUturningHolder(edgeId: number, excludeVesselId: number): boolean {
    const lock = this.rioLocks.get(edgeId);
    if (!lock) return false;
    for (const hid of lock.holders) {
      if (hid === excludeVesselId) continue;
      const u = this.vesselById.get(hid);
      if (u && u.routeIndex + 1 < u.route.length && u.route[u.routeIndex + 1].edgeId === edgeId) return true;
    }
    return false;
  }

  private acquireRioLock(v: Vessel, de: DirectedEdge): boolean {
    if (!this.isSingleDir(de.edge)) return true;
    const dir: 1 | -1 = de.reversed ? -1 : 1;
    const lock = this.rioLocks.get(de.edgeId);
    if (!lock) {
      this.rioLocks.set(de.edgeId, { dir, holders: new Set([v.id]) });
      v.heldRioEdge = de.edgeId;
      return true;
    }
    if (lock.dir === dir) {
      if (this.rioHasUturningHolder(de.edgeId, v.id)) return false;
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

  private enqueueBerthWaiter(v: Vessel, key: string): void {
    let q = this.berthWaiters.get(key);
    if (!q) {
      q = [];
      this.berthWaiters.set(key, q);
    }
    if (!q.includes(v.id)) q.push(v.id);
  }

  private removeBerthWaiter(v: Vessel, key: string): void {
    const q = this.berthWaiters.get(key);
    if (!q) return;
    const idx = q.indexOf(v.id);
    if (idx !== -1) q.splice(idx, 1);
  }

  /** Non-locking check: is berth `key` currently available to `v` (respecting FIFO waiter queue)? */
  private isBerthAvailable(v: Vessel, key: string, maxBerths: number): boolean {
    const set = this.berthLocks.get(key);
    if (set?.has(v.id)) return true;
    if ((set?.size ?? 0) >= maxBerths) return false;
    const q = this.berthWaiters.get(key);
    if (q && q.length > 0 && q[0] !== v.id) {
      while (q.length > 0) {
        const front = this.vesselById.get(q[0]);
        const frontBerth = front ? this.berthForVessel(front) : null;
        if (!front || front.state !== 'waiting-berth' || frontBerth?.key !== key) q.shift();
        else break;
      }
      if (q.length > 0 && q[0] !== v.id) return false;
    }
    return true;
  }

  private tryAcquireBerth(v: Vessel, key: string, maxBerths: number): boolean {
    let set = this.berthLocks.get(key);
    if (!set) {
      set = new Set();
      this.berthLocks.set(key, set);
    }
    if (set.has(v.id)) {
      this.removeBerthWaiter(v, key);
      return true;
    }
    if (set.size >= maxBerths) return false;
    // Strict FIFO fairness: if another vessel is already waiting ahead in queue, let it dock first!
    const q = this.berthWaiters.get(key);
    if (q && q.length > 0 && q[0] !== v.id) {
      // Prune stale waiter if it is no longer waiting for this berth
      while (q.length > 0) {
        const front = this.vesselById.get(q[0]);
        const frontBerth = front ? this.berthForVessel(front) : null;
        if (!front || front.state !== 'waiting-berth' || frontBerth?.key !== key) q.shift();
        else break;
      }
      if (q.length > 0 && q[0] !== v.id) return false;
    }
    if (v.heldBerthKey && v.heldBerthKey !== key) this.releaseBerth(v);
    set.add(v.id);
    v.heldBerthKey = key;
    this.removeBerthWaiter(v, key);
    return true;
  }

  /** Tuck a waiting-berth or waiting-rio vessel smoothly off the passing starboard fairway via speed-capped
   *  glide (NEVER teleporting > maxSpeedMs into a waiting pocket, F1, F31, F37). */
  private placeAtWaitingPocket(v: Vessel): boolean {
    if (v.routeIndex >= v.route.length) return false;
    const de = v.route[v.routeIndex];
    const spec = specFor(v.kind);
    const baseLane = this.starboardOf(de);
    const fromSamples = this.nearbyLaneSamples.get(de.from) ?? [];
    const toSamples = this.nearbyLaneSamples.get(de.to) ?? [];
    const laneSamples = fromSamples.length > 0 && toSamples.length > 0 ? [...fromSamples, ...toSamples] : fromSamples.length > 0 ? fromSamples : toSamples;
    const latOffsets = [
      baseLane + spec.beamM * 0.5 + 4.4,
      baseLane + spec.beamM * 0.5 + 9.0,
      baseLane + spec.beamM * 0.5 + 14.5,
      baseLane + spec.beamM * 0.5 + 21.0,
      -(baseLane + spec.beamM * 0.5 + 4.4),
      -(baseLane + spec.beamM * 0.5 + 9.0),
      -(baseLane + spec.beamM * 0.5 + 14.5),
      -(baseLane + spec.beamM * 0.5 + 21.0),
    ];
    let bestPocket: { x: number; y: number; heading: number; dist: number } | null = null;
    for (const lat of latOffsets) {
      for (const ds of [0, -8, 8, -16, 16]) {
        const s = clamp(v.edgeProgressM + ds, 0, de.edge.length);
        const p = this.net.sampleDirected(de, s, lat);
        const dFromNow = Math.hypot(p.x - v.x, p.y - v.y);
        if (dFromNow > 28) continue;
        if (bestPocket && dFromNow >= bestPocket.dist) continue;
        if (!this.isHullInOpenWater(p.x, p.y, p.heading, spec.lengthM, spec.beamM, 0.2)) continue;
        if (!this.isHullClearOfBridges(p.x, p.y, p.heading, spec.lengthM, spec.beamM, spec.airDraftM)) continue;
        // Verify smooth chord from current pose to pocket stays clear of land & bridges
        let chordOk = true;
        if (dFromNow > spec.maxSpeedMs * 0.92) {
          const steps = Math.max(2, Math.ceil(dFromNow / 5));
          for (let k = 1; k < steps; k += 1) {
            const f = k / steps;
            const gx = v.x + (p.x - v.x) * f;
            const gy = v.y + (p.y - v.y) * f;
            if (
              !this.isHullInOpenWater(gx, gy, p.heading, spec.lengthM, spec.beamM, 0.2) ||
              !this.isHullClearOfBridges(gx, gy, p.heading, spec.lengthM, spec.beamM, spec.airDraftM)
            ) {
              chordOk = false;
              break;
            }
          }
        }
        if (!chordOk) continue;
        let clear = true;
        for (const u of this.vessels) {
          if (u.id === v.id) continue;
          const su = specFor(u.kind);
          if (Math.abs(p.x - u.x) > 34 || Math.abs(p.y - u.y) > 34) continue;
          if (hullsOverlap(p.x, p.y, p.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.45)) {
            clear = false;
            break;
          }
        }
        if (!clear) continue;
        for (const ls of laneSamples) {
          if (Math.abs(p.x - ls.x) > 30 || Math.abs(p.y - ls.y) > 30) continue;
          if (hullsOverlap(p.x, p.y, p.heading, spec.lengthM, spec.beamM, ls.x, ls.y, ls.h, ls.len, ls.beam, 0.45)) {
            clear = false;
            break;
          }
        }
        if (clear) {
          bestPocket = { x: p.x, y: p.y, heading: p.heading, dist: dFromNow };
        }
      }
    }
    if (bestPocket) {
      if (bestPocket.dist <= spec.maxSpeedMs * 0.92) {
        v.x = bestPocket.x;
        v.y = bestPocket.y;
        v.heading = bestPocket.heading;
        v.idleGlideTarget = null;
      } else {
        v.idleGlideTarget = { x: bestPocket.x, y: bestPocket.y, heading: bestPocket.heading };
      }
      return true;
    }
    // F37: NEVER teleport to a distant endpoint! Smoothly glide only if near an endpoint.
    const prevNode = v.nodeId;
    if (v.edgeProgressM >= de.edge.length - 30) {
      v.nodeId = de.to;
      this.startBerthGlide(v);
      v.nodeId = prevNode;
      return true;
    } else if (v.edgeProgressM <= 30) {
      this.startBerthGlide(v);
      return true;
    }
    return false;
  }

  /** Group multi-way canal junctions (degree >= 3) into interlocking zones, merging any two
   *  junctions connected by an edge < 44 m so every inter-zone edge holds a full hull outside both boxes (F31). */
  private buildJunctionZones(): void {
    const n = this.net.nodes.length;
    const deg = new Int32Array(n);
    for (let i = 0; i < n; i += 1) deg[i] = (this.net.adj[i] ?? []).length;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i += 1) parent[i] = i;
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r];
      let c = x;
      while (parent[c] !== r) {
        const next = parent[c];
        parent[c] = r;
        c = next;
      }
      return r;
    };
    this.singleDirEdges.clear();
    for (const e of this.net.edges) {
      if (needsSingleDirLock(e) || ((deg[e.a] === 1 || deg[e.b] === 1) && (e.width < 20 || e.length < 55))) {
        this.singleDirEdges.add(e.id);
      }
      if (deg[e.a] >= 3 && deg[e.b] >= 3 && e.length < 52) {
        const ra = find(e.a);
        const rb = find(e.b);
        if (ra !== rb) parent[ra] = rb;
      }
    }
    // Precompute exact geometric safeStopS (incoming) & safeExitS (outgoing) for every degree >= 3 node first,
    // then merge any pair of adjacent junctions whose inter-zone edge violates `safeExitS < safeStopS - 4`
    // (guarantees ZERO hold-and-wait across adjacent junctions, max merged zone size = 2 in Venice, F31!).
    this.edgeSafeStopS.clear();
    this.edgeSafeExitS.clear();
    const deKey = (de: DirectedEdge): number => (de.edgeId << 1) | (de.reversed ? 1 : 0);
    const maxHullFor = (de: DirectedEdge): { len: number; beam: number } =>
      needsSingleDirLock(de.edge) ? { len: 14.5, beam: 3.6 } : { len: 24.0, beam: 4.6 };

    const computeStopExitForNode = (j: number): void => {
      const outs = this.net.adj[j] ?? [];
      const ins: DirectedEdge[] = [];
      for (const o of outs) {
        const rev = (this.net.adj[o.to] ?? []).find((r) => r.edgeId === o.edgeId && r.to === j);
        if (rev) ins.push(rev);
      }
      const armSamples: { edgeId: number; len: number; beam: number; pts: { x: number; y: number; heading: number }[] }[] = [];
      for (const o of outs) {
        const h = maxHullFor(o);
        const pts: { x: number; y: number; heading: number }[] = [];
        for (let s = 0; s <= Math.min(o.edge.length, 58); s += 4) pts.push(this.net.sampleDirected(o, s, this.starboardOf(o)));
        armSamples.push({ edgeId: o.edgeId, len: h.len, beam: h.beam, pts });
      }
      for (const inc of ins) {
        const h = maxHullFor(inc);
        const pts: { x: number; y: number; heading: number }[] = [];
        for (let s = Math.max(0, inc.edge.length - 58); s <= inc.edge.length; s += 4) {
          pts.push(this.net.sampleDirected(inc, s, this.starboardOf(inc)));
        }
        armSamples.push({ edgeId: inc.edgeId, len: h.len, beam: h.beam, pts });
      }
      const disjointFromOtherArms = (edgeId: number, x: number, y: number, heading: number, len: number, beam: number): boolean => {
        for (const arm of armSamples) {
          if (arm.edgeId === edgeId) continue;
          for (const q of arm.pts) {
            if (Math.abs(x - q.x) > 30 || Math.abs(y - q.y) > 30) continue;
            if (hullsOverlap(x, y, heading, len, beam, q.x, q.y, q.heading, arm.len, arm.beam, 1.0)) return false;
          }
        }
        return true;
      };
      for (const inc of ins) {
        const h = maxHullFor(inc);
        let safeS = -1;
        for (let s = Math.max(0, inc.edge.length - 14); s >= 0; s -= 2) {
          const p = this.net.sampleDirected(inc, s, this.starboardOf(inc));
          if (disjointFromOtherArms(inc.edgeId, p.x, p.y, p.heading, h.len, h.beam)) {
            safeS = s;
            break;
          }
        }
        this.edgeSafeStopS.set(deKey(inc), safeS);
      }
      for (const o of outs) {
        const h = maxHullFor(o);
        let safeExit = o.edge.length;
        for (let s = Math.min(o.edge.length, 14); s <= o.edge.length; s += 2) {
          const p = this.net.sampleDirected(o, s, this.starboardOf(o));
          if (disjointFromOtherArms(o.edgeId, p.x, p.y, p.heading, h.len, h.beam)) {
            safeExit = s;
            break;
          }
        }
        this.edgeSafeExitS.set(deKey(o), safeExit);
      }
    };

    for (let j = 0; j < n; j += 1) {
      if (deg[j] >= 3) computeStopExitForNode(j);
    }

    // Merge adjacent deg >= 3 junctions if their connecting edge cannot cleanly separate exit from stop
    for (const e of this.net.edges) {
      if (deg[e.a] >= 3 && deg[e.b] >= 3) {
        const f = (this.net.adj[e.a] ?? []).find((d) => d.edgeId === e.id);
        const r = (this.net.adj[e.b] ?? []).find((d) => d.edgeId === e.id);
        const sf = f ? (this.edgeSafeStopS.get(deKey(f)) ?? 999) : 999;
        const ef = f ? (this.edgeSafeExitS.get(deKey(f)) ?? 0) : 0;
        const sr = r ? (this.edgeSafeStopS.get(deKey(r)) ?? 999) : 999;
        const er = r ? (this.edgeSafeExitS.get(deKey(r)) ?? 0) : 0;
        if (ef >= sf - 4 || er >= sr - 4 || e.length < 52) {
          const ra = find(e.a);
          const rb = find(e.b);
          if (ra !== rb) parent[ra] = rb;
        }
      }
    }

    this.nodeZone = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i += 1) {
      if (deg[i] >= 3) this.nodeZone[i] = find(i);
    }
    // Pull any deg-2 wide-canal node whose entire connecting edge into zone `z` lies inside `z`'s sweep
    // (safeStopS < 2, e.g. Grand Canal edge 35 or San Marco Giudecca approach edge 65) into `z` so waiters
    // NEVER stop inside a zone's sweep radius, then finalize multi-node zone stop/exit lines against ALL zone arms!
    const rebuildMultiNodeZones = (): boolean => {
      const zoneNodes = new Map<number, number[]>();
      for (let i = 0; i < n; i += 1) {
        const z = this.nodeZone[i];
        if (z === -1) continue;
        let list = zoneNodes.get(z);
        if (!list) {
          list = [];
          zoneNodes.set(z, list);
        }
        list.push(i);
      }
      let expanded = false;
      for (const [z, nodes] of zoneNodes) {
        const reach = 58;
        const allOuts: DirectedEdge[] = [];
        const allIns: DirectedEdge[] = [];
        const armSamples: { edgeId: number; len: number; beam: number; pts: { x: number; y: number; heading: number }[] }[] = [];
        for (const j of nodes) {
          const outs = this.net.adj[j] ?? [];
          for (const o of outs) {
            allOuts.push(o);
            const h = maxHullFor(o);
            const pts: { x: number; y: number; heading: number }[] = [];
            for (let s = 0; s <= Math.min(o.edge.length, reach); s += 4) pts.push(this.net.sampleDirected(o, s, this.starboardOf(o)));
            armSamples.push({ edgeId: o.edgeId, len: h.len, beam: h.beam, pts });
            const rev = (this.net.adj[o.to] ?? []).find((r) => r.edgeId === o.edgeId && r.to === j);
            if (rev) {
              allIns.push(rev);
              const hi = maxHullFor(rev);
              const ipts: { x: number; y: number; heading: number }[] = [];
              for (let s = Math.max(0, rev.edge.length - reach); s <= rev.edge.length; s += 4) {
                ipts.push(this.net.sampleDirected(rev, s, this.starboardOf(rev)));
              }
              armSamples.push({ edgeId: rev.edgeId, len: hi.len, beam: hi.beam, pts: ipts });
            }
          }
        }
        const disjointFromZone = (edgeId: number, x: number, y: number, heading: number, len: number, beam: number): boolean => {
          for (const arm of armSamples) {
            if (arm.edgeId === edgeId) continue;
            for (const q of arm.pts) {
              if (Math.abs(x - q.x) > 30 || Math.abs(y - q.y) > 30) continue;
              if (hullsOverlap(x, y, heading, len, beam, q.x, q.y, q.heading, arm.len, arm.beam, 1.0)) return false;
            }
          }
          return true;
        };
        for (const inc of allIns) {
          if (this.nodeZone[inc.from] === z) continue;
          const h = maxHullFor(inc);
          let safeS = -1;
          for (let s = Math.max(0, inc.edge.length - 14); s >= 0; s -= 2) {
            const p = this.net.sampleDirected(inc, s, this.starboardOf(inc));
            if (disjointFromZone(inc.edgeId, p.x, p.y, p.heading, h.len, h.beam)) {
              safeS = s;
              break;
            }
          }
          this.edgeSafeStopS.set(deKey(inc), safeS);
          if (safeS < 2 && deg[inc.from] === 2 && this.nodeZone[inc.from] === -1) {
            this.nodeZone[inc.from] = z;
            expanded = true;
          }
        }
        for (const o of allOuts) {
          if (this.nodeZone[o.to] === z) continue;
          const h = maxHullFor(o);
          let safeExit = o.edge.length;
          for (let s = Math.min(o.edge.length, 14); s <= o.edge.length; s += 2) {
            const p = this.net.sampleDirected(o, s, this.starboardOf(o));
            if (disjointFromZone(o.edgeId, p.x, p.y, p.heading, h.len, h.beam)) {
              safeExit = s;
              break;
            }
          }
          this.edgeSafeExitS.set(deKey(o), safeExit);
        }
      }
      return expanded;
    };
    for (let pass = 0; pass < 3; pass += 1) {
      if (!rebuildMultiNodeZones()) break;
    }
  }

  /** First route edge starting at `startIdx` that exits `zoneId` (skips internal edges of a 2-node merged zone). */
  private zoneExitEdge(v: Vessel, startIdx: number, zoneId: number): DirectedEdge | null {
    return this.zoneExitEdgeOfRoute(v.route, startIdx, zoneId);
  }

  private zoneExitEdgeOfRoute(route: DirectedEdge[], startIdx: number, zoneId: number): DirectedEdge | null {
    for (let i = startIdx; i < route.length; i += 1) {
      const re = route[i];
      if (this.nodeZone[re.to] !== zoneId) return re;
    }
    return null;
  }

  /** Determine junction zone & exit edge required before casting off from `v.nodeId` onto `route[0]`.
   *  Includes short dead-end quay spurs / short rii (`safeStopS < 2`) whose entire length lies inside `route[0].to`'s sweep! */
  private launchJunctionFor(v: Vessel, route: DirectedEdge[]): { zoneId: number; exitDe: DirectedEdge | null } {
    if (route.length === 0) return { zoneId: -1, exitDe: null };
    let zoneId = this.nodeZone[v.nodeId];
    if (zoneId !== -1) return { zoneId, exitDe: this.zoneExitEdgeOfRoute(route, 0, zoneId) };
    const stopS0 = this.edgeSafeStopS.get(this.deKey(route[0]));
    if (stopS0 !== undefined && stopS0 < 2 && this.nodeZone[route[0].to] !== -1) {
      zoneId = this.nodeZone[route[0].to];
      return { zoneId, exitDe: this.zoneExitEdgeOfRoute(route, 1, zoneId) };
    }
    return { zoneId: -1, exitDe: route[0] };
  }

  private deKey(de: DirectedEdge): number {
    return (de.edgeId << 1) | (de.reversed ? 1 : 0);
  }

  private isSingleDir(edge: CanalEdge): boolean {
    return this.singleDirEdges.has(edge.id);
  }

  private releaseJunction(v: Vessel): void {
    if (v.heldJunctionZone === -1) return;
    const set = this.junctionLocks.get(v.heldJunctionZone);
    if (set) {
      set.delete(v.id);
      if (set.size === 0) this.junctionLocks.delete(v.heldJunctionZone);
    }
    v.heldJunctionZone = -1;
  }

  private enqueueJunctionWaiter(v: Vessel, zoneId: number): void {
    let q = this.junctionWaiters.get(zoneId);
    if (!q) {
      q = [];
      this.junctionWaiters.set(zoneId, q);
    }
    if (q.includes(v.id)) return;
    // Vessels draining a single-direction rio/spur OR departing a pier with another boat waiting in `berthWaiters`
    // get priority over fresh waiters (< 15 s); a vessel departing a dead-end quay spur tip ALSO goes ahead of
    // any boat waiting to ENTER that exact same spur (single total order in `junctionWaiters`, zero cycles!).
    const exitingSpurTip = v.state === 'docked' && (this.net.adj[v.nodeId]?.length ?? 0) === 1;
    const urgentExit =
      exitingSpurTip ||
      v.heldRioEdge !== -1 ||
      (v.state === 'docked' &&
        ((v.heldBerthKey !== null && (this.berthWaiters.get(v.heldBerthKey)?.length ?? 0) > 0) ||
          (v.kind === 'vaporetto' && v.waitSeconds >= 12)));
    if (urgentExit) {
      let insertAt = 0;
      while (insertAt < q.length) {
        const w = this.vesselById.get(q[insertAt]);
        if (!w) {
          insertAt += 1;
          continue;
        }
        // If `v` is departing a dead-end quay spur tip and `w` wants to ENTER that exact spur tip, `v` goes FIRST
        // unless `w` has already waited >= 90 s (prevents sequential departures starving an inbound boat) AND `v`
        // does not hold a berth `w` needs!
        const vBlocksWBerth = v.heldBerthKey !== null && (this.berthWaiters.get(v.heldBerthKey)?.includes(w.id) ?? false);
        if (
          exitingSpurTip &&
          w.state === 'underway' &&
          w.routeIndex + 1 < w.route.length &&
          w.route[w.routeIndex + 1].to === v.nodeId &&
          (vBlocksWBerth || w.stallSeconds < 90)
        ) {
          break;
        }
        const wUrgent =
          w.heldRioEdge !== -1 ||
          (w.state === 'docked' && ((this.net.adj[w.nodeId]?.length ?? 0) === 1 || (w.heldBerthKey !== null && (this.berthWaiters.get(w.heldBerthKey)?.length ?? 0) > 0)));
        if (w.stallSeconds >= 15 || w.waitSeconds >= 15 || wUrgent) insertAt += 1;
        else break;
      }
      q.splice(insertAt, 0, v.id);
    } else {
      q.push(v.id);
    }
  }

  private removeJunctionWaiter(v: Vessel, zoneId: number): void {
    const q = this.junctionWaiters.get(zoneId);
    if (!q) return;
    const idx = q.indexOf(v.id);
    if (idx !== -1) q.splice(idx, 1);
  }

  /** Sample remaining 2D poses of `v` from its current position until it exits `zoneId`. */
  private sweptZonePoses(v: Vessel, zoneId: number): { x: number; y: number; heading: number }[] {
    const pts: { x: number; y: number; heading: number }[] = [];
    if (v.route.length === 0) return pts;
    const startIdx = v.state === 'docked' ? 0 : v.routeIndex;
    const startS = v.state === 'docked' ? 0 : v.edgeProgressM;
    for (let idx = startIdx; idx < v.route.length; idx += 1) {
      const re = v.route[idx];
      const s0 = idx === startIdx ? startS : 0;
      const exiting = this.nodeZone[re.to] !== zoneId;
      const sEnd = exiting
        ? Math.min(re.edge.length, this.edgeSafeExitS.get(this.deKey(re)) ?? 36)
        : re.edge.length;
      const lat = this.starboardOf(re);
      for (let s = s0; s < sEnd; s += 6) pts.push(this.net.sampleDirected(re, s, lat));
      pts.push(this.net.sampleDirected(re, Math.max(s0, sEnd), lat));
      if (exiting) break;
    }
    return pts;
  }

  /** Return true iff `v`'s remaining swept path through `zoneId` conflicts geometrically with `u`'s.
   *  Non-conflicting movements (e.g. opposite Grand Canal lanes 16 m apart, or same-lane convoys) pass in parallel! */
  private pathsConflictInZone(v: Vessel, u: Vessel, zoneId: number): boolean {
    const vStart = v.state === 'docked' ? 0 : v.routeIndex;
    const uStart = u.state === 'docked' ? 0 : u.routeIndex;
    const vDe = vStart < v.route.length ? v.route[vStart] : null;
    const uDe = uStart < u.route.length ? u.route[uStart] : null;
    const vExit = this.zoneExitEdge(v, vStart, zoneId);
    const uExit = this.zoneExitEdge(u, uStart, zoneId);
    // Safe same-lane convoy: `u` is ahead of `v` on the EXACT SAME incoming directed edge heading to the same exit,
    // AND the junction turn is gentle (< 0.7 rad) so the follower cannot cut across an acute inside corner into `u`!
    if (vDe && uDe && vDe.edgeId === uDe.edgeId && vDe.reversed === uDe.reversed) {
      const sameExit =
        (vExit === null && uExit === null) ||
        (vExit !== null && uExit !== null && vExit.edgeId === uExit.edgeId && vExit.reversed === uExit.reversed);
      let gentleTurn = true;
      if (vExit) {
        const inEnd = this.net.sampleDirected(vDe, vDe.edge.length, this.starboardOf(vDe));
        const outStart = this.net.sampleDirected(vExit, 0, this.starboardOf(vExit));
        gentleTurn = Math.abs(angleDiff(inEnd.heading, outStart.heading)) < 0.7;
      }
      if (sameExit && gentleTurn && u.state === 'underway' && (v.state === 'docked' || u.edgeProgressM > v.edgeProgressM)) {
        return false;
      }
    }
    const sv = specFor(v.kind);
    const su = specFor(u.kind);
    const vPts = this.sweptZonePoses(v, zoneId);
    const uPts = this.sweptZonePoses(u, zoneId);
    for (const p of vPts) {
      for (const q of uPts) {
        if (Math.abs(p.x - q.x) > 30 || Math.abs(p.y - q.y) > 30) continue;
        if (hullsOverlap(p.x, p.y, p.heading, sv.lengthM, sv.beamM, q.x, q.y, q.heading, su.lengthM, su.beamM, 1.2)) {
          return true;
        }
      }
    }
    return false;
  }

  private canEnterExit(v: Vessel, exitDe: DirectedEdge | null): boolean {
    if (!exitDe) return true;
    if (!this.isLaneEntryClear(v, exitDe)) return false;
    if (this.isSingleDir(exitDe.edge)) {
      const lock = this.rioLocks.get(exitDe.edgeId);
      const dir: 1 | -1 = exitDe.reversed ? -1 : 1;
      if (lock && lock.dir !== dir && !(lock.holders.size === 1 && lock.holders.has(v.id))) return false;
      if (lock && lock.dir === dir && this.rioHasUturningHolder(exitDe.edgeId, v.id)) return false;
    }
    // Verify `v` will not stall behind a leader inside `edgeSafeExitS(exitDe)`:
    // - On long edges (`stopS - exitClearS >= hullGap`), only stopped/slow leaders can trap `v` inside the exit.
    // - On short inter-zone edges (e.g. `edge 37` between zones 37 & 38), ANY leader ahead before `minLeaderS`
    //   could stop at the next junction's `stopS` and trap `v` holding `zoneId` (eliminates 2-node hold-and-wait, F31!).
    const specV = specFor(v.kind);
    const exitClearS = this.edgeSafeExitS.get(this.deKey(exitDe)) ?? Math.min(exitDe.edge.length, specV.lengthM + 6);
    const exitStopS = this.edgeSafeStopS.get(this.deKey(exitDe));
    for (const u of this.vessels) {
      if (u.id === v.id || (u.state !== 'underway' && u.state !== 'waiting-rio') || u.routeIndex >= u.route.length) continue;
      const uDe = u.route[u.routeIndex];
      if (uDe.edgeId !== exitDe.edgeId || uDe.reversed !== exitDe.reversed) continue;
      const hullGap = (specV.lengthM + specFor(u.kind).lengthM) * 0.5 + 3.5;
      const uWillStopAhead = this.nodeZone[exitDe.to] === -1 || u.heldJunctionZone !== this.nodeZone[exitDe.to];
      const shortPocket = exitStopS !== undefined && exitStopS < exitClearS + hullGap && uWillStopAhead;
      const stoppedOrSlow = u.state === 'waiting-rio' || u.stallSeconds > 0 || u.groundSpeedMs < 0.4;
      if (!shortPocket && !stoppedOrSlow) continue;
      const minLeaderS = exitClearS + hullGap;
      if (u.edgeProgressM < minLeaderS) return false;
    }
    return true;
  }

  /** Acquire swept-path transit right through multi-way junction zone `zoneId`: non-conflicting movements pass
   *  in parallel while crossing movements serialize cleanly with FIFO anti-starvation & exit verification (F31). */
  private tryAcquireJunction(v: Vessel, zoneId: number, exitDe: DirectedEdge | null): boolean {
    if (zoneId === -1) return true;
    if (v.heldJunctionZone === zoneId) {
      this.removeJunctionWaiter(v, zoneId);
      return true;
    }
    // Don't Block the Box: verify exit lane entry & rio direction before entering the junction box!
    if (!this.canEnterExit(v, exitDe)) {
      this.enqueueJunctionWaiter(v, zoneId);
      return false;
    }
    let holders = this.junctionLocks.get(zoneId);
    if (holders && holders.size > 0) {
      for (const hid of [...holders]) {
        if (hid === v.id) continue;
        const hV = this.vesselById.get(hid);
        if (!hV || hV.heldJunctionZone !== zoneId || (hV.state !== 'underway' && hV.state !== 'waiting-rio')) {
          holders.delete(hid);
          continue;
        }
        if (this.pathsConflictInZone(v, hV, zoneId)) {
          this.enqueueJunctionWaiter(v, zoneId);
          return false;
        }
      }
    }
    // FIFO anti-starvation: never let a conflicting movement cut ahead of an earlier waiter!
    const q = this.junctionWaiters.get(zoneId);
    if (q && q.length > 0 && q[0] !== v.id) {
      for (let i = q.length - 1; i >= 0; i -= 1) {
        const wv = this.vesselById.get(q[i]);
        let stillWaitingForZone = false;
        if (wv && wv.heldJunctionZone !== zoneId) {
          if (wv.state === 'underway' && wv.routeIndex < wv.route.length) {
            const wDe = wv.route[wv.routeIndex];
            const wStop = this.edgeSafeStopS.get(this.deKey(wDe)) ?? 0;
            stillWaitingForZone = this.nodeZone[wDe.to] === zoneId && wv.edgeProgressM >= Math.max(0, wStop - 4.0);
          } else if (wv.state === 'docked' && wv.dwellRemainingS <= 0 && wv.route.length > 0) {
            stillWaitingForZone = this.launchJunctionFor(wv, wv.route).zoneId === zoneId;
          }
        }
        if (!stillWaitingForZone) q.splice(i, 1);
      }
      for (const wid of q) {
        if (wid === v.id) break;
        const wv = this.vesselById.get(wid);
        if (!wv || !this.pathsConflictInZone(v, wv, zoneId)) continue;
        // Skip a docked earlier waiter if its launch lane is blocked by a non-holder (e.g. a waiting-rio craft
        // that must move out of its way first); if blocked by an active holder clearing out, keep its FIFO place!
        if (wv.state === 'docked' && wv.route.length > 0) {
          const bId = this.findLaneEntryBlocker(wv, wv.route[0]);
          if (bId !== -1 && !holders?.has(bId)) continue;
        }
        const wExit =
          wv.state === 'docked'
            ? this.zoneExitEdge(wv, 0, zoneId)
            : this.zoneExitEdge(wv, wv.routeIndex + 1, zoneId);
        // Never let a waiter blocked by an opposing single-direction rio lock starve the boat draining that rio!
        if (wExit && this.isSingleDir(wExit.edge)) {
          const rLock = this.rioLocks.get(wExit.edgeId);
          const rDir: 1 | -1 = wExit.reversed ? -1 : 1;
          if (rLock && rLock.dir !== rDir && !(rLock.holders.size === 1 && rLock.holders.has(wv.id))) continue;
        }
        // If `wv` has already waited >= 15 s and its exit is NOT stuck on an opposing rio or a long-stalled craft
        // (>= 25 s), reserve the next turn for `wv` even while a moving craft clears `wExit` (prevents smaller craft
        // from repeatedly cutting ahead of 24 m vaporetti waiting on `edge 37`, F31!).
        const wLongWaiting = wv.stallSeconds >= 15 || wv.waitSeconds >= 15;
        if (wLongWaiting) {
          let wExitHardBlocked = false;
          if (wExit) {
            for (const u of this.vessels) {
              if (u.id === wv.id || u.routeIndex >= u.route.length) continue;
              const uDe = u.route[u.routeIndex];
              if (uDe.edgeId === wExit.edgeId && uDe.reversed === wExit.reversed && (u.stallSeconds >= 25 || u.state === 'waiting-rio')) {
                wExitHardBlocked = true;
                break;
              }
            }
          }
          if (!wExitHardBlocked) {
            this.enqueueJunctionWaiter(v, zoneId);
            return false;
          }
        }
        // If `zoneId` still has active holders clearing out, NEVER let a new conflicting convoy cut ahead of `wv`!
        if (holders && holders.size > 0 && (wv.stallSeconds >= 6 || wv.waitSeconds >= 6)) {
          this.enqueueJunctionWaiter(v, zoneId);
          return false;
        }
        if (!this.canEnterExit(wv, wExit)) continue;
        this.enqueueJunctionWaiter(v, zoneId);
        return false;
      }
    }
    // Hold at most ONE junction zone at a time
    if (v.heldJunctionZone !== -1 && v.heldJunctionZone !== zoneId) this.releaseJunction(v);
    if (!holders) {
      holders = new Set();
      this.junctionLocks.set(zoneId, holders);
    }
    holders.add(v.id);
    v.heldJunctionZone = zoneId;
    this.removeJunctionWaiter(v, zoneId);
    return true;
  }

  private enterWaitingBerth(v: Vessel, berthKey: string): void {
    this.releaseJunction(v);
    this.enqueueBerthWaiter(v, berthKey);
    v.idleGlideTarget = null;
    v.mergingOntoLane = false;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    v.state = 'waiting-berth';
    v.waitSeconds = 0;
    v.stallSeconds = 0;
    this.placeAtWaitingPocket(v);
  }

  private starboardOf(de: DirectedEdge): number {
    return needsSingleDirLock(de.edge) ? 0 : Math.min(8.5, de.edge.width * 0.5 * CONFIG.marine.laneOffsetFraction);
  }

  /** Find any vessel blocking entry onto directed edge `de` at s = 0 (-1 if clear; checks ALL vessel states!). */
  private findLaneEntryBlocker(v: Vessel, de: DirectedEdge): number {
    const specV = specFor(v.kind);
    const entryPose = this.net.sampleDirected(de, 0, this.starboardOf(de));
    const vDe = v.state === 'underway' && v.routeIndex < v.route.length ? v.route[v.routeIndex] : null;
    for (const u of this.vessels) {
      if (u.id === v.id) continue;
      const specU = specFor(u.kind);
      let sameLaneBehind = false;
      if (u.state === 'underway' && u.routeIndex < u.route.length) {
        const uDe = u.route[u.routeIndex];
        if (uDe.edgeId === de.edgeId && uDe.reversed === de.reversed) {
          const minClear = (specV.lengthM + specU.lengthM) * 0.5 + 2.5;
          if (u.edgeProgressM < minClear) return u.id;
        }
        if (vDe && uDe.edgeId === vDe.edgeId && uDe.reversed === vDe.reversed && u.edgeProgressM < v.edgeProgressM) {
          sameLaneBehind = true;
        }
      }
      if (Math.abs(entryPose.x - u.x) > 34 || Math.abs(entryPose.y - u.y) > 34) continue;
      const margin = sameLaneBehind ? 0.02 : u.state === 'docked' || u.state === 'idle' ? 0.1 : 0.4;
      if (hullsOverlap(entryPose.x, entryPose.y, entryPose.heading, specV.lengthM, specV.beamM, u.x, u.y, u.heading, specU.lengthM, specU.beamM, margin)) {
        return u.id;
      }
    }
    return -1;
  }

  private isLaneEntryClear(v: Vessel, de: DirectedEdge): boolean {
    return this.findLaneEntryBlocker(v, de) === -1;
  }

  /** Atomically back a vessel (and any stopped same-lane followers, up to depth 6) astern by `backStep` m
   *  to break crossing locks without ever creating a hull overlap. */
  private tryBackAstern(v: Vessel, backStep: number, maxDepth = 6): boolean {
    if (v.routeIndex >= v.route.length) return false;
    const baseDe = v.route[v.routeIndex];
    // Collect the same-lane chain of vessels that need to back up together (preserving full longitudinal + OBB clearance!)
    const chain: { vessel: Vessel; nextProg: number; x: number; y: number; heading: number }[] = [];
    const chainIds = new Set<number>();
    let cur: Vessel | null = v;
    for (let depth = 0; depth < maxDepth && cur; depth += 1) {
      if (cur.edgeProgressM <= 0.15) return false;
      const curDe = cur.route[cur.routeIndex];
      const nextProg = Math.max(0, cur.edgeProgressM - backStep);
      const backPose = this.net.sampleDirected(curDe, nextProg, this.starboardOf(curDe));
      chain.push({ vessel: cur, nextProg, x: backPose.x, y: backPose.y, heading: backPose.heading });
      chainIds.add(cur.id);

      const specC = specFor(cur.kind);
      let nextBlocker: Vessel | null = null;
      for (const other of this.vessels) {
        if (chainIds.has(other.id)) continue;
        const so = specFor(other.kind);
        const oDe = other.routeIndex < other.route.length ? other.route[other.routeIndex] : null;
        const sameLaneBehind =
          (other.state === 'underway' || other.state === 'waiting-berth' || other.state === 'waiting-rio') &&
          oDe !== null &&
          oDe.edgeId === baseDe.edgeId &&
          oDe.reversed === baseDe.reversed &&
          other.edgeProgressM < cur.edgeProgressM;
        const tooCloseSameLane =
          sameLaneBehind && nextProg - other.edgeProgressM < (specC.lengthM + so.lengthM) * 0.5 + 1.8;
        // Use strict 0.95 m margin for same-lane followers behind our stern, and 0.05 m physical margin for
        // non-same-lane craft so backing AWAY from a crossing bow is never blocked by a 0.95 m lookout bubble!
        const obbMargin = sameLaneBehind ? 0.95 : 0.05;
        const obbHit = hullsOverlap(
          backPose.x,
          backPose.y,
          backPose.heading,
          specC.lengthM,
          specC.beamM,
          other.x,
          other.y,
          other.heading,
          so.lengthM,
          so.beamM,
          obbMargin,
        );
        if (tooCloseSameLane || obbHit) {
          // Only chain through an underway follower on the exact same directed lane
          if (sameLaneBehind && other.state === 'underway') {
            if (!nextBlocker || other.edgeProgressM > nextBlocker.edgeProgressM) {
              nextBlocker = other;
            }
            continue;
          }
          // Blocked by a stationary or non-chain vessel: abort cleanly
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
        if (hullsOverlap(a.x, a.y, a.heading, sa.lengthM, sa.beamM, b.x, b.y, b.heading, sb.lengthM, sb.beamM, 0.25)) {
          return false;
        }
      }
    }

    // Commit atomic chain-astern step
    for (const item of chain) {
      item.vessel.edgeProgressM = item.nextProg;
      item.vessel.x = item.x;
      item.vessel.y = item.y;
      item.vessel.heading = item.heading;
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
      if (u.id === v.id) continue;
      if (Math.abs(nx - u.x) > 34 || Math.abs(ny - u.y) > 34) continue;
      const specU = specFor(u.kind);
      // Always prevent literal physical hull overlap against EVERY vessel in ANY state (F1)!
      if (hullsOverlap(nx, ny, nHeading, specV.lengthM, specV.beamM, u.x, u.y, u.heading, specU.lengthM, specU.beamM, 0.05)) {
        return u.id;
      }
      if (u.state !== 'underway') continue;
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

  /** Uncheatable schedule-completion clock: ticks every second on every ACTV vaporetto across ALL states
   *  (including slow crawls / 1-tick micro-moves!) and resets ONLY in completeArrival on a real pier call (F4). */
  private tickVaporettoScheduleClock(v: Vessel, dt: number): void {
    if (v.kind !== 'vaporetto') return;
    v.sinceLastCallS += dt;
    if (v.sinceLastCallS >= v.expectedLegBudgetS + 240) {
      v.sinceLastCallS -= 240;
      const lk = v.line ?? '1';
      this.totalActvScheduledCalls += 1;
      this.actvScheduledByLine.set(lk, (this.actvScheduledByLine.get(lk) ?? 0) + 1);
    }
  }

  step(timeS: number, secondsOfDay: number, dt: number, tide: TideSim): void {
    this.lastLagoonLevelM = tide.lagoonLevelM;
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
      if (v.kind === 'vaporetto') this.tickVaporettoScheduleClock(v, dt);

      // ---- Idle / Docked craft ------------------------------------------------------------
      if (v.state === 'idle' || v.state === 'docked') {
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = Math.max(0, v.wakeIntensity - dt * 0.4);
        const phase = timeS * 1.6 + v.id * 1.9;
        v.heaveM = Math.sin(phase) * tide.waveHeightM * 0.25;
        v.rollRad = Math.cos(phase * 0.9) * tide.waveHeightM * 0.08;
        v.pitchRad = 0;

        // F34/F37: Smoothly finish mooring / waiting-pocket glide at <= 0.92 * maxSpeedMs
        this.stepIdleGlide(v, dt, tide.lagoonLevelM);

        if (v.state === 'idle') continue;

        // Brisk turnaround when another craft is already queued off our pier/wharf berth OR quay spur junction (F31)
        if (v.heldBerthKey !== null) {
          let queued = (this.berthWaiters.get(v.heldBerthKey)?.length ?? 0) >= 1;
          if (!queued && v.kind === 'vaporetto') {
            const adjN = this.net.adj[v.nodeId];
            if (adjN && adjN.length === 1) {
              const jz = this.nodeZone[adjN[0].to];
              if (jz !== -1 && (this.junctionWaiters.get(jz)?.length ?? 0) >= 1) queued = true;
            }
          }
          if (queued) {
            const capDwell = v.kind === 'vaporetto' ? 4 : 25;
            if (v.dwellRemainingS > capDwell) v.dwellRemainingS = capDwell;
          }
        }
        v.dwellRemainingS -= dt;
        if (v.dwellRemainingS > 0) continue;

        // Gondolas rest late at night (23:30–08:30) or in heavy storms ONLY once back at their home stazio;
        // keep 1 gondola actually docked at its home stazio for real visitor hails while displaced gondolas return immediately (F13)!
        if (v.kind === 'gondola' && v.bookedPersonId === null) {
          const homeStazio = this.net.stazioById.get(v.homeId);
          const atHome = !homeStazio || v.nodeId === homeStazio.canalNode;
          if (atHome) {
            if (hour < 8.5 || hour > 23.5 || tide.weather.rain > 0.75) {
              v.dwellRemainingS = 60;
              continue;
            }
            const dockedAtSameStazio = this.vessels.filter(
              (g) =>
                g.kind === 'gondola' &&
                g.homeId === v.homeId &&
                g.state === 'docked' &&
                (!homeStazio || g.nodeId === homeStazio.canalNode),
            ).length;
            if (dockedAtSameStazio <= 1) {
              v.dwellRemainingS = 35;
              continue;
            }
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

        // F4 & F38: Once a scheduled ACTV leg is planned, NEVER erase it from the schedule denominator on launch block,
        // AND ALWAYS verify every edge in a pre-planned route is still legal (not closed by Regatta or tide) BEFORE casting off!
        let hasPlannedRoute = v.scheduledLegPending && v.route.length > 0;
        if (hasPlannedRoute) {
          const stillLegal = v.route.every((re) =>
            this.net.canPass(re.edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges),
          );
          if (!stillLegal) {
            const targetPier = v.kind === 'vaporetto' ? this.net.pierById.get(v.stopIds[v.stopCursor]) : undefined;
            const altRoute = targetPier
              ? this.net.findRoute(v.nodeId, targetPier.canalNode, {
                  airDraftM: spec.airDraftM,
                  beamM: spec.beamM,
                  lagoonLevelM: tide.lagoonLevelM,
                  preferWide: true,
                  closedEdges: this.closedEdges,
                })
              : null;
            if (altRoute && altRoute.length > 0) {
              v.route = altRoute;
              v.routeIndex = 0;
              v.edgeProgressM = 0;
            } else {
              // No legal path to the pending pier while Regatta/tide blocks it: reverse cleanly without entering closed edge!
              v.route = [];
              v.routeIndex = 0;
              v.edgeProgressM = 0;
              v.scheduledLegPending = false;
              if (v.kind === 'vaporetto') v.direction = v.direction === 1 ? -1 : 1;
              hasPlannedRoute = false;
            }
          }
        }
        const plannedOk = hasPlannedRoute || this.planNextStop(v, tide.lagoonLevelM);
        if (plannedOk) {
          if (v.kind === 'vaporetto') v.scheduledLegPending = true;
          // Verify lane entry clearance, junction box token, edge legality AND single-direction lock before casting off onto edge 0.
          // If departing a short dead-end quay spur / short rio whose entire length lies inside its exit junction's
          // sweep (safeStopS < 2), acquire that exit junction BEFORE leaving berth so we sail straight out cleanly!
          const { zoneId: launchZone, exitDe: launchExitDe } = this.launchJunctionFor(v, v.route);
          // Check single-dir spur lock BEFORE tryAcquireJunction so a departing boat never loses its FIFO
          // place in `junctionWaiters` by acquiring & rolling back the junction while an incoming boat clears the spur!
          let rio0Blocked = false;
          if (v.route.length > 0 && this.isSingleDir(v.route[0].edge)) {
            const rLock = this.rioLocks.get(v.route[0].edgeId);
            const rDir: 1 | -1 = v.route[0].reversed ? -1 : 1;
            if ((rLock && rLock.dir !== rDir) || this.rioHasUturningHolder(v.route[0].edgeId, v.id)) {
              rio0Blocked = true;
              if (launchZone !== -1) this.enqueueJunctionWaiter(v, launchZone);
            }
          }
          const edge0Legal =
            v.route.length === 0 ||
            this.net.canPass(v.route[0].edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges);
          const canLaunch =
            v.route.length === 0 ||
            (edge0Legal &&
              !rio0Blocked &&
              this.isLaneEntryClear(v, v.route[0]) &&
              (launchZone === -1 || this.tryAcquireJunction(v, launchZone, launchExitDe)) &&
              (!this.isSingleDir(v.route[0].edge) || this.acquireRioLock(v, v.route[0])));
          if (!canLaunch) {
            this.releaseJunction(v);
            if (v.route.length > 0 && v.waitSeconds >= 4) {
              const blockerId = this.findLaneEntryBlocker(v, v.route[0]);
              const blocker = blockerId !== -1 ? this.vesselById.get(blockerId) : undefined;
              if (
                blocker &&
                blocker.state === 'idle' &&
                blocker.kind === 'waterTaxi' &&
                blocker.bookedPersonId === null &&
                blocker.idleGlideTarget === null
              ) {
                this.evictIdleTaxiFromLane(blocker, tide.lagoonLevelM);
              } else if (
                blocker &&
                (blocker.state === 'docked' || blocker.state === 'waiting-rio' || blocker.state === 'waiting-berth') &&
                blocker.idleGlideTarget === null
              ) {
                // Smoothly reposition a parked/waiting craft out of an active pier launch lane at <= maxSpeedMs (F31)
                this.startBerthGlide(blocker);
              }
            }
            if (v.kind === 'vaporetto') {
              // Keep scheduled call in denominator, track launch wait truthfully, AND accrue time-based
              // missed scheduled calls during sustained outages (>240 s) so a 5h stoppage cannot score >= 95% (F4)!
              if (launchZone !== -1 && v.waitSeconds >= 10) this.enqueueJunctionWaiter(v, launchZone);
              v.waitSeconds += dt;
              if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
              v.dwellRemainingS = 0;
              continue;
            }
            if (launchZone !== -1) this.removeJunctionWaiter(v, launchZone);
            v.dwellRemainingS = 3;
            v.route = [];
            if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0) {
              this.pendingCargo.unshift(...v.stagedOrders);
              v.stagedOrders = [];
              v.cargoPhase = 'idle';
            }
            continue;
          }
          if (v.route.length === 0) {
            // Origin === destination (e.g. Tronchetto or Rialto Mercato wharf loading/unloading in place):
            // Ensure active wharf berth ownership BEFORE loading so `unberthedCargoLoads` stays strictly 0!
            const localBerth = this.berthForVessel(v);
            if (localBerth && v.heldBerthKey !== localBerth.key && !this.tryAcquireBerth(v, localBerth.key, localBerth.cap)) {
              if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0) {
                this.pendingCargo.unshift(...v.stagedOrders);
                v.stagedOrders = [];
                v.cargoPhase = 'idle';
              }
              v.dwellRemainingS = 5;
              continue;
            }
            v.scheduledLegPending = false;
            this.completeArrival(v, secondsOfDay, tide.lagoonLevelM);
            continue;
          }
          v.scheduledLegPending = false;
          // On a narrow single-direction dead-end quay spur, retain the berth token until exiting the spur edge
          // (~8 s) so no incoming craft turns head-on into the departing boat; wide two-way lagoon approaches release immediately!
          const exitingDeadEndSpur = (this.net.adj[v.nodeId]?.length ?? 0) === 1 && this.isSingleDir(v.route[0].edge);
          if (!exitingDeadEndSpur) this.releaseBerth(v);
          this.auditEdgeEntry(v, v.route[0], tide);
          const firstPose = this.net.sampleDirected(v.route[0], 0, this.starboardOf(v.route[0]));
          v.idleGlideTarget = null;
          v.mergingOntoLane = false;
          v.x = firstPose.x;
          v.y = firstPose.y;
          v.heading = firstPose.heading;
          v.yieldingTo = -1;
          v.yieldHoldS = 0;
          v.backRemainingM = 0;
          v.backedThisCycle = 0;
          v.stallSeconds = 0;
          v.state = 'underway';
          v.waitSeconds = 0;
        } else {
          // Idle empty freight/waste barge with no pending work yields its active loading quay berth to
          // arriving barges waiting in `berthWaiters` (prevents 6 idle barges from blocking Tronchetto at night!)
          if (
            v.heldBerthKey &&
            ((v.kind === 'cargoBarge' && v.cargoCrates === 0 && v.stagedOrders.length === 0) ||
              (v.kind === 'wasteBarge' && v.wasteBins === 0)) &&
            (this.berthWaiters.get(v.heldBerthKey)?.length ?? 0) > 0
          ) {
            this.releaseBerth(v);
          }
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
        const { zoneId: rioLaunchZone, exitDe: rioLaunchExit } =
          v.edgeProgressM <= 0.1
            ? this.launchJunctionFor(v, v.route.slice(v.routeIndex))
            : { zoneId: -1, exitDe: null };
        const midEdgeClear = (): boolean => {
          if (v.edgeProgressM <= 0.1) return this.isLaneEntryClear(v, de);
          const rp = this.net.sampleDirected(de, v.edgeProgressM, this.starboardOf(de));
          for (const u of this.vessels) {
            if (u.id === v.id) continue;
            const su = specFor(u.kind);
            if (Math.abs(rp.x - u.x) > 34 || Math.abs(rp.y - u.y) > 34) continue;
            if (hullsOverlap(rp.x, rp.y, rp.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.45)) {
              return false;
            }
          }
          // Wait until our next single-dir exit (if any) is also unblocked so we don't immediately re-enter the same cycle
          const nextExit = v.routeIndex + 1 < v.route.length ? v.route[v.routeIndex + 1] : null;
          if (nextExit && this.isSingleDir(nextExit.edge)) {
            const nl = this.rioLocks.get(nextExit.edgeId);
            const nd: 1 | -1 = nextExit.reversed ? -1 : 1;
            if (nl && nl.dir !== nd) return false;
          }
          return true;
        };
        const rioReentryPose = this.net.sampleDirected(de, v.edgeProgressM, this.starboardOf(de));
        if (
          this.net.canPass(de.edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges) &&
          midEdgeClear() &&
          this.canStartMerge(v, rioReentryPose, dt, tide.lagoonLevelM) &&
          (rioLaunchZone === -1 || this.tryAcquireJunction(v, rioLaunchZone, rioLaunchExit)) &&
          this.acquireRioLock(v, de)
        ) {
          this.launchOntoLane(v, rioReentryPose, dt);
          v.state = 'underway';
          v.waitSeconds = 0;
          v.stallSeconds = 0;
        } else {
          if (rioLaunchZone !== -1 && v.heldJunctionZone === rioLaunchZone && v.state === 'waiting-rio') {
            this.releaseJunction(v);
          }
          // Glide smoothly into waiting pocket ONLY when staying in waiting-rio this tick (never double-move!)
          this.stepIdleGlide(v, dt, tide.lagoonLevelM);
          if (v.waitSeconds > 70) {
            // F37: Never teleport back to `v.nodeId` (`de.from`) when `v` pulled into a mid-edge waiting pocket
            // (`v.edgeProgressM > 1.0`)! Mid-edge waiting craft reroute their remaining tail from `de.to` without jumping!
            if (v.edgeProgressM > 1.0) {
              const altClosed = new Set(this.closedEdges);
              if (v.routeIndex + 1 < v.route.length) altClosed.add(v.route[v.routeIndex + 1].edgeId);
              const endNode = v.route[v.route.length - 1].to;
              let altTail = this.net.findRoute(de.to, endNode, {
                airDraftM: spec.airDraftM,
                beamM: spec.beamM,
                lagoonLevelM: tide.lagoonLevelM,
                preferWide: true,
                closedEdges: altClosed,
              });
              if (!altTail && v.kind === 'gondola') {
                const stazio = this.net.stazioById.get(v.homeId);
                if (stazio) {
                  altTail = this.net.findRoute(de.to, stazio.canalNode, {
                    airDraftM: spec.airDraftM,
                    beamM: spec.beamM,
                    lagoonLevelM: tide.lagoonLevelM,
                    preferWide: true,
                    closedEdges: altClosed,
                  });
                }
              }
              if (altTail && altTail.length > 0) {
                v.route = [...v.route.slice(0, v.routeIndex + 1), ...altTail];
                this.totalBridgeReroutes += 1;
              }
            } else {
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
              const rrJunc = reroute && reroute.length > 0 ? this.launchJunctionFor(v, reroute) : { zoneId: -1, exitDe: null };
              const prevRoute = v.route;
              const prevRi = v.routeIndex;
              const prevProg = v.edgeProgressM;
              if (reroute && reroute.length > 0) {
                v.route = reroute;
                v.routeIndex = 0;
                v.edgeProgressM = 0;
              }
              if (
                reroute &&
                reroute.length > 0 &&
                this.isLaneEntryClear(v, reroute[0]) &&
                this.canStartMerge(
                  v,
                  this.net.sampleDirected(reroute[0], 0, this.starboardOf(reroute[0])),
                  dt,
                  tide.lagoonLevelM,
                ) &&
                (rrJunc.zoneId === -1 || this.tryAcquireJunction(v, rrJunc.zoneId, rrJunc.exitDe)) &&
                (!this.isSingleDir(reroute[0].edge) || this.acquireRioLock(v, reroute[0]))
              ) {
                this.auditEdgeEntry(v, reroute[0], tide);
                const pose = this.net.sampleDirected(reroute[0], 0, this.starboardOf(reroute[0]));
                this.launchOntoLane(v, pose, dt);
                v.state = 'underway';
                v.waitSeconds = 0;
              } else {
                if (reroute && reroute.length > 0) {
                  this.releaseJunction(v);
                  v.route = prevRoute;
                  v.routeIndex = prevRi;
                  v.edgeProgressM = prevProg;
                }
                if (v.waitSeconds > 90) {
                  // F13: NEVER disembark a boarded rider > 75 m from land mid-lagoon!
                  const riderAboard = v.bookedPersonId !== null && v.trackedPassengerIds.has(v.bookedPersonId);
                  if (riderAboard && this.canalNodeShoreDist[v.nodeId] > 75) {
                    const shoreRoute = this.findNearestShoreRoute(v, tide.lagoonLevelM);
                    if (shoreRoute && shoreRoute.length > 0) {
                      if (v.kind === 'waterTaxi') v.bookedDropoffNode = shoreRoute[shoreRoute.length - 1].to;
                      v.activeFareEur = 0;
                      v.route = shoreRoute;
                      v.routeIndex = 0;
                      v.edgeProgressM = 0;
                      v.waitSeconds = 0;
                    } else {
                      this.releaseJunction(v);
                      v.route = [];
                      v.state = 'docked';
                      v.dwellRemainingS = 10;
                      v.waitSeconds = 0;
                    }
                  } else {
                    if (v.kind === 'gondola' && v.bookedPersonId !== null) {
                      const pid = v.bookedPersonId;
                      this.alightTrackedPassenger(v, pid);
                      v.bookedPersonId = null;
                      v.activeFareEur = 0;
                      this.cb.onGondolaDropoff?.(v, pid, v.nodeId, 0, false);
                    } else if (v.kind === 'waterTaxi' && v.bookedPersonId !== null) {
                      const pid = v.bookedPersonId;
                      this.alightTrackedPassenger(v, pid);
                      v.bookedPersonId = null;
                      v.taxiPhase = 'idle';
                      v.activeFareEur = 0;
                      this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0, false);
                    }
                    if (v.cargoCrates === 0 && v.stagedOrders.length === 0) {
                      this.releaseJunction(v);
                      v.route = [];
                      v.state = v.kind === 'waterTaxi' ? 'idle' : 'docked';
                      this.startBerthGlide(v);
                      v.dwellRemainingS = 15;
                      v.waitSeconds = 0;
                    }
                  }
                }
              }
            }
          }
        }
        continue;
      }

      // ---- Waiting for a pier/wharf berth slot (strictly FIFO + off-fairway pocket!) ------
      if (v.state === 'waiting-berth') {
        v.waitSeconds += dt;
        if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = 0;
        const berthInfo = this.berthForVessel(v);
        const findClearReentry = (): { s: number; x: number; y: number; heading: number } | null => {
          if (v.routeIndex >= v.route.length) return { s: 0, x: v.x, y: v.y, heading: v.heading };
          const curDe = v.route[v.routeIndex];
          const geoStop = this.edgeSafeStopS.get(this.deKey(curDe));
          const maxS = geoStop !== undefined && geoStop > 2 ? Math.min(curDe.edge.length - 4, geoStop) : curDe.edge.length - 4;
          const offsets = [0, -6, 6, -12, 12, -20, 20, -30, 30, -42, -55];
          let bestReentry: { s: number; x: number; y: number; heading: number; dist: number } | null = null;
          for (const ds of offsets) {
            const s = clamp(v.edgeProgressM + ds, 0, Math.max(0, maxS));
            const rp = this.net.sampleDirected(curDe, s, this.starboardOf(curDe));
            const dToPocket = Math.hypot(rp.x - v.x, rp.y - v.y);
            if (bestReentry && dToPocket >= bestReentry.dist) continue;
            let ok = true;
            // Verify glide chord from waiting pocket to lane stays in open water and clear of bridges (F0, F2, F37).
            // Keep hull aligned parallel to canal (`rp.heading`) so a 23.8 m vaporetto crabs off the quay without
            // swinging its stern 90° into the bank!
            if (dToPocket > spec.maxSpeedMs * dt) {
              const gSteps = Math.max(2, Math.ceil(dToPocket / 6));
              for (let gs = 1; gs < gSteps; gs += 1) {
                const frac = gs / gSteps;
                const gx = v.x + (rp.x - v.x) * frac;
                const gy = v.y + (rp.y - v.y) * frac;
                if (
                  !this.isHullInOpenWater(gx, gy, rp.heading, spec.lengthM, spec.beamM, 0.3) ||
                  !this.isHullClearOfBridges(gx, gy, rp.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
                ) {
                  ok = false;
                  break;
                }
              }
            }
            if (!ok) continue;
            for (const u of this.vessels) {
              if (u.id === v.id) continue;
              const su = specFor(u.kind);
              if (u.state === 'underway' && u.routeIndex < u.route.length) {
                const uDe = u.route[u.routeIndex];
                if (uDe.edgeId === curDe.edgeId && uDe.reversed === curDe.reversed) {
                  const minSep = (spec.lengthM + su.lengthM) * 0.5 + 3.5;
                  if (u.edgeProgressM >= s - minSep && u.edgeProgressM <= s + minSep) {
                    ok = false;
                    break;
                  }
                }
              }
              if (Math.abs(rp.x - u.x) > 36 || Math.abs(rp.y - u.y) > 36) continue;
              if (hullsOverlap(rp.x, rp.y, rp.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.8)) {
                ok = false;
                break;
              }
            }
            if (ok && this.canStartMerge(v, rp, dt, tide.lagoonLevelM)) {
              bestReentry = { s, x: rp.x, y: rp.y, heading: rp.heading, dist: dToPocket };
            }
          }
          return bestReentry;
        };
        if (berthInfo) this.enqueueBerthWaiter(v, berthInfo.key);
        const alreadyHeld = berthInfo ? v.heldBerthKey === berthInfo.key : true;
        const berthReady = !berthInfo || alreadyHeld || this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap);
        const reentry = berthReady ? findClearReentry() : null;
        if (berthReady && reentry) {
          v.waitSeconds = 0;
          if (v.routeIndex < v.route.length) {
            v.edgeProgressM = reentry.s;
            // F37: NEVER teleport > maxSpeedMs from a waiting pocket onto the fairway in one tick!
            this.launchOntoLane(v, reentry, dt);
            v.state = 'underway';
          } else {
            this.completeArrival(v, secondsOfDay, tide.lagoonLevelM);
          }
        } else {
          // Glide smoothly into waiting pocket ONLY when remaining in waiting-berth this tick (never double-move!)
          this.stepIdleGlide(v, dt, tide.lagoonLevelM);
        }
        continue;
      }

      // ---- Underway along route -----------------------------------------------------------
      if (v.routeIndex >= v.route.length) {
        this.releaseRioLock(v);
        const berthInfo = this.berthForVessel(v);
        if (berthInfo && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
          this.enterWaitingBerth(v, berthInfo.key);
        } else {
          this.completeArrival(v, secondsOfDay, tide.lagoonLevelM);
        }
        continue;
      }

      const de = v.route[v.routeIndex];
      const edge = de.edge;

      // Release held junction zone once the hull is geometrically clear of every other arm of that junction
      if (v.heldJunctionZone !== -1) {
        const fromZ = this.nodeZone[de.from];
        const toZ = this.nodeZone[de.to];
        const exitClearS = this.edgeSafeExitS.get(this.deKey(de)) ?? Math.min(edge.length * 0.65, spec.lengthM + 6);
        if (toZ !== v.heldJunctionZone && (fromZ !== v.heldJunctionZone || v.edgeProgressM >= exitClearS)) {
          this.releaseJunction(v);
        }
      }

      // F31: If a vessel pre-acquired its destination pier berth while still upstream of its final quay spur
      // and gets stalled/yielding in main-canal traffic while another craft is queued at that pier, release the
      // pre-reserved berth so the queued boat docks immediately instead of waiting > 180 s!
      if (
        v.heldBerthKey &&
        v.routeIndex < v.route.length - 1 &&
        (v.yieldSeconds >= 8 || v.stallSeconds >= 12) &&
        (this.berthWaiters.get(v.heldBerthKey)?.length ?? 0) > 0
      ) {
        const destB = this.berthForVessel(v);
        if (destB && destB.key === v.heldBerthKey) {
          this.releaseBerth(v);
        }
      }

      // Smooth continuous astern pull-back phase before holding clear of a busy junction (F31)
      // ONLY hold `yieldHoldS` if we actually backed >= 4 m; if blocked behind, stay ready to sail when the other craft clears!
      if (v.backRemainingM > 0) {
        const step = Math.min(v.backRemainingM, 4.2 * dt);
        if (this.tryBackAstern(v, step, 14)) {
          v.backRemainingM = Math.max(0, v.backRemainingM - step);
          v.backedThisCycle += step;
        } else {
          v.backRemainingM = 0;
        }
        if (v.backRemainingM <= 0) {
          v.yieldHoldS = v.backedThisCycle >= 4 ? 10 : 0;
          v.backedThisCycle = 0;
        }
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = 0;
        continue;
      }

      // Hold clear astern briefly after backing out of a crossing so the stand-on vessel sails through cleanly (F31)
      if (v.yieldHoldS > 0) {
        v.yieldHoldS = Math.max(0, v.yieldHoldS - dt);
        v.waterSpeedMs = 0;
        v.groundSpeedMs = 0;
        v.wakeIntensity = 0;
        v.stallSeconds += dt;
        if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
        if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
        continue;
      }

      // Dynamic bridge clearance + Regatta closure check before consuming ANY distance on edge
      if (v.edgeProgressM === 0) {
        if (!this.net.canPass(edge, spec.airDraftM, spec.beamM, tide.lagoonLevelM, this.closedEdges)) {
          this.handleBlockedEdge(v, tide.lagoonLevelM);
          continue;
        }
        if (this.isSingleDir(edge) && v.heldRioEdge !== de.edgeId) {
          if (!this.acquireRioLock(v, de)) {
            this.releaseJunction(v);
            v.state = 'waiting-rio';
            v.waitSeconds = 0;
            this.placeAtWaitingPocket(v);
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

      // Smooth approach braking toward destination (floor 1.2 m/s water speed prevents crawling at 0.4 m/s against peak tidal current)
      const distLeftEdge = edge.length - v.edgeProgressM;
      if (v.routeIndex === v.route.length - 1 && distLeftEdge < 20) {
        targetSpeed = Math.min(targetSpeed, Math.max(1.2, (distLeftEdge / 20) * targetSpeed));
      }

      // Same-lane bow-to-stern spacing (off-fairway waiting-berth boats do NOT block passing highway traffic!)
      let maxAllowedProgress = Infinity;
      let minGap = Infinity;
      let leaderSpeed = targetSpeed;
      for (const other of this.vessels) {
        if (
          other.id === v.id ||
          (other.state !== 'underway' && other.state !== 'waiting-rio') ||
          other.routeIndex >= other.route.length
        ) {
          continue;
        }
        const oDe = other.route[other.routeIndex];
        if (oDe.edgeId !== de.edgeId || oDe.reversed !== de.reversed) continue;
        const ahead =
          other.edgeProgressM > v.edgeProgressM ||
          (other.edgeProgressM === v.edgeProgressM && other.id < v.id);
        if (!ahead) continue;
        const minHullCenterDist = (specFor(other.kind).lengthM + spec.lengthM) * 0.5;
        const arcGap = other.edgeProgressM - v.edgeProgressM - minHullCenterDist;
        const euclidGap = Math.hypot(other.x - v.x, other.y - v.y) - minHullCenterDist;
        const gap = Math.min(arcGap, euclidGap);
        if (gap < minGap) {
          minGap = gap;
          leaderSpeed = other.groundSpeedMs;
          const allowedDelta = Math.max(0, gap - 4.0);
          maxAllowedProgress = Math.min(
            maxAllowedProgress,
            Math.max(v.edgeProgressM, Math.min(other.edgeProgressM - minHullCenterDist - 4.0, v.edgeProgressM + allowedDelta)),
          );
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
      const prevX = v.x;
      const prevY = v.y;
      const prevRouteIdx = v.routeIndex;
      const prevProgress = v.edgeProgressM;
      const prevNode = v.nodeId;
      const prevHeldRio = v.heldRioEdge;
      let nextProgress = Math.min(maxAllowedProgress, v.edgeProgressM + v.groundSpeedMs * dt);

      // Hold-off berth check: when approaching a destination pier/wharf (or its final dead-end spur),
      // tuck off-fairway if the berth is already busy; if the pier sits at a junction zone, wait to LOCK
      // the berth atomically WITH the junction token so the berth never sits locked empty while waiting for a junction!
      const toZone = this.nodeZone[de.to];
      const isLastEdge = v.routeIndex === v.route.length - 1;
      const nextIsFinalSpur =
        v.routeIndex === v.route.length - 2 &&
        (v.route[v.routeIndex + 1].edge.length < 45 || (this.net.adj[v.route[v.routeIndex + 1].to]?.length ?? 0) === 1);
      if (isLastEdge || nextIsFinalSpur) {
        const holdOff = Math.min(de.edge.length * 0.78, Math.max(42, spec.lengthM + 18));
        const geoStop = this.edgeSafeStopS.get(this.deKey(de));
        let holdProg = Math.max(0, de.edge.length - holdOff);
        if (geoStop !== undefined && geoStop > 18) holdProg = Math.min(holdProg, geoStop - 14);
        if (holdOff >= 10 && v.edgeProgressM <= holdProg + 1.0 && nextProgress >= holdProg) {
          const berthInfo = this.berthForVessel(v);
          if (berthInfo && v.heldBerthKey !== berthInfo.key) {
            if (toZone !== -1) {
              if (!this.isBerthAvailable(v, berthInfo.key, berthInfo.cap)) {
                this.enterWaitingBerth(v, berthInfo.key);
                continue;
              }
            } else if (!this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
              this.enterWaitingBerth(v, berthInfo.key);
              continue;
            }
          }
        }
      }

      // Multi-way junction interlocking ("Don't Block the Box", F31): before crossing the exact geometric
      // clearance stop line `edgeSafeStopS` of a junction arm, acquire its FIFO token & verify exit lane is clear!
      if (toZone !== -1 && v.heldJunctionZone !== toZone) {
        const geoStop = this.edgeSafeStopS.get(this.deKey(de));
        const boxStopProg =
          geoStop !== undefined
            ? Math.max(0.2, geoStop)
            : Math.max(0.2, de.edge.length - Math.min(de.edge.length * 0.72, spec.lengthM + 15));
        if (nextProgress >= boxStopProg) {
          const berthInfo = isLastEdge || nextIsFinalSpur ? this.berthForVessel(v) : null;
          if (berthInfo && v.heldBerthKey !== berthInfo.key && !this.isBerthAvailable(v, berthInfo.key, berthInfo.cap)) {
            this.enterWaitingBerth(v, berthInfo.key);
            continue;
          }
          const exitDe = this.zoneExitEdge(v, v.routeIndex + 1, toZone);
          if (!this.tryAcquireJunction(v, toZone, exitDe)) {
            // If blocked >= 45 s waiting for a congested single-direction rio exit, try rerouting around it first;
            // if we are in a multi-gondola rio swap cycle (we hold `v.heldRioEdge` while `exitDe` is held by another
            // stalled craft), pull cleanly into a bankside passing pocket (`waiting-rio`) and release our rio lock so
            // the oncoming craft glides past and breaks the 2-way or N-way cycle with zero collisions (F31)!
            if (v.stallSeconds >= 45 && exitDe && this.isSingleDir(exitDe.edge) && !this.canEnterExit(v, exitDe)) {
              const altClosed = new Set(this.closedEdges);
              altClosed.add(exitDe.edgeId);
              if (this.isSingleDir(de.edge)) altClosed.add(de.edgeId);
              // Exclude EVERY currently opposing-held single-dir rio leaving `de.to` so rerouting never bounces between two blocked rii!
              for (const adjOut of this.net.adj[de.to] ?? []) {
                if (!this.isSingleDir(adjOut.edge)) continue;
                const al = this.rioLocks.get(adjOut.edgeId);
                const ad: 1 | -1 = adjOut.reversed ? -1 : 1;
                if (al && al.dir !== ad) altClosed.add(adjOut.edgeId);
              }
              const endNode = v.route[v.route.length - 1].to;
              let altTail = this.net.findRoute(de.to, endNode, {
                airDraftM: spec.airDraftM,
                beamM: spec.beamM,
                lagoonLevelM: tide.lagoonLevelM,
                preferWide: v.kind !== 'gondola',
                preferRio: v.kind === 'gondola',
                closedEdges: altClosed,
              });
              if (!altTail && v.kind === 'gondola') {
                const stazio = this.net.stazioById.get(v.homeId);
                if (stazio) {
                  altTail = this.net.findRoute(de.to, stazio.canalNode, {
                    airDraftM: spec.airDraftM,
                    beamM: spec.beamM,
                    lagoonLevelM: tide.lagoonLevelM,
                    preferWide: true,
                    closedEdges: altClosed,
                  });
                }
              }
              if (altTail && altTail.length > 0) {
                v.route = [...v.route.slice(0, v.routeIndex + 1), ...altTail];
                this.totalBridgeReroutes += 1;
              } else if (v.stallSeconds >= 50 && v.heldRioEdge !== -1) {
                const exLock = this.rioLocks.get(exitDe.edgeId);
                const exDir: 1 | -1 = exitDe.reversed ? -1 : 1;
                if (exLock && exLock.dir !== exDir) {
                  let holderStalled = false;
                  for (const hid of exLock.holders) {
                    const hu = this.vesselById.get(hid);
                    if (hu && hu.stallSeconds >= 15) {
                      holderStalled = true;
                      break;
                    }
                  }
                  if (holderStalled) {
                    // F37: Break narrow-rio mutual standoff by physically reversing the entire stalled convoy on `de`
                    // onto `revDe` in place (0.00 m jump, identical spacing!). Both convoys then travel the SAME
                    // direction down `de` to `de.from` without EVER teleporting or deadlocking on multi-boat rii!
                    const curLock = this.rioLocks.get(de.edgeId);
                    const revDe = (this.net.adj[de.to] ?? []).find(
                      (a) => a.edgeId === de.edgeId && a.reversed !== de.reversed,
                    );
                    if (revDe && this.isSingleDir(de.edge)) {
                      const convoyIds = curLock ? [...curLock.holders] : [v.id];
                      const convoy: Vessel[] = [];
                      let canReverseConvoy = convoyIds.includes(v.id);
                      for (const cid of convoyIds) {
                        const hv = this.vesselById.get(cid);
                        if (
                          !hv ||
                          hv.state !== 'underway' ||
                          hv.routeIndex >= hv.route.length ||
                          hv.heldJunctionZone !== -1
                        ) {
                          canReverseConvoy = false;
                          break;
                        }
                        const hDe = hv.route[hv.routeIndex];
                        if (hDe.edgeId !== de.edgeId || hDe.reversed !== de.reversed) {
                          canReverseConvoy = false;
                          break;
                        }
                        convoy.push(hv);
                      }
                      if (canReverseConvoy && convoy.length > 0) {
                        const backClosed = new Set(this.closedEdges);
                        backClosed.add(de.edgeId);
                        for (const hv of convoy) {
                          this.releaseRioLock(hv);
                          this.releaseJunction(hv);
                          this.removeJunctionWaiter(hv, toZone);
                        }
                        for (const hv of convoy) {
                          const hSpec = specFor(hv.kind);
                          const revS = clamp(de.edge.length - hv.edgeProgressM, 0, de.edge.length);
                          const backEnd = hv.route[hv.route.length - 1]?.to ?? de.from;
                          let backTail = this.net.findRoute(de.from, backEnd, {
                            airDraftM: hSpec.airDraftM,
                            beamM: hSpec.beamM,
                            lagoonLevelM: tide.lagoonLevelM,
                            preferWide: true,
                            closedEdges: backClosed,
                          });
                          if (!backTail && hv.kind === 'gondola') {
                            const stazio = this.net.stazioById.get(hv.homeId);
                            if (stazio) {
                              backTail = this.net.findRoute(de.from, stazio.canalNode, {
                                airDraftM: hSpec.airDraftM,
                                beamM: hSpec.beamM,
                                lagoonLevelM: tide.lagoonLevelM,
                                preferWide: true,
                                closedEdges: backClosed,
                              });
                            }
                          }
                          this.acquireRioLock(hv, revDe);
                          hv.route = backTail && backTail.length > 0 ? [revDe, ...backTail] : [revDe];
                          hv.routeIndex = 0;
                          hv.edgeProgressM = revS;
                          hv.nodeId = revDe.from;
                          const rPose = this.net.sampleDirected(revDe, revS, 0);
                          hv.heading = rPose.heading;
                          hv.waterSpeedMs = 0;
                          hv.groundSpeedMs = 0;
                          hv.wakeIntensity = 0;
                          hv.waitSeconds = 0;
                          hv.stallSeconds = 0;
                          this.totalBridgeReroutes += 1;
                        }
                        continue;
                      }
                    }
                  }
                }
              }
            }
            v.waterSpeedMs = 0;
            v.groundSpeedMs = 0;
            v.wakeIntensity = 0;
            v.stallSeconds += dt;
            if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
            if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
            continue;
          }
          if (berthInfo && v.heldBerthKey !== berthInfo.key && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
            this.releaseJunction(v);
            this.enterWaitingBerth(v, berthInfo.key);
            continue;
          }
        }
      }

      // Edge transition loop: EVERY transition verifies canPass, rio lock & lane entry BEFORE consuming distance!
      let blockedTransition = false;
      while (v.routeIndex < v.route.length && nextProgress >= v.route[v.routeIndex].edge.length) {
        const finished = v.route[v.routeIndex];
        const rem = nextProgress - finished.edge.length;
        // Before turning onto a dead-end final quay spur (degree-1 pier tip), acquire destination berth FIRST!
        const nextEdgeCand = v.route[v.routeIndex + 1];
        const isFinalSpur =
          v.routeIndex + 1 === v.route.length - 1 &&
          (nextEdgeCand.edge.length < 45 || (this.net.adj[nextEdgeCand.to]?.length ?? 0) === 1);
        if (isFinalSpur) {
          const berthInfo = this.berthForVessel(v);
          if (berthInfo && v.heldBerthKey !== berthInfo.key && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
            v.routeIndex = prevRouteIdx;
            v.edgeProgressM = prevProgress;
            v.nodeId = prevNode;
            this.enterWaitingBerth(v, berthInfo.key);
            blockedTransition = true;
            break;
          }
        }
        // If we held our departure pier's berth token while exiting its dead-end quay spur, release it now!
        if (v.routeIndex === 0 && (this.net.adj[finished.from]?.length ?? 0) === 1 && v.heldBerthKey) {
          const destBerth = this.berthForVessel(v);
          if (!destBerth || destBerth.key !== v.heldBerthKey) this.releaseBerth(v);
        }
        v.nodeId = finished.to;
        if (this.grandfatheredClosedEdge.get(v.id) === finished.edge.id) {
          this.grandfatheredClosedEdge.delete(v.id);
        }
        if (this.isSingleDir(finished.edge)) this.releaseRioLock(v);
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
        // F1 fix: if nextDe entry is momentarily occupied, stay cleanly on previous edge (able to yield/back astern!)
        // Only enter waiting-rio for narrow single-direction rii!
        const entryBlockerId = this.findLaneEntryBlocker(v, nextDe);
        if (entryBlockerId !== -1) {
          if (this.isSingleDir(nextDe.edge)) {
            this.releaseJunction(v);
            v.edgeProgressM = 0;
            nextProgress = 0;
            v.waterSpeedMs = 0;
            v.groundSpeedMs = 0;
            v.state = 'waiting-rio';
            v.waitSeconds = 0;
            this.placeAtWaitingPocket(v);
          } else {
            // Stay in our current lane on finished edge; lower-priority vessel backs continuously clear of the junction!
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
            v.yieldingTo = entryBlockerId;
            v.yieldSeconds += dt;
            if (v.yieldSeconds > this.maxYieldSeconds) this.maxYieldSeconds = v.yieldSeconds;
            v.stallSeconds += dt;
            if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
            if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
            const entryBlocker = this.vesselById.get(entryBlockerId);
            if (
              entryBlocker &&
              entryBlocker.state === 'idle' &&
              entryBlocker.kind === 'waterTaxi' &&
              entryBlocker.bookedPersonId === null &&
              entryBlocker.idleGlideTarget === null
            ) {
              this.evictIdleTaxiFromLane(entryBlocker, tide.lagoonLevelM, nextDe.edgeId);
            }
            const blockerClearing = entryBlocker ? entryBlocker.yieldHoldS > 0 || entryBlocker.backRemainingM > 0 : false;
            const standOn = entryBlocker ? hasRightOfWay(v, entryBlocker) : false;
            const shouldBack =
              !blockerClearing &&
              ((!standOn && v.yieldSeconds >= 2) || v.yieldSeconds >= 7) &&
              prevProgress > 0.25;
            if (shouldBack) {
              // Pull smoothly 18 m astern from the junction node; hold 10 s ONLY if pull-back actually succeeds!
              v.backRemainingM = Math.min(18, prevProgress);
              v.backedThisCycle = 0;
              v.yieldSeconds = 0;
            }
          }
          blockedTransition = true;
          break;
        }
        if (this.isSingleDir(nextDe.edge) && !this.acquireRioLock(v, nextDe)) {
          this.releaseJunction(v);
          v.edgeProgressM = 0;
          nextProgress = 0;
          v.state = 'waiting-rio';
          v.waitSeconds = 0;
          this.placeAtWaitingPocket(v);
          blockedTransition = true;
          break;
        }
        nextProgress = rem;
      }

      if (blockedTransition) continue;

      // Compute candidate world pose and yield cleanly to stand-on vessels at crossings
      if (v.routeIndex < v.route.length) {
        const curDe = v.route[v.routeIndex];
        const lanePose = this.net.sampleDirected(curDe, nextProgress, this.starboardOf(curDe));
        // F34/F37: Smoothly glide ONLY when explicitly merging from an off-fairway berth, eviction or waiting pocket
        // at strictly <= spec.maxSpeedMs * dt (normal curved canal travel with following current never cuts corners!).
        const jumpDist = Math.hypot(lanePose.x - v.x, lanePose.y - v.y);
        const maxGlide = spec.maxSpeedMs * dt;
        const glidingOntoLane = v.mergingOntoLane && jumpDist > maxGlide;
        if (v.mergingOntoLane && jumpDist <= maxGlide) v.mergingOntoLane = false;
        const pose = glidingOntoLane
          ? {
              x: v.x + ((lanePose.x - v.x) / jumpDist) * maxGlide,
              y: v.y + ((lanePose.y - v.y) / jumpDist) * maxGlide,
              heading: lanePose.heading,
            }
          : lanePose;
        const dh = angleDiff(pose.heading, v.heading);
        const candHeading = glidingOntoLane
          ? v.heading + clamp(dh, -0.5 * dt, 0.5 * dt)
          : v.heading + dh * Math.min(1, dt * 8.0);
        let blockerId = this.findYieldBlocker(v, pose.x, pose.y, candHeading);
        // If gliding off a moored berth or waiting pocket is clipped by a neighbor OR shoreline/bridge corner,
        // steer smoothly around it in open water at strictly <= maxGlide with gradual heading turn (F0, F2, F34, F37)!
        let finalPose = pose;
        let finalHeading = candHeading;
        let finalGliding = glidingOntoLane;
        const glideTerrainBlocked =
          glidingOntoLane &&
          (!this.isHullInOpenWater(pose.x, pose.y, candHeading, spec.lengthM, spec.beamM, 0.35) ||
            !this.isHullClearOfBridges(pose.x, pose.y, candHeading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM));
        if ((blockerId !== -1 || glideTerrainBlocked) && glidingOntoLane) {
          const baseAng = Math.atan2(lanePose.y - v.y, lanePose.x - v.x);
          const steerAngles = [0, 0.45, -0.45, 0.9, -0.9, 1.35, -1.35, 1.8, -1.8];
          const stepFracs = [1.0, 0.65, 0.35];
          const tryHeadings = [
            lanePose.heading,
            candHeading,
            v.heading + clamp(dh, -0.25 * dt, 0.25 * dt),
            v.heading,
          ];
          let bestSteer: { x: number; y: number; h: number; d: number } | null = null;
          for (const frac of stepFracs) {
            const stepLen = maxGlide * frac;
            for (const da of steerAngles) {
              const ang = baseAng + da;
              const sx = v.x + Math.cos(ang) * stepLen;
              const sy = v.y + Math.sin(ang) * stepLen;
              const dRem = Math.hypot(lanePose.x - sx, lanePose.y - sy);
              if (dRem >= jumpDist - 0.15) continue;
              for (const sh of tryHeadings) {
                if (this.findYieldBlocker(v, sx, sy, sh) !== -1) continue;
                if (!this.isHullInOpenWater(sx, sy, sh, spec.lengthM, spec.beamM, 0.35)) continue;
                if (!this.isHullClearOfBridges(sx, sy, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)) continue;
                if (!bestSteer || dRem < bestSteer.d) {
                  bestSteer = { x: sx, y: sy, h: sh, d: dRem };
                }
                break;
              }
            }
            if (bestSteer) break;
          }
          if (bestSteer) {
            finalPose = { x: bestSteer.x, y: bestSteer.y, heading: bestSteer.h };
            finalHeading = bestSteer.h;
            finalGliding = true;
            blockerId = -1;
          } else if (glideTerrainBlocked && blockerId === -1) {
            // Stay safely in current open-water pocket if no open-water step exists yet
            blockerId = v.id;
          }
        }
        if (blockerId !== -1) {
          v.yieldingTo = blockerId;
          v.yieldSeconds += dt;
          if (v.yieldSeconds > this.maxYieldSeconds) this.maxYieldSeconds = v.yieldSeconds;
          if (v.yieldSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.yieldSeconds;
          // If a docked/waiting non-vaporetto sits in our merge corridor, smoothly glide it clear BEFORE giving up!
          const earlyBlocker = this.vesselById.get(blockerId);
          if (
            v.mergingOntoLane &&
            v.yieldSeconds >= 2 &&
            earlyBlocker &&
            (earlyBlocker.state === 'docked' || earlyBlocker.state === 'waiting-rio' || earlyBlocker.state === 'waiting-berth') &&
            earlyBlocker.kind !== 'vaporetto' &&
            earlyBlocker.idleGlideTarget === null
          ) {
            this.startBerthGlide(earlyBlocker);
          }
          // If an off-fairway merging vessel is boxed in behind a neighbor for >= 6 s, release its
          // rio/junction lock cleanly so oncoming/parked craft clear first (prevents pocket-lock cycles!).
          if (v.mergingOntoLane && v.yieldSeconds >= 6) {
            this.releaseRioLock(v);
            this.releaseJunction(v);
            v.mergingOntoLane = false;
            v.yieldingTo = -1;
            v.yieldSeconds = 0;
            v.waterSpeedMs = 0;
            v.groundSpeedMs = 0;
            if (v.heldBerthKey !== null) {
              v.state = 'waiting-berth';
              v.waitSeconds = 0;
            } else {
              v.state = 'waiting-rio';
              v.waitSeconds = 0;
            }
            continue;
          }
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
          // Give-way vessel backs out first and holds clear for 6 s so stand-on vessel sails through without pinwheel oscillation!
          const blocker = this.vesselById.get(blockerId);
          if (
            blocker &&
            blocker.state === 'idle' &&
            blocker.kind === 'waterTaxi' &&
            blocker.bookedPersonId === null &&
            blocker.idleGlideTarget === null
          ) {
            this.evictIdleTaxiFromLane(blocker, tide.lagoonLevelM, curDe.edgeId);
          } else if (
            blocker &&
            (blocker.state === 'waiting-rio' ||
              blocker.state === 'waiting-berth' ||
              (blocker.state === 'docked' && blocker.kind !== 'vaporetto')) &&
            v.yieldSeconds >= 3 &&
            blocker.idleGlideTarget === null
          ) {
            // Smoothly glide a waiting/docked craft clear of an oncoming underway vessel at <= maxSpeedMs (F31, F37)
            this.startBerthGlide(blocker);
          }
          const blockerClearing = blocker ? blocker.yieldHoldS > 0 || blocker.backRemainingM > 0 : false;
          const mutualLock = blocker && (blocker.yieldingTo === v.id || blocker.yieldSeconds >= 3 || v.yieldSeconds >= 4);
          const standOn = blocker ? hasRightOfWay(v, blocker) : false;
          const shouldBack =
            blocker &&
            !blockerClearing &&
            mutualLock &&
            ((!standOn && v.yieldSeconds >= 3) || v.yieldSeconds >= 8) &&
            prevProgress > 0.25;
          if (shouldBack) {
            v.backRemainingM = Math.min(18, prevProgress);
            v.backedThisCycle = 0;
            v.yieldSeconds = 0;
          }
        } else {
          if (v.routeIndex > prevRouteIdx) {
            for (let ri = prevRouteIdx + 1; ri <= v.routeIndex; ri += 1) {
              this.auditEdgeEntry(v, v.route[ri], tide);
            }
          }
          v.yieldingTo = -1;
          v.yieldSeconds = 0;
          v.edgeProgressM = finalGliding ? prevProgress : nextProgress;
          v.x = finalPose.x;
          v.y = finalPose.y;
          v.heading = finalHeading;
          v.rollRad += clamp(dh * 0.18, -0.08, 0.08);
        }
        // F31: Track underway stall timer whenever a vessel makes < 0.05 m/s progress (catches hidden same-lane jams!)
        if (Math.hypot(v.x - prevX, v.y - prevY) < 0.05 * dt) {
          v.stallSeconds += dt;
          if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
          if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
        } else {
          v.stallSeconds = 0;
        }
      } else {
        // Reached destination immediately: release locks & complete arrival (or hold clear in waiting-berth)
        v.stallSeconds = 0;
        this.releaseRioLock(v);
        const berthInfo = this.berthForVessel(v);
        if (berthInfo && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
          // Hold clear in off-fairway waiting pocket without jumping into an already-occupied spot
          v.route = [de];
          v.routeIndex = 0;
          v.edgeProgressM = Math.max(0, de.edge.length - 1);
          this.enterWaitingBerth(v, berthInfo.key);
        } else {
          v.edgeProgressM = 0;
          this.completeArrival(v, secondsOfDay, tide.lagoonLevelM);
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
    // F13: If a water taxi or gondola carries a boarded passenger and is mid-lagoon (> 75 m from land, e.g. node 47),
    // NEVER disembark them across open water! First route to nearest reachable shoreline (<= 75 m); if ALL exits are
    // closed, hold safely aboard in docked state until an exit reopens.
    const riderAboard = v.bookedPersonId !== null && v.trackedPassengerIds.has(v.bookedPersonId);
    if ((v.kind === 'waterTaxi' || v.kind === 'gondola') && riderAboard && this.canalNodeShoreDist[v.nodeId] > 75) {
      const toShore = this.findNearestShoreRoute(v, lagoonLevelM);
      if (toShore && toShore.length > 0 && this.net.canPass(toShore[0].edge, spec.airDraftM, spec.beamM, lagoonLevelM, this.closedEdges)) {
        if (v.kind === 'waterTaxi') v.bookedDropoffNode = toShore[toShore.length - 1].to;
        v.activeFareEur = 0;
        v.route = toShore;
        v.routeIndex = 0;
        v.edgeProgressM = 0;
        return;
      }
      this.releaseBerth(v);
      this.releaseJunction(v);
      v.route = [];
      v.routeIndex = 0;
      v.edgeProgressM = 0;
      v.waterSpeedMs = 0;
      v.groundSpeedMs = 0;
      v.state = 'docked';
      this.startBerthGlide(v);
      v.dwellRemainingS = 10;
      return;
    }

    // No navigable path around extreme tide or Regatta closure: stop safely without entering blocked edge
    this.releaseBerth(v);
    this.releaseJunction(v);
    v.route = [];
    v.routeIndex = 0;
    v.edgeProgressM = 0;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    if (v.kind === 'vaporetto') {
      v.direction = v.direction === 1 ? -1 : 1;
    }
    if (v.kind === 'waterTaxi' && v.bookedPersonId !== null) {
      // Drop off / release stranded passenger cleanly at actual shoreline node with completed=false (F13)
      const pid = v.bookedPersonId;
      this.alightTrackedPassenger(v, pid);
      v.bookedPersonId = null;
      v.taxiPhase = 'idle';
      v.activeFareEur = 0;
      this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0, false);
    } else if (v.kind === 'gondola' && v.bookedPersonId !== null) {
      // F13: Never strand a gondola passenger aboard when Regatta/tide interrupts the loop near shore!
      const pid = v.bookedPersonId;
      this.alightTrackedPassenger(v, pid);
      v.bookedPersonId = null;
      v.activeFareEur = 0;
      this.cb.onGondolaDropoff?.(v, pid, v.nodeId, 0, false);
    }
    v.state = v.kind === 'waterTaxi' ? 'idle' : 'docked';
    this.startBerthGlide(v);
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

  private completeArrival(v: Vessel, secondsOfDay: number, lagoonLevelM: number): void {
    this.releaseJunction(v);
    v.stopsCompleted += 1;
    this.totalStopsCompleted += 1;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    v.yieldingTo = -1;
    v.yieldSeconds = 0;
    v.stallSeconds = 0;
    v.sinceLastCallS = 0;
    v.scheduledLegPending = false;
    v.idleGlideTarget = null;
    v.mergingOntoLane = false;
    v.route = [];
    v.routeIndex = 0;
    v.edgeProgressM = 0;

    if (v.kind === 'vaporetto') {
      const pierId = v.stopIds[v.stopCursor];
      const lineKey = v.line ?? '1';
      this.totalActvCompletedCalls += 1;
      this.actvCompletedByLine.set(lineKey, (this.actvCompletedByLine.get(lineKey) ?? 0) + 1);
      this.lastActvCallSecByLine.set(lineKey, secondsOfDay);
      v.state = 'docked';
      this.placeAtBerth(v);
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
        const homeSt = this.net.stazioById.get(v.homeId);
        const atHome = homeSt !== undefined && v.nodeId === homeSt.canalNode;
        if (!atHome && this.canalNodeShoreDist[v.nodeId] > 75) {
          // Mid-lagoon termination without shoreline access: sail to nearest shore or hold safely aboard (F13)!
          const toShore = this.findNearestShoreRoute(v, lagoonLevelM);
          if (toShore && toShore.length > 0) {
            v.activeFareEur = 0;
            v.route = toShore;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            v.state = 'underway';
            return;
          }
          v.state = 'docked';
          this.placeAtBerth(v);
          v.dwellRemainingS = 10;
          return;
        }
        const pid = v.bookedPersonId;
        const completed = atHome && v.activeFareEur > 0;
        const fare = completed ? v.activeFareEur : 0;
        this.alightTrackedPassenger(v, pid);
        v.bookedPersonId = null;
        v.activeFareEur = 0;
        this.cb.onGondolaDropoff?.(v, pid, v.nodeId, fare, completed);
      }
      v.state = 'docked';
      this.placeAtBerth(v);
      v.dwellRemainingS = CONFIG.marine.classes.gondola.dwellSeconds + this.rng.range(10, 40);
      return;
    }

    if (v.kind === 'traghetto') {
      v.state = 'docked';
      this.placeAtBerth(v);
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
          const { zoneId: launchZone, exitDe: launchExit } = this.launchJunctionFor(v, trip);
          if (
            this.isLaneEntryClear(v, trip[0]) &&
            (launchZone === -1 || this.tryAcquireJunction(v, launchZone, launchExit)) &&
            (!this.isSingleDir(trip[0].edge) || this.acquireRioLock(v, trip[0]))
          ) {
            const pose = this.net.sampleDirected(trip[0], 0, this.starboardOf(trip[0]));
            this.launchOntoLane(v, pose, 1);
            v.state = 'underway';
          } else {
            this.releaseJunction(v);
            v.state = 'waiting-rio';
            v.waitSeconds = 0;
            this.placeAtWaitingPocket(v);
          }
          return;
        }
        // Unable to route leg 2: release cleanly with 0 fare and completed=false (F13)
        const pid = v.bookedPersonId;
        v.bookedPersonId = null;
        v.taxiPhase = 'idle';
        v.activeFareEur = 0;
        this.cb.onTaxiDropoff?.(v, pid, v.nodeId, 0, false);
        v.state = 'idle';
        this.startBerthGlide(v);
        return;
      }
      if (v.bookedPersonId !== null) {
        const pid = v.bookedPersonId;
        const fare = v.activeFareEur;
        this.alightTrackedPassenger(v, pid);
        v.bookedPersonId = null;
        v.activeFareEur = 0;
        this.cb.onTaxiDropoff?.(v, pid, v.nodeId, fare, fare > 0);
      }
      v.taxiPhase = 'idle';
      v.ambientPassengers = 0;
      v.passengers = v.trackedPassengerIds.size;
      v.state = 'idle';
      this.startBerthGlide(v);
      v.dwellRemainingS = CONFIG.marine.classes.waterTaxi.dwellSeconds;
      return;
    }

    if (v.kind === 'cargoBarge') {
      if (v.cargoPhase === 'to-origin' && v.originWharfId && v.stagedOrders.length > 0) {
        // Arrived at wholesale origin wharf: verify exact origin node & berth token, load crates, then dock briefly!
        this.loadStagedOrdersAtOrigin(v, v.originWharfId, v.stagedOrders);
        v.cargoPhase = 'to-dest';
        v.state = 'docked';
        this.placeAtBerth(v);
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
        this.placeAtBerth(v);
        v.dwellRemainingS = Math.min(120, crates * CONFIG.marine.classes.cargoBarge.unloadSecondsPerCrate);
        return;
      }
      v.cargoPhase = 'idle';
      v.state = 'docked';
      this.placeAtBerth(v);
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
        this.placeAtBerth(v);
        v.dwellRemainingS = take > 0 ? Math.min(120, take * CONFIG.marine.classes.wasteBarge.loadSecondsPerBin) : 5;
      } else {
        const hauled = v.wasteBins;
        this.totalWasteBinsHauled += hauled;
        if (hauled > 0 && v.targetWharfId) this.cb.onWasteCollected?.(v, v.targetWharfId, hauled);
        v.wasteBins = 0;
        v.state = 'docked';
        this.placeAtBerth(v);
        v.dwellRemainingS = 40;
      }
      return;
    }

    v.state = 'docked';
    this.placeAtBerth(v);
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

    // 3. Independent O(N^2) physical 2D OBB hull overlap across EVERY underway vessel vs ALL vessels in ANY state (F1)
    //    plus active closed-edge check respecting grandfathered mid-edge exits (F33).
    const all = this.vessels;
    for (let i = 0; i < all.length; i += 1) {
      const a = all[i];
      if (a.state === 'underway' && a.routeIndex < a.route.length && a.edgeProgressM > 0.01) {
        const eid = a.route[a.routeIndex].edge.id;
        if (this.closedEdges.has(eid) && this.grandfatheredClosedEdge.get(a.id) !== eid) {
          this.closedEdgeViolations += 1;
        }
      }
      const sa = specFor(a.kind);
      for (let j = i + 1; j < all.length; j += 1) {
        const b = all[j];
        // Any pair where at least one craft is underway must NEVER physically overlap hulls (margin = 0)!
        if (a.state !== 'underway' && b.state !== 'underway') continue;
        if (Math.abs(a.x - b.x) > 32 || Math.abs(a.y - b.y) > 32) continue;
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
        Math.imul(
          v.id + v.passengers * 17 + v.cargoCrates * 53 + v.wasteBins * 97 + v.routeIndex * 131 + v.stopCursor * 199 + v.route.length * 257,
          83492791,
        )
      ) >>> 0;
      for (let ri = 0; ri < v.route.length; ri += 1) {
        const re = v.route[ri];
        h = Math.imul(h ^ ((re.edgeId << 1) | (re.reversed ? 1 : 0)), 2654435761) >>> 0;
      }
      // F39: Hash full future ACTV stop itinerary, direction & exact service-clock state so ANY schedule mutation alters checksum!
      h = Math.imul(
        h ^ (v.direction + 2) ^ (v.scheduledLegPending ? 0x9e3779b1 : 0) ^ (v.mergingOntoLane ? 0x85ebca6b : 0),
        1597334677,
      ) >>> 0;
      HASH_F64[0] = v.sinceLastCallS;
      h = Math.imul(h ^ HASH_U32[0], 2654435761) >>> 0;
      h = Math.imul(h ^ HASH_U32[1], 1597334677) >>> 0;
      HASH_F64[0] = v.expectedLegBudgetS;
      h = Math.imul(h ^ HASH_U32[0], 2246822519) >>> 0;
      h = Math.imul(h ^ HASH_U32[1], 3266489917) >>> 0;
      if (v.idleGlideTarget) {
        HASH_F64[0] = v.idleGlideTarget.x;
        h = Math.imul(h ^ HASH_U32[0], 668265263) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2654435761) >>> 0;
        HASH_F64[0] = v.idleGlideTarget.y;
        h = Math.imul(h ^ HASH_U32[0], 1597334677) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2246822519) >>> 0;
        HASH_F64[0] = v.idleGlideTarget.heading;
        h = Math.imul(h ^ HASH_U32[0], 3266489917) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 83492791) >>> 0;
      }
      for (let si = 0; si < v.stopIds.length; si += 1) {
        const sid = v.stopIds[si];
        let sh = sid.length;
        for (let ci = 0; ci < sid.length; ci += 1) sh = Math.imul(sh ^ sid.charCodeAt(ci), 2654435761) >>> 0;
        h = Math.imul(h ^ sh ^ (si * 131), 2246822519) >>> 0;
      }
    }
    return h >>> 0;
  }
}
