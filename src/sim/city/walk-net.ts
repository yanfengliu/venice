// Walkable Venetian street & bridge network: indexed adjacency, tide-keyed A* route caching,
// order-independent per-edge pedestrian density tracking, shared bridge/passerelle elevations
// and Acqua Alta flooding speed/cost penalties.

import { bridgeArchOffset, hypot2 } from '../../shared/geo.ts';
import type { StreetEdge, Streets } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { crowdSpeedFactor } from '../behaviour/crowd.ts';
import { CONFIG } from '../config.ts';

/** `slopeOnEdge` measures the rise over this far either side of the point (m): a step's height shows over a pace. */
const SLOPE_SPAN_M = 0.25;

export interface WalkAdjEdge {
  edgeIdx: number;
  to: number;
  edge: StreetEdge;
}

/** Raised timber passerelle walkway elevation (must match src/render/static/ground.ts DECK_H). */
export const PASSERELLE_DECK_M = 1.48;

/** Returned by `WalkNet.findPathDeferred` for a route whose search has been put off (compare by identity). */
export const DEFERRED_PATH = Object.freeze([]) as unknown as number[];

export class WalkNet {
  readonly streets: Streets;
  readonly nodeCount: number;
  readonly adj: readonly (readonly WalkAdjEdge[])[];
  /** Number of active walkers currently occupying each edge (snapshotted before movement each tick). */
  readonly edgeOccupancy: Int32Array;
  /** Connected component ID per node so we know instantly if a destination needs a boat. */
  readonly component: Int32Array;
  /** Real rendered bridge index matched to each street bridge edge (-1 when outside any rendered bridge, F20). */
  readonly edgeBridgeIdx: Int32Array;
  readonly edgeBridgeBaseZ: Float32Array;
  /** Optional secondary bridge indices when an approach edge touches bridge ends at both vertices. */
  private readonly edgeExtraBridges = new Map<number, number[]>();
  private readonly bridgeGrid = new Map<string, number[]>();
  private readonly bridgeBaseZ: Float32Array;
  /** Precomputed walking surface elevation per node: max of ground elevation and incident bridge-edge elevations (F41). */
  private readonly nodeSurfaceZ: Float32Array;
  /** Sorted unique street flood thresholds (`edge.elevation + 0.04`) for exact threshold-regime cache keying (F17). */
  private readonly floodThresholds: Float64Array;
  /** Lowest exact flood threshold (`edge.elevation + 0.04`) of any non-bridge edge; at or below it no edge is flooded
   *  (-Infinity when a threshold is not a number, so nothing is ever assumed dry). */
  readonly minFloodThresholdM: number;
  /** Route cache keyed by `((tideRegime * 2 + passBit) * nodeCount + start) * nodeCount + end` (one key per query). */
  private readonly routeCache = new Map<number, number[] | null>();
  /** Flat copies of `adj` (same per-node order), node coordinates and per-edge flood data, so A* reads typed arrays only. */
  private readonly adjStart: Int32Array;
  private readonly adjTo: Int32Array;
  private readonly adjEdge: Int32Array;
  private readonly adjLen: Float64Array;
  private readonly nodeX: Float64Array;
  private readonly nodeY: Float64Array;
  /** `edge.elevation + 0.04`, or +Infinity for bridges (which never flood). */
  private readonly edgeFloodThr: Float64Array;
  private readonly edgePasserella: Uint8Array;
  /** True when every edge length is a number >= 0 and every node coordinate is finite, so no A* priority is NaN. */
  private readonly orderedCosts: boolean;
  /** Zero-allocation stamped A* scratch buffers reused across findPath calls (R22). */
  private readonly aStarDist: Float64Array;
  private readonly aStarPrevNode: Int32Array;
  private readonly aStarPrevEdge: Int32Array;
  private readonly aStarSeenStamp: Int32Array;
  private readonly aStarClosedStamp: Int32Array;
  private aStarHeapN: Int32Array;
  private aStarHeapF: Float64Array;
  private aStarStamp = 0;

  constructor(streets: Streets) {
    this.streets = streets;
    this.nodeCount = streets.nodes.length / 3;
    const adj: WalkAdjEdge[][] = Array.from({ length: this.nodeCount }, () => []);
    const threshSet = new Set<number>();
    streets.edges.forEach((edge, edgeIdx) => {
      adj[edge.a].push({ edgeIdx, to: edge.b, edge });
      adj[edge.b].push({ edgeIdx, to: edge.a, edge });
      if (edge.kind !== 'bridge') threshSet.add(Math.round((edge.elevation + 0.04) * 10_000) / 10_000);
    });
    this.floodThresholds = Float64Array.from([...threshSet].sort((a, b) => a - b));
    this.adj = adj;
    const edgeCount = streets.edges.length;
    this.edgeFloodThr = new Float64Array(edgeCount);
    this.edgePasserella = new Uint8Array(edgeCount);
    let minThr = Infinity;
    for (let ei = 0; ei < edgeCount; ei += 1) {
      const edge = streets.edges[ei];
      this.edgePasserella[ei] = edge.passerella ? 1 : 0;
      if (edge.kind === 'bridge') {
        this.edgeFloodThr[ei] = Infinity;
        continue;
      }
      const thr = edge.elevation + 0.04;
      this.edgeFloodThr[ei] = thr;
      if (thr < minThr) minThr = thr;
      else if (!(thr >= minThr)) minThr = -Infinity;
    }
    this.minFloodThresholdM = minThr;
    this.adjStart = new Int32Array(this.nodeCount + 1);
    this.adjTo = new Int32Array(edgeCount * 2);
    this.adjEdge = new Int32Array(edgeCount * 2);
    this.adjLen = new Float64Array(edgeCount * 2);
    let adjCursor = 0;
    for (let ni = 0; ni < this.nodeCount; ni += 1) {
      this.adjStart[ni] = adjCursor;
      const list = adj[ni];
      for (let k = 0; k < list.length; k += 1) {
        this.adjTo[adjCursor] = list[k].to;
        this.adjEdge[adjCursor] = list[k].edgeIdx;
        this.adjLen[adjCursor] = list[k].edge.length;
        adjCursor += 1;
      }
    }
    this.adjStart[this.nodeCount] = adjCursor;
    this.nodeX = new Float64Array(this.nodeCount);
    this.nodeY = new Float64Array(this.nodeCount);
    let ordered = true;
    for (let ni = 0; ni < this.nodeCount; ni += 1) {
      this.nodeX[ni] = streets.nodes[ni * 3];
      this.nodeY[ni] = streets.nodes[ni * 3 + 1];
      if (!Number.isFinite(this.nodeX[ni]) || !Number.isFinite(this.nodeY[ni])) ordered = false;
    }
    for (let k = 0; k < adjCursor; k += 1) {
      if (!(this.adjLen[k] >= 0)) ordered = false;
    }
    this.orderedCosts = ordered;
    this.edgeOccupancy = new Int32Array(streets.edges.length);
    this.aStarDist = new Float64Array(this.nodeCount);
    this.aStarPrevNode = new Int32Array(this.nodeCount);
    this.aStarPrevEdge = new Int32Array(this.nodeCount);
    this.aStarSeenStamp = new Int32Array(this.nodeCount);
    this.aStarClosedStamp = new Int32Array(this.nodeCount);
    const initHeapCap = Math.max(256, this.nodeCount * 2);
    this.aStarHeapN = new Int32Array(initHeapCap);
    this.aStarHeapF = new Float64Array(initHeapCap);

    // Spatial-index ALL rendered BridgeData spans (cell = 32 m) so `elevationOnEdge` elevates ANY
    // walking edge (`bridge`, `calle`, or `campo`) passing across a rendered bridge deck (F20, F41)!
    this.bridgeBaseZ = new Float32Array(streets.bridges.length);
    for (let bi = 0; bi < streets.bridges.length; bi += 1) {
      const br = streets.bridges[bi];
      this.bridgeBaseZ[bi] = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
      const pad = br.width * 0.5 + 1.0;
      const gx0 = Math.floor((Math.min(br.x0, br.x1) - pad) / 32);
      const gx1 = Math.floor((Math.max(br.x0, br.x1) + pad) / 32);
      const gy0 = Math.floor((Math.min(br.y0, br.y1) - pad) / 32);
      const gy1 = Math.floor((Math.max(br.y0, br.y1) + pad) / 32);
      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const k = `${gx},${gy}`;
          let arr = this.bridgeGrid.get(k);
          if (!arr) {
            arr = [];
            this.bridgeGrid.set(k, arr);
          }
          arr.push(bi);
        }
      }
    }

    // Pass 1: Match every explicit `bridge` edge to its rendered BridgeData span (F20).
    this.edgeBridgeIdx = new Int32Array(streets.edges.length).fill(-1);
    this.edgeBridgeBaseZ = new Float32Array(streets.edges.length);
    const bridgeDeckInfo = (bi: number, px: number, py: number): { z: number; u: number } | null => {
      const br = streets.bridges[bi];
      const dx = br.x1 - br.x0;
      const dy = br.y1 - br.y0;
      const len2 = dx * dx + dy * dy;
      if (len2 < 1) return null;
      const u = ((px - br.x0) * dx + (py - br.y0) * dy) / len2;
      if (u < -1e-4 || u > 1 + 1e-4) return null;
      const uc = u < 0 ? 0 : u > 1 ? 1 : u;
      const cx = br.x0 + dx * uc;
      const cy = br.y0 + dy * uc;
      if (Math.hypot(px - cx, py - cy) > br.width * 0.5 + 0.05) return null;
      return { z: this.bridgeBaseZ[bi] + 0.25 + bridgeArchOffset(uc, br.arch), u: uc };
    };
    const bridgeDeckAt = (bi: number, px: number, py: number): number => bridgeDeckInfo(bi, px, py)?.z ?? -Infinity;
    const matchExplicitBridge = (ax: number, ay: number, bx: number, by: number): number => {
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
      let bestBi = -1;
      let bestPerp = Infinity;
      for (let bi = 0; bi < streets.bridges.length; bi += 1) {
        const br = streets.bridges[bi];
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len2 = dx * dx + dy * dy;
        if (len2 < 1) continue;
        const um = ((mx - br.x0) * dx + (my - br.y0) * dy) / len2;
        if (um < -0.1 || um > 1.1) continue;
        const cx = br.x0 + dx * um;
        const cy = br.y0 + dy * um;
        const perp = Math.hypot(mx - cx, my - cy);
        if (perp <= br.width * 0.5 + 4.0 && perp < bestPerp) {
          bestPerp = perp;
          bestBi = bi;
        }
      }
      return bestBi;
    };
    for (let i = 0; i < streets.edges.length; i += 1) {
      const e = streets.edges[i];
      if (e.kind !== 'bridge') continue;
      const bi = matchExplicitBridge(this.x(e.a), this.y(e.a), this.x(e.b), this.y(e.b));
      if (bi !== -1) {
        this.edgeBridgeIdx[i] = bi;
        this.edgeBridgeBaseZ[i] = this.bridgeBaseZ[bi];
      }
    }

    // Pass 2: Match ground approach-ramp edges to an incident explicit bridge `bi` ONLY when walking from the
    // non-bridge end onto `bi` enters smoothly through the bridge foot without creating a vertical cliff at an
    // underpass or overlapping higher bridge!
    const incidentExplicitBridges = (node: number): Set<number> => {
      const s = new Set<number>();
      for (const a of adj[node]) {
        if (a.edge.kind === 'bridge' && this.edgeBridgeIdx[a.edgeIdx] !== -1) {
          s.add(this.edgeBridgeIdx[a.edgeIdx]);
        }
      }
      return s;
    };
    for (let i = 0; i < streets.edges.length; i += 1) {
      if (this.edgeBridgeIdx[i] !== -1) continue;
      const e = streets.edges[i];
      const incA = incidentExplicitBridges(e.a);
      const incB = incidentExplicitBridges(e.b);
      if (incA.size === 0 && incB.size === 0) continue;
      const ax = this.x(e.a);
      const ay = this.y(e.a);
      const bx = this.x(e.b);
      const by = this.y(e.b);
      const rawA = this.rawElev(e.a);
      const rawB = this.rawElev(e.b);
      const candidates = new Set<number>([...incA, ...incB]);
      const accepted: number[] = [];
      for (const bi of candidates) {
        const onA = incA.has(bi);
        const onB = incB.has(bi);
        const zA = bridgeDeckAt(bi, ax, ay);
        const zB = bridgeDeckAt(bi, bx, by);
        // Reject if either endpoint NOT on this bridge sits beneath a high mid-span arch (> 0.55 m cliff)!
        if (!onA && zA > rawA + 0.55) continue;
        if (!onB && zB > rawB + 0.55) continue;
        // Must actually touch the bridge deck on the connected side
        const touchesBridge = (onA && zA > rawA + 0.05) || (onB && zB > rawB + 0.05);
        if (!touchesBridge) continue;
        // Verify smooth entry onto `bi`'s footprint along the edge: allow end-foot entries (u near 0 or 1),
        // reject sideways mid-span parapet cliffs (> 0.55 m jump where u is well inside (0.12, 0.88))!
        const steps = Math.max(8, Math.ceil(e.length / 0.15));
        let prevInfo = bridgeDeckInfo(bi, ax, ay);
        let cliff = false;
        for (let st = 1; st <= steps; st += 1) {
          const t = st / steps;
          const px = ax + (bx - ax) * t;
          const py = ay + (by - ay) * t;
          const rawZ = rawA + (rawB - rawA) * t;
          const info = bridgeDeckInfo(bi, px, py);
          if (info && !prevInfo) {
            const isEndEntry = info.u <= 0.06 || info.u >= 0.94;
            const limit = isEndEntry ? 0.75 : 0.45;
            if (info.z - rawZ > limit) {
              cliff = true;
              break;
            }
          }
          if (!info && prevInfo) {
            const pt = (st - 1) / steps;
            const prevRaw = rawA + (rawB - rawA) * pt;
            const isEndExit = prevInfo.u <= 0.06 || prevInfo.u >= 0.94;
            const limit = isEndExit ? 0.75 : 0.45;
            if (prevInfo.z - prevRaw > limit) {
              cliff = true;
              break;
            }
          }
          prevInfo = info;
        }
        if (cliff) continue;
        accepted.push(bi);
      }
      if (accepted.length > 0) {
        this.edgeBridgeIdx[i] = accepted[0];
        this.edgeBridgeBaseZ[i] = this.bridgeBaseZ[accepted[0]];
        if (accepted.length > 1) this.edgeExtraBridges.set(i, accepted.slice(1));
      }
    }

    // Precompute exact walking surface elevation at every node strictly from its matched incident edges
    // (never snapping ground-level underpasses or lower overlapping bridges up onto a +5 m overpass!).
    this.nodeSurfaceZ = new Float32Array(this.nodeCount);
    for (let i = 0; i < this.nodeCount; i += 1) {
      let best = streets.nodes[i * 3 + 2];
      for (const a of adj[i]) {
        const t = a.edge.a === i ? 0 : 1;
        const ez = this.elevationOnEdge(a.edgeIdx, t, false);
        if (ez > best) best = ez;
      }
      this.nodeSurfaceZ[i] = best;
    }

    // Precompute connected components for instant reachability checks
    this.component = new Int32Array(this.nodeCount).fill(-1);
    let compId = 0;
    for (let i = 0; i < this.nodeCount; i += 1) {
      if (this.component[i] !== -1) continue;
      const q = [i];
      this.component[i] = compId;
      for (let h = 0; h < q.length; h += 1) {
        for (const e of adj[q[h]]) {
          if (this.component[e.to] === -1) {
            this.component[e.to] = compId;
            q.push(e.to);
          }
        }
      }
      compId += 1;
    }
  }

  x(node: number): number {
    return this.streets.nodes[node * 3];
  }

  y(node: number): number {
    return this.streets.nodes[node * 3 + 1];
  }

  private rawElev(node: number): number {
    return this.streets.nodes[node * 3 + 2];
  }

  elev(node: number): number {
    return this.nodeSurfaceZ[node];
  }

  sameIsland(a: number, b: number): boolean {
    return this.component[a] === this.component[b];
  }

  clearOccupancy(): void {
    this.edgeOccupancy.fill(0);
  }

  addOccupancy(edgeIdx: number): void {
    if (edgeIdx >= 0 && edgeIdx < this.edgeOccupancy.length) this.edgeOccupancy[edgeIdx] += 1;
  }

  /** Whether edge `edgeIdx` has unprotected standing Acqua Alta water at current tide. */
  isEdgeUnprotectedFlood(edgeIdx: number, lagoonLevelM: number, passerelleDeployed: boolean): boolean {
    const edge = this.streets.edges[edgeIdx];
    if (edge.kind === 'bridge') return false;
    if (lagoonLevelM <= edge.elevation + 0.04) return false;
    return !(passerelleDeployed && edge.passerella);
  }

  /** Whether any link along `path` has unprotected standing water at current tide. */
  pathHasUnprotectedFlood(path: readonly number[], lagoonLevelM: number, passerelleDeployed: boolean): boolean {
    for (let i = 0; i < path.length; i += 1) {
      if (this.isEdgeUnprotectedFlood(path[i], lagoonLevelM, passerelleDeployed)) return true;
    }
    return false;
  }

  /** Effective speed multiplier along an edge given crowding, Acqua Alta, passerelle and handcart load. */
  speedMultiplier(edgeIdx: number, lagoonLevelM: number, passerelleDeployed: boolean, isPorter: boolean): number {
    const edge = this.streets.edges[edgeIdx];
    let mult = 1.0;

    // Greenshields/Fruin pedestrian density slowing on narrow alleys and bridges
    const areaM2 = Math.max(4, edge.length * edge.width);
    const density = this.edgeOccupancy[edgeIdx] / areaM2;
    mult *= crowdSpeedFactor(density, CONFIG.people.crowdSlowDensity, CONFIG.people.crowdJamDensity);

    // Stepped Venetian bridges slow loaded handcart porters significantly
    if (isPorter && (edge.kind === 'bridge' || edge.kind === 'steps')) {
      mult *= CONFIG.people.porterBridgeFactor;
    } else if (edge.kind === 'bridge' || edge.kind === 'steps') {
      mult *= 0.85;
    }

    // Acqua Alta flooding: wading slows walkers unless raised passerelle are deployed on this link
    if (this.isEdgeUnprotectedFlood(edgeIdx, lagoonLevelM, passerelleDeployed)) {
      mult *= CONFIG.people.floodWadeFactor;
    }

    return mult;
  }

  /** Fast complete A* path returning sequence of edge indices from startNode to endNode (or null if disconnected).
   *  Cache key includes the exact flood-threshold regime and passerelle state so Acqua Alta costs never go stale. */
  findPath(
    startNode: number,
    endNode: number,
    avoidFlood = false,
    lagoonLevelM = 0.35,
    passerelleDeployed = false,
  ): number[] | null {
    if (startNode === endNode) return [];
    if (!this.sameIsland(startNode, endNode)) return null;

    // Exact flood-threshold regime index: binary-search how many street edge flood thresholds lie strictly
    // below `lagoonLevelM` so crossing ANY edge's exact flood threshold ALWAYS invalidates the cache (F17)!
    let tideRegime = 0;
    if (avoidFlood && lagoonLevelM > 0.78) {
      let lo = 0;
      let hi = this.floodThresholds.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.floodThresholds[mid] < lagoonLevelM) lo = mid + 1;
        else hi = mid;
      }
      tideRegime = lo + 1;
    }
    const passBit = tideRegime > 0 && passerelleDeployed ? 1 : 0;
    const cacheKey = ((tideRegime * 2 + passBit) * this.nodeCount + startNode) * this.nodeCount + endNode;
    const cached = this.routeCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached !== DEFERRED_PATH) return cached;
      // A slot reserved by `findPathDeferred`: run the search it stands for and keep the result in that slot.
      const resolved = this.searchPath(startNode, endNode, false, lagoonLevelM, passerelleDeployed);
      this.routeCache.set(cacheKey, resolved);
      return resolved;
    }

    const path = this.searchPath(startNode, endNode, tideRegime > 0, lagoonLevelM, passerelleDeployed);
    if (this.routeCache.size > 6000) this.routeCache.clear();
    this.routeCache.set(cacheKey, path);
    return path;
  }

  /** Same cache effect as `findPath(startNode, endNode)` without flood avoidance (tide regime 0), but when the route
   *  is not cached the search is put off: the cache slot is reserved at the moment `findPath` would have stored its
   *  result (same size, same clearing) and `DEFERRED_PATH` comes back. In that regime the search depends on nothing
   *  but the two nodes, so running it later (`resolveDeferredPath`, or the next `findPath` for the pair) gives the
   *  identical path; a caller that never needs the route never pays for the search. */
  findPathDeferred(startNode: number, endNode: number): number[] | null {
    if (startNode === endNode) return [];
    if (!this.sameIsland(startNode, endNode)) return null;
    const cacheKey = startNode * this.nodeCount + endNode;
    const cached = this.routeCache.get(cacheKey);
    if (cached !== undefined) return cached;
    if (this.routeCache.size > 6000) this.routeCache.clear();
    this.routeCache.set(cacheKey, DEFERRED_PATH);
    return DEFERRED_PATH;
  }

  /** Run the search that a `DEFERRED_PATH` from `findPathDeferred(startNode, endNode)` stands for. The reserved slot
   *  is filled only while it is still reserved: after a cache clear the entry must stay absent, as it would have. */
  resolveDeferredPath(startNode: number, endNode: number): number[] | null {
    const cacheKey = startNode * this.nodeCount + endNode;
    const cached = this.routeCache.get(cacheKey);
    if (cached !== undefined && cached !== DEFERRED_PATH) return cached;
    const path = this.searchPath(startNode, endNode, false, 0, false);
    if (cached === DEFERRED_PATH) this.routeCache.set(cacheKey, path);
    return path;
  }

  /** The A* search itself. Pop order decides which of several equal-cost routes is returned, so the heap does the
   *  same comparisons in the same order as a plain swap-based binary heap would; only the bookkeeping is cheaper. */
  private searchPath(
    startNode: number,
    endNode: number,
    floodCosts: boolean,
    lagoonLevelM: number,
    passerelleDeployed: boolean,
  ): number[] | null {
    const n = this.nodeCount;
    this.aStarStamp += 1;
    if (this.aStarStamp >= 0x7fffffff) {
      this.aStarSeenStamp.fill(0);
      this.aStarClosedStamp.fill(0);
      this.aStarStamp = 1;
    }
    const stamp = this.aStarStamp;
    const dist = this.aStarDist;
    const prevNode = this.aStarPrevNode;
    const prevEdge = this.aStarPrevEdge;
    const seen = this.aStarSeenStamp;
    const closed = this.aStarClosedStamp;
    let heapN = this.aStarHeapN;
    let heapF = this.aStarHeapF;
    const adjStart = this.adjStart;
    const adjTo = this.adjTo;
    const adjEdge = this.adjEdge;
    const adjLen = this.adjLen;
    const nodeX = this.nodeX;
    const nodeY = this.nodeY;
    const floodThr = this.edgeFloodThr;
    const passerella = this.edgePasserella;
    const ordered = this.orderedCosts;

    const endX = nodeX[endNode];
    const endY = nodeY[endNode];

    seen[startNode] = stamp;
    dist[startNode] = 0;
    prevNode[startNode] = -1;
    heapN[0] = startNode;
    heapF[0] = 0;
    let heapLen = 1;

    // Budget exceeds total Venice street node count (8,387) so valid same-island routes ALWAYS resolve!
    let expanded = 0;
    const MAX_EXPAND = n + 64;
    while (heapLen > 0 && expanded < MAX_EXPAND) {
      const u = heapN[0];
      heapLen -= 1;
      if (heapLen > 0) {
        // Sift the last entry down from the root, moving children up into the gap instead of swapping.
        const moveN = heapN[heapLen];
        const moveF = heapF[heapLen];
        let i = 0;
        if (ordered) {
          // No NaN priorities: "left if smaller than the moving entry, then right if smaller still" picks the same
          // slot as "the smaller child (right only when strictly smaller), if it beats the moving entry". Choosing
          // the child by arithmetic keeps the one coin-flip comparison per level out of the branch predictor.
          let l = 1;
          while (l < heapLen) {
            const c = l + (+(l + 1 < heapLen) & +(heapF[l + 1] < heapF[l]));
            const fc = heapF[c];
            if (!(fc < moveF)) break;
            heapN[i] = heapN[c];
            heapF[i] = fc;
            i = c;
            l = (c << 1) + 1;
          }
        } else {
          for (;;) {
            const l = (i << 1) + 1;
            if (l >= heapLen) break;
            let best = i;
            let bestF = moveF;
            const fl = heapF[l];
            if (fl < bestF) {
              best = l;
              bestF = fl;
            }
            const r = l + 1;
            if (r < heapLen && heapF[r] < bestF) best = r;
            if (best === i) break;
            heapN[i] = heapN[best];
            heapF[i] = heapF[best];
            i = best;
          }
        }
        heapN[i] = moveN;
        heapF[i] = moveF;
      }
      if (closed[u] === stamp) continue;
      closed[u] = stamp;
      expanded += 1;
      if (u === endNode) break;
      const du = dist[u];
      const kEnd = adjStart[u + 1];
      for (let k = adjStart[u]; k < kEnd; k += 1) {
        const to = adjTo[k];
        if (closed[to] === stamp) continue;
        const edgeIdx = adjEdge[k];
        let cost = adjLen[k];
        // Unprotected standing water (see `isEdgeUnprotectedFlood`; bridges carry an infinite threshold).
        if (floodCosts && !(lagoonLevelM <= floodThr[edgeIdx]) && !(passerelleDeployed && passerella[edgeIdx] === 1)) {
          cost *= 2.8;
        }
        const nd = du + cost;
        if (seen[to] !== stamp || nd < dist[to]) {
          seen[to] = stamp;
          dist[to] = nd;
          prevNode[to] = u;
          prevEdge[to] = edgeIdx;
          const f = nd + hypot2(nodeX[to] - endX, nodeY[to] - endY);
          if (heapLen >= heapN.length) {
            const nextN = new Int32Array(heapN.length * 2);
            nextN.set(heapN);
            const nextF = new Float64Array(heapF.length * 2);
            nextF.set(heapF);
            heapN = this.aStarHeapN = nextN;
            heapF = this.aStarHeapF = nextF;
          }
          // Sift up, moving parents down into the gap instead of swapping.
          let i = heapLen;
          heapLen += 1;
          while (i > 0) {
            const p = (i - 1) >> 1;
            const fp = heapF[p];
            if (fp <= f) break;
            heapN[i] = heapN[p];
            heapF[i] = fp;
            i = p;
          }
          heapN[i] = to;
          heapF[i] = f;
        }
      }
    }

    let path: number[] | null = null;
    if (seen[endNode] === stamp && prevNode[endNode] !== -1) {
      path = [];
      let cur = endNode;
      while (cur !== startNode) {
        path.push(prevEdge[cur]);
        cur = prevNode[cur];
      }
      path.reverse();
    }
    return path;
  }

  /** How steeply the walking surface rises or falls along edge `edgeIdx` at `t` (0 at its a end, 1 at its b end), in
   *  metres of height per metre walked, over `SLOPE_SPAN_M` either side; 0 off a bridge, where streets are flat. */
  slopeOnEdge(edgeIdx: number, t: number, passerelleDeployed = false): number {
    if (this.edgeBridgeIdx[edgeIdx] === -1) return 0;
    const e = this.streets.edges[edgeIdx];
    // (`t` runs along the straight line between the edge's nodes, as in `elevationOnEdge`.)
    const len = Math.hypot(this.x(e.b) - this.x(e.a), this.y(e.b) - this.y(e.a));
    if (len < 1e-6) return 0;
    const dt = Math.min(0.5, SLOPE_SPAN_M / len);
    const t0 = Math.max(0, t - dt);
    const t1 = Math.min(1, t + dt);
    if (t1 - t0 < 1e-9) return 0;
    return Math.abs(this.elevationOnEdge(edgeIdx, t1, passerelleDeployed) - this.elevationOnEdge(edgeIdx, t0, passerelleDeployed)) / ((t1 - t0) * len);
  }

  /** Shared 3D walking surface elevation matching rendered bridge arches and deployed Acqua Alta passerelle. */
  elevationOnEdge(edgeIdx: number, t: number, passerelleDeployed = false): number {
    const e = this.streets.edges[edgeIdx];
    let z = this.rawElev(e.a) * (1 - t) + this.rawElev(e.b) * t;
    const bi = this.edgeBridgeIdx[edgeIdx];
    if (bi !== -1) {
      const px = this.x(e.a) + (this.x(e.b) - this.x(e.a)) * t;
      const py = this.y(e.a) + (this.y(e.b) - this.y(e.a)) * t;
      const applyBridge = (bIdx: number): void => {
        const br = this.streets.bridges[bIdx];
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len2 = dx * dx + dy * dy;
        if (len2 < 1) return;
        const u = ((px - br.x0) * dx + (py - br.y0) * dy) / len2;
        if (u < -1e-4 || u > 1 + 1e-4) return;
        const uc = u < 0 ? 0 : u > 1 ? 1 : u;
        const cx = br.x0 + dx * uc;
        const cy = br.y0 + dy * uc;
        if (Math.hypot(px - cx, py - cy) <= br.width * 0.5 + 0.05) {
          const deckZ = this.bridgeBaseZ[bIdx] + 0.25 + bridgeArchOffset(uc, br.arch);
          if (deckZ > z) z = deckZ;
        }
      };
      applyBridge(bi);
      const extras = this.edgeExtraBridges.get(edgeIdx);
      if (extras) {
        for (let k = 0; k < extras.length; k += 1) applyBridge(extras[k]);
      }
    }
    if (passerelleDeployed && e.passerella && PASSERELLE_DECK_M > z) {
      z = PASSERELLE_DECK_M;
    }
    return z;
  }
}
