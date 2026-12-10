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

import { angleDiff, clamp, lerpAngle } from '../behaviour/geometry.ts';
import { bridgeArchOffset, pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData, CanalEdge, Canals, Land, Streets } from '../../shared/layout.ts';
import {
  buildingsSignature,
  obbEdgeDistance,
  resolvePontoons,
  starboardOffsetForCanal,
  vaporettoHullPontoonDistance,
  vaporettoHullPontoonGapExceeds,
  type PontoonPose,
} from '../../shared/pontoons.ts';
import { elevationAt, railElevationAt, subdividePolyline } from '../../shared/sestieri.ts';
import { CONFIG } from '../config.ts';
import type { Rng } from '../rng.ts';
import type { TideSim } from '../water/tide.ts';
import { CanalNet, type DirectedEdge } from './net.ts';
import { specFor, stepHydrodynamics, wakeEnergyFor, wakeIntensityFor, waveAttitude, type VesselClass } from './physics.ts';

const HASH_F64 = new Float64Array(1);
const HASH_U32 = new Uint32Array(HASH_F64.buffer);

export type BerthSlotRole = 'pier' | 'wharf' | 'wharfOvf' | 'trag' | 'stazio' | 'aux';

export interface BerthSlot {
  readonly id: number;
  readonly nodeId: number;
  readonly role: BerthSlotRole;
  readonly x: number;
  readonly y: number;
  readonly heading: number;
  readonly len: number;
  readonly beam: number;
  readonly airDraft: number;
  readonly edgeId: number;
  readonly sAlong: number;
  readonly side: 1 | -1;
  readonly peelX: number;
  readonly peelY: number;
  readonly peelHeading: number;
  readonly peelDist: number;
  readonly requirePeel: boolean;
  readonly anchorDist: number;
}

const BERTH_SLOT_CACHE = new WeakMap<
  Canals,
  {
    readonly landRef: Land | undefined;
    readonly buildingsRef: readonly BuildingData[] | undefined;
    readonly buildingsSig: string;
    readonly byNode: Map<number, readonly BerthSlot[]>;
    readonly all: readonly BerthSlot[];
    readonly nextId: number;
  }
>();

const WGRID_X0 = -2600;
const WGRID_X1 = 2800;
const WGRID_Y0 = -1800;
const WGRID_Y1 = 1900;
const WGRID_NX = (WGRID_X1 - WGRID_X0) / 4; // 1350
const WGRID_NY = (WGRID_Y1 - WGRID_Y0) / 4; // 925

interface BoundedPoly {
  ring: readonly number[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  slabs: Float64Array[];
}

interface TerrainIndexCache {
  readonly buildingsRef: readonly BuildingData[] | undefined;
  readonly buildingsSig: string;
  readonly landIslands: { outer: BoundedPoly; holes: BoundedPoly[] }[];
  readonly landCutouts: { outer: BoundedPoly; holes: BoundedPoly[] }[];
  readonly islandGrid: Map<number, { outer: BoundedPoly; holes: BoundedPoly[] }[]>;
  readonly cutoutGrid: Map<number, { outer: BoundedPoly; holes: BoundedPoly[] }[]>;
  readonly buildingGrid: Map<number, { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number }[]>;
  readonly waterCellGrid: Uint8Array;
}

const TERRAIN_INDEX_CACHE = new WeakMap<Land, TerrainIndexCache>();
const PONTOON_CACHE = new WeakMap<
  Canals,
  {
    readonly landRef: Land | undefined;
    readonly buildingsRef: readonly BuildingData[] | undefined;
    readonly buildingsSig: string;
    readonly pontoons: readonly PontoonPose[];
  }
>();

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
  /** Optional smooth off-fairway mooring glide target when a vessel settles into its berth (<= maxSpeedMs, F34). */
  idleGlideTarget: { x: number; y: number; heading: number } | null;
  /** True while smoothly merging from a moored berth, eviction start or waiting pocket onto the starboard lane (F34/F37). */
  mergingOntoLane: boolean;
  /** Assigned precomputed single-row berth slot ID (-1 when none, F0/F37). */
  berthSlotId: number;
  /** Active open-water merge waypoints ([peelPt?, mergePose]) traversed at <= maxSpeedMs * dt (F37). */
  mergeWaypoints: { x: number; y: number; heading: number }[];
  /** Target longitudinal progress (m) along `route[routeIndex]` upon completing active merge (F37). */
  mergeTargetS: number;
  /** True once a merging vessel's hull has entered the active fairway and claims crossing stand-on priority (F31/F37). */
  mergeCommitted: boolean;
  /** Consecutive ticks blocked while executing an active merge maneuver. */
  mergeBlockedTicks: number;
  /** Active underway final-docking approach waypoints (stays underway & holds locks until safely moored off-fairway, F37). */
  dockingTarget: { x: number; y: number; heading: number } | null;
  /** Optional intermediate open-water detour waypoint during active docking approach. */
  dockingDetour: { x: number; y: number; heading: number } | null;
  /** Consecutive ticks blocked while executing an active final-docking approach. */
  dockingBlockedTicks: number;
  /** Total elapsed seconds in the current docking approach (monotonic, prevents ping-pong loops). */
  dockingElapsedS: number;
  /** Deferred vaporetto pier ID waiting until `idleGlideTarget` finishes mooring beside the pontoon (F0). */
  pendingDockPierId: string | null;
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

/** The 80 m terrain cells with cell coordinates in this range are read through a flat table, the rest through the
 *  grids' maps (x from -3,840 m to 3,840 m, y from -3,200 m to 3,200 m: all of Venice and its lagoon margin). */
const TCELL_GX0 = -48;
const TCELL_GY0 = -40;
const TCELL_NX = 96;
const TCELL_NY = 80;

/** Everything the 80 m grids hold for one cell: the very arrays stored under that cell's key (or undefined). */
interface TerrainCell {
  readonly buildings: { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number }[] | undefined;
  readonly islands: { outer: BoundedPoly; holes: BoundedPoly[] }[] | undefined;
  readonly cutouts: { outer: BoundedPoly; holes: BoundedPoly[] }[] | undefined;
  readonly pontoons: PontoonPose[] | undefined;
  readonly poles: { x: number; y: number; r: number }[] | undefined;
}

/** Rail spans are bucketed over the Santa Lucia corridor box (the box `isHullClearOfBridges` gates on). */
const RAIL_CELL = 16;
const RAIL_X0 = -1650;
const RAIL_Y0 = 350;
const RAIL_NX = 34;
const RAIL_NY = 42;

/** Cell of a coordinate on one axis of the rail grid, held inside the grid (outliers fall in the edge cells). */
function railCell(v: number, origin: number, count: number): number {
  const c = Math.floor((v - origin) / RAIL_CELL);
  return c < 0 ? 0 : c >= count ? count - 1 : c;
}

/** Scratch list of the committed slots near one peel sweep segment (filled and read inside one `segClear` call). */
const SWEEP_SLOTS: BerthSlot[] = [];

/** Where `MarineSim.scanLaneAhead` leaves its three answers (read at once by its only caller). */
const LANE_AHEAD = { maxAllowedProgress: Infinity, minGap: Infinity, leaderSpeed: 0 };

/**
 * `hullsOverlap` for callers that test one hull against many and already hold the terms it derives: the centre
 * offset (dx, dy) = b - a, the reach `(aLen + bLen) * 0.5 + margin + 1`, each hull's heading cosine and sine,
 * and each hull's half length and half beam grown by the margin. Same arithmetic, same answer.
 */
function hullsOverlapTrig(
  dx: number,
  dy: number,
  maxR: number,
  ca: number,
  sa: number,
  haL: number,
  haW: number,
  cb: number,
  sb: number,
  hbL: number,
  hbW: number,
): boolean {
  if (dx * dx + dy * dy >= maxR * maxR) return false;
  const cDot = Math.abs(ca * cb + sa * sb);
  const sDot = Math.abs(ca * sb - sa * cb);
  if (Math.abs(dx * ca + dy * sa) >= haL + cDot * hbL + sDot * hbW) return false;
  if (Math.abs(-dx * sa + dy * ca) >= haW + sDot * hbL + cDot * hbW) return false;
  if (Math.abs(dx * cb + dy * sb) >= cDot * haL + sDot * haW + hbL) return false;
  if (Math.abs(-dx * sb + dy * cb) >= sDot * haL + cDot * haW + hbW) return false;
  return true;
}

/** Hull-shaped samples as flat columns: centre, heading (with its cosine and sine), length and beam. */
interface HullSampleTable {
  readonly n: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly h: Float64Array;
  readonly cos: Float64Array;
  readonly sin: Float64Array;
  readonly len: Float64Array;
  readonly beam: Float64Array;
}

function hullSampleTable(x: number[], y: number[], h: number[], len: number[], beam: number[]): HullSampleTable {
  const n = x.length;
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    cos[i] = Math.cos(h[i]);
    sin[i] = Math.sin(h[i]);
  }
  return {
    n,
    x: Float64Array.from(x),
    y: Float64Array.from(y),
    h: Float64Array.from(h),
    cos,
    sin,
    len: Float64Array.from(len),
    beam: Float64Array.from(beam),
  };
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
  private readonly fineRng: Rng;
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
  /** Every sample of the index above once, as flat columns (the berth-slot builder searches them by place). */
  private laneSampleTable: HullSampleTable | null = null;
  /** Exact land islands, canal cutouts and building spatial hash so berth/waiting pockets NEVER touch land or buildings (F0). */
  private readonly landIslands: { outer: BoundedPoly; holes: BoundedPoly[] }[] = [];
  private readonly landCutouts: { outer: BoundedPoly; holes: BoundedPoly[] }[] = [];
  private readonly islandGrid: Map<number, { outer: BoundedPoly; holes: BoundedPoly[] }[]> = new Map();
  private readonly cutoutGrid: Map<number, { outer: BoundedPoly; holes: BoundedPoly[] }[]> = new Map();
  private readonly buildingGrid: Map<number, { ring: readonly number[]; minX: number; maxX: number; minY: number; maxY: number }[]> = new Map();
  /** Exact 4 m cell classification grid (0=unknown, 1=pure open water, 2=pure land, 3=boundary; R22). */
  private readonly waterCellGrid: Uint8Array | null = null;
  /** Shared resolved floating ACTV imbarcaderi pontoon boxes so zero hulls ever clip pontoons (F0). */
  private readonly pontoons: readonly PontoonPose[];
  private readonly pontoonByPierId = new Map<string, PontoonPose>();
  private readonly pontoonGrid = new Map<number, PontoonPose[]>();
  /** One record per 80 m cell, filled at the first read of the cell, so the hot water tests do one table read
   *  instead of a map lookup per grid. Null until every grid is complete (the end of the constructor's indexing). */
  private terrainCells: (TerrainCell | undefined)[] | null = null;
  /** Bricole channel markers & Grand Canal mooring poles (strictly avoided by every vessel hull, F0). */
  private readonly poles: { x: number; y: number; r: number }[] = [];
  private readonly poleGrid = new Map<number, { x: number; y: number; r: number }[]>();
  private tickStartX = new Float64Array(0);
  private tickStartY = new Float64Array(0);
  private tickStartH = new Float64Array(0);
  private readonly vesselIndexById = new Map<number, number>();
  private tickEdgeWidth = new Float64Array(0);
  private tickShelter = new Float64Array(0);
  private tickEdgeSpeedLimit = new Float64Array(0);
  private tickPlannedGroundSpd = new Float64Array(0);
  private internalWaterSpeed = new Float64Array(0);
  private reportedWaterSpeed = new Float64Array(0);
  /** Zero-allocation per-vessel 10 Hz kinematic sub-step trajectory plans built once per 1 Hz strategic second. */
  private readonly subPlans: {
    mode: 0 | 1 | 2 | 3;
    startX: number;
    startY: number;
    startH: number;
    endX: number;
    endY: number;
    endH: number;
    endHeave: number;
    endPitch: number;
    endRoll: number;
    endGroundSpd: number;
    endWaterSpd: number;
    endWake: number;
    startDe: DirectedEdge | null;
    endDe: DirectedEdge | null;
    startLat: number;
    endLat: number;
    startRouteIdx: number;
    endRouteIdx: number;
    startProg: number;
    endProg: number;
    edgeKind: CanalEdge['kind'] | 'docked';
  }[] = [];
  /** True strictly between `prepareSubsteps()` and the final `stepMove(moveSubsteps - 1)` of a second. */
  private midSubstepActive = false;
  private readonly hasTerrainIndex: boolean;
  private readonly landRef: Land | undefined;
  private readonly buildingsRef: readonly BuildingData[] | undefined;
  private readonly buildingsSig: string;
  private lastSecondsOfDay = 0;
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
  private readonly bridgeGrid = new Map<number, typeof this.bridgeDecks>();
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
  /** `railSpans` indices bucketed by the grid cell holding each span box's low corner (cell order, then span order),
   *  so the bridge test reads the spans near a hull instead of all of them. */
  private railCellStart = new Int32Array(RAIL_NX * RAIL_NY + 1);
  private railCellSpans = new Int32Array(0);
  /** Spans the grid cannot place (a non-finite box); every query tests them. */
  private railLooseSpans: number[] = [];
  /** Widest and tallest placed span box: how far below a query box a span's low corner can lie. */
  private railMaxBoxW = 0;
  private railMaxBoxH = 0;
  /** Minimum distance (m) from each canal node to the nearest solid street node so occupied craft never disembark mid-lagoon (F13). */
  private readonly canalNodeShoreDist: Float32Array;
  /** Global single-row class-partitioned open-water berth slots per canal node (F0, F37). */
  private readonly berthSlotsByNode = new Map<number, BerthSlot[]>();
  private readonly berthSlotById = new Map<number, BerthSlot>();
  private readonly allBerthSlots: BerthSlot[] = [];
  private readonly slotOccupant = new Map<number, number>();
  private nextBerthSlotId = 1;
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
  unberthedCargoUnloads = 0;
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
    this.fineRng = rng.fork('speed-fines');
    this.cb = callbacks;
    this.hasTerrainIndex = Boolean(land);
    this.landRef = land;
    this.buildingsRef = buildings;
    this.buildingsSig = buildingsSignature(buildings);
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
        const brEntry = {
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
        };
        this.bridgeDecks.push(brEntry);
        const bgx0 = Math.floor((brEntry.minX - 24) / 80);
        const bgx1 = Math.floor((brEntry.maxX + 24) / 80);
        const bgy0 = Math.floor((brEntry.minY - 24) / 80);
        const bgy1 = Math.floor((brEntry.maxY + 24) / 80);
        for (let gx = bgx0; gx <= bgx1; gx += 1) {
          for (let gy = bgy0; gy <= bgy1; gy += 1) {
            const bk = ((gx + 4096) << 13) | (gy + 4096);
            let bl = this.bridgeGrid.get(bk);
            if (!bl) {
              bl = [];
              this.bridgeGrid.set(bk, bl);
            }
            bl.push(brEntry);
          }
        }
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
      this.indexRailSpans();
      this.measureShoreDistances(canals, streets);
    }
    if (land) {
      const cachedTerrain = TERRAIN_INDEX_CACHE.get(land);
      if (cachedTerrain && cachedTerrain.buildingsRef === buildings && cachedTerrain.buildingsSig === this.buildingsSig) {
        this.landIslands = cachedTerrain.landIslands;
        this.landCutouts = cachedTerrain.landCutouts;
        this.islandGrid = cachedTerrain.islandGrid;
        this.cutoutGrid = cachedTerrain.cutoutGrid;
        this.buildingGrid = cachedTerrain.buildingGrid;
        this.waterCellGrid = cachedTerrain.waterCellGrid;
      } else {
        const SLAB = 16;
        const makeBP = (ring: readonly number[], withSlabs = false): BoundedPoly => {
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
        const CELL = 80;
        const gKey = (gx: number, gy: number): number => ((gx + 4096) << 13) | (gy + 4096);
        const wGrid = new Uint8Array(WGRID_NX * WGRID_NY);
        const markRingBoundary = (ring: readonly number[]): void => {
          for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
            const ax = ring[j];
            const ay = ring[j + 1];
            const bx = ring[i];
            const by = ring[i + 1];
            const dx = bx - ax;
            const dy = by - ay;
            const segLen = Math.hypot(dx, dy);
            const steps = Math.max(1, Math.ceil(segLen / 1.5));
            for (let s = 0; s <= steps; s += 1) {
              const t = s / steps;
              const px = ax + dx * t;
              const py = ay + dy * t;
              const cx0 = Math.max(0, Math.floor((px - 0.8 - WGRID_X0) * 0.25));
              const cx1 = Math.min(WGRID_NX - 1, Math.floor((px + 0.8 - WGRID_X0) * 0.25));
              const cy0 = Math.max(0, Math.floor((py - 0.8 - WGRID_Y0) * 0.25));
              const cy1 = Math.min(WGRID_NY - 1, Math.floor((py + 0.8 - WGRID_Y0) * 0.25));
              for (let cy = cy0; cy <= cy1; cy += 1) {
                const row = cy * WGRID_NX;
                for (let cx = cx0; cx <= cx1; cx += 1) wGrid[row + cx] = 3;
              }
            }
          }
        };
        for (const isl of land.islands) {
          const entry = {
            outer: makeBP(isl.poly.outer, true),
            holes: (isl.poly.holes ?? []).map((h) => makeBP(h, true)),
          };
          this.landIslands.push(entry);
          markRingBoundary(entry.outer.ring);
          for (const h of entry.holes) markRingBoundary(h.ring);
          const gx0 = Math.floor(entry.outer.minX / CELL);
          const gx1 = Math.floor(entry.outer.maxX / CELL);
          const gy0 = Math.floor(entry.outer.minY / CELL);
          const gy1 = Math.floor(entry.outer.maxY / CELL);
          for (let gx = gx0; gx <= gx1; gx += 1) {
            for (let gy = gy0; gy <= gy1; gy += 1) {
              const k = gKey(gx, gy);
              let list = this.islandGrid.get(k);
              if (!list) {
                list = [];
                this.islandGrid.set(k, list);
              }
              list.push(entry);
            }
          }
        }
        for (const cut of land.canalCutouts) {
          const entry = {
            outer: makeBP(cut.outer, true),
            holes: (cut.holes ?? []).map((h) => makeBP(h, true)),
          };
          this.landCutouts.push(entry);
          markRingBoundary(entry.outer.ring);
          for (const h of entry.holes) markRingBoundary(h.ring);
          const gx0 = Math.floor(entry.outer.minX / CELL);
          const gx1 = Math.floor(entry.outer.maxX / CELL);
          const gy0 = Math.floor(entry.outer.minY / CELL);
          const gy1 = Math.floor(entry.outer.maxY / CELL);
          for (let gx = gx0; gx <= gx1; gx += 1) {
            for (let gy = gy0; gy <= gy1; gy += 1) {
              const k = gKey(gx, gy);
              let list = this.cutoutGrid.get(k);
              if (!list) {
                list = [];
                this.cutoutGrid.set(k, list);
              }
              list.push(entry);
            }
          }
        }
        if (buildings) {
          for (const b of buildings) {
            const bp = makeBP(b.poly);
            const cx0 = Math.max(0, Math.floor((bp.minX - 1.0 - WGRID_X0) * 0.25));
            const cx1 = Math.min(WGRID_NX - 1, Math.floor((bp.maxX + 1.0 - WGRID_X0) * 0.25));
            const cy0 = Math.max(0, Math.floor((bp.minY - 1.0 - WGRID_Y0) * 0.25));
            const cy1 = Math.min(WGRID_NY - 1, Math.floor((bp.maxY + 1.0 - WGRID_Y0) * 0.25));
            for (let cy = cy0; cy <= cy1; cy += 1) {
              const row = cy * WGRID_NX;
              for (let cx = cx0; cx <= cx1; cx += 1) wGrid[row + cx] = 3;
            }
            const gx0 = Math.floor((bp.minX - 2) / CELL);
            const gx1 = Math.floor((bp.maxX + 2) / CELL);
            const gy0 = Math.floor((bp.minY - 2) / CELL);
            const gy1 = Math.floor((bp.maxY + 2) / CELL);
            for (let gx = gx0; gx <= gx1; gx += 1) {
              for (let gy = gy0; gy <= gy1; gy += 1) {
                const key = gKey(gx, gy);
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
        this.waterCellGrid = wGrid;
        TERRAIN_INDEX_CACHE.set(land, {
          buildingsRef: buildings,
          buildingsSig: this.buildingsSig,
          landIslands: this.landIslands,
          landCutouts: this.landCutouts,
          islandGrid: this.islandGrid,
          cutoutGrid: this.cutoutGrid,
          buildingGrid: this.buildingGrid,
          waterCellGrid: wGrid,
        });
      }
    }

    for (const w of canals.wharves) {
      if (w.kind === 'waste') {
        this.wharfWaste.set(w.id, 10);
        this.openingWasteBins += 10;
      }
    }

    const cachedPontoons = PONTOON_CACHE.get(canals);
    if (
      cachedPontoons &&
      cachedPontoons.landRef === land &&
      cachedPontoons.buildingsRef === buildings &&
      cachedPontoons.buildingsSig === this.buildingsSig
    ) {
      this.pontoons = cachedPontoons.pontoons;
    } else {
      this.pontoons = resolvePontoons(canals, land, buildings);
      PONTOON_CACHE.set(canals, {
        landRef: land,
        buildingsRef: buildings,
        buildingsSig: this.buildingsSig,
        pontoons: this.pontoons,
      });
    }
    for (const pt of this.pontoons) {
      this.pontoonByPierId.set(pt.pierId, pt);
      const pgx0 = Math.floor((pt.x - 32) / 80);
      const pgx1 = Math.floor((pt.x + 32) / 80);
      const pgy0 = Math.floor((pt.y - 32) / 80);
      const pgy1 = Math.floor((pt.y + 32) / 80);
      for (let gx = pgx0; gx <= pgx1; gx += 1) {
        for (let gy = pgy0; gy <= pgy1; gy += 1) {
          const pk = ((gx + 4096) << 13) | (gy + 4096);
          let pl = this.pontoonGrid.get(pk);
          if (!pl) {
            pl = [];
            this.pontoonGrid.set(pk, pl);
          }
          pl.push(pt);
        }
      }
    }
    const pushPole = (px: number, py: number, r: number): void => {
      const entry = { x: px, y: py, r };
      this.poles.push(entry);
      const gx0 = Math.floor((px - 24) / 80);
      const gx1 = Math.floor((px + 24) / 80);
      const gy0 = Math.floor((py - 24) / 80);
      const gy1 = Math.floor((py + 24) / 80);
      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const pk = ((gx + 4096) << 13) | (gy + 4096);
          let pl = this.poleGrid.get(pk);
          if (!pl) {
            pl = [];
            this.poleGrid.set(pk, pl);
          }
          pl.push(entry);
        }
      }
    };
    for (let i = 0; i < canals.bricole.length; i += 2) {
      pushPole(canals.bricole[i], canals.bricole[i + 1], 0.95);
    }
    for (let i = 0; i < canals.mooringPoles.length; i += 2) {
      pushPole(canals.mooringPoles[i], canals.mooringPoles[i + 1], 0.35);
    }
    // The island, cutout, building, pontoon and pole grids are complete and are not written again.
    this.terrainCells = new Array<TerrainCell | undefined>(TCELL_NX * TCELL_NY);
    this.buildJunctionZones();
    this.buildLaneSampleIndex();
    this.buildBerthSlots();
    this.refineStopLinesForPierBerths();
    this.spawnFleet();
  }

  /** Bucket the rail spans by grid cell (see `railCellStart`). */
  private indexRailSpans(): void {
    const spans = this.railSpans;
    const start = new Int32Array(RAIL_NX * RAIL_NY + 1);
    const cellOf = new Int32Array(spans.length);
    const loose: number[] = [];
    let maxW = 0;
    let maxH = 0;
    for (let i = 0; i < spans.length; i += 1) {
      const rs = spans[i];
      if (!(Number.isFinite(rs.minX) && Number.isFinite(rs.maxX) && Number.isFinite(rs.minY) && Number.isFinite(rs.maxY))) {
        cellOf[i] = -1;
        loose.push(i);
        continue;
      }
      if (rs.maxX - rs.minX > maxW) maxW = rs.maxX - rs.minX;
      if (rs.maxY - rs.minY > maxH) maxH = rs.maxY - rs.minY;
      const c = railCell(rs.minY, RAIL_Y0, RAIL_NY) * RAIL_NX + railCell(rs.minX, RAIL_X0, RAIL_NX);
      cellOf[i] = c;
      start[c + 1] += 1;
    }
    for (let c = 0; c < RAIL_NX * RAIL_NY; c += 1) start[c + 1] += start[c];
    const cursor = start.slice(0, RAIL_NX * RAIL_NY);
    const items = new Int32Array(spans.length - loose.length);
    for (let i = 0; i < spans.length; i += 1) {
      const c = cellOf[i];
      if (c < 0) continue;
      items[cursor[c]] = i;
      cursor[c] += 1;
    }
    this.railCellStart = start;
    this.railCellSpans = items;
    this.railLooseSpans = loose;
    this.railMaxBoxW = maxW;
    this.railMaxBoxH = maxH;
  }

  /** Whether a hull's dense sample grid passes under rail span `rs` without the air draft to clear it. */
  private railSpanFouls(
    rs: (typeof this.railSpans)[number],
    x: number,
    y: number,
    reach: number,
    c: number,
    s: number,
    hl: number,
    hb: number,
    lSteps: number,
    topZ: number,
  ): boolean {
    if (x + reach < rs.minX || x - reach > rs.maxX || y + reach < rs.minY || y - reach > rs.maxY) return false;
    const railHalfLimit = 1.7;
    const fbs = [-hb, -hb * 0.5, 0, hb * 0.5, hb];
    for (let li = 0; li <= lSteps; li += 1) {
      const fl = -hl + (li / lSteps) * (hl * 2);
      for (let fi = 0; fi < 5; fi += 1) {
        const fb = fbs[fi];
        const px = x + c * fl - s * fb;
        const py = y + s * fl + c * fb;
        const u = clamp(((px - rs.ax) * rs.dx + (py - rs.ay) * rs.dy) / rs.len2, 0, 1);
        const rx = rs.ax + rs.dx * u;
        const ry = rs.ay + rs.dy * u;
        const ddx = px - rx;
        const ddy = py - ry;
        if (ddx * ddx + ddy * ddy <= railHalfLimit * railHalfLimit) {
          const soffit = rs.za + (rs.zb - rs.za) * u - 0.3;
          if (topZ >= soffit) return true;
        }
      }
    }
    return false;
  }

  /** Distance from each canal node to its nearest street node: the smallest squared distance over every street
   *  node, as a plain scan finds it. The street nodes are bucketed so each canal node reads the rings of cells
   *  around it and stops once no unread cell can hold a nearer node; the smallest value is the same either way. */
  private measureShoreDistances(canals: Canals, streets: Streets): void {
    const sNodes = streets.nodes;
    const CELL = 40;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let placed = 0;
    for (let k = 0; k < sNodes.length; k += 3) {
      const sx = sNodes[k];
      const sy = sNodes[k + 1];
      // A node with a non-finite coordinate is at no finite distance: a scan never takes it as nearest.
      if (!(Number.isFinite(sx) && Number.isFinite(sy))) continue;
      placed += 1;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    const nx = placed > 0 ? Math.floor((maxX - minX) / CELL) + 1 : 0;
    const ny = placed > 0 ? Math.floor((maxY - minY) / CELL) + 1 : 0;
    const gridOk = placed > 0 && nx * ny <= 4_000_000;
    const start = new Int32Array(gridOk ? nx * ny + 1 : 1);
    const cellX = new Float64Array(gridOk ? placed : 0);
    const cellY = new Float64Array(cellX.length);
    if (gridOk) {
      for (let k = 0; k < sNodes.length; k += 3) {
        const sx = sNodes[k];
        const sy = sNodes[k + 1];
        if (!(Number.isFinite(sx) && Number.isFinite(sy))) continue;
        start[Math.floor((sy - minY) / CELL) * nx + Math.floor((sx - minX) / CELL) + 1] += 1;
      }
      for (let c = 0; c < nx * ny; c += 1) start[c + 1] += start[c];
      const cursor = start.slice(0, nx * ny);
      for (let k = 0; k < sNodes.length; k += 3) {
        const sx = sNodes[k];
        const sy = sNodes[k + 1];
        if (!(Number.isFinite(sx) && Number.isFinite(sy))) continue;
        const c = Math.floor((sy - minY) / CELL) * nx + Math.floor((sx - minX) / CELL);
        cellX[cursor[c]] = sx;
        cellY[cursor[c]] = sy;
        cursor[c] += 1;
      }
    }
    let bestD2 = Infinity;
    let qNodeX = 0;
    let qNodeY = 0;
    const scanCell = (c: number): void => {
      for (let k = start[c]; k < start[c + 1]; k += 1) {
        const ddx = cellX[k] - qNodeX;
        const ddy = cellY[k] - qNodeY;
        const d2 = ddx * ddx + ddy * ddy;
        if (d2 < bestD2) bestD2 = d2;
      }
    };
    for (let i = 0; i < canals.nodes.length; i += 1) {
      const cn = canals.nodes[i];
      bestD2 = Infinity;
      if (!gridOk || !(Number.isFinite(cn.x) && Number.isFinite(cn.y))) {
        for (let k = 0; k < sNodes.length; k += 3) {
          const ddx = sNodes[k] - cn.x;
          const ddy = sNodes[k + 1] - cn.y;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < bestD2) bestD2 = d2;
        }
        this.canalNodeShoreDist[i] = Math.sqrt(bestD2);
        continue;
      }
      qNodeX = cn.x;
      qNodeY = cn.y;
      // The canal node's own cell may lie outside the grid; rings are clipped to it.
      const qx = Math.floor((cn.x - minX) / CELL);
      const qy = Math.floor((cn.y - minY) / CELL);
      const lastRing = Math.max(qx, nx - 1 - qx, qy, ny - 1 - qy);
      for (let r = 0; r <= lastRing; r += 1) {
        // Rings 0..r-1 are read, so every unread node is at least (r - 1) cells from the canal node; the slack
        // covers rounding in the cell arithmetic. Once the best is nearer than that, no unread node can beat it.
        const bound = (r - 1) * CELL - 1e-6;
        if (bound > 0 && bestD2 < bound * bound) break;
        const y0 = qy - r;
        const y1 = qy + r;
        const x0 = qx - r;
        const x1 = qx + r;
        const cxLo = x0 < 0 ? 0 : x0;
        const cxHi = x1 >= nx ? nx - 1 : x1;
        for (let cy = y0 < 0 ? 0 : y0; cy <= y1 && cy < ny; cy += 1) {
          const row = cy * nx;
          if (cy === y0 || cy === y1) {
            for (let cx = cxLo; cx <= cxHi; cx += 1) scanCell(row + cx);
          } else {
            // A row strictly inside the ring holds only the ring's two end cells.
            if (x0 >= 0 && x0 < nx) scanCell(row + x0);
            if (x1 !== x0 && x1 >= 0 && x1 < nx) scanCell(row + x1);
          }
        }
      }
      this.canalNodeShoreDist[i] = Math.sqrt(bestD2);
    }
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
      vessel.dockingTarget = null;
      vessel.dockingDetour = null;
      vessel.dockingBlockedTicks = 0;
      vessel.dockingElapsedS = 0;
      vessel.state = 'idle';
      this.startBerthGlide(vessel);
    }
  }

  /** Evaluate a cross-system marine hail/boarding against authoritative end-of-second vessel poses when invoked mid-substep,
   *  ensuring `10x stepMove()` makes bit-identical dispatch decisions to `step()` and never overwrites a newly launched boat. */
  private withEndOfSecondPoses<T>(fn: () => T): T {
    if (!this.midSubstepActive) return fn();
    const n = this.vessels.length;
    const savedX = new Float64Array(n);
    const savedY = new Float64Array(n);
    const savedH = new Float64Array(n);
    const savedRi = new Int32Array(n);
    const savedProg = new Float64Array(n);
    const savedState: Vessel['state'][] = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const v = this.vessels[i];
      const sp = this.subPlans[i];
      savedX[i] = v.x;
      savedY[i] = v.y;
      savedH[i] = v.heading;
      savedRi[i] = v.routeIndex;
      savedProg[i] = v.edgeProgressM;
      savedState[i] = v.state;
      if (sp) {
        v.x = sp.endX;
        v.y = sp.endY;
        v.heading = sp.endH;
        if ((sp.mode === 1 || sp.mode === 2) && sp.endRouteIdx < v.route.length && v.route[sp.endRouteIdx] === sp.endDe) {
          v.routeIndex = sp.endRouteIdx;
          v.edgeProgressM = sp.endProg;
        }
      }
    }
    try {
      return fn();
    } finally {
      for (let i = 0; i < n; i += 1) {
        const v = this.vessels[i];
        const sp = this.subPlans[i];
        if (v.state !== savedState[i]) {
          // Boat was dispatched mid-second: lock its sub-plan to its authoritative launch pose so remaining sub-steps do not overwrite it.
          if (sp) {
            sp.mode = 0;
            sp.startX = sp.endX = v.x;
            sp.startY = sp.endY = v.y;
            sp.startH = sp.endH = v.heading;
            sp.startRouteIdx = sp.endRouteIdx = v.routeIndex;
            sp.startProg = sp.endProg = v.edgeProgressM;
            sp.startDe = sp.endDe = null;
          }
        } else {
          v.x = savedX[i];
          v.y = savedY[i];
          v.heading = savedH[i];
          v.routeIndex = savedRi[i];
          v.edgeProgressM = savedProg[i];
        }
      }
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
    return this.withEndOfSecondPoses(() => this.requestTrackedWaterTaxiImpl(personId, fromNode, toNode, fareEur, lagoonLevelM));
  }

  private requestTrackedWaterTaxiImpl(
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

    // F34/F37: Never snap coordinates synchronously without advancing time; the first underway tick
    // glides smoothly from the moored berth pocket onto the starboard canal lane at <= maxSpeedMs!
    const firstPose = this.net.sampleDirected(firstRoute[0], 0, this.starboardOf(firstRoute[0]));
    if (chosenToPickup.length === 0) {
      // Already at pickup pier: board immediately and sail to dropoff!
      chosen.taxiPhase = 'to-dropoff';
      chosen.route = trip;
      chosen.routeIndex = 0;
      chosen.edgeProgressM = 0;
      this.launchOntoLane(chosen, firstPose, 1, [firstPose], 0);
      this.boardTrackedPassenger(chosen, personId);
      chosen.state = 'underway';
      this.cb.onTaxiPickup?.(chosen, personId);
    } else {
      chosen.taxiPhase = 'to-pickup';
      chosen.route = chosenToPickup;
      chosen.routeIndex = 0;
      chosen.edgeProgressM = 0;
      this.launchOntoLane(chosen, firstPose, 1, [firstPose], 0);
      chosen.state = 'underway';
    }
    return chosen;
  }

  /** Board a real tracked visitor onto an available docked gondola at a stazio for a scenic canal loop. */
  boardGondolaAtStazio(personId: number, stazioId: string, fareEur: number, lagoonLevelM: number): Vessel | null {
    return this.withEndOfSecondPoses(() => this.boardGondolaAtStazioImpl(personId, stazioId, fareEur, lagoonLevelM));
  }

  private boardGondolaAtStazioImpl(personId: number, stazioId: string, fareEur: number, lagoonLevelM: number): Vessel | null {
    const stazio = this.net.stazioById.get(stazioId);
    if (!stazio) return null;
    // Rotate docked gondolas at the same stazio by fewest completed trips (FIFO queue fairness)
    const candidates = this.vessels
      .filter(
        (g) =>
          g.kind === 'gondola' &&
          g.state === 'docked' &&
          g.homeId === stazioId &&
          g.nodeId === stazio.canalNode &&
          g.bookedPersonId === null,
      )
      .sort((a, b) => a.stopsCompleted - b.stopsCompleted || a.id - b.id);
    for (const gondola of candidates) {
      if (!this.planGondolaLoop(gondola, lagoonLevelM)) continue;
      if (gondola.route.length === 0) continue;
      // Use the exact same curved departure planner as ambient departures so enclosed basins like
      // Bacino Orseolo (n262 -> curved Rio Orseolo e273) board tracked visitors on the first hail (F0)!
      const depPlan = this.buildDeparturePlan(gondola, lagoonLevelM);
      if (!depPlan) {
        gondola.route = [];
        continue;
      }
      const targetDe = gondola.route[depPlan.targetRouteIndex];
      if (
        (depPlan.targetRouteIndex === 0 && depPlan.mergeS <= 1.0 && !this.isLaneEntryClear(gondola, gondola.route[0])) ||
        this.findMergeCorridorBlocker(gondola, targetDe, depPlan.mergeS, depPlan.waypoints, lagoonLevelM) !== -1
      ) {
        gondola.route = [];
        continue;
      }
      const baseLaunch = this.launchJunctionFor(gondola, gondola.route);
      const launchZone = depPlan.bypassZone ? -1 : baseLaunch.zoneId;
      const launchExit = baseLaunch.exitDe;
      gondola.mergeWaypoints = depPlan.waypoints;
      gondola.mergeTargetS = depPlan.mergeS;
      if (launchZone !== -1 && !this.tryAcquireJunction(gondola, launchZone, launchExit)) {
        gondola.mergeWaypoints = [];
        gondola.route = [];
        continue;
      }
      if (this.isSingleDir(targetDe.edge) && !this.acquireRioLock(gondola, targetDe)) {
        this.releaseJunction(gondola);
        gondola.mergeWaypoints = [];
        gondola.route = [];
        continue;
      }
      gondola.bookedPersonId = personId;
      gondola.activeFareEur = fareEur;
      gondola.ambientPassengers = 0;
      gondola.routeIndex = depPlan.targetRouteIndex;
      gondola.edgeProgressM = depPlan.mergeS;
      this.launchOntoLane(gondola, depPlan.waypoints[depPlan.waypoints.length - 1], 1, depPlan.waypoints, depPlan.mergeS);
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
    idle.taxiPhase = 'to-dropoff';
    idle.bookedPersonId = null;
    idle.activeFareEur = 0; // Ambient visual traffic never invents unbacked economic revenue
    idle.ambientPassengers = this.rng.int(1, 4);
    idle.passengers = idle.ambientPassengers;
    idle.route = combined;
    idle.routeIndex = 0;
    idle.edgeProgressM = 0;
    this.launchOntoLane(idle, firstPose, 1, [firstPose], 0);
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
        berthSlotId: -1,
        mergeWaypoints: [],
        mergeTargetS: 0,
        mergeCommitted: false,
        mergeBlockedTicks: 0,
        dockingTarget: null,
        dockingDetour: null,
        dockingBlockedTicks: 0,
        dockingElapsedS: 0,
        pendingDockPierId: null,
        homeId,
        targetWharfId: null,
        // Every vessel is born with every field, the two optional ones included, so all vessels share one object
        // layout and the per-second planner is compiled once for all of them (a vessel that gained `line` or
        // `cargoCommodity` later had a layout of its own, and each first meeting with it threw compiled code
        // away). They come last, where they used to be added, so the fields keep their order.
        line: undefined,
        cargoCommodity: undefined,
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
    // Avoid ultra-long (> 245 m) single-direction rii whose single-boat transit exceeds 2.8 minutes,
    // while keeping Bacino Orseolo's historic ~200-238 m feeder rii (Fava, Menuo, Ostreghe) navigable!
    const baseClosed = new Set(this.closedEdges);
    for (const e of this.net.edges) {
      if (e.length > 245 && this.isSingleDir(e)) baseClosed.add(e.id);
    }
    const homeAdj = this.net.adj[stazio.canalNode] ?? [];
    const deadEndHomeEdge = homeAdj.length === 1 ? homeAdj[0].edgeId : -1;
    // Try up to 24 random destinations to find a true canal circuit (NEVER a 180° U-turn on ANY edge!)
    for (let attempt = 0; attempt < 24; attempt += 1) {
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
      if (lastOut.edgeId !== deadEndHomeEdge) noUturnClosed.add(lastOut.edgeId);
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
                // F3: cargo loading at origin strictly requires holding an active berth token AND being
                // physically moored on a `wharf` loading slot (NEVER loading 67 m away from a `wharfOvf` slip!).
                const originBerthKey = `wharf:${origin.id}`;
                if (v.heldBerthKey !== originBerthKey && !this.tryAcquireBerth(v, originBerthKey, origin.berths)) {
                  this.pendingCargo.unshift(...batch);
                  return false;
                }
                const onPhysicalWharf = this.isPhysicallyAtWharfSlot(v, origin);
                if (onPhysicalWharf) {
                  this.loadStagedOrdersAtOrigin(v, origin.id, batch);
                  v.cargoPhase = 'to-dest';
                  v.targetWharfId = dest.id;
                  v.route = originToDest;
                  v.routeIndex = 0;
                  v.edgeProgressM = 0;
                  return true;
                }
                // Glide from overflow slip into a physical `wharf` loading berth BEFORE transferring crates!
                v.stagedOrders = batch;
                v.cargoPhase = 'to-origin';
                v.targetWharfId = origin.id;
                v.route = [];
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

  /** True iff a freight barge holds a `wharf` loading slot at `origin` AND its hull is physically moored within 6.0 m of that slot (F3). */
  private isPhysicallyAtWharfSlot(v: Vessel, origin: { canalNode: number } | undefined): boolean {
    if (!this.hasTerrainIndex) return true;
    const curSlot = v.berthSlotId !== -1 ? this.berthSlotById.get(v.berthSlotId) : undefined;
    return (
      curSlot !== undefined &&
      curSlot.role === 'wharf' &&
      (!origin || curSlot.nodeId === origin.canalNode) &&
      v.idleGlideTarget === null &&
      Math.hypot(v.x - curSlot.x, v.y - curSlot.y) <= 6.0
    );
  }

  private deliverCargoAtDest(v: Vessel, destWharfId: string): void {
    const dest = this.net.wharfById.get(destWharfId);
    if (dest && v.nodeId === dest.canalNode) this.cargoUnloadsAtDest += 1;
    else this.cargoUnloadsAwayFromDest += 1;
    const onPhysicalWharf = this.isPhysicallyAtWharfSlot(v, dest);
    if (v.heldBerthKey !== `wharf:${destWharfId}` || !onPhysicalWharf) this.unberthedCargoUnloads += 1;
    const crates = v.cargoCrates;
    const manifest = v.cargoManifest;
    this.totalCargoCratesDelivered += crates;
    v.cargoCrates = 0;
    v.cargoManifest = [];
    v.cargoPhase = 'idle';
    v.originWharfId = null;
    v.destWharfId = null;
    if (manifest.length > 0) this.cb.onCargoDelivered?.(v, destWharfId, manifest);
    v.dwellRemainingS = Math.min(120, crates * CONFIG.marine.classes.cargoBarge.unloadSecondsPerCrate);
  }

  private loadStagedOrdersAtOrigin(v: Vessel, originWharfId: string, orders: CargoOrder[]): void {
    const origin = this.net.wharfById.get(originWharfId);
    if (origin && v.nodeId === origin.canalNode) this.cargoLoadsAtOrigin += 1;
    else this.cargoLoadsAwayFromOrigin += 1;
    const onPhysicalWharf = this.isPhysicallyAtWharfSlot(v, origin);
    if (v.heldBerthKey !== `wharf:${originWharfId}` || !onPhysicalWharf) this.unberthedCargoLoads += 1;
    v.cargoManifest = orders;
    v.stagedOrders = [];
    v.cargoCrates = orders.reduce((s, o) => s + o.crates, 0);
    v.cargoCommodity = orders[0]?.commodity;
    this.cb.onCargoLoaded?.(v, originWharfId, orders);
  }

  /** Precompute passing-lane sample hulls near every canal node so `placeAtBerth` keeps docked/idle
   *  vessels 100% clear of EVERY passing canal lane on straightaways, curves and junctions (F1). */
  private buildLaneSampleIndex(): void {
    const smpX: number[] = [];
    const smpY: number[] = [];
    const smpH: number[] = [];
    const smpLen: number[] = [];
    const smpBeam: number[] = [];
    for (const edge of this.net.edges) {
      const wide = !needsSingleDirLock(edge);
      const off = starboardOffsetForCanal(edge.kind, edge.width, CONFIG.marine.laneOffsetFraction);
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
          smpX.push(pose.x);
          smpY.push(pose.y);
          smpH.push(pose.heading);
          smpLen.push(probeLen);
          smpBeam.push(probeBeam);
        }
      }
    }
    this.laneSampleTable = hullSampleTable(smpX, smpY, smpH, smpLen, smpBeam);
    // A node's bucket lists, in sampling order, every sample within 96 m of it on both axes. Nodes sit in
    // 128 m cells so each sample is offered only to the nodes near it; a node or a sample that cannot be
    // placed (non-finite coordinate) is paired the slow way, against everything.
    const nodes = this.net.nodes;
    const NODE_CELL = 128;
    const buckets: ({ x: number; y: number; h: number; len: number; beam: number }[] | undefined)[] = new Array(nodes.length);
    const cellNodes = new Map<number, number[]>();
    const looseNodes: number[] = [];
    const allNodes: number[] = [];
    for (let nid = 0; nid < nodes.length; nid += 1) {
      const cn = nodes[nid];
      if (!cn) continue;
      const bucket: { x: number; y: number; h: number; len: number; beam: number }[] = [];
      this.nearbyLaneSamples.set(nid, bucket);
      buckets[nid] = bucket;
      allNodes.push(nid);
      const gx = Math.floor(cn.x / NODE_CELL);
      const gy = Math.floor(cn.y / NODE_CELL);
      if (!(Math.abs(gx) < 4096 && Math.abs(gy) < 4096)) {
        looseNodes.push(nid);
        continue;
      }
      const key = ((gx + 4096) << 13) | (gy + 4096);
      const list = cellNodes.get(key);
      if (list) list.push(nid);
      else cellNodes.set(key, [nid]);
    }
    const offer = (smp: { x: number; y: number; h: number; len: number; beam: number }, nid: number): void => {
      const cn = nodes[nid];
      if (Math.abs(smp.x - cn.x) > 96 || Math.abs(smp.y - cn.y) > 96) return;
      buckets[nid]!.push(smp);
    };
    for (let i = 0; i < smpX.length; i += 1) {
      // The bucket entries are read-only, so the nodes near a sample share one object for it.
      const smp = { x: smpX[i], y: smpY[i], h: smpH[i], len: smpLen[i], beam: smpBeam[i] };
      const gx0 = Math.floor((smp.x - 96 - 1e-6) / NODE_CELL);
      const gx1 = Math.floor((smp.x + 96 + 1e-6) / NODE_CELL);
      const gy0 = Math.floor((smp.y - 96 - 1e-6) / NODE_CELL);
      const gy1 = Math.floor((smp.y + 96 + 1e-6) / NODE_CELL);
      if (!(gx0 > -4096 && gx1 < 4096 && gy0 > -4096 && gy1 < 4096)) {
        for (let k = 0; k < allNodes.length; k += 1) offer(smp, allNodes[k]);
        continue;
      }
      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const list = cellNodes.get(((gx + 4096) << 13) | (gy + 4096));
          if (!list) continue;
          for (let k = 0; k < list.length; k += 1) offer(smp, list[k]);
        }
      }
      for (let k = 0; k < looseNodes.length; k += 1) offer(smp, looseNodes[k]);
    }
  }

  /** Exact Y-slab accelerated ray-cast point-in-polygon check (100% mathematically identical to `pointInFlatRing`). */
  /** The record of 80 m cell (gx, gy), or null when the cell is outside the table (or the grids are not complete):
   *  the caller then reads the maps as before. */
  private terrainCell(gx: number, gy: number): TerrainCell | null {
    const cells = this.terrainCells;
    if (cells === null || !(gx >= TCELL_GX0 && gx < TCELL_GX0 + TCELL_NX && gy >= TCELL_GY0 && gy < TCELL_GY0 + TCELL_NY)) {
      return null;
    }
    const ci = (gy - TCELL_GY0) * TCELL_NX + (gx - TCELL_GX0);
    let cell = cells[ci];
    if (cell === undefined) {
      const key = ((gx + 4096) << 13) | (gy + 4096);
      cell = {
        buildings: this.buildingGrid.get(key),
        islands: this.islandGrid.get(key),
        cutouts: this.cutoutGrid.get(key),
        pontoons: this.pontoonGrid.get(key),
        poles: this.poleGrid.get(key),
      };
      cells[ci] = cell;
    }
    return cell;
  }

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
    const wg = this.waterCellGrid;
    if (wg && bldgPad <= 1.0 && x >= WGRID_X0 && x < WGRID_X1 && y >= WGRID_Y0 && y < WGRID_Y1) {
      const cx = ((x - WGRID_X0) * 0.25) | 0;
      const cy = ((y - WGRID_Y0) * 0.25) | 0;
      const idx = cy * WGRID_NX + cx;
      let cell = wg[idx];
      if (cell === 0) {
        cell = this.isPointInOpenWaterRaw(WGRID_X0 + (cx + 0.5) * 4, WGRID_Y0 + (cy + 0.5) * 4, 0) ? 1 : 2;
        wg[idx] = cell;
      }
      if (cell === 1) return true;
      if (cell === 2) return false;
    }
    return this.isPointInOpenWaterRaw(x, y, bldgPad);
  }

  /** True iff (x, y) is on dry land and at least `clearM` from every building footprint: somewhere a person can
   *  stand. It reads the same land, canal and building indexes as the hull checks. */
  isOpenGround(x: number, y: number, clearM: number): boolean {
    if (!this.hasTerrainIndex) return true;
    const gx = Math.floor(x / 80);
    const gy = Math.floor(y / 80);
    const key = ((gx + 4096) << 13) | (gy + 4096);
    const tc = this.terrainCell(gx, gy);
    if (this.withinBuilding(x, y, clearM, tc ? tc.buildings : this.buildingGrid.get(key))) return false;
    return !this.isPointInOpenWaterRaw(x, y, 0);
  }

  /** Inside a building footprint of `bList`, or within `pad` of one. */
  private withinBuilding(x: number, y: number, pad: number, bList: readonly { minX: number; minY: number; maxX: number; maxY: number; ring: readonly number[] }[] | undefined): boolean {
    if (!bList) return false;
    for (let i = 0; i < bList.length; i += 1) {
      const bp = bList[i];
      if (x < bp.minX - pad || x > bp.maxX + pad || y < bp.minY - pad || y > bp.maxY + pad) continue;
      if (pointInFlatRing(x, y, bp.ring)) return true;
      if (pad > 0) {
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
          if ((x - px) * (x - px) + (y - py) * (y - py) <= pad * pad) return true;
        }
      }
    }
    return false;
  }

  private isPointInOpenWaterRaw(x: number, y: number, bldgPad: number): boolean {
    const gx = Math.floor(x / 80);
    const gy = Math.floor(y / 80);
    const key = ((gx + 4096) << 13) | (gy + 4096);
    const tc = this.terrainCell(gx, gy);
    if (this.withinBuilding(x, y, bldgPad, tc ? tc.buildings : this.buildingGrid.get(key))) return false;
    const iList = tc ? tc.islands : this.islandGrid.get(key);
    if (!iList) return true;
    let inIsland = false;
    for (let i = 0; i < iList.length; i += 1) {
      const isl = iList[i];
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
    const cList = tc ? tc.cutouts : this.cutoutGrid.get(key);
    if (!cList) return false;
    for (let i = 0; i < cList.length; i += 1) {
      const cut = cList[i];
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

  /** Return true iff a dense oriented vessel hull grid sits strictly in open water
   *  and clear of every bank, floating ACTV pontoon and building footprint (<= 1.6 m spacing + 0.45 m pad, F0). */
  isHullInOpenWater(x: number, y: number, heading: number, lengthM: number, beamM: number, bldgPad = 0.45): boolean {
    if (!this.hasTerrainIndex) return true;
    const pontoonPad = Math.max(0.25, bldgPad);
    const gx = Math.floor(x / 80);
    const gy = Math.floor(y / 80);
    const gKey = ((gx + 4096) << 13) | (gy + 4096);
    const tc = this.terrainCell(gx, gy);
    const pList = tc ? tc.pontoons : this.pontoonGrid.get(gKey);
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const p = pList[i];
        if (Math.abs(x - p.x) > 30 || Math.abs(y - p.y) > 30) continue;
        if (hullsOverlap(x, y, heading, lengthM, beamM, p.x, p.y, p.heading, p.lengthM, p.widthM, pontoonPad)) {
          return false;
        }
      }
    }
    const reachP = lengthM * 0.5 + beamM * 0.5 + 2.0;
    const plList = reachP <= 24 ? (tc ? tc.poles : this.poleGrid.get(gKey)) : this.poles;
    if (plList && plList.length > 0) {
      const cP = Math.cos(heading);
      const sP = Math.sin(heading);
      const hlP = lengthM * 0.5 + 0.2;
      const hbP = beamM * 0.5 + 0.2;
      for (let i = 0; i < plList.length; i += 1) {
        const pl = plList[i];
        const dx = pl.x - x;
        const dy = pl.y - y;
        if (Math.abs(dx) > reachP || Math.abs(dy) > reachP) continue;
        // Exact OBB-vs-circle test in vessel-local frame
        const lx = dx * cP + dy * sP;
        const ly = -dx * sP + dy * cP;
        const cx = clamp(lx, -hlP, hlP);
        const cy = clamp(ly, -hbP, hbP);
        const rTot = pl.r + 0.25;
        if ((lx - cx) * (lx - cx) + (ly - cy) * (ly - cy) < rTot * rTot) return false;
      }
    }
    const hl = lengthM * 0.5 + 0.15;
    const hb = beamM * 0.5 + 0.15;
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    const effPad = Math.max(bldgPad, 0.45);
    // A hull whose whole bounding box lies in 4 m cells known to be open water passes every point test below,
    // because each of those tests reads its point's cell and finds open water. Every sample point lies within
    // (ex, ey) of the centre (the hair covers rounding), so its cell is one of the box's cells.
    const wg = this.waterCellGrid;
    if (wg && effPad <= 1.0 && hl >= 0 && hb >= 0) {
      const ex = Math.abs(c) * hl + Math.abs(s) * hb + 1e-6;
      const ey = Math.abs(s) * hl + Math.abs(c) * hb + 1e-6;
      const bx0 = x - ex;
      const bx1 = x + ex;
      const by0 = y - ey;
      const by1 = y + ey;
      if (bx0 >= WGRID_X0 && bx1 < WGRID_X1 && by0 >= WGRID_Y0 && by1 < WGRID_Y1) {
        const cx0 = ((bx0 - WGRID_X0) * 0.25) | 0;
        const cx1 = ((bx1 - WGRID_X0) * 0.25) | 0;
        const cy0 = ((by0 - WGRID_Y0) * 0.25) | 0;
        const cy1 = ((by1 - WGRID_Y0) * 0.25) | 0;
        let allWater = true;
        for (let cy = cy0; cy <= cy1 && allWater; cy += 1) {
          let idx = cy * WGRID_NX + cx0;
          for (let cx = cx0; cx <= cx1; cx += 1, idx += 1) {
            let cell = wg[idx];
            if (cell === 0) {
              // An unread cell takes its value the way `isPointInOpenWater` gives it one.
              cell = this.isPointInOpenWaterRaw(WGRID_X0 + (cx + 0.5) * 4, WGRID_Y0 + (cy + 0.5) * 4, 0) ? 1 : 2;
              wg[idx] = cell;
            }
            if (cell !== 1) {
              allWater = false;
              break;
            }
          }
        }
        if (allWater) return true;
      }
    }
    // Fast 4-corner rejection (exact subset of the dense 1.6 m hull scan -> 100% identical result, R22!)
    if (
      !this.isPointInOpenWater(x + c * hl - s * hb, y + s * hl + c * hb, effPad) ||
      !this.isPointInOpenWater(x + c * hl + s * hb, y + s * hl - c * hb, effPad) ||
      !this.isPointInOpenWater(x - c * hl - s * hb, y - s * hl + c * hb, effPad) ||
      !this.isPointInOpenWater(x - c * hl + s * hb, y - s * hl - c * hb, effPad)
    ) {
      return false;
    }
    const lSteps = Math.max(6, Math.ceil((hl * 2) / 1.6));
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
    const brList =
      reach <= 24
        ? this.bridgeGrid.get(((Math.floor(x / 80) + 4096) << 13) | (Math.floor(y / 80) + 4096))
        : this.bridgeDecks;
    const inRailBox =
      this.railSpans.length > 0 && x + reach >= -1650 && x - reach <= -1120 && y + reach >= 350 && y - reach <= 1010;
    if ((!brList || brList.length === 0) && !inRailBox) return true;
    const topZ = lagoonLevelM + airDraftM + 0.2;
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    const lSteps = Math.max(6, Math.ceil((hl * 2) / 1.6));
    if (brList) {
      for (let i = 0; i < brList.length; i += 1) {
        const br = brList[i];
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
    }
    if (inRailBox) {
      // A span is tested when its box meets the hull's reach box; only the cells that can hold such a span's low
      // corner are read (a box reaches at most the widest box past its low corner). Any span fouling blocks, so
      // the order they are read in does not matter.
      const spans = this.railSpans;
      const cx0 = railCell(x - reach - this.railMaxBoxW - 1e-6, RAIL_X0, RAIL_NX);
      const cx1 = railCell(x + reach, RAIL_X0, RAIL_NX);
      const cy0 = railCell(y - reach - this.railMaxBoxH - 1e-6, RAIL_Y0, RAIL_NY);
      const cy1 = railCell(y + reach, RAIL_Y0, RAIL_NY);
      if (cx0 <= cx1 && cy0 <= cy1) {
        const start = this.railCellStart;
        const items = this.railCellSpans;
        for (let cy = cy0; cy <= cy1; cy += 1) {
          const row = cy * RAIL_NX;
          const kEnd = start[row + cx1 + 1];
          for (let k = start[row + cx0]; k < kEnd; k += 1) {
            if (this.railSpanFouls(spans[items[k]], x, y, reach, c, s, hl, hb, lSteps, topZ)) return false;
          }
        }
        const loose = this.railLooseSpans;
        for (let k = 0; k < loose.length; k += 1) {
          if (this.railSpanFouls(spans[loose[k]], x, y, reach, c, s, hl, hb, lSteps, topZ)) return false;
        }
      } else {
        for (let i = 0; i < spans.length; i += 1) {
          if (this.railSpanFouls(spans[i], x, y, reach, c, s, hl, hb, lSteps, topZ)) return false;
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
      // F34/F37: Keep (taxi.x, taxi.y, taxi.heading) untouched so `stepMergeOntoLane` moves strictly <= maxSpeedMs * dt
      // without ever double-moving inside a single tick!
      this.launchOntoLane(taxi, chosenPose, 1, [chosenPose], chosenS);
      taxi.state = 'underway';
      taxi.taxiPhase = 'idle';
      taxi.waitSeconds = 0;
      taxi.stallSeconds = 0;
      return true;
    }
    return false;
  }

  /** Interpolate hull heading along the shortest <= 90° OBB rotation (exact mod π so 180° reversals stay parallel
   *  and 135° quay peels rotate 45° cleanly matching `buildBerthSlots`'s pre-verified peel sweep, F0/F37). */
  private interpObbHeading(ah: number, bh: number, t: number): number {
    const dh = angleDiff(bh, ah);
    if (Math.abs(dh) <= 0.5 * Math.PI) return ah + dh * t;
    const altStart = ah + Math.PI;
    return altStart + angleDiff(bh, altStart) * t;
  }

  /** Return 180°-safe shortest-OBB-arc heading candidates so narrow-canal reversals and quay peels NEVER sweep broadside (F0, F37). */
  private safeTurnHeadings(curH: number, targetH: number, dt: number): number[] {
    const dh = angleDiff(targetH, curH);
    if (Math.abs(dh) > 0.5 * Math.PI) {
      const altStart = curH + Math.PI;
      const dhAlt = angleDiff(targetH, altStart);
      const smoothAlt = altStart + clamp(dhAlt, -0.6 * dt, 0.6 * dt);
      return [smoothAlt, targetH, curH];
    }
    const smoothH = curH + clamp(dh, -0.6 * dt, 0.6 * dt);
    return [smoothH, targetH, curH];
  }

  /** Return true iff `v`'s oriented hull at `(x, y, h)` overlaps any passing canal lane near `nodeId`. */
  private hullOverlapsNearbyLanes(v: Vessel, x: number, y: number, h: number, margin = 0.25): boolean {
    const spec = specFor(v.kind);
    const laneSamples = this.nearbyLaneSamples.get(v.nodeId) ?? [];
    for (let i = 0; i < laneSamples.length; i += 1) {
      const ls = laneSamples[i];
      if (Math.abs(x - ls.x) > 32 || Math.abs(y - ls.y) > 32) continue;
      if (hullsOverlap(x, y, h, spec.lengthM, spec.beamM, ls.x, ls.y, ls.h, ls.len, ls.beam, margin)) return true;
    }
    return false;
  }

  /** Fast 5-point open-water prefilter (center + 4 hull corners) before dense `isHullInOpenWater` (R22). */
  private hullCornersInOpenWater(x: number, y: number, h: number, len: number, beam: number, pad: number): boolean {
    if (!this.hasTerrainIndex) return true;
    if (!this.isPointInOpenWater(x, y, pad)) return false;
    const hl = len * 0.5 + 0.15;
    const hb = beam * 0.5 + 0.15;
    const c = Math.cos(h);
    const s = Math.sin(h);
    return (
      this.isPointInOpenWater(x + c * hl - s * hb, y + s * hl + c * hb, pad) &&
      this.isPointInOpenWater(x + c * hl + s * hb, y + s * hl - c * hb, pad) &&
      this.isPointInOpenWater(x - c * hl - s * hb, y - s * hl + c * hb, pad) &&
      this.isPointInOpenWater(x - c * hl + s * hb, y - s * hl - c * hb, pad)
    );
  }

  /** Test whether a peel sweep (direct or 2-stage waterward standoff matching buildDeparturePlan)
   *  from `(ax, ay, ah)` to `(bx, by, bh)` stays wet, bridge-clear and disjoint from committed slots. */
  private peelSweepClear(
    ax: number,
    ay: number,
    ah: number,
    bx: number,
    by: number,
    bh: number,
    len: number,
    beam: number,
    airDraft: number,
    ignoreSlotId: number,
    slotsToCheck: readonly BerthSlot[],
    skipTerrain = false,
  ): boolean {
    const segClear = (x0: number, y0: number, h0: number, x1: number, y1: number, h1: number): boolean => {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const d = Math.hypot(dx, dy);
      const steps = Math.max(2, Math.ceil(d / 3.0));
      // Every step lies between the two ends, and a step skips a slot further than 36 m from it on either axis,
      // so a slot more than 36 m outside the ends' box is skipped at every step: leave those out once, keeping
      // the others in order. (Only with finite ends; otherwise every slot is tested as before.)
      let slots = slotsToCheck;
      if (slotsToCheck.length > 8 && x0 - x0 === 0 && y0 - y0 === 0 && x1 - x1 === 0 && y1 - y1 === 0) {
        const loX = (x0 < x1 ? x0 : x1) - 36 - 1e-6;
        const hiX = (x0 < x1 ? x1 : x0) + 36 + 1e-6;
        const loY = (y0 < y1 ? y0 : y1) - 36 - 1e-6;
        const hiY = (y0 < y1 ? y1 : y0) + 36 + 1e-6;
        SWEEP_SLOTS.length = 0;
        for (let i = 0; i < slotsToCheck.length; i += 1) {
          const s = slotsToCheck[i];
          if (s.x < loX || s.x > hiX || s.y < loY || s.y > hiY) continue;
          SWEEP_SLOTS.push(s);
        }
        slots = SWEEP_SLOTS;
      }
      for (let k = 1; k <= steps; k += 1) {
        const t = k / steps;
        const px = x0 + dx * t;
        const py = y0 + dy * t;
        const ph = this.interpObbHeading(h0, h1, t);
        if (!skipTerrain) {
          if (!this.hullCornersInOpenWater(px, py, ph, len, beam, 0.35)) return false;
          if (!this.isHullInOpenWater(px, py, ph, len, beam, 0.35)) return false;
          if (!this.isHullClearOfBridges(px, py, ph, len, beam, airDraft, 1.65)) return false;
        }
        for (let i = 0; i < slots.length; i += 1) {
          const s = slots[i];
          if (s.id === ignoreSlotId) continue;
          if (Math.abs(px - s.x) > 36 || Math.abs(py - s.y) > 36) continue;
          if (hullsOverlap(px, py, ph, len, beam, s.x, s.y, s.heading, s.len, s.beam, 0.25)) return false;
        }
      }
      return true;
    };
    if (segClear(ax, ay, ah, bx, by, bh)) return true;
    // Match buildDeparturePlan's Tier-2 perpendicular waterward standoff off quay-parallel pontoons for vaporetti.
    if (len < 18) return false;
    const nx = -Math.sin(ah);
    const ny = Math.cos(ah);
    const sideSign = (bx - ax) * nx + (by - ay) * ny >= 0 ? 1 : -1;
    for (const off of [8 * sideSign, 12 * sideSign, 18 * sideSign, -8 * sideSign]) {
      const wx = ax + nx * off;
      const wy = ay + ny * off;
      if (!skipTerrain && !this.hullCornersInOpenWater(wx, wy, ah, len, beam, 0.35)) continue;
      if (segClear(ax, ay, ah, wx, wy, ah) && segClear(wx, wy, ah, bx, by, bh)) return true;
    }
    return false;
  }

  /** Pull back junction stop-lines that sit directly across a vaporetto pier's initial departure sweep ("don't block the slip"). */
  private refineStopLinesForPierBerths(): void {
    const vSpec = specFor('vaporetto');
    for (let nid = 0; nid < this.net.nodes.length; nid += 1) {
      const slots = this.berthSlotsByNode.get(nid)?.filter((s) => s.role === 'pier') ?? [];
      if (slots.length === 0) continue;
      const deg = (this.net.adj[nid] ?? []).length;
      const z = this.nodeZone[nid] !== -1 ? this.nodeZone[nid] : deg === 1 ? this.nodeZone[this.net.adj[nid][0].to] : -1;
      if (z === -1) continue;
      const zNodes: number[] = [];
      for (let i = 0; i < this.net.nodes.length; i += 1) {
        if (this.nodeZone[i] === z) zNodes.push(i);
      }
      const outs: DirectedEdge[] = [];
      const ins: DirectedEdge[] = [];
      for (const j of zNodes) {
        for (const o of this.net.adj[j] ?? []) {
          if (o.to !== nid && this.nodeZone[o.to] !== z) outs.push(o);
          const rev = (this.net.adj[o.to] ?? []).find((r) => r.edgeId === o.edgeId && r.to === j);
          if (rev && rev.from !== nid && this.nodeZone[rev.from] !== z) ins.push(rev);
        }
      }
      for (const inc of ins) {
        const key = this.deKey(inc);
        const curStop = this.edgeSafeStopS.get(key);
        if (curStop === undefined || curStop < 20 || inc.edge.length < 60) continue;
        const overlapsAt = (s: number): boolean => {
          const p = this.net.sampleDirected(inc, s, this.starboardOf(inc));
          for (const sl of slots) {
            for (const o of outs) {
              const mp = this.net.sampleDirected(o, 0, this.starboardOf(o));
              for (const t of [0, 0.12, 0.24, 0.36]) {
                const vx = sl.x + (mp.x - sl.x) * t;
                const vy = sl.y + (mp.y - sl.y) * t;
                const vh = this.interpObbHeading(sl.heading, mp.heading, t);
                if (hullsOverlap(vx, vy, vh, vSpec.lengthM, vSpec.beamM, p.x, p.y, p.heading, vSpec.lengthM, vSpec.beamM, 0.85)) {
                  return true;
                }
              }
            }
          }
          return false;
        };
        if (!overlapsAt(curStop)) continue;
        for (let s = curStop - 2; s >= 20; s -= 2) {
          if (!overlapsAt(s)) {
            this.edgeSafeStopS.set(key, s);
            break;
          }
        }
      }
    }
  }

  /** Precompute globally disjoint, single-row, class-partitioned open-water berth slots for all 38 Venetian facility nodes (F0, F37). */
  private buildBerthSlots(): void {
    if (!this.hasTerrainIndex) return;
    const cached = BERTH_SLOT_CACHE.get(this.net.canals);
    if (cached && cached.landRef === this.landRef && cached.buildingsRef === this.buildingsRef && cached.buildingsSig === this.buildingsSig) {
      for (const [nid, list] of cached.byNode) {
        const copy = [...list];
        this.berthSlotsByNode.set(nid, copy);
        for (const s of copy) this.berthSlotById.set(s.id, s);
      }
      this.allBerthSlots.push(...cached.all);
      this.nextBerthSlotId = cached.nextId;
      return;
    }

    const facilityNodeSet = new Set<number>();
    const piersByNode = new Map<number, { id: string; x: number; y: number; berths: number }[]>();
    const wharvesByNode = new Map<number, { id: string; x: number; y: number; berths: number }[]>();
    const staziByNode = new Map<number, { id: string; x: number; y: number; kind: string }[]>();
    const tragPairCountByNode = new Map<number, number>();
    for (const p of this.net.canals.piers) {
      facilityNodeSet.add(p.canalNode);
      const arr = piersByNode.get(p.canalNode) ?? [];
      arr.push({ id: p.id, x: p.x, y: p.y, berths: p.berths });
      piersByNode.set(p.canalNode, arr);
    }
    for (const w of this.net.canals.wharves) {
      facilityNodeSet.add(w.canalNode);
      const arr = wharvesByNode.get(w.canalNode) ?? [];
      arr.push({ id: w.id, x: w.x, y: w.y, berths: w.berths });
      wharvesByNode.set(w.canalNode, arr);
    }
    for (const s of this.net.canals.stazi) {
      facilityNodeSet.add(s.canalNode);
      const arr = staziByNode.get(s.canalNode) ?? [];
      arr.push({ id: s.id, x: s.x, y: s.y, kind: s.kind });
      staziByNode.set(s.canalNode, arr);
      if (s.kind === 'traghetto' && s.pairCanalNode !== undefined) {
        facilityNodeSet.add(s.pairCanalNode);
        tragPairCountByNode.set(s.pairCanalNode, (tragPairCountByNode.get(s.pairCanalNode) ?? 0) + 1);
      }
    }

    const tightOrder = [68, 69, 262, 275, 27, 303, 18, 584, 36, 20, 22, 7, 9, 1, 585, 586];
    const orderedNodes: number[] = [];
    for (const nid of tightOrder) {
      if (facilityNodeSet.has(nid)) orderedNodes.push(nid);
    }
    for (const nid of [...facilityNodeSet].sort((a, b) => a - b)) {
      if (!orderedNodes.includes(nid)) orderedNodes.push(nid);
    }

    const roleSpec: Record<BerthSlotRole, { len: number; beam: number; airDraft: number; maxAnchorD: number; maxCnD: number }> = {
      pier: { len: 23.8, beam: 4.2, airDraft: 3.1, maxAnchorD: 38.0, maxCnD: 56.0 },
      wharf: { len: 14.5, beam: 3.4, airDraft: 2.35, maxAnchorD: 38.5, maxCnD: 64.0 },
      wharfOvf: { len: 14.5, beam: 3.4, airDraft: 2.35, maxAnchorD: 135.0, maxCnD: 135.0 },
      trag: { len: 11.5, beam: 1.7, airDraft: 1.65, maxAnchorD: 42.0, maxCnD: 42.0 },
      stazio: { len: 10.8, beam: 1.4, airDraft: 1.55, maxAnchorD: 48.0, maxCnD: 48.0 },
      aux: { len: 9.6, beam: 2.5, airDraft: 2.1, maxAnchorD: 70.0, maxCnD: 60.0 },
    };

    type SlotCand = Omit<BerthSlot, 'id'> & { sameBankBonus: number };

    // Global spatial fairing table across ALL Venetian two-way canals (every 4 m):
    //   1. Full 23.8 m x 4.6 m starboard lanes on BOTH sides (`sampleDirected(de, s, ±st)`) so curved-canal miter
    //      offsets and vaporetto bow/stern chord swing are captured identically to runtime motion!
    //   2. Central median band (`beam = 2 * st`) so NO berth slot can sit between opposing lanes (Rialto n22, F31/F37)!
    const fairX: number[] = [];
    const fairY: number[] = [];
    const fairH: number[] = [];
    const fairLen: number[] = [];
    const fairBeam: number[] = [];
    const pushFairway = (p: { x: number; y: number; heading: number }, len: number, beam: number): void => {
      fairX.push(p.x);
      fairY.push(p.y);
      fairH.push(p.heading);
      fairLen.push(len);
      fairBeam.push(beam);
    };
    for (const e of this.net.canals.edges) {
      const deFwd: DirectedEdge = { edgeId: e.id, from: e.a, to: e.b, reversed: false, edge: e };
      const st = this.starboardOf(deFwd);
      if (st <= 0) continue;
      const deRev: DirectedEdge = { edgeId: e.id, from: e.b, to: e.a, reversed: true, edge: e };
      for (let s = 0; s <= e.length; s += 4) {
        const cp = this.net.sampleDirected(deFwd, s, 0);
        const rp = this.net.sampleDirected(deFwd, s, st);
        const lp = this.net.sampleDirected(deRev, Math.max(0, e.length - s), st);
        pushFairway(cp, 8.0, 2 * st);
        pushFairway(rp, 23.8, 4.6);
        pushFairway(lp, 23.8, 4.6);
      }
      const endC = this.net.sampleDirected(deFwd, e.length, 0);
      const endR = this.net.sampleDirected(deFwd, e.length, st);
      const endL = this.net.sampleDirected(deRev, 0, st);
      pushFairway(endC, 8.0, 2 * st);
      pushFairway(endR, 23.8, 4.6);
      pushFairway(endL, 23.8, 4.6);
    }
    const fairway = hullSampleTable(fairX, fairY, fairH, fairLen, fairBeam);

    // One spatial grid over every lane sample (kind 0) and fairway sample (kind 1), columns in cell order, so a
    // candidate pose asks only the samples in reach. Which samples belong to a node, and which of those block a
    // pose, is decided by the same tests as the plain scans; the grid only skips samples those tests reject.
    // It is built only when every sample can be placed; otherwise the plain scans run.
    const lane = this.laneSampleTable;
    const LANE_GRID_CELL = 12;
    let lgMinX = Infinity;
    let lgMinY = Infinity;
    let lgMaxX = -Infinity;
    let lgMaxY = -Infinity;
    let lgMaxLen = 0;
    let lgPlaceable = lane !== null;
    const spanTable = (t: HullSampleTable): void => {
      for (let i = 0; i < t.n; i += 1) {
        if (!Number.isFinite(t.x[i] + t.y[i] + t.len[i])) lgPlaceable = false;
        if (t.x[i] < lgMinX) lgMinX = t.x[i];
        if (t.x[i] > lgMaxX) lgMaxX = t.x[i];
        if (t.y[i] < lgMinY) lgMinY = t.y[i];
        if (t.y[i] > lgMaxY) lgMaxY = t.y[i];
        if (t.len[i] > lgMaxLen) lgMaxLen = t.len[i];
      }
    };
    if (lane) spanTable(lane);
    spanTable(fairway);
    const lgCount = (lane ? lane.n : 0) + fairway.n;
    const lgNx = lgPlaceable && lgCount > 0 ? Math.floor((lgMaxX - lgMinX) / LANE_GRID_CELL) + 1 : 0;
    const lgNy = lgPlaceable && lgCount > 0 ? Math.floor((lgMaxY - lgMinY) / LANE_GRID_CELL) + 1 : 0;
    const laneGridOk = lgPlaceable && lgCount > 0 && lgNx * lgNy <= 4_000_000;
    const lgStart = new Int32Array(laneGridOk ? lgNx * lgNy + 1 : 1);
    const lgX = new Float64Array(laneGridOk ? lgCount : 0);
    const lgY = new Float64Array(lgX.length);
    const lgCos = new Float64Array(lgX.length);
    const lgSin = new Float64Array(lgX.length);
    const lgLen = new Float64Array(lgX.length);
    const lgBeam = new Float64Array(lgX.length);
    const lgKind = new Uint8Array(lgX.length);
    if (laneGridOk) {
      const tables: HullSampleTable[] = lane ? [lane, fairway] : [fairway];
      const kinds = lane ? [0, 1] : [1];
      const cellOf = (t: HullSampleTable, i: number): number =>
        Math.floor((t.y[i] - lgMinY) / LANE_GRID_CELL) * lgNx + Math.floor((t.x[i] - lgMinX) / LANE_GRID_CELL);
      for (const t of tables) {
        for (let i = 0; i < t.n; i += 1) lgStart[cellOf(t, i) + 1] += 1;
      }
      for (let c = 0; c < lgNx * lgNy; c += 1) lgStart[c + 1] += lgStart[c];
      const cursor = lgStart.slice(0, lgNx * lgNy);
      for (let ti = 0; ti < tables.length; ti += 1) {
        const t = tables[ti];
        for (let i = 0; i < t.n; i += 1) {
          const c = cellOf(t, i);
          const k = cursor[c];
          cursor[c] = k + 1;
          lgX[k] = t.x[i];
          lgY[k] = t.y[i];
          lgCos[k] = t.cos[i];
          lgSin[k] = t.sin[i];
          lgLen[k] = t.len[i];
          lgBeam[k] = t.beam[i];
          lgKind[k] = kinds[ti];
        }
      }
    }

    const genFrontRowCandidates = (nid: number, role: BerthSlotRole): SlotCand[] => {
      const cn = this.net.nodes[nid];
      if (!cn) return [];
      const env = roleSpec[role];
      const isSanZaccaria = piersByNode.get(nid)?.some((p) => p.id === 'san-zaccaria') ?? false;
      const maxCnD = role === 'aux' && isSanZaccaria ? 88.0 : env.maxCnD;
      const laneSamples = this.nearbyLaneSamples.get(nid) ?? [];
      const adj = this.net.adj[nid] ?? [];
      const usableAdj = adj.filter((a) => this.net.canPass(a.edge, env.airDraft, env.beam, 0.34, new Set()));
      const anchorPier = role === 'pier' ? piersByNode.get(nid)?.[0] : undefined;
      const anchorPontoon = role === 'pier' ? this.pontoons.find((pt) => pt.canalNode === nid) : undefined;
      const anchorObj =
        role === 'pier'
          ? anchorPontoon ?? anchorPier
          : role === 'wharf' || role === 'wharfOvf'
            ? wharvesByNode.get(nid)?.[0]
            : role === 'stazio' || role === 'trag'
              ? staziByNode.get(nid)?.[0]
              : undefined;
      const anchorX = anchorObj ? anchorObj.x : cn.x;
      const anchorY = anchorObj ? anchorObj.y : cn.y;

      const bandR = maxCnD + 26;
      const lMargin = role === 'aux' || role === 'stazio' || role === 'trag' ? 0.85 : 0.45;
      // The plain scans: this node's lane samples, then the fairway samples within bandR of the node.
      let fairwayBands: { x: number; y: number; h: number; len: number; beam: number }[] | null = null;
      const clearOfLanesScan = (x: number, y: number, h: number): boolean => {
        if (!fairwayBands) {
          fairwayBands = [];
          for (let i = 0; i < fairway.n; i += 1) {
            if (Math.abs(fairway.x[i] - cn.x) <= bandR && Math.abs(fairway.y[i] - cn.y) <= bandR) {
              fairwayBands.push({ x: fairway.x[i], y: fairway.y[i], h: fairway.h[i], len: fairway.len[i], beam: fairway.beam[i] });
            }
          }
        }
        for (let i = 0; i < laneSamples.length; i += 1) {
          const ls = laneSamples[i];
          if (Math.abs(x - ls.x) > 34 || Math.abs(y - ls.y) > 34) continue;
          if (hullsOverlap(x, y, h, env.len, env.beam, ls.x, ls.y, ls.h, ls.len, ls.beam, lMargin)) return false;
        }
        for (let i = 0; i < fairwayBands.length; i += 1) {
          const fb = fairwayBands[i];
          if (Math.abs(x - fb.x) > 38 || Math.abs(y - fb.y) > 38) continue;
          if (hullsOverlap(x, y, h, env.len, env.beam, fb.x, fb.y, fb.h, fb.len, fb.beam, lMargin)) return false;
        }
        return true;
      };
      // The same answer from the grid: a sample can overlap the hull only within `(len + its len) / 2 + margin + 1`
      // of the hull's centre, so the cells within that reach hold every sample the scans could stop at.
      const laneHaL = env.len * 0.5 + lMargin;
      const laneHaW = env.beam * 0.5 + lMargin;
      const laneReach = (env.len + lgMaxLen) * 0.5 + lMargin + 1 + 1e-6;
      // The sample that blocked the last pose usually blocks the next one too (neighbouring poses are a step
      // apart), so it is asked first. A sample that passes the tests below lies within the reach of the pose, so
      // the cell walk would have come to it or to an earlier blocker: the answer is the same either way.
      let lastLaneBlocker = -1;
      const clearOfLanes = (x: number, y: number, h: number): boolean => {
        if (!laneGridOk || !(x - x === 0 && y - y === 0)) return clearOfLanesScan(x, y, h);
        const ca = Math.cos(h);
        const sa = Math.sin(h);
        if (lastLaneBlocker >= 0) {
          const k = lastLaneBlocker;
          const sx = lgX[k];
          const sy = lgY[k];
          const inWindow =
            lgKind[k] === 0
              ? !(Math.abs(sx - cn.x) > 96 || Math.abs(sy - cn.y) > 96) && !(Math.abs(x - sx) > 34 || Math.abs(y - sy) > 34)
              : Math.abs(sx - cn.x) <= bandR && Math.abs(sy - cn.y) <= bandR && !(Math.abs(x - sx) > 38 || Math.abs(y - sy) > 38);
          if (inWindow) {
            const bLen = lgLen[k];
            if (
              hullsOverlapTrig(
                sx - x,
                sy - y,
                (env.len + bLen) * 0.5 + lMargin + 1,
                ca,
                sa,
                laneHaL,
                laneHaW,
                lgCos[k],
                lgSin[k],
                bLen * 0.5 + lMargin,
                lgBeam[k] * 0.5 + lMargin,
              )
            ) {
              return false;
            }
          }
        }
        let cx0 = Math.floor((x - laneReach - lgMinX) / LANE_GRID_CELL);
        let cx1 = Math.floor((x + laneReach - lgMinX) / LANE_GRID_CELL);
        let cy0 = Math.floor((y - laneReach - lgMinY) / LANE_GRID_CELL);
        let cy1 = Math.floor((y + laneReach - lgMinY) / LANE_GRID_CELL);
        if (!(cx1 >= 0 && cy1 >= 0 && cx0 < lgNx && cy0 < lgNy)) return true;
        if (cx0 < 0) cx0 = 0;
        if (cy0 < 0) cy0 = 0;
        if (cx1 >= lgNx) cx1 = lgNx - 1;
        if (cy1 >= lgNy) cy1 = lgNy - 1;
        for (let cy = cy0; cy <= cy1; cy += 1) {
          const row = cy * lgNx;
          const kEnd = lgStart[row + cx1 + 1];
          for (let k = lgStart[row + cx0]; k < kEnd; k += 1) {
            const sx = lgX[k];
            const sy = lgY[k];
            if (lgKind[k] === 0) {
              // In this node's lane bucket (within 96 m of the node), then the scan's own 34 m window.
              if (Math.abs(sx - cn.x) > 96 || Math.abs(sy - cn.y) > 96) continue;
              if (Math.abs(x - sx) > 34 || Math.abs(y - sy) > 34) continue;
            } else {
              // In this node's fairway band, then the scan's own 38 m window.
              if (!(Math.abs(sx - cn.x) <= bandR && Math.abs(sy - cn.y) <= bandR)) continue;
              if (Math.abs(x - sx) > 38 || Math.abs(y - sy) > 38) continue;
            }
            const bLen = lgLen[k];
            if (
              hullsOverlapTrig(
                sx - x,
                sy - y,
                (env.len + bLen) * 0.5 + lMargin + 1,
                ca,
                sa,
                laneHaL,
                laneHaW,
                lgCos[k],
                lgSin[k],
                bLen * 0.5 + lMargin,
                lgBeam[k] * 0.5 + lMargin,
              )
            ) {
              lastLaneBlocker = k;
              return false;
            }
          }
        }
        return true;
      };

      const anchorCnDist = Math.hypot(anchorX - cn.x, anchorY - cn.y);
      const effMaxCnD = role === 'pier' && anchorPontoon ? Math.max(maxCnD, anchorCnDist + 42) : maxCnD;
      const isPoseValid = (x: number, y: number, h: number): boolean => {
        if (Math.hypot(x - cn.x, y - cn.y) > effMaxCnD) return false;
        if (role === 'pier' && anchorPontoon) {
          // F0: EVERY ACTV vaporetto pier berth MUST lie directly beside its rendered floating pontoon
          // measured against the ACTUAL tapered 3D vaporetto hull (<= 8.35 m, strictly < 8.50 m).
          if (
            vaporettoHullPontoonGapExceeds(
              x,
              y,
              h,
              anchorPontoon.x,
              anchorPontoon.y,
              anchorPontoon.heading,
              anchorPontoon.lengthM,
              anchorPontoon.widthM,
              8.35,
            )
          ) {
            return false;
          }
        } else if (anchorObj) {
          if (Math.hypot(x - anchorX, y - anchorY) > env.maxAnchorD) return false;
        }
        if (!clearOfLanes(x, y, h)) return false;
        if (!this.hullCornersInOpenWater(x, y, h, env.len, env.beam, 0.45)) return false;
        if (!this.isHullInOpenWater(x, y, h, env.len, env.beam, 0.45)) return false;
        if (!this.isHullClearOfBridges(x, y, h, env.len, env.beam, env.airDraft, 1.65)) return false;
        return true;
      };

      const cands: SlotCand[] = [];
      // 0. Direct pontoon-side & fore/aft quay-aligned mooring berths along each ACTV pontoon (F0)
      if (role === 'pier' && anchorPontoon && usableAdj.length > 0) {
        const pt = anchorPontoon;
        const cH = Math.cos(pt.heading);
        const sH = Math.sin(pt.heading);
        const bx = -sH;
        const by = cH;
        // Precompute navigable fairway peel targets once per pier (include parent edges on degree-1 spurs like San Zaccaria & Vallaresso!)
        const peelTargets: { edgeId: number; x: number; y: number; heading: number }[] = [];
        const peelEdges = [...usableAdj];
        if (usableAdj.length === 1) {
          const parentId = usableAdj[0].to;
          for (const pa of this.net.adj[parentId] ?? []) {
            if (pa.edgeId === usableAdj[0].edgeId) continue;
            if (this.net.canPass(pa.edge, env.airDraft, env.beam, 0.34, new Set())) peelEdges.push(pa);
          }
        }
        for (const a of peelEdges) {
          const st = this.starboardOf(a);
          const maxS = Math.min(a.edge.length, 180);
          for (let sTry = 0; sTry <= maxS; sTry += sTry < 60 ? 6 : 12) {
            const pp = this.net.sampleDirected(a, sTry, st);
            peelTargets.push({ edgeId: a.edgeId, x: pp.x, y: pp.y, heading: pp.heading });
          }
          const revAdj = (this.net.adj[a.to] ?? []).find((x) => x.edgeId === a.edgeId);
          if (revAdj && st > 0) {
            for (let sTry = 0; sTry <= maxS; sTry += sTry < 60 ? 6 : 12) {
              const sRev = Math.max(0, a.edge.length - sTry);
              const pp = this.net.sampleDirected(revAdj, sRev, st);
              peelTargets.push({ edgeId: a.edgeId, x: pp.x, y: pp.y, heading: pp.heading });
            }
          }
        }
        // Only scan the waterward side of the pontoon (landward side is solid stone!)
        const sides = ([1, -1] as const).filter((side) =>
          this.isPointInOpenWater(pt.x + bx * side * 3.8, pt.y + by * side * 3.8, 0.2),
        );
        const dlVals: number[] = [-30, -25, -24.5, -24, -20, -16, -13, -12.5, -12, -8, -4, 0, 4, 8, 12, 12.5, 13, 16, 20, 24, 24.5, 25, 30];
        for (const side of sides.length > 0 ? sides : ([1, -1] as const)) {
          for (const dw of [4.1, 4.8, 5.7, 6.8, 8.2]) {
            for (const dl of dlVals) {
              const px = pt.x + cH * dl + bx * side * dw;
              const py = pt.y + sH * dl + by * side * dw;
              // Fast check: OBB edge gap is a lower bound on tapered hull gap, so > 8.35 m cannot pass
              const roughGap = obbEdgeDistance(px, py, pt.heading, env.len, env.beam, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
              if (roughGap > 8.35) continue;
              let addedPose = false;
              for (const dh of [0, 0.12, -0.12, 0.24, -0.24]) {
                const tryH = pt.heading + dh;
                if (!isPoseValid(px, py, tryH)) continue;
                // Sort peel targets preferring quay-parallel & perpendicular-waterward targets (minimal along-quay cut)
                // so sibling berths along a 20 m hub pontoon peel out in parallel without crossing each other!
                const ranked = peelTargets
                  .map((ptg) => {
                    const dx = ptg.x - px;
                    const dy = ptg.y - py;
                    const along = Math.abs(dx * cH + dy * sH);
                    const dist = Math.hypot(dx, dy);
                    const perpSpin = Math.abs(Math.sin(ptg.heading - tryH));
                    return { ptg, dist, key: dist + along * 1.4 + perpSpin * 48 };
                  })
                  .sort((a, b) => a.key - b.key);
                const perEdge = new Map<number, number>();
                const diverse: typeof ranked = [];
                for (let ri = 0; ri < ranked.length && diverse.length < 12; ri += 1) {
                  const eid = ranked[ri].ptg.edgeId;
                  const cnt = perEdge.get(eid) ?? 0;
                  if (cnt >= 3) continue;
                  perEdge.set(eid, cnt + 1);
                  diverse.push(ranked[ri]);
                }
                let chosen: { edgeId: number; x: number; y: number; heading: number; dist: number } | null = null;
                for (let ri = 0; ri < diverse.length; ri += 1) {
                  const cand = diverse[ri];
                  if (
                    this.peelSweepClear(px, py, tryH, cand.ptg.x, cand.ptg.y, cand.ptg.heading, env.len, env.beam, env.airDraft, -1, [])
                  ) {
                    chosen = { ...cand.ptg, dist: cand.dist };
                    break;
                  }
                }
                if (!chosen) continue;
                const edgeGap = vaporettoHullPontoonDistance(px, py, tryH, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
                cands.push({
                  nodeId: nid,
                  role,
                  x: px,
                  y: py,
                  heading: tryH,
                  len: env.len,
                  beam: env.beam,
                  airDraft: env.airDraft,
                  edgeId: chosen.edgeId,
                  sAlong: dl,
                  side,
                  peelX: chosen.x,
                  peelY: chosen.y,
                  peelHeading: chosen.heading,
                  peelDist: chosen.dist,
                  requirePeel: true,
                  anchorDist: edgeGap,
                  sameBankBonus: -75,
                });
                addedPose = true;
                break;
              }
              if (addedPose) continue;
            }
          }
        }
      }
      // 1. Bankside front-row along each navigable incident edge (innermost valid `lat` per (edge, side, s)!)
      for (const a of usableAdj) {
        const st = this.starboardOf(a);
        const minLat = st > 0 ? st + 2.1 + env.beam * 0.5 + 0.45 : env.beam * 0.5 + 1.8;
        const maxLat = Math.min(a.edge.width * 0.75 + 16, 42);
        const sMax = Math.min(a.edge.length, maxCnD - 2);
        const narrow = a.edge.width < 22;
        for (const side of [1, -1] as const) {
          // At Santa Sofia n303 (north bank of Grand Canal e18), keep slots on the north side (side=+1)
          // so docking/peeling traghetti never glide slowly across active e18 traffic while `state === 'docked'`!
          if (nid === 303 && side === -1) continue;
          for (let s = 0; s <= sMax; s += 2) {
            const centerPose = this.net.sampleDirected(a, s, 0);
            const peelPose = this.net.sampleDirected(a, s, st);
            let foundLat = false;
            for (let lat = minLat; lat <= maxLat; lat += narrow || lat < minLat + 3 ? 0.25 : 1.0) {
              const p = this.net.sampleDirected(a, s, side * lat);
              // The lane heading, then (in a narrow canal) 0.04 and 0.08 rad to either side, in this order.
              const hTries = narrow ? 5 : 1;
              for (let hi = 0; hi < hTries; hi += 1) {
                const h =
                  hi === 0
                    ? p.heading
                    : hi === 1
                      ? p.heading + 0.04
                      : hi === 2
                        ? p.heading - 0.04
                        : hi === 3
                          ? p.heading + 0.08
                          : p.heading - 0.08;
                if (!isPoseValid(p.x, p.y, h)) continue;
                const aD = Math.hypot(p.x - anchorX, p.y - anchorY);
                const peelD = Math.hypot(peelPose.x - p.x, peelPose.y - p.y);
                // Prefer north bank (side +1 on e26/e18) for traghetti at n26/n19 so they berth on their sole departure bank!
                const sameBankBonus =
                  role === 'trag' && ((nid === 26 && a.edgeId === 26 && side === 1) || (nid === 19 && a.edgeId === 18 && side === 1))
                    ? -25
                    : side === 1 && st > 0
                      ? -2
                      : 0;
                cands.push({
                  nodeId: nid,
                  role,
                  x: p.x,
                  y: p.y,
                  heading: h,
                  len: env.len,
                  beam: env.beam,
                  airDraft: env.airDraft,
                  edgeId: a.edgeId,
                  sAlong: s,
                  side,
                  peelX: peelPose.x,
                  peelY: peelPose.y,
                  peelHeading: peelPose.heading,
                  peelDist: peelD,
                  requirePeel: Math.hypot(centerPose.x - p.x, centerPose.y - p.y) > 0.5,
                  anchorDist: aD,
                  sameBankBonus,
                });
                foundLat = true;
                break;
              }
              if (foundLat && role !== 'wharfOvf') break;
            }
          }
        }
      }

      // 2. Open-basin perimeter scan for degree-1 quay/stazio nodes AND enclosed gondola basins (e.g. Bacino Orseolo!)
      const isBasinStazio = role === 'stazio' && adj.length > 0 && adj.every((a) => a.edge.kind === 'rio');
      if (adj.length === 1 || isBasinStazio) {
        const a0 = usableAdj[0] ?? adj[0];
        const base = this.net.sampleDirected(a0, 0, 0);
        const h0 = base.heading;
        const tx = Math.cos(h0);
        const ty = Math.sin(h0);
        const nx = Math.sin(h0);
        const ny = -Math.cos(h0);
        const step = isBasinStazio ? 1.5 : 2.0;
        const headings =
          isBasinStazio
            ? Array.from({ length: 12 }, (_, k) => (k * Math.PI) / 12)
            : nid === 275
              ? [h0, h0 + Math.PI * 0.5, h0 + Math.PI * 0.25, h0 - Math.PI * 0.25, h0 + Math.PI / 6, h0 - Math.PI / 6]
              : [h0, h0 + Math.PI * 0.5, h0 + Math.PI * 0.25, h0 - Math.PI * 0.25];
        const st0 = this.starboardOf(a0);
        const peelEdge = usableAdj[0];
        const rBack = Math.min(isBasinStazio ? 42 : 38, maxCnD);
        const rLat = Math.min(isBasinStazio ? 42 : 44, maxCnD);
        for (let along = -rBack; along <= Math.min(rBack, a0.edge.length + 12); along += step) {
          for (let lat = -rLat; lat <= rLat; lat += step) {
            if (nid === 303 && lat < 0) continue;
            const px = cn.x + tx * along + nx * lat;
            const py = cn.y + ty * along + ny * lat;
            if (Math.hypot(px - cn.x, py - cn.y) > maxCnD) continue;
            if (anchorObj && Math.hypot(px - anchorX, py - anchorY) > env.maxAnchorD) continue;
            if (!this.isPointInOpenWater(px, py, 0.45)) continue;
            for (const h of headings) {
              if (!isPoseValid(px, py, h)) continue;
              let bestPeel = peelEdge
                ? { x: base.x, y: base.y, heading: base.heading, dist: Math.hypot(base.x - px, base.y - py) }
                : { x: px, y: py, heading: h, dist: 0 };
              if (peelEdge) {
                const sProj = clamp(along, 0, peelEdge.edge.length);
                const sTries = [sProj, Math.min(peelEdge.edge.length, sProj + 8), Math.max(0, sProj - 6), 0, Math.min(peelEdge.edge.length, 16)];
                bestPeel.dist = Infinity;
                for (const sTry of sTries) {
                  const pp = this.net.sampleDirected(peelEdge, sTry, st0);
                  const pd = Math.hypot(pp.x - px, pp.y - py);
                  if (pd < bestPeel.dist) bestPeel = { x: pp.x, y: pp.y, heading: pp.heading, dist: pd };
                }
              }
              cands.push({
                nodeId: nid,
                role,
                x: px,
                y: py,
                heading: h,
                len: env.len,
                beam: env.beam,
                airDraft: env.airDraft,
                edgeId: peelEdge ? peelEdge.edgeId : -1,
                sAlong: clamp(along, 0, a0.edge.length),
                side: lat >= 0 ? 1 : -1,
                peelX: bestPeel.x,
                peelY: bestPeel.y,
                peelHeading: bestPeel.heading,
                peelDist: bestPeel.dist,
                requirePeel: Boolean(peelEdge),
                anchorDist: Math.hypot(px - anchorX, py - anchorY),
                sameBankBonus: 0,
              });
              break;
            }
          }
        }
      }
      return cands;
    };

    for (const nid of orderedNodes) {
      const piers = piersByNode.get(nid) ?? [];
      const wharves = wharvesByNode.get(nid) ?? [];
      const stazi = staziByNode.get(nid) ?? [];
      const demands: { role: BerthSlotRole; count: number }[] = [];
      const pierNeed = piers.reduce((s, p) => s + p.berths, 0);
      const wharfNeed = wharves.reduce((s, w) => s + w.berths, 0);
      const tragCount = stazi.filter((s) => s.kind === 'traghetto').length + (tragPairCountByNode.get(nid) ?? 0);
      const gondCount = stazi.filter((s) => s.kind !== 'traghetto').length;
      if (pierNeed > 0) demands.push({ role: 'pier', count: pierNeed });
      if (wharfNeed > 0) demands.push({ role: 'wharf', count: wharfNeed });
      if (wharves.some((w) => w.id === 'wharf-tronchetto')) demands.push({ role: 'wharfOvf', count: 14 });
      if (tragCount > 0) demands.push({ role: 'trag', count: tragCount * 2 });
      if (gondCount > 0) demands.push({ role: 'stazio', count: gondCount * 3 });
      const auxNeed = piers.some((p) => p.id === 'san-zaccaria')
        ? 6
        : piers.some((p) => p.id === 'piazzale-roma' || p.id === 'ferrovia' || p.id === 'rialto' || p.id === 'fondamente-nove')
          ? 4
          : piers.some(
                (p) =>
                  p.id === 'san-marco-vallaresso' ||
                  p.id === 'accademia' ||
                  p.id === 'salute' ||
                  p.id === 'san-toma' ||
                  p.id === 'zattere' ||
                  p.id === 'san-marcuola',
              )
            ? 3
            : stazi.some((s) => s.id === 'stazio-bacino-orseolo')
              ? 0
              : 2;
      if (auxNeed > 0) demands.push({ role: 'aux', count: auxNeed });

      const candsByRole = new Map<BerthSlotRole, SlotCand[]>();
      for (const d of demands) {
        candsByRole.set(d.role, genFrontRowCandidates(nid, d.role));
      }
      // Lazy terrain peel-sweep memo per candidate so early-exiting sortFns never pre-filter unused candidates,
      // while subsequent sortFns reuse the verified static terrain result in O(1)!
      const terrainPeelOk = new Map<SlotCand, boolean>();
      const fitsWithMemo = (c: SlotCand, committed: readonly BerthSlot[], checkBackPeels: boolean): boolean => {
        for (let i = 0; i < committed.length; i += 1) {
          const p = committed[i];
          if (Math.abs(c.x - p.x) > 40 || Math.abs(c.y - p.y) > 40) continue;
          if (hullsOverlap(c.x, c.y, c.heading, c.len, c.beam, p.x, p.y, p.heading, p.len, p.beam, 0.6)) return false;
        }
        if (c.requirePeel) {
          if (c.len < 18) {
            let ok = terrainPeelOk.get(c);
            if (ok === undefined) {
              ok = this.peelSweepClear(c.x, c.y, c.heading, c.peelX, c.peelY, c.peelHeading, c.len, c.beam, c.airDraft, -1, [], false);
              terrainPeelOk.set(c, ok);
            }
            if (!ok) return false;
            if (!this.peelSweepClear(c.x, c.y, c.heading, c.peelX, c.peelY, c.peelHeading, c.len, c.beam, c.airDraft, -1, committed, true)) {
              return false;
            }
          } else if (!this.peelSweepClear(c.x, c.y, c.heading, c.peelX, c.peelY, c.peelHeading, c.len, c.beam, c.airDraft, -1, committed, false)) {
            return false;
          }
        }
        if (checkBackPeels) {
          const candAsSlot: BerthSlot = { ...c, id: -999 };
          for (let i = 0; i < committed.length; i += 1) {
            const p = committed[i];
            if (!p.requirePeel) continue;
            if (Math.abs(c.x - p.x) > 55 || Math.abs(c.y - p.y) > 55) continue;
            if (!this.peelSweepClear(p.x, p.y, p.heading, p.peelX, p.peelY, p.peelHeading, p.len, p.beam, p.airDraft, p.id, [candAsSlot], true)) {
              return false;
            }
          }
        }
        return true;
      };

      const sortFns: ((a: SlotCand, b: SlotCand) => number)[] = [
        (a, b) => a.anchorDist + a.peelDist * 0.35 + a.sameBankBonus - (b.anchorDist + b.peelDist * 0.35 + b.sameBankBonus),
        (a, b) => a.sameBankBonus - b.sameBankBonus || a.edgeId - b.edgeId || a.side - b.side || b.sAlong - a.sAlong || a.anchorDist - b.anchorDist,
        (a, b) => a.sameBankBonus - b.sameBankBonus || a.edgeId - b.edgeId || a.side - b.side || a.sAlong - b.sAlong || a.anchorDist - b.anchorDist,
        // Pontoon-sharing multi-berth packings (places fore/aft berths on opposite halves of a 10 m pontoon with ~0.6 m edge gap!)
        (a, b) => a.sameBankBonus - b.sameBankBonus || a.sAlong - b.sAlong || a.anchorDist - b.anchorDist,
        (a, b) => a.sameBankBonus - b.sameBankBonus || b.sAlong - a.sAlong || a.anchorDist - b.anchorDist,
        (a, b) => a.sameBankBonus - b.sameBankBonus || Math.abs(b.sAlong) - Math.abs(a.sAlong) || a.anchorDist - b.anchorDist,
      ];

      let bestPicked: SlotCand[] = [];
      let bestScore = -1;
      for (const cmp of sortFns) {
        const trial: BerthSlot[] = [...this.allBerthSlots];
        const picked: SlotCand[] = [];
        let primarySat = 0;
        let totalSat = 0;
        let anchorSum = 0;
        let tmpId = this.nextBerthSlotId;
        for (const d of demands) {
          const list = [...(candsByRole.get(d.role) ?? [])].sort(cmp);
          let got = 0;
          for (let i = 0; i < list.length && got < d.count; i += 1) {
            const c = list[i];
            if (!fitsWithMemo(c, trial, true)) continue;
            const slot: BerthSlot = { ...c, id: tmpId++ };
            trial.push(slot);
            picked.push(c);
            got += 1;
            totalSat += 1;
            if (d.role !== 'aux' && d.role !== 'wharfOvf') primarySat += 1;
            anchorSum += c.anchorDist + c.peelDist * 0.25;
          }
        }
        const score = primarySat * 1_000_000 + totalSat * 10_000 - anchorSum;
        if (score > bestScore) {
          bestScore = score;
          bestPicked = picked;
        }
        const fullDemand = demands.reduce((s, d) => s + d.count, 0);
        if (totalSat === fullDemand && cmp === sortFns[0]) break;
        if (primarySat === demands.reduce((s, d) => s + (d.role !== 'aux' && d.role !== 'wharfOvf' ? d.count : 0), 0) && totalSat === fullDemand) break;
      }

      const nodeSlots: BerthSlot[] = [];
      for (const c of bestPicked) {
        const slot: BerthSlot = {
          id: this.nextBerthSlotId++,
          nodeId: c.nodeId,
          role: c.role,
          x: c.x,
          y: c.y,
          heading: c.heading,
          len: c.len,
          beam: c.beam,
          airDraft: c.airDraft,
          edgeId: c.edgeId,
          sAlong: c.sAlong,
          side: c.side,
          peelX: c.peelX,
          peelY: c.peelY,
          peelHeading: c.peelHeading,
          peelDist: c.peelDist,
          requirePeel: c.requirePeel,
          anchorDist: c.anchorDist,
        };
        nodeSlots.push(slot);
        this.allBerthSlots.push(slot);
        this.berthSlotById.set(slot.id, slot);
      }
      this.berthSlotsByNode.set(nid, nodeSlots);
    }

    const cacheByNode = new Map<number, readonly BerthSlot[]>();
    for (const [nid, list] of this.berthSlotsByNode) cacheByNode.set(nid, [...list]);
    BERTH_SLOT_CACHE.set(this.net.canals, {
      landRef: this.landRef,
      buildingsRef: this.buildingsRef,
      buildingsSig: this.buildingsSig,
      byNode: cacheByNode,
      all: [...this.allBerthSlots],
      nextId: this.nextBerthSlotId,
    });
  }

  /** Lazily create up to 2 front-row `aux` slots at a visited non-facility node (e.g. idle water taxis, F0/F37). */
  private ensureAuxSlotsAtNode(nid: number): BerthSlot[] {
    const existing = this.berthSlotsByNode.get(nid);
    if (existing) return existing;
    const nodeSlots: BerthSlot[] = [];
    this.berthSlotsByNode.set(nid, nodeSlots);
    if (!this.hasTerrainIndex) return nodeSlots;
    const cn = this.net.nodes[nid];
    if (!cn) return nodeSlots;
    const adj = this.net.adj[nid] ?? [];
    const laneSamples = this.nearbyLaneSamples.get(nid) ?? [];
    const fairwayBands: { x: number; y: number; h: number; len: number; beam: number }[] = [];
    for (const a of adj) {
      const st = this.starboardOf(a);
      if (st <= 0) continue;
      const bandBeam = 2 * st + 4.2;
      for (let s = 0; s <= Math.min(a.edge.length, 44); s += 4) {
        const cp = this.net.sampleDirected(a, s, 0);
        fairwayBands.push({ x: cp.x, y: cp.y, h: cp.heading, len: 6.5, beam: bandBeam });
      }
    }
    const env = { len: 9.6, beam: 2.5, airDraft: 2.1 };
    for (const a of adj) {
      if (nodeSlots.length >= 2) break;
      if (!this.net.canPass(a.edge, env.airDraft, env.beam, 0.34, new Set())) continue;
      const st = this.starboardOf(a);
      const minLat = st > 0 ? st + 2.1 + env.beam * 0.5 + 0.65 : env.beam * 0.5 + 1.8;
      const maxLat = Math.min(a.edge.width * 0.75 + 14, 34);
      const narrow = a.edge.width < 22;
      for (const side of [1, -1] as const) {
        if (nodeSlots.length >= 2) break;
        for (let s = 0; s <= Math.min(a.edge.length, 32) && nodeSlots.length < 2; s += 4) {
          const peelPose = this.net.sampleDirected(a, s, st);
          for (let lat = minLat; lat <= maxLat; lat += narrow || lat < minLat + 3 ? 0.25 : 1.0) {
            const p = this.net.sampleDirected(a, s, side * lat);
            let laneHit = false;
            for (let i = 0; i < laneSamples.length; i += 1) {
              const ls = laneSamples[i];
              if (Math.abs(p.x - ls.x) > 30 || Math.abs(p.y - ls.y) > 30) continue;
              if (hullsOverlap(p.x, p.y, p.heading, env.len, env.beam, ls.x, ls.y, ls.h, ls.len, ls.beam, 0.65)) {
                laneHit = true;
                break;
              }
            }
            if (!laneHit) {
              for (let i = 0; i < fairwayBands.length; i += 1) {
                const fb = fairwayBands[i];
                if (Math.abs(p.x - fb.x) > 36 || Math.abs(p.y - fb.y) > 36) continue;
                if (hullsOverlap(p.x, p.y, p.heading, env.len, env.beam, fb.x, fb.y, fb.h, fb.len, fb.beam, 0.65)) {
                  laneHit = true;
                  break;
                }
              }
            }
            if (laneHit) continue;
            if (!this.hullCornersInOpenWater(p.x, p.y, p.heading, env.len, env.beam, 0.45)) continue;
            if (!this.isHullInOpenWater(p.x, p.y, p.heading, env.len, env.beam, 0.45)) continue;
            if (!this.isHullClearOfBridges(p.x, p.y, p.heading, env.len, env.beam, env.airDraft, 1.65)) continue;
            let slotHit = false;
            for (let i = 0; i < this.allBerthSlots.length; i += 1) {
              const ex = this.allBerthSlots[i];
              if (Math.abs(p.x - ex.x) > 36 || Math.abs(p.y - ex.y) > 36) continue;
              if (hullsOverlap(p.x, p.y, p.heading, env.len, env.beam, ex.x, ex.y, ex.heading, ex.len, ex.beam, 0.6)) {
                slotHit = true;
                break;
              }
            }
            if (slotHit) continue;
            if (!this.peelSweepClear(p.x, p.y, p.heading, peelPose.x, peelPose.y, peelPose.heading, env.len, env.beam, env.airDraft, -1, this.allBerthSlots)) {
              continue;
            }
            const slot: BerthSlot = {
              id: this.nextBerthSlotId++,
              nodeId: nid,
              role: 'aux',
              x: p.x,
              y: p.y,
              heading: p.heading,
              len: env.len,
              beam: env.beam,
              airDraft: env.airDraft,
              edgeId: a.edgeId,
              sAlong: s,
              side,
              peelX: peelPose.x,
              peelY: peelPose.y,
              peelHeading: peelPose.heading,
              peelDist: Math.hypot(peelPose.x - p.x, peelPose.y - p.y),
              requirePeel: true,
              anchorDist: Math.hypot(p.x - cn.x, p.y - cn.y),
            };
            nodeSlots.push(slot);
            this.allBerthSlots.push(slot);
            this.berthSlotById.set(slot.id, slot);
            break;
          }
        }
      }
    }
    return nodeSlots;
  }

  private releaseBerthSlot(v: Vessel): void {
    if (v.berthSlotId !== -1) {
      if (this.slotOccupant.get(v.berthSlotId) === v.id) {
        this.slotOccupant.delete(v.berthSlotId);
      }
      v.berthSlotId = -1;
    }
  }

  private allowedSlotRolesFor(v: Vessel): readonly BerthSlotRole[] {
    if (v.state === 'waiting-berth' || v.state === 'waiting-rio') {
      return v.kind === 'vaporetto' || v.kind === 'cargoBarge' || v.kind === 'wasteBarge' ? [] : ['aux'];
    }
    if (v.kind === 'vaporetto') return ['pier'];
    if (v.kind === 'cargoBarge' || v.kind === 'wasteBarge') {
      return v.heldBerthKey?.startsWith('wharf:') ? ['wharf'] : ['wharfOvf', 'wharf'];
    }
    if (v.kind === 'traghetto') return ['trag'];
    if (v.kind === 'gondola') return ['stazio', 'aux'];
    return ['aux'];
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
        this.isHullInOpenWater(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, 0.2) &&
        this.isHullClearOfBridges(pose.x, pose.y, pose.heading, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)
      );
    }
    const baseAng = Math.atan2(dy, dx);
    const headings = this.safeTurnHeadings(v.heading, pose.heading, dt);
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
            this.isHullInOpenWater(sx, sy, sh, spec.lengthM, spec.beamM, 0.2) &&
            this.isHullClearOfBridges(sx, sy, sh, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** Attach an active open-water lane merge without EVER jumping synchronously (F34, F37). */
  private launchOntoLane(
    v: Vessel,
    pose: { x: number; y: number; heading: number },
    _dt: number,
    waypoints?: { x: number; y: number; heading: number }[],
    targetS = v.edgeProgressM,
  ): void {
    this.releaseBerthSlot(v);
    v.idleGlideTarget = null;
    v.mergingOntoLane = true;
    v.mergeWaypoints = waypoints && waypoints.length > 0 ? waypoints.map((w) => ({ ...w })) : [{ ...pose }];
    v.mergeTargetS = targetS;
    v.mergeCommitted = false;
    v.mergeBlockedTicks = 0;
  }

  /** Advance a smooth speed-capped mooring / waiting-pocket glide (`idleGlideTarget`) strictly at <= 0.92 * maxSpeedMs (F34, F37). */
  private stepIdleGlide(v: Vessel, dt: number, lagoonLevelM: number): void {
    if (!v.idleGlideTarget) return;
    const spec = specFor(v.kind);
    const tgt = v.idleGlideTarget;
    const dx = tgt.x - v.x;
    const dy = tgt.y - v.y;
    const distM = Math.hypot(dx, dy);
    const maxStep = Math.max(0, spec.maxSpeedMs * 0.92 * dt - 1e-5);
    const preferParallel = spec.lengthM >= 14 || distM <= 14;
    const isClearAt = (px: number, py: number, ph: number): boolean => {
      for (const u of this.vessels) {
        if (u.id === v.id) continue;
        if (Math.abs(px - u.x) > 34 || Math.abs(py - u.y) > 34) continue;
        const curD2 = (v.x - u.x) * (v.x - u.x) + (v.y - u.y) * (v.y - u.y);
        const nextD2 = (px - u.x) * (px - u.x) + (py - u.y) * (py - u.y);
        const vMargin = nextD2 > curD2 + 0.05 ? 0.06 : 0.25;
        if (this.sweptHullsOverlap(v, px, py, ph, u, vMargin)) {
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
        if (v.kind === 'vaporetto' && v.pendingDockPierId !== null) {
          const pid = v.pendingDockPierId;
          v.pendingDockPierId = null;
          this.finishVaporettoBoarding(v, pid);
          if (v.dwellRemainingS < 4) v.dwellRemainingS = 4;
        }
        return;
      }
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
      const retargetDue =
        v.state === 'waiting-rio' || v.state === 'waiting-berth'
          ? v.waitSeconds > 0 && v.waitSeconds % 8 === 0
          : v.dwellRemainingS <= 0 || Math.round(v.dwellRemainingS) % 6 === 0 || (v.waitSeconds > 0 && v.waitSeconds % 6 === 0);
      if (retargetDue) {
        this.startBerthGlide(v, lagoonLevelM);
      }
      return;
    }
    const baseAng = Math.atan2(dy, dx);
    let moved = false;
    glideSearch: for (const stepM of [maxStep, maxStep * 0.55, Math.min(0.6, maxStep * 0.3)]) {
      for (const angOff of [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.6, -1.6, 2.2, -2.2, 2.7, -2.7, Math.PI]) {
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
    const retargetDue =
      v.state === 'waiting-rio' || v.state === 'waiting-berth'
        ? v.waitSeconds > 0 && v.waitSeconds % 8 === 0
        : (v.dwellRemainingS > 0 && Math.round(v.dwellRemainingS) % 6 === 0) ||
          (v.waitSeconds > 0 && v.waitSeconds % 6 === 0);
    if (!moved && retargetDue) {
      this.startBerthGlide(v, lagoonLevelM);
    }
  }

  /** Smoothly schedule a berth glide (NEVER mutates `v.x/y` synchronously when d > 0.05 m -> zero double-moves, F34/F37). */
  private startBerthGlide(v: Vessel, lagoonLevelM = this.lastLagoonLevelM): void {
    const oldX = v.x;
    const oldY = v.y;
    const oldH = v.heading;
    this.placeAtBerth(v, { x: oldX, y: oldY }, lagoonLevelM);
    const tx = v.x;
    const ty = v.y;
    const th = v.heading;
    const d = Math.hypot(tx - oldX, ty - oldY);
    if (d <= 0.05) {
      v.idleGlideTarget = null;
      return;
    }
    v.x = oldX;
    v.y = oldY;
    v.heading = oldH;
    v.idleGlideTarget = { x: tx, y: ty, heading: th };
  }

  /** Tuck a docked or idle vessel into an exclusive single-row class-partitioned open-water berth slot (zero dry fallbacks, F0/F37). */
  private placeAtBerth(v: Vessel, glideFrom?: { x: number; y: number }, lagoonLevelM = this.lastLagoonLevelM): void {
    this.releaseBerthSlot(v);
    v.idleGlideTarget = null;
    v.mergingOntoLane = false;
    v.mergeWaypoints = [];
    v.mergeCommitted = false;
    v.mergeBlockedTicks = 0;
    const spec = specFor(v.kind);
    const cn = this.net.nodes[v.nodeId];
    if (!cn) return;

    const vesselsClearAt = (cx: number, cy: number, ch: number, vMargin = 0.35): boolean => {
      for (const u of this.vessels) {
        if (u.id === v.id) continue;
        const su = specFor(u.kind);
        if (Math.abs(cx - u.x) > 36 || Math.abs(cy - u.y) > 36) continue;
        if (hullsOverlap(cx, cy, ch, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, vMargin)) {
          return false;
        }
      }
      return true;
    };

    // Pass 0 (O(15) fast path): claim an exclusive precomputed single-row class-partitioned slot at `v.nodeId`!
    if (this.hasTerrainIndex) {
      const roles = this.allowedSlotRolesFor(v);
      const nodeSlots = this.berthSlotsByNode.get(v.nodeId) ?? (roles.includes('aux') ? this.ensureAuxSlotsAtNode(v.nodeId) : []);
      let bestSlot: BerthSlot | null = null;
      let bestScore = Infinity;
      for (let ri = 0; ri < roles.length; ri += 1) {
        const wantRole = roles[ri];
        for (let i = 0; i < nodeSlots.length; i += 1) {
          const s = nodeSlots[i];
          if (s.role !== wantRole) continue;
          if (spec.lengthM > s.len + 0.1 || spec.beamM > s.beam + 0.1) continue;
          if (this.slotOccupant.has(s.id)) continue;
          // When scheduling a deferred arrival glide (`glideFrom` set), ignore momentarily passing underway vessels
          // so arriving vaporetti claim their precomputed `pier` slot instead of dropping into overflow (`stepIdleGlide`
          // still checks every vessel before each step!).
          let slotBlocked = false;
          for (const u of this.vessels) {
            if (u.id === v.id) continue;
            if (glideFrom && u.state === 'underway') continue;
            const su = specFor(u.kind);
            if (Math.abs(s.x - u.x) > 36 || Math.abs(s.y - u.y) > 36) continue;
            if (hullsOverlap(s.x, s.y, s.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.35)) {
              slotBlocked = true;
              break;
            }
          }
          if (slotBlocked) continue;
          // Double-check live tide clearance (all slots pre-verified at +1.65 m, guard extreme > +1.65 m tides too)
          if (lagoonLevelM > 1.60 && !this.isHullClearOfBridges(s.x, s.y, s.heading, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)) {
            continue;
          }
          const dGlide = glideFrom ? Math.hypot(s.x - glideFrom.x, s.y - glideFrom.y) : 0;
          let glideBlockedPenalty = 0;
          if (glideFrom && dGlide > 2) {
            for (const frac of [0.33, 0.67]) {
              const gx = glideFrom.x + (s.x - glideFrom.x) * frac;
              const gy = glideFrom.y + (s.y - glideFrom.y) * frac;
              if (!vesselsClearAt(gx, gy, s.heading, 0.15)) {
                glideBlockedPenalty = 140;
                break;
              }
            }
          }
          const score = ri * 200 + s.anchorDist + dGlide * 0.35 + s.peelDist * 0.2 + glideBlockedPenalty;
          if (score < bestScore) {
            bestScore = score;
            bestSlot = s;
          }
        }
        if (bestSlot) break;
      }
      if (bestSlot) {
        // Choose heading vs heading + π closest to current heading for minimal turn, EXCEPT for asymmetric
        // tapered ACTV vaporetto pier berths where reversing 180° must also keep tapered 3D bow gap <= 8.35 m (F0)!
        const altH = bestSlot.heading + Math.PI;
        let altAllowed = true;
        if (v.kind === 'vaporetto' && bestSlot.role === 'pier') {
          const pt = this.pontoonByPierId.get(v.stopIds[v.stopCursor]) ?? this.pontoons.find((p) => p.canalNode === v.nodeId);
          if (pt && vaporettoHullPontoonDistance(bestSlot.x, bestSlot.y, altH, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM) > 8.35) {
            altAllowed = false;
          }
        }
        const chosenH =
          !altAllowed || Math.abs(angleDiff(bestSlot.heading, v.heading)) <= Math.abs(angleDiff(altH, v.heading))
            ? bestSlot.heading
            : altH;
        v.berthSlotId = bestSlot.id;
        this.slotOccupant.set(bestSlot.id, v.id);
        v.x = bestSlot.x;
        v.y = bestSlot.y;
        v.heading = chosenH;
        return;
      }
    }

    // Overflow fallback (e.g. >N idle taxis at one node, or synthetic unit test without terrain index):
    // STRICTLY open-water & bridge-clear AND disjoint from reserved 'pier'/'wharf' slots — ZERO `checkWater = false`!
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
    const protectReserved =
      v.kind === 'waterTaxi' ||
      v.kind === 'emergency' ||
      v.kind === 'gondola' ||
      v.state === 'waiting-berth' ||
      v.state === 'waiting-rio';

    const isClearWet = (
      cx: number,
      cy: number,
      ch: number,
      checkLanes: boolean,
      shoreMargin: number,
      bridgeTide: number,
      laneMargin = 0.45,
    ): boolean => {
      if (!vesselsClearAt(cx, cy, ch, 0.35)) return false;
      if (protectReserved) {
        for (let i = 0; i < this.allBerthSlots.length; i += 1) {
          const s = this.allBerthSlots[i];
          if (s.role !== 'pier' && s.role !== 'wharf') continue;
          if (Math.abs(cx - s.x) > 52 || Math.abs(cy - s.y) > 52) continue;
          if (hullsOverlap(cx, cy, ch, spec.lengthM, spec.beamM, s.x, s.y, s.heading, s.len, s.beam, 0.45)) return false;
          if (s.requirePeel) {
            const dx = s.peelX - s.x;
            const dy = s.peelY - s.y;
            const d = Math.hypot(dx, dy);
            const steps = Math.max(2, Math.ceil(d / 4.0));
            for (let k = 1; k <= steps; k += 1) {
              const t = k / steps;
              const px = s.x + dx * t;
              const py = s.y + dy * t;
              const ph = this.interpObbHeading(s.heading, s.peelHeading, t);
              if (hullsOverlap(cx, cy, ch, spec.lengthM, spec.beamM, px, py, ph, s.len, s.beam, 0.35)) return false;
            }
          }
        }
      }
      if (checkLanes) {
        for (const ls of laneSamples) {
          if (Math.abs(cx - ls.x) > 32 || Math.abs(cy - ls.y) > 32) continue;
          if (hullsOverlap(cx, cy, ch, spec.lengthM, spec.beamM, ls.x, ls.y, ls.h, ls.len, ls.beam, laneMargin)) {
            return false;
          }
        }
      }
      if (!this.hullCornersInOpenWater(cx, cy, ch, spec.lengthM, spec.beamM, shoreMargin)) return false;
      if (!this.isHullInOpenWater(cx, cy, ch, spec.lengthM, spec.beamM, shoreMargin)) return false;
      if (!this.isHullClearOfBridges(cx, cy, ch, spec.lengthM, spec.beamM, spec.airDraftM, bridgeTide)) return false;
      return true;
    };

    const candidates: { x: number; y: number; h: number; score: number }[] = [];
    const targetX = berthObj ? berthObj.x : cn.x;
    const targetY = berthObj ? berthObj.y : cn.y;
    const addCand = (x: number, y: number, h: number): void => {
      if (Math.hypot(x - cn.x, y - cn.y) > 72) return;
      const distTarget = Math.hypot(x - targetX, y - targetY);
      if (berthObj && (v.kind === 'vaporetto' || v.kind === 'cargoBarge' || v.kind === 'wasteBarge') && distTarget > 38.5) return;
      let glidePen = 0;
      if (glideFrom && Math.hypot(x - glideFrom.x, y - glideFrom.y) > 2) {
        for (const frac of [0.33, 0.67]) {
          const gx = glideFrom.x + (x - glideFrom.x) * frac;
          const gy = glideFrom.y + (y - glideFrom.y) * frac;
          if (!vesselsClearAt(gx, gy, h, 0.15)) {
            glidePen = 220;
            break;
          }
        }
      }
      const score = (glideFrom ? Math.hypot(x - glideFrom.x, y - glideFrom.y) + distTarget * 0.25 : distTarget) + glidePen;
      candidates.push({ x, y, h, score });
    };
    for (const a of adj) {
      const aLane = this.starboardOf(a);
      const aMinLat = aLane + spec.beamM * 0.5 + 2.4;
      const narrow = a.edge.width < 22;
      const lats = narrow
        ? [aMinLat, aMinLat + 0.5, aMinLat + 1.0, aMinLat + 1.5, aMinLat + 2.2, aMinLat + 3.2]
        : [aMinLat, aMinLat + 2.5, aMinLat + 6.0, aMinLat + 11.0, aMinLat + 17.0];
      for (const lat of lats) {
        for (const side of [1, -1]) {
          for (let s = 0; s <= Math.min(a.edge.length, 64); s += Math.max(6, spec.lengthM * 0.55)) {
            const p = this.net.sampleDirected(a, s, side * lat);
            addCand(p.x, p.y, p.heading);
            if (narrow) {
              addCand(p.x, p.y, p.heading + 0.04);
              addCand(p.x, p.y, p.heading - 0.04);
            }
          }
        }
      }
    }
    candidates.sort((a, b) => a.score - b.score);

    const safeTide = Math.max(lagoonLevelM + 0.1, 1.65);
    for (const c of candidates) {
      if (isClearWet(c.x, c.y, c.h, true, 0.25, safeTide, 0.45)) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    for (const c of candidates) {
      if (isClearWet(c.x, c.y, c.h, true, 0.1, lagoonLevelM + 0.05, 0.2)) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    for (const c of candidates) {
      if (isClearWet(c.x, c.y, c.h, false, 0.05, lagoonLevelM, 0)) {
        v.x = c.x;
        v.y = c.y;
        v.heading = c.h;
        return;
      }
    }
    // Preserve current valid open-water pose rather than EVER placing a hull corner onto dry stone (F0!)
    if (
      this.isHullInOpenWater(v.x, v.y, v.heading, spec.lengthM, spec.beamM, 0.02) &&
      this.isHullClearOfBridges(v.x, v.y, v.heading, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)
    ) {
      return;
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
        if (!clear) continue;
        // F0: Waiting pockets MUST NEVER squat inside reserved pier/wharf berth slots (or their peel-out chords)
        // or a waiting boat will physically block the legitimate berth-lock holder from docking at its pontoon!
        for (let i = 0; i < this.allBerthSlots.length; i += 1) {
          const s = this.allBerthSlots[i];
          if (s.role !== 'pier' && s.role !== 'wharf') continue;
          if (Math.abs(p.x - s.x) > 52 || Math.abs(p.y - s.y) > 52) continue;
          if (hullsOverlap(p.x, p.y, p.heading, spec.lengthM, spec.beamM, s.x, s.y, s.heading, s.len, s.beam, 0.45)) {
            clear = false;
            break;
          }
          if (s.requirePeel) {
            const mx = (s.x + s.peelX) * 0.5;
            const my = (s.y + s.peelY) * 0.5;
            const mh = this.interpObbHeading(s.heading, s.peelHeading, 0.5);
            if (hullsOverlap(p.x, p.y, p.heading, spec.lengthM, spec.beamM, mx, my, mh, s.len, s.beam, 0.35)) {
              clear = false;
              break;
            }
          }
        }
        if (clear) {
          bestPocket = { x: p.x, y: p.y, heading: p.heading, dist: dFromNow };
        }
      }
    }
    if (bestPocket) {
      if (bestPocket.dist <= 0.05 && Math.abs(angleDiff(bestPocket.heading, v.heading)) <= 0.15) {
        v.x = bestPocket.x;
        v.y = bestPocket.y;
        v.heading = bestPocket.heading;
        v.idleGlideTarget = null;
      } else {
        v.idleGlideTarget = { x: bestPocket.x, y: bestPocket.y, heading: bestPocket.heading };
      }
      return true;
    }
    // F37: NEVER teleport to a distant endpoint, and NEVER drag a narrow-rio waiter 30+ m up a curved adjacent rio!
    if (v.state === 'waiting-rio' && de.edge.kind === 'rio') return false;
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

    const isJuncNode = (j: number): boolean => {
      if (deg[j] >= 3) return true;
      if (deg[j] !== 2) return false;
      const adj = this.net.adj[j];
      if (!adj || adj.length !== 2 || needsSingleDirLock(adj[0].edge) || needsSingleDirLock(adj[1].edge)) return false;
      const h0 = this.net.sampleDirected(adj[0], 0, 0).heading;
      const h1 = this.net.sampleDirected(adj[1], 0, 0).heading;
      let d = Math.abs(h0 - h1);
      if (d > Math.PI) d = Math.PI * 2 - d;
      return Math.PI - d > 1.35; // > ~77 deg sharp wide-canal elbow (e.g. n51 Giudecca West)
    };

    for (let j = 0; j < n; j += 1) {
      if (isJuncNode(j)) computeStopExitForNode(j);
    }

    // Merge adjacent junction nodes if their connecting edge cannot cleanly separate exit from stop
    for (const e of this.net.edges) {
      if (isJuncNode(e.a) && isJuncNode(e.b)) {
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
      if (isJuncNode(i)) this.nodeZone[i] = find(i);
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
      if (this.nodeZone[re.to] !== zoneId) {
        const immediateReentry =
          i + 1 < route.length &&
          this.nodeZone[route[i + 1].to] === zoneId &&
          re.edge.length <= (this.edgeSafeExitS.get(this.deKey(re)) ?? 36) + 0.5;
        if (!immediateReentry) return re;
      }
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
          (v.kind === 'vaporetto' && v.waitSeconds >= 6)));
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

  /** Sample remaining 2D poses of `v` from its current position until it exits `zoneId` (including active merge waypoints!). */
  private sweptZonePoses(v: Vessel, zoneId: number): { x: number; y: number; heading: number }[] {
    const pts: { x: number; y: number; heading: number }[] = [];
    if (v.dockingTarget !== null) {
      const d = Math.hypot(v.dockingTarget.x - v.x, v.dockingTarget.y - v.y);
      const steps = Math.max(1, Math.ceil(d / 6));
      for (let k = 0; k <= steps; k += 1) {
        const t = k / steps;
        pts.push({
          x: v.x + (v.dockingTarget.x - v.x) * t,
          y: v.y + (v.dockingTarget.y - v.y) * t,
          heading: this.interpObbHeading(v.heading, v.dockingTarget.heading, t),
        });
      }
      return pts;
    }
    if (v.route.length === 0) return pts;
    if ((v.mergingOntoLane || v.state === 'docked') && v.mergeWaypoints.length > 0) {
      let ax = v.x;
      let ay = v.y;
      let ah = v.heading;
      for (const wp of v.mergeWaypoints) {
        const d = Math.hypot(wp.x - ax, wp.y - ay);
        const steps = Math.max(1, Math.ceil(d / 6));
        for (let k = 0; k <= steps; k += 1) {
          const t = k / steps;
          pts.push({
            x: ax + (wp.x - ax) * t,
            y: ay + (wp.y - ay) * t,
            heading: this.interpObbHeading(ah, wp.heading, t),
          });
        }
        ax = wp.x;
        ay = wp.y;
        ah = wp.heading;
      }
    }
    const startIdx = v.state === 'docked' ? 0 : v.routeIndex;
    const startS = v.state === 'docked' ? v.mergeTargetS : v.mergingOntoLane ? v.mergeTargetS : v.edgeProgressM;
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
      const immediateReentry =
        exiting &&
        idx + 1 < v.route.length &&
        this.nodeZone[v.route[idx + 1].to] === zoneId &&
        re.edge.length <= (this.edgeSafeExitS.get(this.deKey(re)) ?? 36) + 0.5;
      if (exiting && !immediateReentry) break;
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
      if (vExit && !(vExit.edgeId === vDe.edgeId && vExit.reversed === vDe.reversed)) {
        const inEnd = this.net.sampleDirected(vDe, vDe.edge.length, this.starboardOf(vDe));
        const outStart = this.net.sampleDirected(vExit, 0, this.starboardOf(vExit));
        gentleTurn = Math.abs(angleDiff(inEnd.heading, outStart.heading)) < 0.7;
      }
      const dockedLaunchClear =
        v.state === 'docked' &&
        !u.mergingOntoLane &&
        u.edgeProgressM >= (specFor(v.kind).lengthM + specFor(u.kind).lengthM) * 0.5 + 4.0;
      if (sameExit && gentleTurn && u.state === 'underway' && (dockedLaunchClear || (v.state !== 'docked' && u.edgeProgressM > v.edgeProgressM))) {
        return false;
      }
    }
    const sv = specFor(v.kind);
    const su = specFor(u.kind);
    let uPtsCached: { x: number; y: number; heading: number }[] | null = null;
    // Safe trailing convoy onto a shared downstream zone/exit lane:
    // - If holder `u` is ALREADY on `vExit` (leaving the zone), any craft may trail once clear along-path.
    // - If holder `u` is still on an internal edge inside the zone (`uDe !== vExit`), ONLY allow a same-speed
    //   or SLOWER craft (`sv.maxSpeedMs <= su.maxSpeedMs + 0.25`) to trail an unyielding leader (`u.yieldingTo === -1`)
    //   so fast water taxis never pile into slow gondolas mid-zone (preventing Seed 19/42 multi-node deadlocks!).
    const sameZoneExit =
      vExit !== null &&
      uExit !== null &&
      vExit.edgeId === uExit.edgeId &&
      vExit.reversed === uExit.reversed;
    if (
      sameZoneExit &&
      uDe &&
      (v.state === 'underway' || (v.state === 'waiting-berth' && v.idleGlideTarget === null && uDe.edgeId === vExit.edgeId && uDe.reversed === vExit.reversed)) &&
      !v.mergingOntoLane &&
      v.dockingTarget === null &&
      u.state === 'underway' &&
      u.dockingTarget === null &&
      !u.mergingOntoLane &&
      u.stallSeconds === 0 &&
      u.yieldingTo === -1
    ) {
      const uAlreadyOnExit = uDe.edgeId === vExit.edgeId && uDe.reversed === vExit.reversed;
      const wideNonGondola = uDe.edge.width >= 30 && u.kind !== 'gondola' && v.kind !== 'gondola';
      // Emergency launches exempt from canal speed limits run at full sv.maxSpeedMs, so never clamp them to speedLimit
      // when deciding whether a faster craft can safely trail inside a multi-node junction zone!
      const effSpeedV = wideNonGondola && v.kind !== 'emergency' ? Math.min(sv.maxSpeedMs, uDe.edge.speedLimit) : sv.maxSpeedMs;
      const effSpeedU = wideNonGondola && u.kind !== 'emergency' ? Math.min(su.maxSpeedMs, uDe.edge.speedLimit) : su.maxSpeedMs;
      const speedSafe = uAlreadyOnExit || effSpeedV <= effSpeedU + 0.25;
      let matchIdx = -1;
      let vDistToUDe = 0;
      if (speedSafe) {
        for (let idx = vStart; idx < v.route.length; idx += 1) {
          const re = v.route[idx];
          if (idx > vStart && re.edgeId === uDe.edgeId && re.reversed === uDe.reversed) {
            matchIdx = idx;
            break;
          }
          vDistToUDe += idx === vStart ? Math.max(0, re.edge.length - v.edgeProgressM) : re.edge.length;
          if (re.edgeId === vExit.edgeId && re.reversed === vExit.reversed) break;
        }
      }
      const minClearS = (sv.lengthM + su.lengthM) * 0.5 + 4.5;
      const uProgOk = uAlreadyOnExit ? u.edgeProgressM >= 2.0 : u.edgeProgressM >= 4.0 && effSpeedV <= effSpeedU + 0.25;
      if (matchIdx !== -1 && uProgOk && vDistToUDe + u.edgeProgressM >= minClearS) {
        uPtsCached = this.sweptZonePoses(u, zoneId);
        // Sample only `v`'s near-zone approach poses BEFORE entering `uDe` (entry onto `uDe` itself is tandem following!)
        // When `u` is already moving down the shared exit (`uAlreadyOnExit`) and `v` is >= minClearS upstream,
        // skip the final 14 m merge elbow right at the shared joint where `u` will have long departed before `v` arrives.
        const uExitClearS = this.edgeSafeExitS.get(this.deKey(uDe)) ?? 30;
        const uClearsBeforeArrival =
          uAlreadyOnExit &&
          u.edgeProgressM >= 6 &&
          u.groundSpeedMs >= 0.8 &&
          uDe.edge.width >= 30 &&
          v.kind !== 'emergency' &&
          vDistToUDe >= minClearS + 25 &&
          u.edgeProgressM + u.groundSpeedMs * (vDistToUDe / Math.max(1, effSpeedV)) >= uExitClearS + 4;
        const trimElbow =
          (uAlreadyOnExit &&
            u.edgeProgressM >= 12 &&
            u.groundSpeedMs >= 0.8 &&
            vDistToUDe >= minClearS + 10 &&
            v.kind !== 'emergency' &&
            sv.maxSpeedMs <= su.maxSpeedMs + 0.25 &&
            uDe.edge.width >= 22) ||
          uClearsBeforeArrival
            ? 14
            : 0;
        const vPrePts: { x: number; y: number; heading: number }[] = [];
        for (let idx = vStart; idx < matchIdx; idx += 1) {
          const re = v.route[idx];
          const sEndPre = idx === matchIdx - 1 ? Math.max(0, re.edge.length - trimElbow) : re.edge.length;
          const s0 = idx === vStart ? Math.max(v.edgeProgressM, re.edge.length - 68) : 0;
          const lat = this.starboardOf(re);
          for (let s = s0; s < sEndPre; s += 6) vPrePts.push(this.net.sampleDirected(re, s, lat));
          if (sEndPre >= s0) vPrePts.push(this.net.sampleDirected(re, sEndPre, lat));
        }
        let preConflict = false;
        for (const p of vPrePts) {
          for (const q of uPtsCached) {
            if (Math.abs(p.x - q.x) > 30 || Math.abs(p.y - q.y) > 30) continue;
            if (hullsOverlap(p.x, p.y, p.heading, sv.lengthM, sv.beamM, q.x, q.y, q.heading, su.lengthM, su.beamM, 1.2)) {
              preConflict = true;
              break;
            }
          }
          if (preConflict) break;
        }
        if (!preConflict) return false;
      }
    }
    const vPts = this.sweptZonePoses(v, zoneId);
    const uPts = uPtsCached ?? this.sweptZonePoses(u, zoneId);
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
    // When a docked vessel merges forward onto `exitDe` at `v.mergeTargetS > 1.0` (e.g. Ca' d'Oro slot 26 at s = 19.4),
    // `isMergeCorridorClear` already verifies clearance at `v.mergeTargetS`; checking behind it at `s = 0` would starve it!
    const dockedForwardMerge =
      v.state === 'docked' &&
      v.mergeWaypoints.length > 0 &&
      v.mergeTargetS > 1.0 &&
      v.route.length > 0 &&
      v.route[0].edgeId === exitDe.edgeId &&
      v.route[0].reversed === exitDe.reversed;
    if (!dockedForwardMerge) {
      const entryBlkId = this.findLaneEntryBlocker(v, exitDe);
      if (entryBlkId !== -1) {
        // When `v` is still >= 25 m upstream of a wide exit lane (`>= 22 m`) and the ONLY entry blocker is a
        // freely-moving leader already departing down the exact same directed `exitDe`, allow `v` to start crossing
        // the junction once the leader will clear `minClear` before `v` arrives (line 6907 still re-checks at s = 0, R20).
        const blk = this.vesselById.get(entryBlkId);
        let leaderClearingInTime = false;
        if (
          blk &&
          blk.state === 'underway' &&
          !blk.mergingOntoLane &&
          blk.dockingTarget === null &&
          blk.stallSeconds === 0 &&
          blk.yieldingTo === -1 &&
          blk.groundSpeedMs >= 0.8 &&
          exitDe.edge.width >= 22 &&
          blk.routeIndex < blk.route.length &&
          blk.route[blk.routeIndex].edgeId === exitDe.edgeId &&
          blk.route[blk.routeIndex].reversed === exitDe.reversed &&
          (v.state === 'underway' || v.state === 'waiting-berth') &&
          v.routeIndex < v.route.length
        ) {
          let distToExit = 0;
          let foundExit = false;
          for (let ri = v.routeIndex; ri < v.route.length; ri += 1) {
            const re = v.route[ri];
            if (re.edgeId === exitDe.edgeId && re.reversed === exitDe.reversed) {
              foundExit = true;
              break;
            }
            distToExit += ri === v.routeIndex ? Math.max(0, re.edge.length - v.edgeProgressM) : re.edge.length;
          }
          if (foundExit && distToExit >= 25) {
            const sv = specFor(v.kind);
            const sb = specFor(blk.kind);
            const minClear = (sv.lengthM + sb.lengthM) * 0.5 + 3.5;
            const tArrive = distToExit / Math.max(1.0, Math.min(sv.maxSpeedMs, exitDe.edge.speedLimit));
            if (blk.edgeProgressM + blk.groundSpeedMs * tArrive >= minClear + 4) {
              leaderClearingInTime = true;
            }
          }
        }
        if (!leaderClearingInTime) return false;
      }
    }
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
      // A craft still waiting at the start node to enter `exitDe` whose own entry `v` is blocking cannot go before `v` does;
      // counting it as a stopped leader ahead of `v` would make each wait for the other (the R19 FIFO rule, applied here).
      if (u.state === 'waiting-rio' && u.edgeProgressM <= 0.1 && this.findLaneEntryBlocker(u, exitDe) === v.id) continue;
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
          } else if (wv.state === 'waiting-rio' && wv.routeIndex < wv.route.length && wv.edgeProgressM <= 0.1) {
            stillWaitingForZone = this.launchJunctionFor(wv, wv.route.slice(wv.routeIndex)).zoneId === zoneId;
          } else if (wv.state === 'waiting-berth' && wv.routeIndex < wv.route.length) {
            const wDe = wv.route[wv.routeIndex];
            const wBi = this.berthForVessel(wv);
            const wHasBerth = !wBi || wv.heldBerthKey === wBi.key;
            stillWaitingForZone = wHasBerth && this.nodeZone[wDe.from] === zoneId && this.nodeZone[wDe.to] === zoneId;
          }
        }
        if (!stillWaitingForZone) q.splice(i, 1);
      }
      for (const wid of q) {
        if (wid === v.id) break;
        const wv = this.vesselById.get(wid);
        if (!wv || !this.pathsConflictInZone(v, wv, zoneId)) continue;
        // Skip a docked earlier waiter if its launch lane is blocked by a non-holder (e.g. a waiting-rio craft
        // that must move out of its way first); if blocked by an active holder clearing out or merging forward, keep its FIFO place!
        if (wv.state === 'docked' && wv.route.length > 0 && !(wv.mergeWaypoints.length > 0 && wv.mergeTargetS > 1.0)) {
          const bId = this.findLaneEntryBlocker(wv, wv.route[0]);
          if (bId !== -1 && !holders?.has(bId)) continue;
        }
        const wExit =
          wv.state === 'docked'
            ? this.zoneExitEdge(wv, 0, zoneId)
            : (wv.state === 'waiting-rio' && wv.edgeProgressM <= 0.1) || wv.state === 'waiting-berth'
              ? this.zoneExitEdge(wv, wv.routeIndex, zoneId)
              : this.zoneExitEdge(wv, wv.routeIndex + 1, zoneId);
        // Never let a waiter blocked by an opposing single-direction rio lock starve the boat draining that rio!
        if (wExit && this.isSingleDir(wExit.edge)) {
          const rLock = this.rioLocks.get(wExit.edgeId);
          const rDir: 1 | -1 = wExit.reversed ? -1 : 1;
          if (rLock && rLock.dir !== rDir && !(rLock.holders.size === 1 && rLock.holders.has(wv.id))) continue;
        }
        // Never let an earlier waiter `wv` hold back `v` when `v` itself is blocking `wv`'s exit lane entry (prevents 2-craft self-deadlock, R19)!
        if (wExit && this.findLaneEntryBlocker(wv, wExit) === v.id) continue;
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
    return starboardOffsetForCanal(de.edge.kind, de.edge.width, CONFIG.marine.laneOffsetFraction);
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
  private tryBackAstern(v: Vessel, backStep: number, maxDepth = 6, backedIds?: Set<number>): boolean {
    if (v.mergingOntoLane || v.routeIndex >= v.route.length) return false;
    const baseDe = v.route[v.routeIndex];
    // Collect the same-lane chain of vessels that need to back up together (preserving full longitudinal + OBB clearance!)
    const chain: { vessel: Vessel; nextProg: number; x: number; y: number; heading: number }[] = [];
    const chainIds = new Set<number>();
    let cur: Vessel | null = v;
    for (let depth = 0; depth < maxDepth && cur; depth += 1) {
      if (cur.mergingOntoLane || cur.edgeProgressM <= 0.15 || backedIds?.has(cur.id)) return false;
      const specC = specFor(cur.kind);
      const curDe = cur.route[cur.routeIndex];
      const maxBack = Math.min(backStep, specC.maxSpeedMs * 0.92);
      let nextProg = Math.max(0, cur.edgeProgressM - maxBack);
      let backPose = this.net.sampleDirected(curDe, nextProg, this.starboardOf(curDe));
      // Guarantee even a follower on a tight curved bend NEVER exceeds its own class speed cap (F37)!
      if (Math.hypot(backPose.x - cur.x, backPose.y - cur.y) > specC.maxSpeedMs) {
        let lo = nextProg;
        let hi = cur.edgeProgressM;
        for (let it = 0; it < 8; it += 1) {
          const mid = (lo + hi) * 0.5;
          const pm = this.net.sampleDirected(curDe, mid, this.starboardOf(curDe));
          if (Math.hypot(pm.x - cur.x, pm.y - cur.y) <= specC.maxSpeedMs * 0.95) hi = mid;
          else lo = mid;
        }
        nextProg = hi;
        backPose = this.net.sampleDirected(curDe, nextProg, this.starboardOf(curDe));
        if (cur.edgeProgressM - nextProg < 0.1 || Math.hypot(backPose.x - cur.x, backPose.y - cur.y) > specC.maxSpeedMs) {
          return false;
        }
      }
      chain.push({ vessel: cur, nextProg, x: backPose.x, y: backPose.y, heading: backPose.heading });
      chainIds.add(cur.id);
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
        const obbHit = this.sweptHullsOverlap(cur, backPose.x, backPose.y, backPose.heading, other, obbMargin);
        if (tooCloseSameLane || obbHit) {
          // Only chain through an underway non-merging follower on the exact same directed lane
          if (sameLaneBehind && other.state === 'underway' && !other.mergingOntoLane) {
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

    // Commit atomic chain-astern step with truthful speed reporting
    for (const item of chain) {
      const moved = Math.hypot(item.x - item.vessel.x, item.y - item.vessel.y);
      item.vessel.edgeProgressM = item.nextProg;
      item.vessel.x = item.x;
      item.vessel.y = item.y;
      item.vessel.heading = item.heading;
      item.vessel.groundSpeedMs = moved;
      item.vessel.waterSpeedMs = moved;
      backedIds?.add(item.vessel.id);
    }
    return true;
  }

  /** Build a wet, bridge-clear, stationary-clear departure plan from `(v.x, v.y)` onto `v.route` (F37, F31). */
  private buildDeparturePlan(
    v: Vessel,
    lagoonLevelM: number,
    preferPeelOut = false,
  ): {
    targetRouteIndex: number;
    mergeS: number;
    waypoints: { x: number; y: number; heading: number }[];
    bypassZone: boolean;
  } | null {
    if (v.route.length === 0) return null;
    const spec = specFor(v.kind);
    const de0 = v.route[0];
    const slot = v.berthSlotId !== -1 ? this.berthSlotById.get(v.berthSlotId) : undefined;

    const segClearStatic = (
      ax: number,
      ay: number,
      ah: number,
      bx: number,
      by: number,
      bh: number,
      hullMargin = 0.15,
    ): boolean => {
      const dx = bx - ax;
      const dy = by - ay;
      const d = Math.hypot(dx, dy);
      const steps = Math.max(1, Math.ceil(d / 3.0));
      for (let k = 1; k <= steps; k += 1) {
        const t = k / steps;
        const px = ax + dx * t;
        const py = ay + dy * t;
        const ph = this.interpObbHeading(ah, bh, t);
        for (const u of this.vessels) {
          if (u.id === v.id || u.state === 'underway') continue;
          const su = specFor(u.kind);
          if (Math.abs(px - u.x) > 36 || Math.abs(py - u.y) > 36) continue;
          if (hullsOverlap(px, py, ph, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, hullMargin)) {
            return false;
          }
        }
        if (!this.hullCornersInOpenWater(px, py, ph, spec.lengthM, spec.beamM, 0.2)) return false;
        if (!this.isHullInOpenWater(px, py, ph, spec.lengthM, spec.beamM, 0.2)) return false;
        if (!this.isHullClearOfBridges(px, py, ph, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)) return false;
      }
      return true;
    };

    const pathClearStatic = (wps: { x: number; y: number; heading: number }[], hullMargin = 0.15): boolean => {
      let ax = v.x;
      let ay = v.y;
      let ah = v.heading;
      for (const wp of wps) {
        if (!segClearStatic(ax, ay, ah, wp.x, wp.y, wp.heading, hullMargin)) return false;
        ax = wp.x;
        ay = wp.y;
        ah = wp.heading;
      }
      return true;
    };

    // 1. Ultra-short open quay apron spur direct merge (`e599, e600, e601, e579`):
    //    when a degree-1 open-water spur is < 32 m and sits entirely inside its exit junction (`safeStopS < 2`),
    //    try a direct open-water merge onto `route[1]` (verified wet, bridge-clear & legal on BOTH edges!).
    const adjN = this.net.adj[v.nodeId] ?? [];
    if (
      v.route.length >= 2 &&
      adjN.length === 1 &&
      de0.edge.length < 32 &&
      (this.edgeSafeStopS.get(this.deKey(de0)) ?? 0) < 2 &&
      !this.isSingleDir(v.route[1].edge) &&
      this.net.canPass(v.route[1].edge, spec.airDraftM, spec.beamM, lagoonLevelM, this.closedEdges)
    ) {
      const de1 = v.route[1];
      const toZ1 = this.nodeZone[de1.to];
      const stop1 = this.edgeSafeStopS.get(this.deKey(de1));
      const maxS1 =
        toZ1 !== -1 && stop1 !== undefined && stop1 >= 2
          ? Math.max(0, Math.min(de1.edge.length - 4, stop1 - 2))
          : Math.max(0, de1.edge.length - 4);
      // Target s1 = 0 FIRST (inside our exclusively held junction box, 25+ m clear of opposing-lane stop lines!)
      // so open-quay departures never cut diagonally across a vessel stopped at `edgeSafeStopS`!
      const s1Cands = [0, Math.min(maxS1, 10)];
      if (!preferPeelOut) {
        for (const s1 of s1Cands) {
          const mp = this.net.sampleDirected(de1, s1, this.starboardOf(de1));
          if (Math.hypot(mp.x - v.x, mp.y - v.y) > 66) continue;
          if (pathClearStatic([mp], 0.15)) {
            return { targetRouteIndex: 1, mergeS: s1, waypoints: [mp], bypassZone: false };
          }
        }
      }
      // Tier-2 peel-out for open-quay spurs (e.g. Vallaresso / San Zaccaria / Arsenale beside quay-flush pontoon):
      // pull straight forward/sideways keeping berth heading until clear of quay furniture & sibling berths, then turn onto `de1`!
      const fx = Math.cos(v.heading);
      const fy = Math.sin(v.heading);
      const nx = -fy;
      const ny = fx;
      const outPivots = [
        { x: v.x + nx * 10, y: v.y + ny * 10, heading: v.heading },
        { x: v.x - nx * 10, y: v.y - ny * 10, heading: v.heading },
        { x: v.x + nx * 16, y: v.y + ny * 16, heading: v.heading },
        { x: v.x - nx * 16, y: v.y - ny * 16, heading: v.heading },
        { x: v.x + fx * 12, y: v.y + fy * 12, heading: v.heading },
        { x: v.x - fx * 12, y: v.y - fy * 12, heading: v.heading },
        { x: v.x + fx * 18, y: v.y + fy * 18, heading: v.heading },
        { x: v.x - fx * 18, y: v.y - fy * 18, heading: v.heading },
      ];
      for (const wpOut of outPivots) {
        if (!segClearStatic(v.x, v.y, v.heading, wpOut.x, wpOut.y, wpOut.heading, 0.45)) continue;
        for (const s1 of s1Cands) {
          const mp = this.net.sampleDirected(de1, s1, this.starboardOf(de1));
          if (Math.hypot(mp.x - wpOut.x, mp.y - wpOut.y) > 74) continue;
          if (segClearStatic(wpOut.x, wpOut.y, wpOut.heading, mp.x, mp.y, mp.heading, 0.45)) {
            return { targetRouteIndex: 1, mergeS: s1, waypoints: [wpOut, mp], bypassZone: false };
          }
        }
      }
      if (preferPeelOut) return null;
    }

    // 2. Normal forward merge on `route[0]` (eliminates backward backtracking to s=0!)
    const toZ0 = this.nodeZone[de0.to];
    const stop0 = this.edgeSafeStopS.get(this.deKey(de0));
    const maxS0 =
      toZ0 !== -1 && stop0 !== undefined && stop0 >= 2
        ? Math.max(0, Math.min(de0.edge.length - 4, stop0 - 2))
        : toZ0 !== -1
          ? 0
          : Math.max(0, de0.edge.length - 4);
    const sCands: number[] = [];
    if (slot && slot.edgeId === de0.edgeId && de0.edge.length > 25 && maxS0 > 0) {
      const fwd = clamp(slot.sAlong + Math.min(6, spec.maxSpeedMs), 0, maxS0);
      sCands.push(fwd);
    }
    if (de0.edge.length > 25 && maxS0 > 0) {
      // Also project current pose onto edge 0 in case vessel isn't on a slot of de0
      let bestS = 0;
      let bestD = Infinity;
      const lat0 = this.starboardOf(de0);
      for (let s = 0; s <= Math.min(maxS0, 48); s += 4) {
        const p = this.net.sampleDirected(de0, s, lat0);
        const d = Math.hypot(p.x - v.x, p.y - v.y);
        if (d < bestD) {
          bestD = d;
          bestS = s;
        }
      }
      const projFwd = clamp(bestS + 4, 0, maxS0);
      if (sCands.every((x) => Math.abs(x - projFwd) > 2)) sCands.push(projFwd);
    }
    if (!sCands.includes(0)) sCands.push(0);
    if (maxS0 >= 12 && sCands.every((x) => Math.abs(x - 12) > 2)) sCands.push(12);
    if (v.berthSlotId === -1 && this.isSingleDir(de0.edge) && maxS0 >= 8 && sCands.every((x) => Math.abs(x - 8) > 2)) {
      sCands.push(8);
    }

    const lat0 = this.starboardOf(de0);
    // Tier 1: direct 1-segment merge chord
    for (const s0 of sCands) {
      const mp = this.net.sampleDirected(de0, s0, lat0);
      if (pathClearStatic([mp])) {
        return { targetRouteIndex: 0, mergeS: s0, waypoints: [mp], bypassZone: false };
      }
    }
    // Tier 2: 2-segment or 3-segment L-shaped peel via verified slot peel point and/or canal node center pivot
    // (handles T-junctions like n69 AND multi-edge bank transitions like Rialto n22 & Piazzale Roma n7!)
    const slotPeel = slot && slot.requirePeel ? { x: slot.peelX, y: slot.peelY, heading: slot.peelHeading } : null;
    const cn = this.net.nodes[v.nodeId];
    const mp0 = this.net.sampleDirected(de0, 0, lat0);
    const cnPivot = cn ? { x: cn.x, y: cn.y, heading: mp0.heading } : null;
    const center0 = this.net.sampleDirected(de0, 0, 0);
    const peelChains: { x: number; y: number; heading: number }[][] = [];
    if (slotPeel) peelChains.push([slotPeel]);
    if (cnPivot) peelChains.push([cnPivot]);
    if (slotPeel && cnPivot && Math.hypot(slotPeel.x - cnPivot.x, slotPeel.y - cnPivot.y) > 3) {
      peelChains.push([slotPeel, cnPivot]);
    }
    if (Math.hypot(center0.x - mp0.x, center0.y - mp0.y) > 2) {
      peelChains.push([center0]);
      if (slotPeel) peelChains.push([slotPeel, center0]);
    }
    // Also allow peeling straight waterward perpendicular or longitudinally along `v.heading` and via adjacent open rio arms
    // (handles tight narrow-rio T-junction pockets like node 211 / Rio dei Fuseri where `s = 0` touches the corner bank, R19!).
    const fxN = Math.cos(v.heading);
    const fyN = Math.sin(v.heading);
    const pxN = -fyN;
    const pyN = fxN;
    for (const off of [8, -8, 12, -12, 16, -16]) {
      const wpOut = { x: v.x + pxN * off, y: v.y + pyN * off, heading: v.heading };
      peelChains.push([wpOut]);
      if (cnPivot) peelChains.push([wpOut, cnPivot]);
    }
    if (v.berthSlotId === -1 && this.isSingleDir(de0.edge)) {
      for (const off of [4, -4]) {
        peelChains.push([{ x: v.x + fxN * off, y: v.y + fyN * off, heading: v.heading }]);
      }
      for (const adj of this.net.adj[v.nodeId] ?? []) {
        if (adj.edgeId === de0.edgeId && adj.reversed === de0.reversed) continue;
        if (adj.edge.length < 6) continue;
        peelChains.push([this.net.sampleDirected(adj, 6, 0)]);
      }
    }
    for (const chain of peelChains) {
      for (const s0 of sCands) {
        const mp = this.net.sampleDirected(de0, s0, lat0);
        const last = chain[chain.length - 1];
        const wps = Math.hypot(last.x - mp.x, last.y - mp.y) < 1.5 ? [...chain.slice(0, -1), mp] : [...chain, mp];
        if (pathClearStatic(wps)) {
          return { targetRouteIndex: 0, mergeS: s0, waypoints: wps, bypassZone: false };
        }
      }
    }
    // Tier 2b (R20): Off-slot craft stranded > 8 m up an adjacent spur/rio (e.g. after `waiting-rio` timeout
    // off-node): follow that adjacent canal's centerline back to `de0.from` before merging onto `de0`!
    if (v.berthSlotId === -1 && cn && Math.hypot(v.x - cn.x, v.y - cn.y) > 8.0) {
      let bestAdj: DirectedEdge | null = null;
      let bestS = 0;
      let bestDist = 14.0;
      for (const adjE of this.net.adj[de0.from] ?? []) {
        if (adjE.edgeId === de0.edgeId && adjE.reversed === de0.reversed) continue;
        const sLimit = Math.min(adjE.edge.length, 64);
        for (let s = 4; s <= sLimit; s += 4) {
          const ap = this.net.sampleDirected(adjE, s, 0);
          const d = Math.hypot(ap.x - v.x, ap.y - v.y);
          if (d < bestDist) {
            bestDist = d;
            bestAdj = adjE;
            bestS = s;
          }
        }
      }
      if (bestAdj && bestS >= 4) {
        const retChain: { x: number; y: number; heading: number }[] = [];
        for (let s = Math.max(0, bestS - 8); s >= 0; s -= 8) {
          const ap = this.net.sampleDirected(bestAdj, s, 0);
          retChain.push({ x: ap.x, y: ap.y, heading: ap.heading + Math.PI });
        }
        for (const s0 of sCands) {
          const mp = this.net.sampleDirected(de0, s0, lat0);
          const wps = [...retChain, mp];
          if (pathClearStatic(wps)) {
            return { targetRouteIndex: 0, mergeS: s0, waypoints: wps, bypassZone: false };
          }
        }
      }
    }
    // Tier 3 (R19): Displaced off-slot craft in a tight narrow-rio T-junction (e.g. node 211 / Rio dei Fuseri)
    // where a 10.8 m gondola rotating at `s = 0` clips the 0.2 m OBB corner margin even though underway traffic
    // rounds the same junction centerline cleanly. Verify stationary-hull clearance, bridge clearance & open-water
    // centerline onto the first fully wet `s` along `de0`!
    if (v.berthSlotId === -1 && this.isSingleDir(de0.edge)) {
      const tier3S = [8, 12, 4, 0, 16].filter((s) => s <= maxS0);
      for (const s0 of tier3S) {
        const mp = this.net.sampleDirected(de0, s0, lat0);
        if (!this.hullCornersInOpenWater(mp.x, mp.y, mp.heading, spec.lengthM, spec.beamM, 0.05)) continue;
        if (!this.isHullClearOfBridges(mp.x, mp.y, mp.heading, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)) {
          continue;
        }
        const wps =
          cn && Math.hypot(cn.x - v.x, cn.y - v.y) > 2.5 && Math.hypot(cn.x - mp.x, cn.y - mp.y) > 2.5
            ? [{ x: cn.x, y: cn.y, heading: Math.atan2(mp.y - v.y, mp.x - v.x) }, mp]
            : [mp];
        let ok = true;
        let ax = v.x;
        let ay = v.y;
        let ah = v.heading;
        for (const wp of wps) {
          const dx = wp.x - ax;
          const dy = wp.y - ay;
          const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 3.0));
          for (let k = 1; k <= steps; k += 1) {
            const t = k / steps;
            const px = ax + dx * t;
            const py = ay + dy * t;
            const ph = this.interpObbHeading(ah, wp.heading, t);
            if (!this.isPointInOpenWater(px, py)) {
              ok = false;
              break;
            }
            if (!this.isHullClearOfBridges(px, py, ph, spec.lengthM, spec.beamM, spec.airDraftM, lagoonLevelM)) {
              ok = false;
              break;
            }
            for (const u of this.vessels) {
              if (u.id === v.id || u.state === 'underway') continue;
              const su = specFor(u.kind);
              if (Math.abs(px - u.x) > 36 || Math.abs(py - u.y) > 36) continue;
              if (hullsOverlap(px, py, ph, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.15)) {
                ok = false;
                break;
              }
            }
            if (!ok) break;
          }
          if (!ok) break;
          ax = wp.x;
          ay = wp.y;
          ah = wp.heading;
        }
        if (ok) return { targetRouteIndex: 0, mergeS: s0, waypoints: wps, bypassZone: false };
      }
    }
    return null;
  }

  /** Return the blocking vessel id along a departure merge path, -2 on static step-1 failure, or -1 if clear (F31, F37). */
  private findMergeCorridorBlocker(
    v: Vessel,
    de: DirectedEdge,
    mergeS: number,
    waypoints: { x: number; y: number; heading: number }[],
    lagoonLevelM: number,
  ): number {
    const spec = specFor(v.kind);
    const mergePose = waypoints[waypoints.length - 1];
    const minSepPad = v.waitSeconds >= 15 ? 1.5 : 3.5;
    // 1. Target lane longitudinal headway + physical overlap at mergePose
    for (const u of this.vessels) {
      if (u.id === v.id) continue;
      const su = specFor(u.kind);
      if (u.state === 'underway' && u.routeIndex < u.route.length) {
        const uDe = u.route[u.routeIndex];
        if (uDe.edgeId === de.edgeId && uDe.reversed === de.reversed) {
          const minSep = (spec.lengthM + su.lengthM) * 0.5 + minSepPad;
          if (u.edgeProgressM >= mergeS - minSep && u.edgeProgressM <= mergeS + minSep) return u.id;
        }
      }
      if (Math.abs(mergePose.x - u.x) > 36 || Math.abs(mergePose.y - u.y) > 36) continue;
      const staticOrDynMargin = u.state === 'underway' ? 0.7 : 0.25;
      if (hullsOverlap(mergePose.x, mergePose.y, mergePose.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, staticOrDynMargin)) {
        return u.id;
      }
    }

    // 2. Predictive dynamic crossing check against nearby underway traffic (relaxed slightly after 8 s wait to prevent starvation)
    let totalLen = 0;
    let ax = v.x;
    let ay = v.y;
    for (const wp of waypoints) {
      totalLen += Math.hypot(wp.x - ax, wp.y - ay);
      ax = wp.x;
      ay = wp.y;
    }
    const maxHorizon = v.waitSeconds >= 15 ? 2 : v.waitSeconds >= 8 ? 3 : 6;
    const tMerge = Math.min(maxHorizon, Math.max(1, Math.ceil(totalLen / Math.max(1.0, spec.maxSpeedMs))));
    const samplePolylineAtDist = (
      startX: number,
      startY: number,
      startH: number,
      wps: readonly { x: number; y: number; heading: number }[],
      distM: number,
    ): { x: number; y: number; heading: number } => {
      let rem = distM;
      let px = startX;
      let py = startY;
      let ph = startH;
      for (const wp of wps) {
        const segL = Math.hypot(wp.x - px, wp.y - py);
        if (rem <= segL || segL < 1e-4) {
          const t = segL > 1e-4 ? clamp(rem / segL, 0, 1) : 1;
          const nh = this.interpObbHeading(ph, wp.heading, t);
          return { x: px + (wp.x - px) * t, y: py + (wp.y - py) * t, heading: nh };
        }
        rem -= segL;
        px = wp.x;
        py = wp.y;
        ph = wp.heading;
      }
      return wps[wps.length - 1];
    };

    const margin = v.waitSeconds >= 8 ? 0.45 : 0.7;
    for (const u of this.vessels) {
      if (u.id === v.id || (u.state !== 'underway' && u.idleGlideTarget === null)) continue;
      if (Math.hypot(u.x - v.x, u.y - v.y) > 58) continue;
      const su = specFor(u.kind);
      const uDe = u.state === 'underway' && u.routeIndex < u.route.length ? u.route[u.routeIndex] : null;
      const uSpd = Math.max(0.5, u.groundSpeedMs);
      const uStopCap =
        uDe && !u.mergingOntoLane && this.nodeZone[uDe.to] !== -1
          ? (this.edgeSafeStopS.get(this.deKey(uDe)) ?? uDe.edge.length)
          : uDe
            ? uDe.edge.length
            : 0;
      for (let t = 0; t <= tMerge; t += 1) {
        const vp = samplePolylineAtDist(v.x, v.y, v.heading, waypoints, t * spec.maxSpeedMs);
        // Always guard against `u` remaining stationary where it sits (e.g. stopped at a junction stop line!)
        if (
          Math.abs(vp.x - u.x) <= 34 &&
          Math.abs(vp.y - u.y) <= 34 &&
          hullsOverlap(vp.x, vp.y, vp.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.35)
        ) {
          return u.id;
        }
        let ux = u.x;
        let uy = u.y;
        let uh = u.heading;
        if (u.dockingTarget !== null) {
          const up = samplePolylineAtDist(u.x, u.y, u.heading, [u.dockingTarget], t * su.maxSpeedMs);
          ux = up.x;
          uy = up.y;
          uh = up.heading;
        } else if (u.idleGlideTarget !== null) {
          const up = samplePolylineAtDist(u.x, u.y, u.heading, [u.idleGlideTarget], t * su.maxSpeedMs * 0.92);
          ux = up.x;
          uy = up.y;
          uh = up.heading;
        } else if (u.mergingOntoLane && u.mergeWaypoints.length > 0) {
          const up = samplePolylineAtDist(u.x, u.y, u.heading, u.mergeWaypoints, t * su.maxSpeedMs);
          ux = up.x;
          uy = up.y;
          uh = up.heading;
        } else if (uDe && !u.mergingOntoLane) {
          const uProg = Math.min(uDe.edge.length, Math.max(u.edgeProgressM, Math.min(uStopCap, u.edgeProgressM + uSpd * t)));
          const up = this.net.sampleDirected(uDe, uProg, this.starboardOf(uDe));
          ux = up.x;
          uy = up.y;
          uh = up.heading;
        }
        if (Math.abs(vp.x - ux) > 34 || Math.abs(vp.y - uy) > 34) continue;
        if (hullsOverlap(vp.x, vp.y, vp.heading, spec.lengthM, spec.beamM, ux, uy, uh, su.lengthM, su.beamM, margin)) {
          return u.id;
        }
      }
    }
    // 3. First step must be immediately legal right now (water/bridge/static hull check)
    if (!this.canStartMerge(v, waypoints[0], 1, lagoonLevelM)) return -2;
    return -1;
  }

  /** Advance an active open-water lane merge strictly at <= spec.maxSpeedMs * dt with truthful groundSpeedMs (F37, F31). */
  private stepMergeOntoLane(v: Vessel, dt: number, tide: TideSim): void {
    const spec = specFor(v.kind);
    const curDe = v.routeIndex < v.route.length ? v.route[v.routeIndex] : null;
    if (!curDe) {
      v.mergingOntoLane = false;
      v.mergeWaypoints = [];
      v.mergeCommitted = false;
      v.mergeBlockedTicks = 0;
      return;
    }
    if (v.mergeWaypoints.length === 0) {
      v.mergeWaypoints.push(this.net.sampleDirected(curDe, v.mergeTargetS, this.starboardOf(curDe)));
    }
    const tgt = v.mergeWaypoints[0];
    const dx = tgt.x - v.x;
    const dy = tgt.y - v.y;
    const distM = Math.hypot(dx, dy);
    const maxStep = Math.max(0, spec.maxSpeedMs * dt - 1e-5);
    const prevX = v.x;
    const prevY = v.y;

    // Update committed-in-fairway flag once hull enters any passing lane so oncoming cruisers grant crossing stand-on
    if (!v.mergeCommitted && this.hullOverlapsNearbyLanes(v, v.x, v.y, v.heading, 0.15)) {
      v.mergeCommitted = true;
    }

    const headings = this.safeTurnHeadings(v.heading, tgt.heading, dt);
    let chosen: { x: number; y: number; h: number; reached: boolean } | null = null;
    if (distM <= maxStep) {
      for (const sh of [tgt.heading, ...headings]) {
        if (
          this.findYieldBlocker(v, tgt.x, tgt.y, sh) === -1 &&
          this.isHullInOpenWater(tgt.x, tgt.y, sh, spec.lengthM, spec.beamM, 0.12) &&
          this.isHullClearOfBridges(tgt.x, tgt.y, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
        ) {
          chosen = { x: tgt.x, y: tgt.y, h: sh, reached: true };
          break;
        }
      }
    }
    if (!chosen && distM > 1e-4) {
      const baseAng = Math.atan2(dy, dx);
      const fracs = [1.0, 0.65, 0.35];
      const angs = [0, 0.45, -0.45, 0.9, -0.9, 1.35, -1.35];
      for (const frac of fracs) {
        const stepLen = Math.min(distM, maxStep * frac);
        let bestSteer: { x: number; y: number; h: number; d: number } | null = null;
        for (const da of angs) {
          const ang = baseAng + da;
          const sx = v.x + Math.cos(ang) * stepLen;
          const sy = v.y + Math.sin(ang) * stepLen;
          const dRem = Math.hypot(tgt.x - sx, tgt.y - sy);
          if (dRem >= distM - 0.05) continue;
          for (const sh of headings) {
            if (this.findYieldBlocker(v, sx, sy, sh) !== -1) continue;
            if (!this.isHullInOpenWater(sx, sy, sh, spec.lengthM, spec.beamM, 0.12)) continue;
            if (!this.isHullClearOfBridges(sx, sy, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)) continue;
            if (!bestSteer || dRem < bestSteer.d) {
              bestSteer = { x: sx, y: sy, h: sh, d: dRem };
            }
            break;
          }
        }
        if (bestSteer) {
          chosen = { x: bestSteer.x, y: bestSteer.y, h: bestSteer.h, reached: bestSteer.d <= 0.05 };
          break;
        }
      }
    }

    if (chosen) {
      const moved = Math.hypot(chosen.x - prevX, chosen.y - prevY);
      v.x = chosen.x;
      v.y = chosen.y;
      v.heading = chosen.h;
      v.groundSpeedMs = moved / Math.max(0.01, dt);
      v.waterSpeedMs = Math.min(spec.maxSpeedMs, v.groundSpeedMs);
      v.wakeIntensity = wakeIntensityFor(v.kind, v.waterSpeedMs);
      v.yieldingTo = -1;
      v.yieldSeconds = 0;
      v.stallSeconds = 0;
      if (moved >= 1.5 || chosen.reached) v.mergeBlockedTicks = 0;
      if (!v.mergeCommitted && this.hullOverlapsNearbyLanes(v, v.x, v.y, v.heading, 0.15)) {
        v.mergeCommitted = true;
      }
      if (chosen.reached) {
        v.mergeWaypoints.shift();
        if (v.mergeWaypoints.length === 0) {
          v.mergingOntoLane = false;
          v.mergeCommitted = false;
          v.edgeProgressM = v.mergeTargetS;
          v.waitSeconds = 0;
        }
      }
      return;
    }

    // Blocked in place during merge: report honest speed=0 and track yield/stall timers
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    const probeDist = Math.min(distM, maxStep);
    const pAng = distM > 1e-4 ? Math.atan2(dy, dx) : v.heading;
    const blkId = this.findYieldBlocker(v, v.x + Math.cos(pAng) * probeDist, v.y + Math.sin(pAng) * probeDist, headings[0]);
    v.yieldingTo = blkId;
    v.yieldSeconds += dt;
    v.stallSeconds += dt;
    v.mergeBlockedTicks += 1;
    if (v.yieldSeconds > this.maxYieldSeconds) this.maxYieldSeconds = v.yieldSeconds;
    if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
    if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;

    // Deferred nudge if blocked by a stationary/idle non-vaporetto craft (never mutates blocker.x/y synchronously!)
    const blk = blkId !== -1 ? this.vesselById.get(blkId) : undefined;
    if (blk && v.mergeBlockedTicks >= 2 && blk.idleGlideTarget === null) {
      if (blk.state === 'idle' && blk.kind === 'waterTaxi' && blk.bookedPersonId === null) {
        this.evictIdleTaxiFromLane(blk, tide.lagoonLevelM);
      } else if ((blk.state === 'docked' || blk.state === 'waiting-rio' || blk.state === 'waiting-berth') && blk.kind !== 'vaporetto') {
        this.startBerthGlide(blk, tide.lagoonLevelM);
      }
    }

    // Committed-merge obstacle bypass: if blocked >= 4 ticks by ANY vessel (underway, docking/gliding vaporetto,
    // or parked craft) sitting on or between `v` and `tgt`, first try sliding `mergeTargetS` downstream past `blk`
    // along `curDe`, or else insert a clean open-water detour waypoint around `blk`!
    if (blk && v.mergeBlockedTicks >= 4) {
      const toZ = this.nodeZone[curDe.to];
      const stopCap =
        toZ !== -1
          ? Math.max(0, Math.min(curDe.edge.length - 4, (this.edgeSafeStopS.get(this.deKey(curDe)) ?? 0) - 2))
          : Math.max(0, curDe.edge.length - 4);
      const lat = this.starboardOf(curDe);
      if (stopCap > v.mergeTargetS + 4) {
        for (const ds of [8, 16, 28, 42]) {
          const altS = Math.min(stopCap, v.mergeTargetS + ds);
          if (altS <= v.mergeTargetS + 3) continue;
          const altPose = this.net.sampleDirected(curDe, altS, lat);
          if (
            this.findYieldBlocker(v, altPose.x, altPose.y, altPose.heading) === -1 &&
            this.isHullInOpenWater(altPose.x, altPose.y, altPose.heading, spec.lengthM, spec.beamM, 0.15) &&
            this.isHullClearOfBridges(altPose.x, altPose.y, altPose.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM) &&
            this.canStartMerge(v, altPose, dt, tide.lagoonLevelM)
          ) {
            v.mergeTargetS = altS;
            v.mergeWaypoints = [altPose];
            v.mergeBlockedTicks = 0;
            return;
          }
        }
      }
      if (v.mergeWaypoints.length > 1) {
        const nextWp = v.mergeWaypoints[1];
        if (
          this.findYieldBlocker(v, nextWp.x, nextWp.y, nextWp.heading) === -1 &&
          this.isHullInOpenWater(nextWp.x, nextWp.y, nextWp.heading, spec.lengthM, spec.beamM, 0.15) &&
          this.isHullClearOfBridges(nextWp.x, nextWp.y, nextWp.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM) &&
          this.canStartMerge(v, nextWp, dt, tide.lagoonLevelM)
        ) {
          v.mergeWaypoints.shift();
          v.mergeBlockedTicks = 0;
          return;
        }
      }
      if (v.mergeWaypoints.length < 3) {
        const cnFrom = this.net.nodes[curDe.from];
        const perpX = distM > 1e-3 ? -dy / distM : -Math.sin(v.heading);
        const perpY = distM > 1e-3 ? dx / distM : Math.cos(v.heading);
        const detourCands: { x: number; y: number; heading: number }[] = [];
        if (cnFrom && v.mergeWaypoints.length === 1) {
          const dFrom = Math.hypot(cnFrom.x - v.x, cnFrom.y - v.y);
          if (dFrom > 4 && dFrom <= 45) {
            detourCands.push({ x: cnFrom.x, y: cnFrom.y, heading: tgt.heading });
          }
        }
        for (const offset of [16, -16, 24, -24, 34, -34]) {
          detourCands.push({ x: blk.x + perpX * offset, y: blk.y + perpY * offset, heading: tgt.heading });
        }
        for (const dc of detourCands) {
          if (Math.hypot(dc.x - v.x, dc.y - v.y) < 4) continue;
          if (this.findYieldBlocker(v, dc.x, dc.y, dc.heading) !== -1) continue;
          if (!this.isHullInOpenWater(dc.x, dc.y, dc.heading, spec.lengthM, spec.beamM, 0.15)) continue;
          if (!this.isHullClearOfBridges(dc.x, dc.y, dc.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)) continue;
          if (this.canStartMerge(v, dc, dt, tide.lagoonLevelM)) {
            v.mergeWaypoints.unshift(dc);
            v.mergeBlockedTicks = 0;
            return;
          }
        }
      }
    }

    // Mutual-merging open-water yield: ONLY when TWO merging craft meet nose-to-nose, let the give-way craft
    // step away without falsely resetting `stallSeconds`!
    if (blk && blk.state === 'underway' && blk.mergingOntoLane && v.mergeBlockedTicks >= 3) {
      const iYield = !hasRightOfWay(v, blk) || (!hasRightOfWay(blk, v) && v.id > blk.id) || v.mergeBlockedTicks >= 6;
      if (iYield) {
        const awayAng = Math.atan2(v.y - blk.y, v.x - blk.x);
        const escapeAngs = [awayAng, awayAng + 0.5, awayAng - 0.5, awayAng + 1.0, awayAng - 1.0];
        for (const frac of [0.85, 0.5]) {
          const stepLen = maxStep * frac;
          for (const ea of escapeAngs) {
            const sx = v.x + Math.cos(ea) * stepLen;
            const sy = v.y + Math.sin(ea) * stepLen;
            for (const sh of [v.heading, tgt.heading]) {
              if (this.findYieldBlocker(v, sx, sy, sh) !== -1) continue;
              if (!this.isHullInOpenWater(sx, sy, sh, spec.lengthM, spec.beamM, 0.12)) continue;
              if (!this.isHullClearOfBridges(sx, sy, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)) continue;
              const moved = Math.hypot(sx - prevX, sy - prevY);
              v.x = sx;
              v.y = sy;
              v.heading = sh;
              v.groundSpeedMs = moved / Math.max(0.01, dt);
              v.waterSpeedMs = Math.min(spec.maxSpeedMs, v.groundSpeedMs);
              v.yieldingTo = -1;
              v.yieldSeconds = 0;
              v.mergeBlockedTicks = 0;
              return;
            }
          }
        }
      }
    }

    // Safe abort: release locks cleanly when off-fairway (>= 8 s) OR when trapped in a committed crossing cycle
    // (>= 12 s blocked) and smoothly glide clear toward a berth/waiting pocket (never teleports, breaks rings, F31/F37)!
    const trappedCommitted = v.mergeCommitted && v.mergeBlockedTicks >= 12;
    if ((!v.mergeCommitted && v.yieldSeconds >= 8) || trappedCommitted) {
      this.releaseRioLock(v);
      this.releaseJunction(v);
      v.mergingOntoLane = false;
      v.mergeWaypoints = [];
      v.mergeCommitted = false;
      v.mergeBlockedTicks = 0;
      v.yieldingTo = -1;
      v.yieldSeconds = 0;
      v.stallSeconds = 0;
      if (v.routeIndex === 0 && (v.kind === 'vaporetto' || v.heldBerthKey !== null)) {
        v.state = 'docked';
        if (v.kind === 'vaporetto') v.scheduledLegPending = true;
        v.dwellRemainingS = trappedCommitted ? 4 : 0;
        v.edgeProgressM = 0;
        v.waitSeconds = 0;
        if (trappedCommitted) this.startBerthGlide(v, tide.lagoonLevelM);
      } else if (v.heldBerthKey !== null) {
        v.state = 'waiting-berth';
        if (trappedCommitted) this.placeAtWaitingPocket(v);
      } else {
        v.state = 'waiting-rio';
        if (trappedCommitted) this.placeAtWaitingPocket(v);
      }
    }
  }

  /** Initiate an underway final-docking approach into an exclusive single-row off-fairway berth slot so vessels
   *  NEVER jump on arrival AND NEVER release junction/rio locks while still sitting in a fairway lane (F31, F37). */
  private beginDockingApproach(v: Vessel, secondsOfDay: number, lagoonLevelM: number): void {
    // Water taxi arriving at passenger pickup immediately boards & launches leg 2 from the fairway without mooring
    if (v.kind === 'waterTaxi' && v.taxiPhase === 'to-pickup' && v.bookedPersonId !== null) {
      this.completeArrival(v, secondsOfDay, lagoonLevelM, false);
      return;
    }
    const oldX = v.x;
    const oldY = v.y;
    const oldH = v.heading;
    this.placeAtBerth(v, { x: oldX, y: oldY }, lagoonLevelM);
    const tx = v.x;
    const ty = v.y;
    const th = v.heading;
    const d = Math.hypot(tx - oldX, ty - oldY);
    if (d <= 0.05) {
      this.completeArrival(v, secondsOfDay, lagoonLevelM, true);
      return;
    }
    v.x = oldX;
    v.y = oldY;
    v.heading = oldH;
    v.dockingTarget = { x: tx, y: ty, heading: th };
    v.dockingDetour = null;
    v.dockingBlockedTicks = 0;
    v.dockingElapsedS = 0;
    v.state = 'underway';
  }

  /** Advance an active underway final-docking approach at <= spec.maxSpeedMs * dt until safely inside berth slot (F37). */
  private stepDockingApproach(v: Vessel, dt: number, secondsOfDay: number, tide: TideSim): void {
    const finalTgt = v.dockingTarget;
    if (!finalTgt) return;
    const spec = specFor(v.kind);
    v.dockingElapsedS += dt;
    const usingDetour = v.dockingDetour !== null;
    const tgt = v.dockingDetour ?? finalTgt;
    const dx = tgt.x - v.x;
    const dy = tgt.y - v.y;
    const distM = Math.hypot(dx, dy);
    const maxStep = Math.max(0, spec.maxSpeedMs * dt - 1e-5);
    const prevX = v.x;
    const prevY = v.y;
    const headings = this.safeTurnHeadings(v.heading, tgt.heading, dt);
    let chosen: { x: number; y: number; h: number; reached: boolean } | null = null;
    if (distM <= maxStep) {
      for (const sh of [tgt.heading, ...headings]) {
        if (
          this.findYieldBlocker(v, tgt.x, tgt.y, sh) === -1 &&
          this.isHullInOpenWater(tgt.x, tgt.y, sh, spec.lengthM, spec.beamM, 0.12) &&
          this.isHullClearOfBridges(tgt.x, tgt.y, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
        ) {
          chosen = { x: tgt.x, y: tgt.y, h: sh, reached: true };
          break;
        }
      }
    }
    if (!chosen && distM > 1e-4) {
      const baseAng = Math.atan2(dy, dx);
      const fracs = [1.0, 0.65, 0.35];
      const angs = [0, 0.45, -0.45, 0.9, -0.9, 1.35, -1.35];
      for (const frac of fracs) {
        const stepLen = Math.min(distM, maxStep * frac);
        let bestSteer: { x: number; y: number; h: number; d: number } | null = null;
        for (const da of angs) {
          const ang = baseAng + da;
          const sx = v.x + Math.cos(ang) * stepLen;
          const sy = v.y + Math.sin(ang) * stepLen;
          const dRem = Math.hypot(tgt.x - sx, tgt.y - sy);
          if (dRem >= distM - 0.05) continue;
          for (const sh of headings) {
            if (this.findYieldBlocker(v, sx, sy, sh) !== -1) continue;
            if (!this.isHullInOpenWater(sx, sy, sh, spec.lengthM, spec.beamM, 0.12)) continue;
            if (!this.isHullClearOfBridges(sx, sy, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)) continue;
            if (!bestSteer || dRem < bestSteer.d) {
              bestSteer = { x: sx, y: sy, h: sh, d: dRem };
            }
            break;
          }
        }
        if (bestSteer) {
          chosen = { x: bestSteer.x, y: bestSteer.y, h: bestSteer.h, reached: bestSteer.d <= 0.05 };
          break;
        }
      }
    }
    if (chosen) {
      const moved = Math.hypot(chosen.x - prevX, chosen.y - prevY);
      v.x = chosen.x;
      v.y = chosen.y;
      v.heading = chosen.h;
      v.groundSpeedMs = moved / Math.max(0.01, dt);
      v.waterSpeedMs = Math.min(spec.maxSpeedMs, v.groundSpeedMs);
      v.wakeIntensity = wakeIntensityFor(v.kind, v.waterSpeedMs);
      v.yieldingTo = -1;
      v.yieldSeconds = 0;
      v.stallSeconds = 0;
      if (moved >= 1.2 || chosen.reached) v.dockingBlockedTicks = 0;
      if (chosen.reached) {
        if (usingDetour) {
          v.dockingDetour = null;
        } else {
          v.dockingTarget = null;
          v.dockingDetour = null;
          v.dockingBlockedTicks = 0;
          v.dockingElapsedS = 0;
          this.completeArrival(v, secondsOfDay, tide.lagoonLevelM, true);
        }
        return;
      }
      const maxDockEl = Math.max(32, Math.ceil(45 / Math.max(0.8, spec.maxSpeedMs)) + 16);
      if (v.dockingElapsedS >= maxDockEl) {
        v.dockingTarget = null;
        v.dockingDetour = null;
        v.dockingBlockedTicks = 0;
        v.dockingElapsedS = 0;
        let atPontoon = false;
        if (v.kind === 'vaporetto') {
          const pt = this.pontoonByPierId.get(v.stopIds[v.stopCursor]);
          if (pt && vaporettoHullPontoonDistance(v.x, v.y, v.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM) <= 8.4) {
            atPontoon = true;
          }
        }
        this.completeArrival(v, secondsOfDay, tide.lagoonLevelM, atPontoon);
      }
      return;
    }

    // Blocked during final docking pull-in: report honest speed=0 and detour / retarget cleanly without ping-ponging!
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    const probeDist = Math.min(distM, maxStep);
    const pAng = distM > 1e-4 ? Math.atan2(dy, dx) : v.heading;
    const blkId = this.findYieldBlocker(v, v.x + Math.cos(pAng) * probeDist, v.y + Math.sin(pAng) * probeDist, headings[0]);
    v.yieldingTo = blkId;
    v.yieldSeconds += dt;
    v.stallSeconds += dt;
    v.dockingBlockedTicks += 1;
    if (v.yieldSeconds > this.maxYieldSeconds) this.maxYieldSeconds = v.yieldSeconds;
    if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
    if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;

    const blk = blkId !== -1 ? this.vesselById.get(blkId) : undefined;
    if (blk && v.dockingBlockedTicks >= 2) {
      if (blk.state === 'idle' && blk.kind === 'waterTaxi' && blk.bookedPersonId === null) {
        this.evictIdleTaxiFromLane(blk, tide.lagoonLevelM);
      } else if ((blk.state === 'docked' || blk.state === 'waiting-rio' || blk.state === 'waiting-berth') && blk.kind !== 'vaporetto' && blk.idleGlideTarget === null) {
        this.startBerthGlide(blk, tide.lagoonLevelM);
      }
    }
    const maxDockElapsedS = Math.max(32, Math.ceil(45 / Math.max(0.8, spec.maxSpeedMs)) + 16);
    // Insert a single open-water detour waypoint around `blk` (let brisk passing craft clear in ~5 s before detouring!)
    const minDetourTicks = blk && blk.state === 'underway' && blk.groundSpeedMs >= 1.5 ? 6 : 3;
    if (
      blk &&
      !usingDetour &&
      v.dockingElapsedS < maxDockElapsedS * 0.75 &&
      v.dockingBlockedTicks >= minDetourTicks &&
      v.dockingBlockedTicks <= minDetourTicks + 5
    ) {
      const perpX = distM > 1e-3 ? -dy / distM : -Math.sin(v.heading);
      const perpY = distM > 1e-3 ? dx / distM : Math.cos(v.heading);
      const midX = (v.x + finalTgt.x) * 0.5;
      const midY = (v.y + finalTgt.y) * 0.5;
      const detourCands: { x: number; y: number; heading: number }[] = [];
      for (const off of [8, -8, 12, -12, 18, -18, 24, -24]) {
        detourCands.push({ x: midX + perpX * off, y: midY + perpY * off, heading: finalTgt.heading });
        detourCands.push({ x: blk.x + perpX * off, y: blk.y + perpY * off, heading: finalTgt.heading });
      }
      for (const dc of detourCands) {
        if (Math.hypot(dc.x - v.x, dc.y - v.y) < 3) continue;
        if (this.findYieldBlocker(v, dc.x, dc.y, dc.heading) !== -1) continue;
        if (!this.isHullInOpenWater(dc.x, dc.y, dc.heading, spec.lengthM, spec.beamM, 0.15)) continue;
        if (!this.isHullClearOfBridges(dc.x, dc.y, dc.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)) continue;
        if (this.canStartMerge(v, dc, dt, tide.lagoonLevelM)) {
          v.dockingDetour = dc;
          v.dockingBlockedTicks = 0;
          return;
        }
      }
    } else if (usingDetour && v.dockingBlockedTicks >= 4) {
      v.dockingDetour = null;
    }

    if (v.dockingBlockedTicks === 6 || v.dockingElapsedS === 16) {
      // Try an alternate unobstructed single-row slot at the same node
      const oldX = v.x;
      const oldY = v.y;
      const oldH = v.heading;
      this.placeAtBerth(v, { x: oldX, y: oldY }, tide.lagoonLevelM);
      const ntx = v.x;
      const nty = v.y;
      const nth = v.heading;
      v.x = oldX;
      v.y = oldY;
      v.heading = oldH;
      if (Math.hypot(ntx - oldX, nty - oldY) <= 0.05) {
        v.dockingTarget = null;
        v.dockingDetour = null;
        v.dockingBlockedTicks = 0;
        v.dockingElapsedS = 0;
        this.completeArrival(v, secondsOfDay, tide.lagoonLevelM, true);
        return;
      }
      v.dockingTarget = { x: ntx, y: nty, heading: nth };
      v.dockingDetour = null;
    }

    // Hard liveness guarantee: after sustained blocked docking approach, NEVER hold a junction lock indefinitely!
    // Never abort a slow-class craft (e.g. 1.45 m/s traghetto) on its first 1 s pause during a normal full-speed approach.
    const wellClearOffLane =
      !this.hullOverlapsNearbyLanes(v, v.x, v.y, v.heading, 0.35) &&
      this.isHullInOpenWater(v.x, v.y, v.heading, spec.lengthM, spec.beamM, 0.15) &&
      this.isHullClearOfBridges(v.x, v.y, v.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM);
    if ((v.dockingBlockedTicks >= 10 && wellClearOffLane) || v.dockingElapsedS >= maxDockElapsedS) {
      v.dockingTarget = null;
      v.dockingDetour = null;
      v.dockingBlockedTicks = 0;
      v.dockingElapsedS = 0;
      // For vaporetti, NEVER treat an early off-lane stop far from the pontoon as already moored;
      // finish gliding alongside the pontoon before boarding passengers (F0)!
      let atPontoon = wellClearOffLane;
      if (v.kind === 'vaporetto') {
        const pt = this.pontoonByPierId.get(v.stopIds[v.stopCursor]);
        if (pt && Math.hypot(v.x - pt.x, v.y - pt.y) > 16) atPontoon = false;
      } else if (v.kind === 'cargoBarge') {
        const curSlot = v.berthSlotId !== -1 ? this.berthSlotById.get(v.berthSlotId) : undefined;
        if (!curSlot || curSlot.role !== 'wharf' || Math.hypot(v.x - curSlot.x, v.y - curSlot.y) > 6.0) atPontoon = false;
      }
      this.completeArrival(v, secondsOfDay, tide.lagoonLevelM, atPontoon);
    }
  }

  /** Unified rising-tide headroom forecast (<= 35 mm) shared identically by route planning AND edge-entry `canPass` so routes never ping-pong into mid-rio blocks (R20). */
  private clearanceLevelFor(tide: TideSim): number {
    return tide.riseRateMPerS > 0 ? tide.lagoonLevelM + Math.min(0.035, tide.riseRateMPerS * 180 + 0.012) : tide.lagoonLevelM;
  }

  /** Test exact endpoint AND sub-tick 60 Hz renderer-interpolated OBB overlap between `v` moving `(tickStart -> n)` and `u` (`tickStart -> cur`) (R20). */
  private sweptHullsOverlap(v: Vessel, nx: number, ny: number, nHeading: number, u: Vessel, margin: number): boolean {
    const sv = specFor(v.kind);
    const su = specFor(u.kind);
    const baseR = (sv.lengthM + su.lengthM) * 0.5 + margin;
    const vIdx = this.vesselIndexById.get(v.id);
    const hasVStart = vIdx !== undefined && vIdx < this.tickStartX.length;
    const vx0 = hasVStart ? this.tickStartX[vIdx] : v.x;
    const vy0 = hasVStart ? this.tickStartY[vIdx] : v.y;
    const vh0 = hasVStart ? this.tickStartH[vIdx] : v.heading;
    const dxV = nx - vx0;
    const dyV = ny - vy0;
    // Fast O(1) squared-distance reject before OBB SAT or sub-tick interpolation (R22)
    const mxV = vx0 + dxV * 0.5;
    const myV = vy0 + dyV * 0.5;
    const uIdx = this.vesselIndexById.get(u.id);
    const hasUStart = uIdx !== undefined && uIdx < this.tickStartX.length;
    const ux0 = hasUStart ? this.tickStartX[uIdx] : u.x;
    const uy0 = hasUStart ? this.tickStartY[uIdx] : u.y;
    const dxU = u.x - ux0;
    const dyU = u.y - uy0;
    const mxU = ux0 + dxU * 0.5;
    const myU = uy0 + dyU * 0.5;
    const maxReach = baseR + 0.5 * (Math.abs(dxV) + Math.abs(dyV) + Math.abs(dxU) + Math.abs(dyU)) + 0.5;
    const dmx = mxV - mxU;
    const dmy = myV - myU;
    if (dmx * dmx + dmy * dmy > maxReach * maxReach) return false;
    if (hullsOverlap(nx, ny, nHeading, sv.lengthM, sv.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, margin)) {
      return true;
    }
    const dhV = angleDiff(nHeading, vh0);
    const uh0 = hasUStart ? this.tickStartH[uIdx] : u.heading;
    const dhU = angleDiff(u.heading, uh0);
    const vMoved = Math.abs(dxV) > 0.15 || Math.abs(dyV) > 0.15 || Math.abs(dhV) > 0.04;
    const uMoved = Math.abs(dxU) > 0.15 || Math.abs(dyU) > 0.15 || Math.abs(dhU) > 0.04;
    if (!vMoved && !uMoved) return false;
    // Match VesselLayer.update (18 m interpolation cap + exact shortest-arc lerpAngle) with dense sub-steps so narrow 1.4 m gondolas can never slip between samples
    const vDist2 = dxV * dxV + dyV * dyV;
    const uDist2 = dxU * dxU + dyU * dyU;
    const vInterp = vDist2 <= 324;
    const uInterp = uDist2 <= 324;
    const maxStepDist = Math.max(vInterp ? Math.sqrt(vDist2) : 0, uInterp ? Math.sqrt(uDist2) : 0);
    const maxStepAng = Math.max(vInterp ? Math.abs(dhV) : 0, uInterp ? Math.abs(dhU) : 0);
    // Match 60 Hz sub-frame sampling whenever either hull executes a sharp (> 0.35 rad) docking/turning swing
    // so a 24 m vaporetto's stern swing at f = 1/60 can never slip past k = 1/18.
    const steps =
      maxStepAng > 0.35
        ? 60
        : Math.min(24, Math.max(10, Math.ceil(Math.max(maxStepDist / 0.3, maxStepAng / 0.06))));
    const subMargin = Math.max(margin, 0.08);
    for (let k = 1; k < steps; k += 1) {
      const t = k / steps;
      const vx = vInterp ? vx0 + dxV * t : nx;
      const vy = vInterp ? vy0 + dyV * t : ny;
      const vh = vInterp ? vh0 + dhV * t : nHeading;
      const ux = uInterp ? ux0 + dxU * t : u.x;
      const uy = uInterp ? uy0 + dyU * t : u.y;
      const uh = uInterp ? uh0 + dhU * t : u.heading;
      if (hullsOverlap(vx, vy, vh, sv.lengthM, sv.beamM, ux, uy, uh, su.lengthM, su.beamM, subMargin)) {
        return true;
      }
    }
    return false;
  }

  /** Check whether placing `v` at `(nx, ny, nHeading)` requires yielding to another underway craft.
   *  Never freezes a vessel whose motion increases separation (clearing a crossing) or vessels
   *  passing port-to-port in opposite starboard lanes of the same wide two-way canal. */
  private findYieldBlocker(v: Vessel, nx: number, ny: number, nHeading: number): number {
    const specV = specFor(v.kind);
    const fx = Math.cos(nHeading);
    const fy = Math.sin(nHeading);
    const vDe = v.routeIndex < v.route.length ? v.route[v.routeIndex] : null;
    const vessels = this.vessels;
    for (let ui = 0; ui < vessels.length; ui += 1) {
      const u = vessels[ui];
      if (u.id === v.id) continue;
      if (Math.abs(nx - u.x) > 34 || Math.abs(ny - u.y) > 34) continue;
      const specU = specFor(u.kind);
      // Always prevent literal physical hull overlap (both whole-second AND 60 Hz sub-tick swept poses!) against EVERY vessel in ANY state (F1, R20)!
      if (this.sweptHullsOverlap(v, nx, ny, nHeading, u, 0.06)) {
        return u.id;
      }
      if (u.state !== 'underway') continue;
      // Two vessels on the same directed lane are controlled by longitudinal headway spacing (never lookout-yield to a boat behind us!)
      const uDe = u.routeIndex < u.route.length ? u.route[u.routeIndex] : null;
      if (vDe && uDe && vDe.edgeId === uDe.edgeId && vDe.reversed === uDe.reversed && u.edgeProgressM <= v.edgeProgressM) {
        continue;
      }
      // Two vessels passing port-to-port on opposite lanes of the same wide canal do NOT yield to each other
      // (ONLY when BOTH are cruising in-lane — never exempt a crossing/docking vessel, F31/F37!)
      if (
        !v.mergingOntoLane &&
        !u.mergingOntoLane &&
        v.dockingTarget === null &&
        u.dockingTarget === null &&
        vDe &&
        uDe &&
        vDe.edgeId === uDe.edgeId &&
        vDe.reversed !== uDe.reversed &&
        !needsSingleDirLock(vDe.edge)
      ) {
        continue;
      }
      // For wider lookout margin (0.8 m per side = 1.6 m gap), ONLY yield if converging AND u lies ahead of v's bow!
      const curD2 = (u.x - v.x) * (u.x - v.x) + (u.y - v.y) * (u.y - v.y);
      const nextD2 = (u.x - nx) * (u.x - nx) + (u.y - ny) * (u.y - ny);
      if (nextD2 >= curD2) continue;
      const ahead = (u.x - v.x) * fx + (u.y - v.y) * fy;
      if (ahead <= 0) continue;
      // A vessel committed inside the fairway completing a lateral crossing or final docking pull-in has stand-on
      // over approaching lane cruisers at 0.8 m lookout so crossings/dockings finish cleanly in 2–4 s!
      const vManeuvering = (v.mergingOntoLane && v.mergeCommitted) || v.dockingTarget !== null;
      const uManeuvering = (u.mergingOntoLane && u.mergeCommitted) || u.dockingTarget !== null;
      const crossingStandOn = vManeuvering && !uManeuvering;
      const otherCrossingStandOn = uManeuvering && !vManeuvering;
      const standOn = (u.yieldingTo === v.id && u.yieldSeconds >= 2) || (!otherCrossingStandOn && (crossingStandOn || hasRightOfWay(v, u)));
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

  /** O(1) lookup of a vessel by id (zero-allocation access for 10 Hz passenger syncing). */
  vessel(id: number): Vessel | undefined {
    return this.vesselById.get(id);
  }

  /** Execute one full 1 Hz strategic & physical second (backward-compatible direct caller helper). */
  step(timeS: number, secondsOfDay: number, dt: number, tide: TideSim): void {
    this.beginSecond(timeS, secondsOfDay, dt, tide);
  }

  /** Same-lane bow-to-stern spacing for an underway craft: the nearest craft ahead of `v` on `de`, in vessel order.
   *  Writes the answers to LANE_AHEAD. It is its own small method because the engine optimises a small hot loop
   *  at once, while the long per-second planner below spends a start-up mostly in unoptimised code. */
  private scanLaneAhead(v: Vessel, de: DirectedEdge, vLengthM: number, targetSpeed: number): void {
    let maxAllowedProgress = Infinity;
    let minGap = Infinity;
    let leaderSpeed = targetSpeed;
    const vessels = this.vessels;
    for (let oi = 0; oi < vessels.length; oi += 1) {
      const other = vessels[oi];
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
      const minHullCenterDist = (specFor(other.kind).lengthM + vLengthM) * 0.5;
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
    LANE_AHEAD.maxAllowedProgress = maxAllowedProgress;
    LANE_AHEAD.minGap = minGap;
    LANE_AHEAD.leaderSpeed = leaderSpeed;
  }

  /** 1 Hz strategic/traffic/schedule/lock/hydrodynamics planner that builds verified 10 Hz kinematic trajectories. */
  beginSecond(timeS: number, secondsOfDay: number, dt: number, tide: TideSim): void {
    this.lastLagoonLevelM = tide.lagoonLevelM;
    this.lastSecondsOfDay = secondsOfDay;
    const clearLvl = this.clearanceLevelFor(tide);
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

    if (this.tickStartX.length !== this.vessels.length) {
      this.tickStartX = new Float64Array(this.vessels.length);
      this.tickStartY = new Float64Array(this.vessels.length);
      this.tickStartH = new Float64Array(this.vessels.length);
      this.tickEdgeWidth = new Float64Array(this.vessels.length);
      this.tickShelter = new Float64Array(this.vessels.length);
      this.tickEdgeSpeedLimit = new Float64Array(this.vessels.length);
      this.tickPlannedGroundSpd = new Float64Array(this.vessels.length);
      this.internalWaterSpeed = new Float64Array(this.vessels.length);
      this.reportedWaterSpeed = new Float64Array(this.vessels.length);
      this.subPlans.length = 0;
      this.vesselIndexById.clear();
      for (let i = 0; i < this.vessels.length; i += 1) {
        const vi0 = this.vessels[i];
        this.vesselIndexById.set(vi0.id, i);
        this.internalWaterSpeed[i] = vi0.waterSpeedMs;
        this.reportedWaterSpeed[i] = vi0.waterSpeedMs;
        this.subPlans.push({
          mode: 0,
          startX: vi0.x,
          startY: vi0.y,
          startH: vi0.heading,
          endX: vi0.x,
          endY: vi0.y,
          endH: vi0.heading,
          endHeave: vi0.heaveM,
          endPitch: vi0.pitchRad,
          endRoll: vi0.rollRad,
          endGroundSpd: vi0.groundSpeedMs,
          endWaterSpd: vi0.waterSpeedMs,
          endWake: vi0.wakeIntensity,
          startDe: null,
          endDe: null,
          startLat: 0,
          endLat: 0,
          startRouteIdx: vi0.routeIndex,
          endRouteIdx: vi0.routeIndex,
          startProg: vi0.edgeProgressM,
          endProg: vi0.edgeProgressM,
          edgeKind: 'docked',
        });
      }
    }
    for (let i = 0; i < this.vessels.length; i += 1) {
      const vi0 = this.vessels[i];
      if (vi0.waterSpeedMs === this.reportedWaterSpeed[i]) {
        vi0.waterSpeedMs = this.internalWaterSpeed[i];
      }
      this.tickStartX[i] = vi0.x;
      this.tickStartY[i] = vi0.y;
      this.tickStartH[i] = vi0.heading;
      const sp = this.subPlans[i];
      sp.startX = vi0.x;
      sp.startY = vi0.y;
      sp.startH = vi0.heading;
      sp.startRouteIdx = vi0.routeIndex;
      sp.startProg = vi0.edgeProgressM;
      sp.startDe = vi0.routeIndex < vi0.route.length ? vi0.route[vi0.routeIndex] : null;
      const curEdge = vi0.route[vi0.routeIndex]?.edge ?? this.net.adj[vi0.nodeId]?.[0]?.edge;
      this.tickEdgeWidth[i] = curEdge ? curEdge.width : 24;
      this.tickShelter[i] = curEdge ? (curEdge.kind === 'rio' ? 0.25 : curEdge.kind === 'grand' ? 0.65 : 1.0) : 0.65;
      this.tickEdgeSpeedLimit[i] = curEdge ? curEdge.speedLimit : 0;
      this.tickPlannedGroundSpd[i] = -1;
    }

    const backedThisTick = new Set<number>();
    for (let vi = 0; vi < this.vessels.length; vi += 1) {
      const v = this.vessels[vi];
      const spec = specFor(v.kind);
      if (v.kind === 'vaporetto') this.tickVaporettoScheduleClock(v, dt);
      if (backedThisTick.has(v.id)) continue;

      // ---- Idle / Docked craft ------------------------------------------------------------
      if (v.state === 'idle' || v.state === 'docked') {
        this.stepIdleOrDockedSecond(v, spec, timeS, secondsOfDay, dt, tide, clearLvl, hour);
        continue;
      }

      // ---- Waiting for a narrow rio token -------------------------------------------------
      if (v.state === 'waiting-rio') {
        this.stepWaitingRioSecond(v, spec, dt, tide, clearLvl);
        continue;
      }

      // ---- Waiting for a pier/wharf berth slot (strictly FIFO + off-fairway pocket!) ------
      if (v.state === 'waiting-berth') {
        this.stepWaitingBerthSecond(v, spec, secondsOfDay, dt, tide);
        continue;
      }

      this.stepUnderwaySecond(v, vi, spec, timeS, secondsOfDay, dt, tide, clearLvl, currentVec, backedThisTick);
    }

    // Reconcile reported groundSpeedMs, waterSpeedMs, wakeIntensity, totalWakeEnergy, wake erosion, and
    // speeding fines strictly from ACTUAL 1-tick world displacement across ALL movement modes (cruising, docking, merging, F45)!
    const curMag = Math.hypot(currentVec[0], currentVec[1]);
    for (let i = 0; i < this.vessels.length; i += 1) {
      const v = this.vessels[i];
      const spec = specFor(v.kind);
      const dx = v.x - this.tickStartX[i];
      const dy = v.y - this.tickStartY[i];
      const moved = Math.hypot(dx, dy);
      v.groundSpeedMs = dt > 0 ? moved / dt : 0;
      const shelter = this.tickShelter[i];
      const curHead = curMag > 0.01 ? (currentVec[0] * Math.cos(v.heading) + currentVec[1] * Math.sin(v.heading)) * shelter : 0;
      const curTrack = moved > 1e-6 ? ((currentVec[0] * dx + currentVec[1] * dy) / moved) * shelter : 0;
      if (v.groundSpeedMs < 0.05) {
        const clampedStill = Math.min(v.waterSpeedMs, Math.abs(curHead));
        this.internalWaterSpeed[i] = clampedStill;
        v.waterSpeedMs = 0;
        this.reportedWaterSpeed[i] = 0;
        v.wakeIntensity = 0;
      } else {
        const planned = this.tickPlannedGroundSpd[i];
        const dispWaterSpd = clamp(Math.max(0, v.groundSpeedMs - curTrack), 0, spec.maxSpeedMs);
        const internalDisp = clamp(Math.max(0, v.groundSpeedMs - curHead), 0, spec.maxSpeedMs);
        // Preserve internal hydrodynamic momentum across unconstrained cruises while unconditionally
        // reporting observable waterSpeedMs, wakeIntensity, totalWakeEnergy, erosion, and fines from actual displacement!
        let nextInternal = v.waterSpeedMs;
        if (planned >= 0 && Math.abs(v.groundSpeedMs - planned) > Math.max(0.25, planned * 0.15)) {
          nextInternal = v.groundSpeedMs < planned ? Math.min(v.waterSpeedMs, internalDisp) : internalDisp;
        }
        this.internalWaterSpeed[i] = nextInternal;
        v.waterSpeedMs = dispWaterSpd;
        this.reportedWaterSpeed[i] = dispWaterSpd;
        const wakeEnergy = wakeEnergyFor(v.kind, dispWaterSpd, this.tickEdgeWidth[i], dt);
        v.wakeIntensity = wakeIntensityFor(v.kind, dispWaterSpd);
        if (wakeEnergy > 0) {
          this.totalWakeEnergy += wakeEnergy;
          if (wakeEnergy > 0.25) {
            this.cb.onWakeErosion?.(wakeEnergy * CONFIG.marine.wakeErosionCostEur * 0.01);
          }
        }
        const lim = this.tickEdgeSpeedLimit[i];
        if (lim > 0 && v.kind !== 'emergency' && v.groundSpeedMs > lim + 0.35) {
          this.totalSpeedViolations += 1;
          const lastFined = this.fineCooldown.get(v.id) ?? -9999;
          const catchProb = this.speedEnforcement === 'strict' ? 0.14 : 0.03;
          if (timeS - lastFined > 900 && this.fineRng.chance(catchProb * dt)) {
            this.fineCooldown.set(v.id, timeS);
            this.cb.onSpeedFine?.(v, CONFIG.marine.speedFineEur);
            this.cb.onLog?.(`${v.callsign} fined €${CONFIG.marine.speedFineEur} for canal wake speeding`);
          }
        }
      }
    }

    // Independent per-tick physical hull collision, berth capacity & edge legality audit
    this.auditInvariants(tide);
  }

  /** An idle or docked craft: its second of `beginSecond`. A method of its own, statements unchanged, so that the engine optimises it apart
   *  from the other vessel states; `return` here is the vessel loop's `continue`. */
  private stepIdleOrDockedSecond(v: Vessel, spec: ReturnType<typeof specFor>, timeS: number, secondsOfDay: number, dt: number, tide: TideSim, clearLvl: number, hour: number): void {
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = Math.max(0, v.wakeIntensity - dt * 0.4);
    const phase = timeS * 1.6 + v.id * 1.9;
    v.heaveM = Math.sin(phase) * tide.waveHeightM * 0.25;
    v.rollRad = Math.cos(phase * 0.9) * tide.waveHeightM * 0.08;
    v.pitchRad = 0;

    if (v.state === 'idle') {
      this.stepIdleGlide(v, dt, tide.lagoonLevelM);
      return;
    }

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
    // Idle empty freight/waste barges yield their active loading-quay berth reservation immediately when
    // another barge is waiting in `berthWaiters` (prevents parked empty craft from starving freight for hours!).
    if (
      v.heldBerthKey &&
      ((v.kind === 'cargoBarge' && v.cargoCrates === 0 && v.stagedOrders.length === 0) ||
        (v.kind === 'wasteBarge' && v.wasteBins === 0)) &&
      (this.berthWaiters.get(v.heldBerthKey)?.length ?? 0) > 0
    ) {
      this.releaseBerth(v);
      // Physically glide off the active loading quay slot into an overflow slip so incoming loaded freight
      // gets a real physical `wharf` berth slot (never forcing `berthSlotId = -1`!).
      this.startBerthGlide(v, tide.lagoonLevelM);
    }
    // Wait for a vaporetto's berth glide to finish alongside its pontoon before boarding (F0).
    // If an external obstruction blocks the glide past 35 s, cancel boarding rather than boarding mid-water!
    if (v.kind === 'vaporetto' && v.pendingDockPierId !== null) {
      if (v.idleGlideTarget !== null) {
        if (v.waitSeconds < 35) {
          v.waitSeconds += dt;
          if (v.dwellRemainingS < 4) v.dwellRemainingS = 4;
        } else {
          v.pendingDockPierId = null;
        }
      } else {
        const pid = v.pendingDockPierId;
        v.pendingDockPierId = null;
        this.finishVaporettoBoarding(v, pid);
        if (v.dwellRemainingS < 4) v.dwellRemainingS = 4;
      }
    }
    // Deferred physical wharf cargo loading: wait until berth glide reaches an actual `wharf` loading slot within 6.0 m!
    if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.originWharfId && v.stagedOrders.length > 0) {
      const origin = this.net.wharfById.get(v.originWharfId);
      if (origin && v.nodeId === origin.canalNode) {
        if (this.isPhysicallyAtWharfSlot(v, origin) && v.heldBerthKey === `wharf:${origin.id}`) {
          this.loadStagedOrdersAtOrigin(v, origin.id, v.stagedOrders);
          v.cargoPhase = 'to-dest';
          v.dwellRemainingS = Math.min(60, v.cargoCrates * 4);
          v.waitSeconds = 0;
        } else if (v.waitSeconds < 35) {
          if (v.idleGlideTarget === null) this.startBerthGlide(v, tide.lagoonLevelM);
          v.waitSeconds += dt;
          if (v.dwellRemainingS < 4) v.dwellRemainingS = 4;
        } else {
          // Return staged orders cleanly to pendingCargo rather than loading off-wharf!
          this.pendingCargo.unshift(...v.stagedOrders);
          v.stagedOrders = [];
          v.cargoPhase = 'idle';
          v.waitSeconds = 0;
        }
      }
    }
    // Deferred physical wharf cargo unloading: wait until berth glide reaches an actual `wharf` slot within 6.0 m!
    if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-dest' && v.destWharfId && v.cargoCrates > 0) {
      const dest = this.net.wharfById.get(v.destWharfId);
      if (dest && v.nodeId === dest.canalNode) {
        const destKey = `wharf:${dest.id}`;
        if (v.heldBerthKey !== destKey) this.tryAcquireBerth(v, destKey, dest.berths);
        if (this.isPhysicallyAtWharfSlot(v, dest) && v.heldBerthKey === destKey) {
          this.deliverCargoAtDest(v, dest.id);
          v.waitSeconds = 0;
        } else {
          if (v.idleGlideTarget === null) this.startBerthGlide(v, tide.lagoonLevelM);
          v.waitSeconds += dt;
          if (v.dwellRemainingS < 4) v.dwellRemainingS = 4;
        }
      }
    }
    // Veritas waste barges rest overnight (21:00–05:30) ONLY once back at their Tronchetto home hub,
    // releasing BOTH their loading-quay berth reservation AND physical `wharf` slot onto a `wharfOvf` slip
    // immediately after unloading (even during post-unload dwell) so active overnight cargo barges always dock
    // at a real physical Tronchetto loading slot!
    if (v.kind === 'wasteBarge' && (hour < 5.5 || hour > 21.0) && v.wasteBins === 0) {
      const home = this.net.wharfById.get(v.homeId);
      if (!home || v.nodeId === home.canalNode) {
        const curSlot = v.berthSlotId !== -1 ? this.berthSlotById.get(v.berthSlotId) : undefined;
        if (v.heldBerthKey || curSlot?.role === 'wharf') {
          if (v.heldBerthKey) this.releaseBerth(v);
          this.startBerthGlide(v, tide.lagoonLevelM);
        }
        v.dwellRemainingS = 120;
        this.stepIdleGlide(v, dt, tide.lagoonLevelM);
        return;
      }
    }
    if (v.dwellRemainingS > 0) {
      this.stepIdleGlide(v, dt, tide.lagoonLevelM);
      return;
    }

    // Gondolas rest late at night (23:30–08:30) or in heavy storms ONLY once back at their home stazio;
    // keep 1 gondola actually docked at its home stazio for real visitor hails while displaced gondolas return immediately (F13)!
    if (v.kind === 'gondola' && v.bookedPersonId === null) {
      const homeStazio = this.net.stazioById.get(v.homeId);
      const atHome = !homeStazio || v.nodeId === homeStazio.canalNode;
      if (atHome) {
        if (hour < 8.5 || hour > 23.5 || tide.weather.rain > 0.75) {
          v.dwellRemainingS = 60;
          this.stepIdleGlide(v, dt, tide.lagoonLevelM);
          return;
        }
        const dockedSiblings = this.vessels.filter(
          (g) =>
            g.kind === 'gondola' &&
            g.homeId === v.homeId &&
            g.state === 'docked' &&
            (!homeStazio || g.nodeId === homeStazio.canalNode),
        );
        const hasMoreIdleSibling = dockedSiblings.some(
          (g) => g.id !== v.id && g.stopsCompleted < v.stopsCompleted && g.dwellRemainingS <= 5,
        );
        if (dockedSiblings.length <= 1 || hasMoreIdleSibling) {
          v.dwellRemainingS = 35;
          this.stepIdleGlide(v, dt, tide.lagoonLevelM);
          return;
        }
      }
    }

    // F4 & F38 & R20: Once a leg is planned, preserve the route across traffic launch waits (honest FIFO & waitSeconds
    // for ALL vessel classes!), AND verify every edge in a pre-planned route is still legal BEFORE casting off!
    let hasPlannedRoute = (v.scheduledLegPending || v.kind !== 'vaporetto') && v.route.length > 0;
    if (hasPlannedRoute) {
      const stillLegal = v.route.every((re) =>
        this.net.canPass(re.edge, spec.airDraftM, spec.beamM, clearLvl, this.closedEdges),
      );
      if (!stillLegal) {
        const targetPier = v.kind === 'vaporetto' ? this.net.pierById.get(v.stopIds[v.stopCursor]) : undefined;
        const altRoute = targetPier
          ? this.net.findRoute(v.nodeId, targetPier.canalNode, {
              airDraftM: spec.airDraftM,
              beamM: spec.beamM,
              lagoonLevelM: clearLvl,
              preferWide: true,
              closedEdges: this.closedEdges,
            })
          : null;
        if (altRoute && altRoute.length > 0) {
          v.route = altRoute;
          v.routeIndex = 0;
          v.edgeProgressM = 0;
        } else {
          // No legal path to the pending target while Regatta/tide blocks it: abort cleanly without entering closed edge!
          v.route = [];
          v.routeIndex = 0;
          v.edgeProgressM = 0;
          v.scheduledLegPending = false;
          if (v.kind === 'vaporetto') v.direction = v.direction === 1 ? -1 : 1;
          if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0) {
            this.pendingCargo.unshift(...v.stagedOrders);
            v.stagedOrders = [];
            v.cargoPhase = 'idle';
          }
          hasPlannedRoute = false;
        }
      }
    }
    const plannedOk = hasPlannedRoute || this.planNextStop(v, clearLvl);
    if (plannedOk) {
      // If a caller/test reassigned `v.nodeId` far from `(v.x, v.y)` (> 120 m, impossible in normal transit),
      // resync `v` into a valid open-water berth at `v.nodeId` before planning its departure chord.
      const cnPos = this.net.nodes[v.nodeId];
      if (cnPos && Math.hypot(v.x - cnPos.x, v.y - cnPos.y) > 120) {
        this.placeAtBerth(v, undefined, tide.lagoonLevelM);
      }
      if (v.kind === 'vaporetto') v.scheduledLegPending = true;
      // Verify departure plan, lane entry clearance, dynamic crossing gap, junction box token, edge legality & rio lock (F31, F37).
      let depPlan = v.route.length > 0 ? this.buildDeparturePlan(v, tide.lagoonLevelM) : null;
      // If a displaced non-vaporetto at a tight rio T-junction cannot geometrically peel onto `route[0]`,
      // try alternate exit arms (up to 3 blocked edges) so it departs cleanly via an open arm instead of looping (R19)!
      if (depPlan === null && v.kind !== 'vaporetto' && v.route.length > 0 && v.berthSlotId === -1) {
        const destNode = v.route[v.route.length - 1].to;
        const origRoute = v.route;
        const avoidEdges = new Set(this.closedEdges);
        avoidEdges.add(v.route[0].edgeId);
        for (let attempt = 0; attempt < 3 && depPlan === null; attempt += 1) {
          const altRoute = this.net.findRoute(v.nodeId, destNode, {
            airDraftM: spec.airDraftM,
            beamM: spec.beamM,
            lagoonLevelM: clearLvl,
            preferRio: v.kind === 'gondola',
            closedEdges: avoidEdges,
          });
          if (!altRoute || altRoute.length === 0) break;
          v.route = altRoute;
          depPlan = this.buildDeparturePlan(v, tide.lagoonLevelM);
          if (depPlan === null) avoidEdges.add(altRoute[0].edgeId);
        }
        if (depPlan === null) v.route = origRoute;
      }
      let targetDe = depPlan ? v.route[depPlan.targetRouteIndex] : v.route[0];
      const baseLaunch = this.launchJunctionFor(v, v.route);
      const launchZone = depPlan?.bypassZone ? -1 : baseLaunch.zoneId;
      const launchExitDe = baseLaunch.exitDe;
      // Check single-dir spur lock BEFORE tryAcquireJunction so a departing boat never loses its FIFO
      // place in `junctionWaiters` by acquiring & rolling back the junction while an incoming boat clears the spur!
      let rio0Blocked = false;
      if (v.route.length > 0 && (!depPlan || depPlan.targetRouteIndex === 0) && this.isSingleDir(v.route[0].edge)) {
        const rLock = this.rioLocks.get(v.route[0].edgeId);
        const rDir: 1 | -1 = v.route[0].reversed ? -1 : 1;
        if ((rLock && rLock.dir !== rDir) || this.rioHasUturningHolder(v.route[0].edgeId, v.id)) {
          rio0Blocked = true;
          if (launchZone !== -1) this.enqueueJunctionWaiter(v, launchZone);
        }
      }
      const edge0Legal =
        v.route.length === 0 ||
        this.net.canPass(v.route[0].edge, spec.airDraftM, spec.beamM, clearLvl, this.closedEdges);
      // Always invoke isLaneEntryClear when merging near s=0 (preserves F4 negative-control hooks & entry clearance!)
      let mergeBlockerId =
        v.route.length > 0 && depPlan !== null
          ? this.findMergeCorridorBlocker(v, targetDe, depPlan.mergeS, depPlan.waypoints, tide.lagoonLevelM)
          : -2;
      // If an open-quay direct merge chord clips a sibling gliding/berthed hull, immediately switch to a
      // perpendicular waterward peel-out (Arsenale / Vallaresso / San Zaccaria) without slowing normal ticks.
      if (mergeBlockerId !== -1 && depPlan !== null && depPlan.targetRouteIndex === 1 && depPlan.waypoints.length === 1) {
        const peelPlan = this.buildDeparturePlan(v, tide.lagoonLevelM, true);
        if (peelPlan !== null) {
          const peelDe = v.route[peelPlan.targetRouteIndex];
          const peelBlocker = this.findMergeCorridorBlocker(v, peelDe, peelPlan.mergeS, peelPlan.waypoints, tide.lagoonLevelM);
          if (peelBlocker === -1) {
            depPlan = peelPlan;
            targetDe = peelDe;
            mergeBlockerId = -1;
          }
        }
      }
      const entryClear =
        v.route.length === 0 ||
        (depPlan !== null &&
          (depPlan.targetRouteIndex === 0 && depPlan.mergeS <= 1.0
            ? this.isLaneEntryClear(v, v.route[0])
            : this.isLaneEntryClear(v, v.route[0]) || this.findLaneEntryBlocker(v, v.route[0]) !== 9999) &&
          mergeBlockerId === -1);
      // Attach temporary mergeWaypoints so sweptZonePoses inside tryAcquireJunction reflects the true merge trajectory!
      if (depPlan) {
        v.mergeWaypoints = depPlan.waypoints;
        v.mergeTargetS = depPlan.mergeS;
      }
      const canLaunch =
        v.route.length === 0 ||
        (edge0Legal &&
          !rio0Blocked &&
          entryClear &&
          (launchZone === -1 || this.tryAcquireJunction(v, launchZone, launchExitDe)) &&
          (depPlan!.targetRouteIndex !== 0 || !this.isSingleDir(v.route[0].edge) || this.acquireRioLock(v, v.route[0])));
      if (!canLaunch) {
        if (!depPlan || !edge0Legal) {
          v.mergeWaypoints = [];
          v.mergeTargetS = 0;
        }
        this.releaseJunction(v);
        if (v.route.length > 0 && v.waitSeconds >= 4) {
          let blockerId = this.findLaneEntryBlocker(v, v.route[0]);
          if (blockerId === -1 && mergeBlockerId >= 0) blockerId = mergeBlockerId;
          // If `depPlan === null`, find any stationary/idle non-vaporetto craft blocking the departure chord (route[0] OR direct spur route[1])!
          if (blockerId === -1 && depPlan === null) {
            const targets = [this.net.sampleDirected(v.route[0], 0, this.starboardOf(v.route[0]))];
            if (v.route.length >= 2) {
              targets.push(this.net.sampleDirected(v.route[1], 0, this.starboardOf(v.route[1])));
            }
            chordBlockerSearch: for (const mp0 of targets) {
              const cdx = mp0.x - v.x;
              const cdy = mp0.y - v.y;
              const cSteps = Math.max(2, Math.ceil(Math.hypot(cdx, cdy) / 3.0));
              for (let k = 1; k <= cSteps; k += 1) {
                const t = k / cSteps;
                const px = v.x + cdx * t;
                const py = v.y + cdy * t;
                const ph = this.interpObbHeading(v.heading, mp0.heading, t);
                for (const u of this.vessels) {
                  if (u.id === v.id || u.state === 'underway' || u.kind === 'vaporetto') continue;
                  const su = specFor(u.kind);
                  if (Math.abs(px - u.x) > 36 || Math.abs(py - u.y) > 36) continue;
                  if (hullsOverlap(px, py, ph, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.35)) {
                    blockerId = u.id;
                    break chordBlockerSearch;
                  }
                }
              }
            }
          }
          const blocker = blockerId !== -1 ? this.vesselById.get(blockerId) : undefined;
          if (
            blocker &&
            blocker.state === 'idle' &&
            blocker.kind === 'waterTaxi' &&
            blocker.bookedPersonId === null
          ) {
            this.evictIdleTaxiFromLane(blocker, tide.lagoonLevelM);
          } else if (
            blocker &&
            (blocker.state === 'docked' || blocker.state === 'waiting-rio' || blocker.state === 'waiting-berth') &&
            blocker.kind !== 'vaporetto' &&
            (blocker.idleGlideTarget === null || v.waitSeconds % 8 === 4)
          ) {
            const blockerBusyTransfer =
              blocker.kind === 'cargoBarge' &&
              ((blocker.cargoPhase === 'to-origin' && blocker.stagedOrders.length > 0) ||
                (blocker.cargoPhase === 'to-dest' && blocker.cargoCrates > 0));
            if (blocker.state === 'docked' && blocker.dwellRemainingS > 0 && !blockerBusyTransfer) {
              blocker.dwellRemainingS = 0;
            }
            this.startBerthGlide(blocker, tide.lagoonLevelM);
          }
        }
        if (v.kind === 'vaporetto' || (v.route.length > 0 && edge0Legal && depPlan !== null)) {
          // Unified FIFO launch queue & truthful waitSeconds for ALL vessel classes with a valid legal departure plan (F4, R20):
          // prevents vaporetti from starving barges/taxis/gondolas at busy Tronchetto/Grand Canal hubs for >180 s!
          if (launchZone !== -1) {
            const zHolders = this.junctionLocks.get(launchZone);
            const zWaiters = this.junctionWaiters.get(launchZone);
            // If our merge corridor is blocked by a vessel already waiting on this exact zone (or queued
            // directly behind one), immediately release our FIFO spot when the zone is empty so that waiter
            // clears the stop-line in ~10 s instead of deadlocking both craft!
            let blockedByZoneWaiter = false;
            if (zWaiters && zWaiters.length > 0 && mergeBlockerId >= 0) {
              let bId = mergeBlockerId;
              for (let hop = 0; hop < 3 && bId >= 0; hop += 1) {
                if (zWaiters.includes(bId)) {
                  blockedByZoneWaiter = true;
                  break;
                }
                const bu = this.vesselById.get(bId);
                bId = bu ? bu.yieldingTo : -1;
              }
            }
            const blockerVessel = mergeBlockerId >= 0 ? this.vesselById.get(mergeBlockerId) : undefined;
            const blockerIsClearing =
              blockerVessel !== undefined &&
              !blockedByZoneWaiter &&
              blockerVessel.state === 'underway' &&
              blockerVessel.groundSpeedMs > 0.35;
            const waitingOnZone =
              depPlan !== null &&
              edge0Legal &&
              !rio0Blocked &&
              (entryClear || (zHolders !== undefined && zHolders.size > 0) || blockerIsClearing);
            if (waitingOnZone && v.waitSeconds >= 1) {
              this.enqueueJunctionWaiter(v, launchZone);
            } else {
              this.removeJunctionWaiter(v, launchZone);
            }
          }
          v.waitSeconds += dt;
          if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
          v.dwellRemainingS = 0;
          this.stepIdleGlide(v, dt, tide.lagoonLevelM);
          return;
        }
        if (launchZone !== -1) this.removeJunctionWaiter(v, launchZone);
        v.dwellRemainingS = 3;
        v.route = [];
        if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0) {
          this.pendingCargo.unshift(...v.stagedOrders);
          v.stagedOrders = [];
          v.cargoPhase = 'idle';
        }
        this.stepIdleGlide(v, dt, tide.lagoonLevelM);
        return;
      }
      if (v.route.length === 0) {
        // Origin === destination (e.g. Tronchetto or Rialto Mercato wharf loading/unloading in place):
        // Ensure BOTH active wharf berth ownership AND physical `wharf` slot mooring BEFORE loading!
        const localBerth = this.berthForVessel(v);
        if (localBerth && v.heldBerthKey !== localBerth.key && !this.tryAcquireBerth(v, localBerth.key, localBerth.cap)) {
          if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0) {
            this.pendingCargo.unshift(...v.stagedOrders);
            v.stagedOrders = [];
            v.cargoPhase = 'idle';
          }
          v.dwellRemainingS = 5;
          this.stepIdleGlide(v, dt, tide.lagoonLevelM);
          return;
        }
        if (v.kind === 'cargoBarge' && v.cargoPhase === 'to-origin' && v.stagedOrders.length > 0 && this.hasTerrainIndex) {
          const curSlot = v.berthSlotId !== -1 ? this.berthSlotById.get(v.berthSlotId) : undefined;
          const onPhysicalWharf = curSlot !== undefined && curSlot.role === 'wharf' && curSlot.nodeId === v.nodeId && v.idleGlideTarget === null;
          if (!onPhysicalWharf) {
            v.scheduledLegPending = false;
            this.beginDockingApproach(v, secondsOfDay, tide.lagoonLevelM);
            return;
          }
        }
        v.scheduledLegPending = false;
        this.completeArrival(v, secondsOfDay, tide.lagoonLevelM, true);
        return;
      }
      v.scheduledLegPending = false;
      // On a narrow single-direction dead-end quay spur (when traversing route[0]), retain berth token until exiting spur!
      const exitingDeadEndSpur =
        depPlan!.targetRouteIndex === 0 && (this.net.adj[v.nodeId]?.length ?? 0) === 1 && this.isSingleDir(v.route[0].edge);
      if (!exitingDeadEndSpur) this.releaseBerth(v);
      this.auditEdgeEntry(v, v.route[0], tide);
      if (depPlan!.targetRouteIndex === 1) {
        v.nodeId = v.route[0].to;
        this.auditEdgeEntry(v, v.route[1], tide);
      }
      v.routeIndex = depPlan!.targetRouteIndex;
      v.edgeProgressM = depPlan!.mergeS;
      v.yieldingTo = -1;
      v.yieldSeconds = 0;
      v.yieldHoldS = 0;
      v.backRemainingM = 0;
      v.backedThisCycle = 0;
      v.stallSeconds = 0;
      v.state = 'underway';
      v.waitSeconds = 0;
      // F37: Smoothly glide off the berth at strictly <= spec.maxSpeedMs * dt with truthful groundSpeedMs!
      this.launchOntoLane(v, depPlan!.waypoints[depPlan!.waypoints.length - 1], dt, depPlan!.waypoints, depPlan!.mergeS);
      this.stepMergeOntoLane(v, dt, tide);
    } else {
      // Idle empty freight/waste barge with no pending work yields BOTH its loading-quay berth lock AND
      // its physical `wharf` slot into a `wharfOvf` layover slip at its home hub so incoming working freight
      // always receives a real physical loading berth (`berthSlotId !== -1`)!
      const isIdleEmptyBarge =
        (v.kind === 'cargoBarge' && v.cargoCrates === 0 && v.stagedOrders.length === 0) ||
        (v.kind === 'wasteBarge' && v.wasteBins === 0);
      if (isIdleEmptyBarge) {
        const home = this.net.wharfById.get(v.homeId);
        const atHome = home !== undefined && v.nodeId === home.canalNode;
        const curSlot = v.berthSlotId !== -1 ? this.berthSlotById.get(v.berthSlotId) : undefined;
        const waiterWaiting = v.heldBerthKey ? (this.berthWaiters.get(v.heldBerthKey)?.length ?? 0) > 0 : false;
        if ((atHome && (v.heldBerthKey || curSlot?.role === 'wharf')) || waiterWaiting) {
          if (v.heldBerthKey) this.releaseBerth(v);
          this.startBerthGlide(v, tide.lagoonLevelM);
        }
      }
      v.dwellRemainingS = 18;
      this.stepIdleGlide(v, dt, tide.lagoonLevelM);
    }
    return;
  }

  /** A craft waiting for a narrow rio token: its second of `beginSecond`. A method of its own, statements unchanged, so that the engine optimises it apart
   *  from the other vessel states; `return` here is the vessel loop's `continue`. */
  private stepWaitingRioSecond(v: Vessel, spec: ReturnType<typeof specFor>, dt: number, tide: TideSim, clearLvl: number): void {
    v.waitSeconds += dt;
    if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    const de = v.route[v.routeIndex];
    if (!de) {
      v.state = 'docked';
      v.dwellRemainingS = 10;
      return;
    }
    const { zoneId: rioLaunchZone, exitDe: rioLaunchExit } =
      v.edgeProgressM <= 0.1
        ? this.launchJunctionFor(v, v.route.slice(v.routeIndex))
        : { zoneId: -1, exitDe: null };
    // On tight narrow-rio corners (e.g. e273@0 entering Bacino Orseolo from n210, or e218@0 at n211), s=0 can have
    // a stern corner touching the junction bank or a docked craft sitting behind `v` while s=3..12 m sits cleanly in
    // open water — advance `rioReentryS` to the first clear open-water, bridge-clear point on `de` so merge never locks!
    const rioGeoStop = this.edgeSafeStopS.get(this.deKey(de));
    const rioMaxS =
      rioGeoStop !== undefined && rioGeoStop > 2 ? Math.min(de.edge.length - 4, rioGeoStop) : Math.max(0, de.edge.length - 4);
    let rioReentryS = v.edgeProgressM;
    let rioReentryPose = this.net.sampleDirected(de, rioReentryS, this.starboardOf(de));
    const reentryPoseBlocked = (px: number, py: number, ph: number): boolean => {
      for (const u of this.vessels) {
        if (u.id === v.id) continue;
        const su = specFor(u.kind);
        if (Math.abs(px - u.x) > 34 || Math.abs(py - u.y) > 34) continue;
        if (hullsOverlap(px, py, ph, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.45)) {
          return true;
        }
      }
      return false;
    };
    const entryBlockedBehind =
      v.waitSeconds >= 6 &&
      this.isSingleDir(de.edge) &&
      (v.edgeProgressM <= 0.1
        ? !this.isLaneEntryClear(v, de)
        : reentryPoseBlocked(rioReentryPose.x, rioReentryPose.y, rioReentryPose.heading));
    if (
      entryBlockedBehind ||
      !this.canStartMerge(v, rioReentryPose, dt, tide.lagoonLevelM) ||
      !this.isHullInOpenWater(rioReentryPose.x, rioReentryPose.y, rioReentryPose.heading, spec.lengthM, spec.beamM, 0.15) ||
      !this.isHullClearOfBridges(rioReentryPose.x, rioReentryPose.y, rioReentryPose.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
    ) {
      for (const ds of [3, 6, 9, 12, -3, -6, -8]) {
        const sTry = clamp(v.edgeProgressM + ds, 0, rioMaxS);
        if (entryBlockedBehind && sTry <= Math.max(1.0, v.edgeProgressM + 0.5)) continue;
        const pTry = this.net.sampleDirected(de, sTry, this.starboardOf(de));
        if (
          this.isHullInOpenWater(pTry.x, pTry.y, pTry.heading, spec.lengthM, spec.beamM, 0.15) &&
          this.isHullClearOfBridges(pTry.x, pTry.y, pTry.heading, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM) &&
          this.canStartMerge(v, pTry, dt, tide.lagoonLevelM) &&
          (!entryBlockedBehind ||
            (!reentryPoseBlocked(pTry.x, pTry.y, pTry.heading) &&
              this.findMergeCorridorBlocker(v, de, sTry, [pTry], tide.lagoonLevelM) === -1))
        ) {
          rioReentryS = sTry;
          rioReentryPose = pTry;
          break;
        }
      }
    }
    // If waiting off-node (e.g. > 5 m up an adjacent curved rio), follow that canal centerline back to `de.from`
    // before turning into `rioReentryPose` so curved-rio corners are never cut across stone buildings!
    const rioWaypoints: { x: number; y: number; heading: number }[] = [];
    const dReentry = Math.hypot(rioReentryPose.x - v.x, rioReentryPose.y - v.y);
    if (dReentry > 5.0 && (v.edgeProgressM <= 1.0 || !this.canStartMerge(v, rioReentryPose, dt, tide.lagoonLevelM))) {
      let bestAdj: DirectedEdge | null = null;
      let bestS = 0;
      let bestDist = 7.0;
      for (const adjE of this.net.adj[de.from] ?? []) {
        if (adjE.edgeId === de.edgeId) continue;
        const sLimit = Math.min(adjE.edge.length, 48);
        for (let s = 4; s <= sLimit; s += 4) {
          const ap = this.net.sampleDirected(adjE, s, 0);
          const d = Math.hypot(ap.x - v.x, ap.y - v.y);
          if (d < bestDist) {
            bestDist = d;
            bestAdj = adjE;
            bestS = s;
          }
        }
      }
      if (bestAdj && bestS >= 4) {
        for (let s = Math.max(0, bestS - 8); s >= 0; s -= 8) {
          const ap = this.net.sampleDirected(bestAdj, s, 0);
          rioWaypoints.push({ x: ap.x, y: ap.y, heading: ap.heading + Math.PI });
        }
      }
    }
    rioWaypoints.push(rioReentryPose);
    const midEdgeClear = (): boolean => {
      if (rioReentryS <= 1.0 && v.edgeProgressM <= 0.1) return this.isLaneEntryClear(v, de);
      if (v.edgeProgressM <= 0.1 && rioReentryS > 1.0) {
        if (this.findMergeCorridorBlocker(v, de, rioReentryS, rioWaypoints, tide.lagoonLevelM) !== -1) return false;
      } else {
        const rp = this.net.sampleDirected(de, rioReentryS, this.starboardOf(de));
        for (const u of this.vessels) {
          if (u.id === v.id) continue;
          const su = specFor(u.kind);
          if (Math.abs(rp.x - u.x) > 34 || Math.abs(rp.y - u.y) > 34) continue;
          if (hullsOverlap(rp.x, rp.y, rp.heading, spec.lengthM, spec.beamM, u.x, u.y, u.heading, su.lengthM, su.beamM, 0.45)) {
            return false;
          }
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
    if (
      this.net.canPass(de.edge, spec.airDraftM, spec.beamM, clearLvl, this.closedEdges) &&
      midEdgeClear() &&
      this.canStartMerge(v, rioWaypoints[0], dt, tide.lagoonLevelM) &&
      (rioLaunchZone === -1 || this.tryAcquireJunction(v, rioLaunchZone, rioLaunchExit)) &&
      this.acquireRioLock(v, de)
    ) {
      v.edgeProgressM = rioReentryS;
      this.launchOntoLane(v, rioReentryPose, dt, rioWaypoints, rioReentryS);
      v.state = 'underway';
      v.stallSeconds = 0;
      this.stepMergeOntoLane(v, dt, tide);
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
            this.launchOntoLane(v, pose, dt, [pose], 0);
            v.state = 'underway';
            v.waitSeconds = 0;
            this.stepMergeOntoLane(v, dt, tide);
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
                  this.startBerthGlide(v, tide.lagoonLevelM);
                  v.dwellRemainingS = 15;
                  v.waitSeconds = 0;
                }
              }
            }
          }
        }
      }
    }
    return;
  }

  /** A craft waiting for a pier or wharf berth slot: its second of `beginSecond`. A method of its own, statements unchanged, so that the engine optimises it apart
   *  from the other vessel states; `return` here is the vessel loop's `continue`. */
  private stepWaitingBerthSecond(v: Vessel, spec: ReturnType<typeof specFor>, secondsOfDay: number, dt: number, tide: TideSim): void {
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
    const alreadyHeld = berthInfo ? v.heldBerthKey === berthInfo.key : true;
    if (berthInfo && !alreadyHeld) this.enqueueBerthWaiter(v, berthInfo.key);
    const berthReady = !berthInfo || alreadyHeld || this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap);
    const reentry = berthReady ? findClearReentry() : null;
    // If re-entering an internal edge of a multi-node junction zone (e.g. e37 inside zone 38), acquire that zone first!
    const wbDe = v.routeIndex < v.route.length ? v.route[v.routeIndex] : null;
    const wbZone =
      wbDe && this.nodeZone[wbDe.from] !== -1 && this.nodeZone[wbDe.from] === this.nodeZone[wbDe.to]
        ? this.nodeZone[wbDe.from]
        : -1;
    const wbExit = wbZone !== -1 ? this.zoneExitEdge(v, v.routeIndex, wbZone) : null;
    if (berthReady && reentry && (wbZone === -1 || this.tryAcquireJunction(v, wbZone, wbExit))) {
      v.waitSeconds = 0;
      if (v.routeIndex < v.route.length) {
        v.edgeProgressM = reentry.s;
        // F37: NEVER teleport > maxSpeedMs from a waiting pocket onto the fairway in one tick!
        this.launchOntoLane(v, reentry, dt, [reentry], reentry.s);
        v.state = 'underway';
        this.stepMergeOntoLane(v, dt, tide);
      } else {
        this.beginDockingApproach(v, secondsOfDay, tide.lagoonLevelM);
      }
    } else {
      // Glide smoothly into waiting pocket ONLY when remaining in waiting-berth this tick (never double-move!)
      this.stepIdleGlide(v, dt, tide.lagoonLevelM);
    }
    return;
  }

  /** A craft underway along its route: its second of `beginSecond`. A method of its own, statements unchanged, so that the engine optimises it apart
   *  from the other vessel states; `return` here is the vessel loop's `continue`. */
  private stepUnderwaySecond(v: Vessel, vi: number, spec: ReturnType<typeof specFor>, timeS: number, secondsOfDay: number, dt: number, tide: TideSim, clearLvl: number, currentVec: ReturnType<TideSim['currentVector']>, backedThisTick: Set<number>): void {

    // ---- Underway along route -----------------------------------------------------------
    if (v.dockingTarget !== null) {
      this.stepDockingApproach(v, dt, secondsOfDay, tide);
      return;
    }

    if (v.routeIndex >= v.route.length) {
      const berthInfo = this.berthForVessel(v);
      if (berthInfo && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
        this.releaseRioLock(v);
        this.enterWaitingBerth(v, berthInfo.key);
      } else {
        this.beginDockingApproach(v, secondsOfDay, tide.lagoonLevelM);
      }
      return;
    }

    // Dedicated off-fairway merge controller: runs BEFORE edge-advance loop so merging craft move strictly
    // at <= spec.maxSpeedMs * dt without premature edge transitions or rio/berth releases (F37, F31).
    if (v.mergingOntoLane) {
      this.stepMergeOntoLane(v, dt, tide);
      return;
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
      const step = Math.min(v.backRemainingM, spec.maxSpeedMs * 0.92 * dt, 4.2 * dt);
      const backed = this.tryBackAstern(v, step, 14, backedThisTick);
      if (backed) {
        v.backRemainingM = Math.max(0, v.backRemainingM - step);
        v.backedThisCycle += step;
        if (v.backRemainingM <= 0) {
          v.yieldHoldS = v.backedThisCycle >= 4 ? 10 : 0;
          v.backedThisCycle = 0;
          // Release held junction box whenever ANY vessel (narrow rio OR wide canal) backs astern behind its
          // incoming stop-line so docked/crossing waiters on that zone can launch instead of deadlocking forever (R19, R20)!
          if (v.heldJunctionZone !== -1 && v.routeIndex < v.route.length) {
            const bDe = v.route[v.routeIndex];
            const stopS = this.edgeSafeStopS.get(this.deKey(bDe));
            if (
              this.nodeZone[bDe.to] === v.heldJunctionZone &&
              this.nodeZone[bDe.from] !== v.heldJunctionZone &&
              (stopS === undefined || v.edgeProgressM <= stopS + 1.0)
            ) {
              this.releaseJunction(v);
            }
          }
        }
        v.wakeIntensity = 0;
        return;
      }
      // If astern pull-back is blocked behind, abort backing and fall through so `v` can still sail forward!
      v.backRemainingM = 0;
      v.backedThisCycle = 0;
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
      return;
    }

    // Dynamic bridge clearance (with unified rising-tide lookahead, R20) + Regatta closure check before consuming ANY distance on edge
    if (v.edgeProgressM === 0) {
      if (!this.net.canPass(edge, spec.airDraftM, spec.beamM, clearLvl, this.closedEdges)) {
        this.handleBlockedEdge(v, clearLvl);
        return;
      }
      if (this.isSingleDir(edge) && v.heldRioEdge !== de.edgeId) {
        if (!this.acquireRioLock(v, de)) {
          this.releaseJunction(v);
          v.state = 'waiting-rio';
          v.waitSeconds = 0;
          this.placeAtWaitingPocket(v);
          return;
        }
      }
    }

    // Target cruising speed (gondolas glide leisurely in narrow rii and row briskly across open Grand Canal / Bacino junctions)
    let targetSpeed = Math.min(spec.maxSpeedMs, edge.speedLimit);
    if (v.kind === 'gondola' && edge.kind === 'rio') {
      targetSpeed = Math.min(targetSpeed, 1.55);
    }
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
    this.scanLaneAhead(v, de, spec.lengthM, targetSpeed);
    const maxAllowedProgress = LANE_AHEAD.maxAllowedProgress;
    const minGap = LANE_AHEAD.minGap;
    const leaderSpeed = LANE_AHEAD.leaderSpeed;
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
    v.wakeIntensity = wakeIntensityFor(v.kind, hydro.waterSpeedMs);
    // Record active edge geometry & speed limit so post-movement reconciliation computes wake energy,
    // erosion, and Polizia Locale fines strictly from actual 1-tick world displacement (F45, Round 13).
    this.tickEdgeWidth[vi] = edge.width;
    this.tickShelter[vi] = edge.kind === 'rio' ? 0.25 : edge.kind === 'grand' ? 0.65 : 1.0;
    this.tickEdgeSpeedLimit[vi] = edge.speedLimit;
    this.tickPlannedGroundSpd[vi] = hydro.groundSpeedMs;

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
      (v.route[v.routeIndex + 1].edge.length < 45 || (this.net.adj[v.route[v.routeIndex + 1].to]?.length ?? 0) === 1) &&
      !this.takesBerthOnApproach(v, v.route[v.routeIndex + 1]);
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
              return;
            }
          } else if (!this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
            this.enterWaitingBerth(v, berthInfo.key);
            return;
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
          return;
        }
        const exitDe = this.zoneExitEdge(v, v.routeIndex + 1, toZone);
        if (!this.tryAcquireJunction(v, toZone, exitDe)) {
          // Wake/evict any stationary non-vaporetto craft sitting across `exitDe`'s lane entry (R19)!
          if (v.stallSeconds >= 12 && exitDe && !this.canEnterExit(v, exitDe)) {
            const exitBlkId = this.findLaneEntryBlocker(v, exitDe);
            const exitBlk = exitBlkId !== -1 ? this.vesselById.get(exitBlkId) : undefined;
            if (exitBlk && exitBlk.kind !== 'vaporetto') {
              if (exitBlk.state === 'idle' && exitBlk.kind === 'waterTaxi' && exitBlk.bookedPersonId === null) {
                this.evictIdleTaxiFromLane(exitBlk, tide.lagoonLevelM);
              } else if (exitBlk.state === 'docked' || exitBlk.state === 'waiting-rio' || exitBlk.state === 'waiting-berth') {
                if (exitBlk.state === 'docked' && exitBlk.dwellRemainingS > 0) exitBlk.dwellRemainingS = 0;
                if (exitBlk.idleGlideTarget === null || v.stallSeconds % 10 === 2) {
                  this.startBerthGlide(exitBlk, tide.lagoonLevelM);
                }
              }
            }
          }
          // If blocked >= 45 s waiting for a congested single-direction rio exit, try rerouting around it first;
          // if we are in a multi-gondola rio swap cycle (we hold `v.heldRioEdge` while `exitDe` is held by another
          // stalled craft or blocked by a parked craft at `de.to`), reverse the convoy in place (0.00 m jump, R19)!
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
              let shouldReverse = false;
              if (exLock && exLock.dir !== exDir) {
                for (const hid of exLock.holders) {
                  const hu = this.vesselById.get(hid);
                  if (hu && hu.stallSeconds >= 15) {
                    shouldReverse = true;
                    break;
                  }
                }
                if (v.stallSeconds >= 75) shouldReverse = true;
              } else if (v.stallSeconds >= 70 && !this.canEnterExit(v, exitDe)) {
                // Stationary/docked blocker in `exitDe` with no opposing rio lock: back out in place to break mutual hold (R19)!
                shouldReverse = true;
              }
              if (shouldReverse) {
                if (this.reverseStalledRioConvoy(v, de, toZone, tide.lagoonLevelM)) {
                  return;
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
          return;
        }
        if (berthInfo && v.heldBerthKey !== berthInfo.key && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
          this.releaseJunction(v);
          this.enterWaitingBerth(v, berthInfo.key);
          return;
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
        (nextEdgeCand.edge.length < 45 || (this.net.adj[nextEdgeCand.to]?.length ?? 0) === 1) &&
        !this.takesBerthOnApproach(v, nextEdgeCand);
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
      // F2/R20 fix: ALWAYS check live + rising-tide lookahead bridge clearance & Regatta closure BEFORE entering nextDe!
      if (!this.net.canPass(nextDe.edge, spec.airDraftM, spec.beamM, clearLvl, this.closedEdges)) {
        v.edgeProgressM = 0;
        this.handleBlockedEdge(v, clearLvl);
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
            prevProgress >= 4.0;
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

    if (blockedTransition) return;

    // Compute candidate world pose and yield cleanly to stand-on vessels at crossings
    if (v.routeIndex < v.route.length) {
      const curDe = v.route[v.routeIndex];
      let pose = this.net.sampleDirected(curDe, nextProgress, this.starboardOf(curDe));
      const maxStep = Math.max(0, spec.maxSpeedMs * dt - 1e-5);
      let stepDist = Math.hypot(pose.x - prevX, pose.y - prevY);
      // F37: Keep EVERY underway step strictly <= spec.maxSpeedMs * dt (zero 5 mm slop)!
      // 1. On a sharp curved bend within the same edge, clamp `nextProgress` via binary search.
      if (v.routeIndex === prevRouteIdx && stepDist > maxStep) {
        const p0 = this.net.sampleDirected(curDe, prevProgress, this.starboardOf(curDe));
        if (Math.hypot(p0.x - prevX, p0.y - prevY) <= maxStep - 1e-5) {
          let lo = prevProgress;
          let hi = nextProgress;
          for (let it = 0; it < 14; it += 1) {
            const mid = (lo + hi) * 0.5;
            const pm = this.net.sampleDirected(curDe, mid, this.starboardOf(curDe));
            if (Math.hypot(pm.x - prevX, pm.y - prevY) <= maxStep - 1e-5) lo = mid;
            else hi = mid;
          }
          nextProgress = lo;
          pose = this.net.sampleDirected(curDe, nextProgress, this.starboardOf(curDe));
          stepDist = Math.hypot(pose.x - prevX, pose.y - prevY);
        }
      }
      // 2. Across an edge-to-edge junction lane offset (e.g. wide-canal T-junction e65 -> e37, 15.4 m apart),
      //    glide smoothly across the junction using `stepMergeOntoLane` instead of jumping in 1 tick (F37)!
      if (stepDist > maxStep) {
        const wps: { x: number; y: number; heading: number }[] = [];
        const chordClear = (() => {
          const steps = Math.max(2, Math.ceil(stepDist / 3.0));
          for (let k = 1; k <= steps; k += 1) {
            const t = k / steps;
            const cx = prevX + (pose.x - prevX) * t;
            const cy = prevY + (pose.y - prevY) * t;
            const ch = this.interpObbHeading(v.heading, pose.heading, t);
            if (
              !this.isHullInOpenWater(cx, cy, ch, spec.lengthM, spec.beamM, 0.2) ||
              !this.isHullClearOfBridges(cx, cy, ch, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
            ) {
              return false;
            }
          }
          return true;
        })();
        if (!chordClear) {
          const cn = this.net.nodes[curDe.from];
          if (cn && Math.hypot(cn.x - prevX, cn.y - prevY) > 2 && Math.hypot(cn.x - pose.x, cn.y - pose.y) > 2) {
            wps.push({ x: cn.x, y: cn.y, heading: pose.heading });
          }
        }
        wps.push(pose);
        if (this.canStartMerge(v, wps[0], dt, tide.lagoonLevelM)) {
          if (v.routeIndex > prevRouteIdx) {
            for (let ri = prevRouteIdx + 1; ri <= v.routeIndex; ri += 1) {
              this.auditEdgeEntry(v, v.route[ri], tide);
            }
          }
          v.yieldingTo = -1;
          v.yieldSeconds = 0;
          v.edgeProgressM = nextProgress;
          this.launchOntoLane(v, pose, dt, wps, nextProgress);
          this.tickPlannedGroundSpd[vi] = -1;
          this.stepMergeOntoLane(v, dt, tide);
          if (Math.hypot(v.x - prevX, v.y - prevY) < 0.05 * dt) {
            v.stallSeconds += dt;
            if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
            if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
          } else {
            v.stallSeconds = 0;
          }
          return;
        }
        // Blocked on first junction-crossing glide step: roll back cleanly just like a normal yield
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
        v.yieldSeconds += dt;
        v.stallSeconds += dt;
        if (v.yieldSeconds > this.maxYieldSeconds) this.maxYieldSeconds = v.yieldSeconds;
        if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
        if (v.yieldSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.yieldSeconds;
        if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
        return;
      }
      const dh = angleDiff(pose.heading, v.heading);
      let candHeading = v.heading + dh * Math.min(1, dt * 8.0);
      let blockerId = this.findYieldBlocker(v, pose.x, pose.y, candHeading);
      if (blockerId !== -1 && Math.abs(dh) > 0.35) {
        // If a large single-tick heading swing (e.g. exiting an astern berth merge) sweeps into an adjacent
        // moored craft, glide forward at a smaller turn step or steady heading until clear to swing (R20).
        const alternatives = [v.heading + clamp(dh, -0.7 * dt, 0.7 * dt), v.heading];
        // Facing against its lane beside a parked craft that can only leave through the zone or rio lock `v` holds, `v`
        // cannot swing round without sweeping it, and it cannot leave first: carry on stern first with the hull along the
        // lane (the steady heading leaves open water where the rio bends) until the swing is clear.
        const swept = Math.abs(dh) > Math.PI / 2 ? this.vesselById.get(blockerId) : undefined;
        if (swept && this.parkedNeedsWhatItHolds(swept, v)) {
          alternatives.push(v.heading + angleDiff(pose.heading + Math.PI, v.heading));
        }
        for (const sh of alternatives) {
          if (
            this.findYieldBlocker(v, pose.x, pose.y, sh) === -1 &&
            this.isHullInOpenWater(pose.x, pose.y, sh, spec.lengthM, spec.beamM, 0.08) &&
            this.isHullClearOfBridges(pose.x, pose.y, sh, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
          ) {
            candHeading = sh;
            blockerId = -1;
            break;
          }
        }
      }
      if (blockerId !== -1 && curDe.edge.width >= 22) {
        // On wide two-way canals (e.g. Grand Canal edge 20 beside a moored vaporetto pier), pass smoothly
        // toward mid-channel around a stationary docked vessel instead of backing up and deadlocking (R20).
        const blkDocked = this.vesselById.get(blockerId);
        if (blkDocked && blkDocked.state === 'docked') {
          const baseLat = this.starboardOf(curDe);
          for (const latAlt of [Math.max(0, baseLat - 3.5), 0, -2.5]) {
            const altPose = this.net.sampleDirected(curDe, nextProgress, latAlt);
            const altDist = Math.hypot(altPose.x - prevX, altPose.y - prevY);
            if (altDist > maxStep - 1e-5) continue;
            const altDh = angleDiff(altPose.heading, v.heading);
            const altH = v.heading + altDh * Math.min(1, dt * 8.0);
            if (
              this.findYieldBlocker(v, altPose.x, altPose.y, altH) === -1 &&
              this.isHullInOpenWater(altPose.x, altPose.y, altH, spec.lengthM, spec.beamM, 0.12) &&
              this.isHullClearOfBridges(altPose.x, altPose.y, altH, spec.lengthM, spec.beamM, spec.airDraftM, tide.lagoonLevelM)
            ) {
              pose = altPose;
              candHeading = altH;
              blockerId = -1;
              break;
            }
          }
        }
      }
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
          (blocker.idleGlideTarget === null || v.yieldSeconds % 5 === 4)
        ) {
          // Smoothly glide/retarget a waiting/docked craft clear of an oncoming underway vessel at <= maxSpeedMs (F31, F37)
          if (blocker.state === 'docked' && blocker.dwellRemainingS > 0) blocker.dwellRemainingS = 0;
          this.startBerthGlide(blocker, tide.lagoonLevelM);
        }
        // Held at a rio mouth by a parked craft that needs the zone or rio lock `v` holds: hand both over and pull aside.
        if (blocker && v.yieldSeconds >= CONFIG.marine.rioMouthHandOverYieldS && this.pullOverAtRioMouth(v, blocker)) return;
        const blockerClearing = blocker ? blocker.yieldHoldS > 0 || blocker.backRemainingM > 0 : false;
        const mutualLock = blocker && (blocker.yieldingTo === v.id || blocker.yieldSeconds >= 3 || v.yieldSeconds >= 4);
        const standOn = blocker ? hasRightOfWay(v, blocker) : false;
        const shouldBack =
          blocker &&
          !blockerClearing &&
          mutualLock &&
          ((!standOn && v.yieldSeconds >= 3) || v.yieldSeconds >= 8) &&
          prevProgress >= 4.0;
        // Polite "macchine indietro" when `v` cannot clear because a cross-edge non-holder `blocker` is stalled
        // outside a junction box blocking `v`'s exit (`v.heldJunctionZone !== -1` OR `prevProgress < 4.0`),
        // rate-limited to once per 15 s so `blocker` can NEVER be frozen in a back-astern loop (F31)!
        const blockerDe = blocker && blocker.routeIndex < blocker.route.length ? blocker.route[blocker.routeIndex] : null;
        const crossEdge = blockerDe === null || blockerDe.edgeId !== curDe.edgeId;
        const holderBlockedByWaiter =
          v.heldJunctionZone !== -1 &&
          blocker !== undefined &&
          blocker.state === 'underway' &&
          !blocker.mergingOntoLane &&
          blocker.heldJunctionZone === -1 &&
          blocker.stallSeconds >= 6 &&
          blocker.edgeProgressM >= 4.0 &&
          crossEdge &&
          v.yieldSeconds < 16;
        const politeBackBlocker =
          blocker &&
          blocker.state === 'underway' &&
          !blocker.mergingOntoLane &&
          !blockerClearing &&
          crossEdge &&
          (prevProgress < 4.0 || holderBlockedByWaiter) &&
          blocker.edgeProgressM >= 4.0 &&
          blocker.stallSeconds >= 6 &&
          blocker.heldJunctionZone === -1 &&
          v.yieldSeconds >= 6 &&
          v.yieldSeconds % 15 === 6;
        if (politeBackBlocker) {
          blocker.backRemainingM = Math.min(18, blocker.edgeProgressM);
          blocker.backedThisCycle = 0;
          blocker.yieldSeconds = 0;
        } else if (
          v.heldRioEdge !== -1 &&
          blocker &&
          (blocker.state === 'docked' || blocker.state === 'waiting-rio') &&
          blocker.kind !== 'vaporetto' &&
          v.stallSeconds >= 25 &&
          this.reverseStalledRioConvoy(v, curDe, this.nodeZone[curDe.to], tide.lagoonLevelM, true)
        ) {
          // Reversed cleanly in place onto `revDe` to release `curDe`'s rio lock for the parked junction craft (R19)!
        } else if (shouldBack && !holderBlockedByWaiter) {
          if (
            v.heldRioEdge !== -1 &&
            blocker &&
            (blocker.state === 'docked' || blocker.state === 'waiting-rio') &&
            blocker.kind !== 'vaporetto'
          ) {
            // Do not yo-yo 18 m back-and-forth against a parked craft on a narrow rio; let stallSeconds reach 25 s and reverse cleanly!
          } else {
            v.backRemainingM = Math.min(18, prevProgress);
            v.backedThisCycle = 0;
            v.yieldSeconds = 0;
          }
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
      // F31: Track underway stall timer whenever a vessel makes < 0.05 m/s progress (catches hidden same-lane jams!)
      if (Math.hypot(v.x - prevX, v.y - prevY) < 0.05 * dt) {
        v.stallSeconds += dt;
        if (v.stallSeconds > this.maxStallSeconds) this.maxStallSeconds = v.stallSeconds;
        if (v.stallSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.stallSeconds;
      } else {
        v.stallSeconds = 0;
      }
    } else {
      // Reached destination node: hold locks & smoothly execute underway final docking pull-in into off-fairway berth!
      v.stallSeconds = 0;
      const berthInfo = this.berthForVessel(v);
      if (berthInfo && !this.tryAcquireBerth(v, berthInfo.key, berthInfo.cap)) {
        this.releaseRioLock(v);
        // Hold clear in off-fairway waiting pocket without jumping into an already-occupied spot
        v.route = [de];
        v.routeIndex = 0;
        v.edgeProgressM = Math.max(0, de.edge.length - 1);
        this.enterWaitingBerth(v, berthInfo.key);
      } else {
        v.edgeProgressM = 0;
        this.tickPlannedGroundSpd[vi] = -1;
        this.beginDockingApproach(v, secondsOfDay, tide.lagoonLevelM);
      }
    }
  }

  /** Build verified 10 Hz kinematic trajectory plans after people.beginSecond() finishes mutating hails/bookings,
   *  and rewind vessel poses to the start of the active second for stepMove(0..9). */
  prepareSubsteps(): void {
    this.midSubstepActive = true;
    for (let i = 0; i < this.vessels.length; i += 1) {
      const v = this.vessels[i];
      const sp = this.subPlans[i];
      sp.endX = v.x;
      sp.endY = v.y;
      sp.endH = v.heading;
      sp.endHeave = v.heaveM;
      sp.endPitch = v.pitchRad;
      sp.endRoll = v.rollRad;
      sp.endGroundSpd = v.groundSpeedMs;
      sp.endWaterSpd = v.waterSpeedMs;
      sp.endWake = v.wakeIntensity;
      sp.endRouteIdx = v.routeIndex;
      sp.endProg = v.edgeProgressM;
      sp.endDe = v.routeIndex < v.route.length ? v.route[v.routeIndex] : null;
      sp.edgeKind = v.state === 'underway' && sp.endDe ? sp.endDe.edge.kind : 'docked';

      const moved = Math.hypot(sp.endX - sp.startX, sp.endY - sp.startY);
      const dH = Math.abs(angleDiff(sp.endH, sp.startH));
      if (moved < 1e-6 && dH < 1e-6) {
        sp.mode = 0;
      } else if (
        sp.startDe !== null &&
        sp.endDe === sp.startDe &&
        sp.endRouteIdx === sp.startRouteIdx &&
        v.state === 'underway' &&
        !v.mergingOntoLane &&
        v.dockingTarget === null &&
        v.idleGlideTarget === null &&
        Math.abs(sp.endProg - sp.startProg) > 1e-4
      ) {
        const lat = this.starboardOf(sp.startDe);
        const p0 = this.net.sampleDirected(sp.startDe, sp.startProg, lat);
        const p1 = this.net.sampleDirected(sp.startDe, sp.endProg, lat);
        if (Math.hypot(p0.x - sp.startX, p0.y - sp.startY) < 0.05 && Math.hypot(p1.x - sp.endX, p1.y - sp.endY) < 0.05) {
          sp.mode = 1;
          sp.startLat = lat;
          sp.endLat = lat;
          // Guard against any sub-step longer than spec.maxSpeedMs * dtMove: an outside-bend polyline normal kink, or a
          // start or end up to 5 cm off the lane line (accepted above), which the first or last sub-step would make up
          // alone. So it checks straight edges and the centre line too: a gondola that entered a straight edge 2.6 cm
          // off its lane made the gap up in one sub-step, at 2.21 m/s against its 2.05 (seed 7, 11:38:29).
          const subCap = specFor(v.kind).maxSpeedMs * CONFIG.dtMove + 1e-4;
          let px = sp.startX;
          let py = sp.startY;
          for (let k = 1; k <= CONFIG.moveSubsteps; k += 1) {
            const f = k / CONFIG.moveSubsteps;
            const pk = k === CONFIG.moveSubsteps ? { x: sp.endX, y: sp.endY } : this.net.sampleDirected(sp.startDe, sp.startProg + (sp.endProg - sp.startProg) * f, lat);
            if (Math.hypot(pk.x - px, pk.y - py) > subCap) {
              sp.mode = 3;
              break;
            }
            px = pk.x;
            py = pk.y;
          }
        } else {
          sp.mode = 3;
        }
      } else if (
        sp.startDe !== null &&
        sp.endDe !== null &&
        sp.endRouteIdx === sp.startRouteIdx + 1 &&
        v.state === 'underway' &&
        !v.mergingOntoLane &&
        v.dockingTarget === null &&
        v.idleGlideTarget === null
      ) {
        const lat0 = this.starboardOf(sp.startDe);
        const lat1 = this.starboardOf(sp.endDe);
        const p0 = this.net.sampleDirected(sp.startDe, sp.startProg, lat0);
        const j0 = this.net.sampleDirected(sp.startDe, sp.startDe.edge.length, lat0);
        const j1 = this.net.sampleDirected(sp.endDe, 0, lat1);
        const p1 = this.net.sampleDirected(sp.endDe, sp.endProg, lat1);
        if (
          Math.hypot(p0.x - sp.startX, p0.y - sp.startY) < 0.05 &&
          Math.hypot(j1.x - j0.x, j1.y - j0.y) < 0.5 &&
          Math.hypot(p1.x - sp.endX, p1.y - sp.endY) < 0.05
        ) {
          sp.mode = 2;
          sp.startLat = lat0;
          sp.endLat = lat1;
          const subCap = specFor(v.kind).maxSpeedMs * CONFIG.dtMove + 1e-4;
          const seg0 = Math.max(0, sp.startDe.edge.length - sp.startProg);
          let px = sp.startX;
          let py = sp.startY;
          for (let k = 1; k <= CONFIG.moveSubsteps; k += 1) {
            const f = k / CONFIG.moveSubsteps;
            let pk: { x: number; y: number };
            if (k === CONFIG.moveSubsteps) {
              pk = { x: sp.endX, y: sp.endY };
            } else {
              const arc = (seg0 + sp.endProg) * f;
              pk =
                arc <= seg0
                  ? this.net.sampleDirected(sp.startDe, sp.startProg + arc, lat0)
                  : this.net.sampleDirected(sp.endDe, arc - seg0, lat1);
            }
            if (Math.hypot(pk.x - px, pk.y - py) > subCap) {
              sp.mode = 3;
              break;
            }
            px = pk.x;
            py = pk.y;
          }
        } else {
          sp.mode = 3;
        }
      } else {
        sp.mode = 3;
      }

      if (sp.mode !== 0) {
        v.x = sp.startX;
        v.y = sp.startY;
        v.heading = sp.startH;
        if (sp.mode === 1 || sp.mode === 2) {
          v.routeIndex = sp.startRouteIdx;
          v.edgeProgressM = sp.startProg;
        }
      }
    }
  }

  /** Advance all vessels one 10 Hz physical movement sub-step (dtMove = 0.1 s) along their verified canal curves/glides. */
  stepMove(substepIdx: number, timeS: number, dtMove: number, tide: TideSim, computeAttitude = true): void {
    const finalSub = substepIdx >= CONFIG.moveSubsteps - 1;
    if (finalSub) this.midSubstepActive = false;
    const frac = (substepIdx + 1) / CONFIG.moveSubsteps;
    for (let i = 0; i < this.vessels.length; i += 1) {
      const v = this.vessels[i];
      const sp = this.subPlans[i];
      if (!sp) continue;
      if (finalSub) {
        v.x = sp.endX;
        v.y = sp.endY;
        v.heading = sp.endH;
        v.heaveM = sp.endHeave;
        v.pitchRad = sp.endPitch;
        v.rollRad = sp.endRoll;
        v.groundSpeedMs = sp.endGroundSpd;
        v.waterSpeedMs = sp.endWaterSpd;
        v.wakeIntensity = sp.endWake;
        if ((sp.mode === 1 || sp.mode === 2) && sp.endRouteIdx < v.route.length && v.route[sp.endRouteIdx] === sp.endDe) {
          v.routeIndex = sp.endRouteIdx;
          v.edgeProgressM = sp.endProg;
        }
        continue;
      }
      if (sp.mode === 0 && !computeAttitude) continue;
      const prevSubX = v.x;
      const prevSubY = v.y;
      if (sp.mode === 1 && sp.startDe) {
        const sK = sp.startProg + (sp.endProg - sp.startProg) * frac;
        const pose = this.net.sampleDirected(sp.startDe, sK, sp.startLat);
        v.x = pose.x;
        v.y = pose.y;
        v.heading = lerpAngle(sp.startH, sp.endH, frac);
        v.edgeProgressM = sK;
      } else if (sp.mode === 2 && sp.startDe && sp.endDe) {
        const seg0 = Math.max(0, sp.startDe.edge.length - sp.startProg);
        const arc = (seg0 + sp.endProg) * frac;
        if (arc <= seg0) {
          const sK = sp.startProg + arc;
          const pose = this.net.sampleDirected(sp.startDe, sK, sp.startLat);
          v.x = pose.x;
          v.y = pose.y;
          if (sp.startRouteIdx < v.route.length && v.route[sp.startRouteIdx] === sp.startDe) {
            v.routeIndex = sp.startRouteIdx;
            v.edgeProgressM = sK;
          }
        } else {
          const sK = arc - seg0;
          const pose = this.net.sampleDirected(sp.endDe, sK, sp.endLat);
          v.x = pose.x;
          v.y = pose.y;
          if (sp.endRouteIdx < v.route.length && v.route[sp.endRouteIdx] === sp.endDe) {
            v.routeIndex = sp.endRouteIdx;
            v.edgeProgressM = sK;
          }
        }
        v.heading = lerpAngle(sp.startH, sp.endH, frac);
      } else if (sp.mode === 3) {
        v.x = sp.startX + (sp.endX - sp.startX) * frac;
        v.y = sp.startY + (sp.endY - sp.startY) * frac;
        v.heading = lerpAngle(sp.startH, sp.endH, frac);
      }
      if (computeAttitude) {
        const att = waveAttitude(v.kind, sp.edgeKind, tide.waveHeightM, timeS, v.id, sp.endWaterSpd);
        v.heaveM = att.heaveM;
        v.pitchRad = att.pitchRad;
        v.rollRad = att.rollRad;
      }
      v.groundSpeedMs = sp.mode === 0 ? 0 : Math.hypot(v.x - prevSubX, v.y - prevSubY) / dtMove;
      v.waterSpeedMs = sp.endWaterSpd;
      v.wakeIntensity = sp.endWake;
    }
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
      this.startBerthGlide(v, lagoonLevelM);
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
    this.startBerthGlide(v, lagoonLevelM);
    v.dwellRemainingS = 30;
  }

  /** F37/R19: Reverse a stalled single-direction rio convoy in place onto `revDe` (0.00 m jump, identical spacing)
   *  to break opposing standoffs or parked-craft junction deadlocks without collisions. */
  private reverseStalledRioConvoy(
    v: Vessel,
    de: DirectedEdge,
    toZone: number,
    lagoonLevelM: number,
    allowLeadJunction = false,
  ): boolean {
    const curLock = this.rioLocks.get(de.edgeId);
    const revDe = (this.net.adj[de.to] ?? []).find((a) => a.edgeId === de.edgeId && a.reversed !== de.reversed);
    if (!revDe || !this.isSingleDir(de.edge)) return false;
    const convoyIds = curLock ? [...curLock.holders] : [v.id];
    const convoy: Vessel[] = [];
    if (!convoyIds.includes(v.id)) return false;
    for (const cid of convoyIds) {
      const hv = this.vesselById.get(cid);
      const zoneOk = hv !== undefined && (hv.heldJunctionZone === -1 || (allowLeadJunction && hv.id === v.id));
      if (!hv || hv.state !== 'underway' || hv.routeIndex >= hv.route.length || !zoneOk) {
        return false;
      }
      const hDe = hv.route[hv.routeIndex];
      if (hDe.edgeId !== de.edgeId || hDe.reversed !== de.reversed) return false;
      convoy.push(hv);
    }
    if (convoy.length === 0) return false;
    const backClosed = new Set(this.closedEdges);
    backClosed.add(de.edgeId);
    for (const hv of convoy) {
      this.releaseRioLock(hv);
      this.releaseJunction(hv);
      if (toZone !== -1) this.removeJunctionWaiter(hv, toZone);
    }
    for (const hv of convoy) {
      const hSpec = specFor(hv.kind);
      const revS = clamp(de.edge.length - hv.edgeProgressM, 0, de.edge.length);
      const backEnd = hv.route[hv.route.length - 1]?.to ?? de.from;
      let backTail = this.net.findRoute(de.from, backEnd, {
        airDraftM: hSpec.airDraftM,
        beamM: hSpec.beamM,
        lagoonLevelM,
        preferWide: true,
        closedEdges: backClosed,
      });
      if (!backTail && hv.kind === 'gondola') {
        const stazio = this.net.stazioById.get(hv.homeId);
        if (stazio) {
          backTail = this.net.findRoute(de.from, stazio.canalNode, {
            airDraftM: hSpec.airDraftM,
            beamM: hSpec.beamM,
            lagoonLevelM,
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
      // Never spin 180° in place through an adjacent vessel's 60 Hz interpolated hull (R21): if the swept turn
      // overlaps any nearby craft, keep current heading and back astern until clear via the underway turn guard!
      let canTurnInPlace = true;
      for (const other of this.vessels) {
        if (other.id === hv.id) continue;
        if (this.sweptHullsOverlap(hv, hv.x, hv.y, rPose.heading, other, 0.08)) {
          canTurnInPlace = false;
          break;
        }
      }
      if (canTurnInPlace) {
        hv.heading = rPose.heading;
      }
      hv.waterSpeedMs = 0;
      hv.groundSpeedMs = 0;
      hv.wakeIntensity = 0;
      hv.yieldingTo = -1;
      hv.yieldSeconds = 0;
      hv.waitSeconds = 0;
      hv.stallSeconds = 0;
      this.totalBridgeReroutes += 1;
    }
    return true;
  }

  /** Break the rio-mouth wait-for cycle: `v` (underway) sits at the start node of single-direction `route[routeIndex]`, not yet
   *  moved onto it, and yields to `parked`, a docked craft with a route or a craft waiting at its start node to enter a rio,
   *  which can only depart through the junction zone or the rio lock `v` holds. `v` waits for `parked` to move and `parked`
   *  waits for what `v` holds, so neither ever moves. Node 230 at the foot of Rio de la Veste: a tide-closed onward rio turns
   *  a gondola back up the rio it came down, beside a gondola already waiting to go up it; swinging round sweeps that one,
   *  and no smaller turn stays in open water. The R19 reversal does not help there: it flips `v` back onto the rio it came
   *  down, and the closed arm turns it straight back at the node. `v` hands the zone and the rio lock over and waits at the
   *  mouth as `waiting-rio` (in a pocket if one is free), keeping its route, rider and booking and carrying the time it has
   *  been held into `waitSeconds` so the wait stays counted. From there both leave like any rio waiters, through the zone's
   *  FIFO: whichever of the two blocks the other's entry goes first (see `canEnterExit`), `v` by a merge that may start
   *  stern first, carrying on stern first along the lane until it can swing clear (the underway mover's alternatives). */
  private pullOverAtRioMouth(v: Vessel, parked: Vessel): boolean {
    if (v.state !== 'underway' || v.mergingOntoLane || v.routeIndex >= v.route.length || v.edgeProgressM > 1.0) return false;
    const de = v.route[v.routeIndex];
    if (!this.isSingleDir(de.edge) || v.nodeId !== de.from) return false;
    if (!this.parkedNeedsWhatItHolds(parked, v)) return false;
    v.state = 'waiting-rio';
    v.edgeProgressM = 0;
    this.placeAtWaitingPocket(v);
    this.releaseJunction(v);
    this.releaseRioLock(v);
    v.waterSpeedMs = 0;
    v.groundSpeedMs = 0;
    v.wakeIntensity = 0;
    v.waitSeconds = Math.max(v.waitSeconds, v.yieldSeconds, v.stallSeconds);
    if (v.waitSeconds > this.maxWaitSeconds) this.maxWaitSeconds = v.waitSeconds;
    v.yieldingTo = -1;
    v.yieldSeconds = 0;
    return true;
  }

  /** True when `parked`, a docked craft with a route or a craft waiting at its start node to enter a rio, can only leave
   *  through the junction zone or the rio lock that `holder` holds: the wait-for edge that closes the rio-mouth cycle when
   *  `holder` in turn yields to `parked`. */
  private parkedNeedsWhatItHolds(parked: Vessel, holder: Vessel): boolean {
    if (parked.state !== 'docked' && !(parked.state === 'waiting-rio' && parked.edgeProgressM <= 0.1)) return false;
    const rest = parked.state === 'docked' ? parked.route : parked.route.slice(parked.routeIndex);
    if (rest.length === 0) return false;
    if (holder.heldRioEdge !== -1 && rest[0].edgeId === holder.heldRioEdge) return true;
    return holder.heldJunctionZone !== -1 && this.launchJunctionFor(parked, rest).zoneId === holder.heldJunctionZone;
  }

  /** True when `v` is a vaporetto whose pier sits at the end of `spur`, a two-way approach listed in
   *  `CONFIG.marine.approachBerthPiers`: it crosses the junction at the approach's foot without its berth and takes the
   *  berth on the approach itself (the last-edge hold-off), so the berth is held only for the last 42 m, the call and the
   *  departure, and a boat waiting for it waits beside the approach, clear of the junction, needing no junction to go on. */
  private takesBerthOnApproach(v: Vessel, spur: DirectedEdge): boolean {
    if (v.kind !== 'vaporetto' || this.isSingleDir(spur.edge)) return false;
    const pier = this.net.pierById.get(v.stopIds[v.stopCursor]);
    return pier !== undefined && spur.to === pier.canalNode && (CONFIG.marine.approachBerthPiers as readonly string[]).includes(pier.id);
  }

  private berthForVessel(v: Vessel): { key: string; cap: number } | null {
    if (v.kind === 'vaporetto') {
      const pierId = v.stopIds[v.stopCursor];
      const pier = this.net.pierById.get(pierId);
      if (!pier) return null;
      const pierSlots = (this.berthSlotsByNode.get(pier.canalNode) ?? []).filter((s) => s.role === 'pier').length;
      return { key: `pier:${pier.id}`, cap: pierSlots > 0 ? Math.min(pier.berths, pierSlots) : pier.berths };
    }
    if ((v.kind === 'cargoBarge' || v.kind === 'wasteBarge') && v.targetWharfId) {
      const w = this.net.wharfById.get(v.targetWharfId);
      return w ? { key: `wharf:${w.id}`, cap: w.berths } : null;
    }
    return null;
  }

  private finishVaporettoBoarding(v: Vessel, pierId: string): void {
    // Hard F0 invariant: NEVER board, alight, or credit an ACTV stop while mid-glide or > 8.40 m
    // from the rendered pontoon deck measured on the actual tapered 3D vaporetto hull!
    if (v.idleGlideTarget !== null) return;
    const pt = this.pontoonByPierId.get(pierId);
    if (pt) {
      const hullGap = vaporettoHullPontoonDistance(v.x, v.y, v.heading, pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
      if (hullGap > 8.4) return;
    }
    const lineKey = v.line ?? '1';
    v.stopsCompleted += 1;
    this.totalStopsCompleted += 1;
    this.totalActvCompletedCalls += 1;
    this.actvCompletedByLine.set(lineKey, (this.actvCompletedByLine.get(lineKey) ?? 0) + 1);
    this.lastActvCallSecByLine.set(lineKey, this.lastSecondsOfDay);
    this.cb.onVaporettoDock?.(v, pierId);
    // Adjust ONLY ambient commuters, strictly preserving trackedPassengerIds manifest!
    const maxAmbient = Math.max(0, v.maxPassengers - v.trackedPassengerIds.size);
    const delta = this.rng.int(-14, 16);
    v.ambientPassengers = clamp(v.ambientPassengers + delta, Math.min(8, maxAmbient), maxAmbient);
    v.passengers = v.trackedPassengerIds.size + v.ambientPassengers;
  }

  private completeArrival(v: Vessel, secondsOfDay: number, lagoonLevelM: number, alreadyMoored = false): void {
    this.releaseRioLock(v);
    this.releaseJunction(v);
    v.dockingTarget = null;
    v.dockingDetour = null;
    v.dockingBlockedTicks = 0;
    v.dockingElapsedS = 0;
    if (v.kind !== 'vaporetto') {
      v.stopsCompleted += 1;
      this.totalStopsCompleted += 1;
    }
    // Preserve truthful groundSpeedMs on the final docking-approach arrival tick (zeroed automatically on next docked tick)
    if (!alreadyMoored) {
      v.waterSpeedMs = 0;
      v.groundSpeedMs = 0;
    }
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
      v.state = 'docked';
      if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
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
      if (v.idleGlideTarget === null) {
        v.pendingDockPierId = null;
        this.finishVaporettoBoarding(v, pierId);
      } else {
        // Defer passenger boarding/alighting & ACTV stop credit until berth glide brings hull alongside the pontoon (F0)!
        v.pendingDockPierId = pierId;
      }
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
            this.releaseBerthSlot(v);
            v.activeFareEur = 0;
            v.route = toShore;
            v.routeIndex = 0;
            v.edgeProgressM = 0;
            v.state = 'underway';
            return;
          }
          v.state = 'docked';
          if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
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
      const homeStDone = this.net.stazioById.get(v.homeId);
      const atHomeDone = !homeStDone || v.nodeId === homeStDone.canalNode;
      v.state = 'docked';
      if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
      v.dwellRemainingS = atHomeDone ? CONFIG.marine.classes.gondola.dwellSeconds + this.rng.range(10, 40) : 2;
      return;
    }

    if (v.kind === 'traghetto') {
      v.state = 'docked';
      if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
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
            this.launchOntoLane(v, pose, 1, [pose], 0);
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
        if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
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
      if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
      v.dwellRemainingS = CONFIG.marine.classes.waterTaxi.dwellSeconds;
      return;
    }

    if (v.kind === 'cargoBarge') {
      if (v.cargoPhase === 'to-origin' && v.originWharfId && v.stagedOrders.length > 0) {
        // Arrived at wholesale origin wharf: load crates ONLY once physically moored within 6.0 m of an active `wharf` slot!
        const origin = this.net.wharfById.get(v.originWharfId);
        const onPhysicalWharf = !this.hasTerrainIndex || (alreadyMoored && this.isPhysicallyAtWharfSlot(v, origin));
        v.state = 'docked';
        if (onPhysicalWharf && v.heldBerthKey === `wharf:${v.originWharfId}`) {
          this.loadStagedOrdersAtOrigin(v, v.originWharfId, v.stagedOrders);
          v.cargoPhase = 'to-dest';
          v.dwellRemainingS = Math.min(60, v.cargoCrates * 4);
        } else {
          // Defer loading until the berth glide finishes on a physical `wharf` slot (never load from overflow/offshore!)
          this.startBerthGlide(v, lagoonLevelM);
          if (this.isPhysicallyAtWharfSlot(v, origin) && v.heldBerthKey === `wharf:${v.originWharfId}`) {
            this.loadStagedOrdersAtOrigin(v, v.originWharfId, v.stagedOrders);
            v.cargoPhase = 'to-dest';
            v.dwellRemainingS = Math.min(60, v.cargoCrates * 4);
          } else {
            v.dwellRemainingS = 6;
          }
        }
        return;
      }
      if (v.cargoPhase === 'to-dest' && v.cargoCrates > 0 && v.destWharfId) {
        // Arrived at destination wharf: unload & spawn porter tasks ONLY once physically moored within 6.0 m of a `wharf` slot!
        const dest = this.net.wharfById.get(v.destWharfId);
        const destKey = `wharf:${v.destWharfId}`;
        if (dest && v.heldBerthKey !== destKey) this.tryAcquireBerth(v, destKey, dest.berths);
        const onPhysicalWharf = !this.hasTerrainIndex || (alreadyMoored && this.isPhysicallyAtWharfSlot(v, dest));
        v.state = 'docked';
        if (onPhysicalWharf && v.heldBerthKey === destKey) {
          this.deliverCargoAtDest(v, v.destWharfId);
        } else {
          // Defer delivery until the berth glide finishes on a physical `wharf` slot (never deliver offshore!)
          this.startBerthGlide(v, lagoonLevelM);
          if (this.isPhysicallyAtWharfSlot(v, dest) && v.heldBerthKey === destKey) {
            this.deliverCargoAtDest(v, v.destWharfId);
          } else {
            v.dwellRemainingS = 6;
          }
        }
        return;
      }
      v.cargoPhase = 'idle';
      v.state = 'docked';
      if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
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
        if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
        v.dwellRemainingS = take > 0 ? Math.min(120, take * CONFIG.marine.classes.wasteBarge.loadSecondsPerBin) : 5;
      } else {
        const hauled = v.wasteBins;
        this.totalWasteBinsHauled += hauled;
        if (hauled > 0 && v.targetWharfId) this.cb.onWasteCollected?.(v, v.targetWharfId, hauled);
        v.wasteBins = 0;
        v.state = 'docked';
        if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
        v.dwellRemainingS = 40;
      }
      return;
    }

    v.state = 'docked';
    if (!alreadyMoored) this.startBerthGlide(v, lagoonLevelM);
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
      this.rng.checksum() ^
      Math.imul(this.fineRng.checksum(), 1597334677)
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
      // F39: Hash full future ACTV stop itinerary, direction, berth slot (exact float64), merge trajectory & service-clock state
      h = Math.imul(
        h ^
          (v.direction + 2) ^
          (v.scheduledLegPending ? 0x9e3779b1 : 0) ^
          (v.mergingOntoLane ? 0x85ebca6b : 0) ^
          (v.mergeCommitted ? 0xc2b2ae35 : 0) ^
          Math.imul(v.mergeBlockedTicks + 3, 2246822519),
        1597334677,
      ) >>> 0;
      if (v.pendingDockPierId !== null) {
        h = Math.imul(h ^ (v.pendingDockPierId.length + 0x517cc1b7), 2654435761) >>> 0;
        for (let ci = 0; ci < v.pendingDockPierId.length; ci += 1) {
          h = Math.imul(h ^ (v.pendingDockPierId.charCodeAt(ci) + ci * 131 + 1), 16777619) >>> 0;
        }
      }
      HASH_F64[0] = v.berthSlotId;
      h = Math.imul(h ^ HASH_U32[0], 668265263) >>> 0;
      h = Math.imul(h ^ HASH_U32[1], 2246822519) >>> 0;
      HASH_F64[0] = v.mergeTargetS;
      h = Math.imul(h ^ HASH_U32[0], 2654435761) >>> 0;
      h = Math.imul(h ^ HASH_U32[1], 1597334677) >>> 0;
      for (let wi = 0; wi < v.mergeWaypoints.length; wi += 1) {
        const wp = v.mergeWaypoints[wi];
        HASH_F64[0] = wp.x;
        h = Math.imul(h ^ HASH_U32[0], 668265263) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2654435761) >>> 0;
        HASH_F64[0] = wp.y;
        h = Math.imul(h ^ HASH_U32[0], 1597334677) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2246822519) >>> 0;
        HASH_F64[0] = wp.heading;
        h = Math.imul(h ^ HASH_U32[0], 3266489917) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 83492791) >>> 0;
      }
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
      if (v.dockingTarget) {
        h = Math.imul(h ^ Math.imul(v.dockingBlockedTicks + 5, 1597334677) ^ Math.imul(Math.round(v.dockingElapsedS) + 11, 2246822519), 2654435761) >>> 0;
        HASH_F64[0] = v.dockingTarget.x;
        h = Math.imul(h ^ HASH_U32[0], 668265263) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2654435761) >>> 0;
        HASH_F64[0] = v.dockingTarget.y;
        h = Math.imul(h ^ HASH_U32[0], 1597334677) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2246822519) >>> 0;
        HASH_F64[0] = v.dockingTarget.heading;
        h = Math.imul(h ^ HASH_U32[0], 3266489917) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 83492791) >>> 0;
      }
      if (v.dockingDetour) {
        HASH_F64[0] = v.dockingDetour.x;
        h = Math.imul(h ^ HASH_U32[0], 668265263) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2654435761) >>> 0;
        HASH_F64[0] = v.dockingDetour.y;
        h = Math.imul(h ^ HASH_U32[0], 1597334677) >>> 0;
        h = Math.imul(h ^ HASH_U32[1], 2246822519) >>> 0;
        HASH_F64[0] = v.dockingDetour.heading;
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
