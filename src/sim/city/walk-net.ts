// Walkable Venetian street & bridge network: indexed adjacency, tide-keyed A* route caching,
// order-independent per-edge pedestrian density tracking, shared bridge/passerelle elevations
// and Acqua Alta flooding speed/cost penalties.

import { bridgeArchOffset } from '../../shared/geo.ts';
import type { StreetEdge, Streets } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { crowdSpeedFactor } from '../behaviour/crowd.ts';
import { CONFIG } from '../config.ts';

export interface WalkAdjEdge {
  edgeIdx: number;
  to: number;
  edge: StreetEdge;
}

/** Raised timber passerelle walkway elevation (must match src/render/static/ground.ts DECK_H). */
export const PASSERELLE_DECK_M = 1.48;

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
  private readonly bridgeGrid = new Map<string, number[]>();
  private readonly bridgeBaseZ: Float32Array;
  /** Precomputed walking surface elevation per node: max of ground elevation and any covering rendered bridge deck (F41). */
  private readonly nodeSurfaceZ: Float32Array;
  /** Sorted unique street flood thresholds (`edge.elevation + 0.04`) for exact threshold-regime cache keying (F17). */
  private readonly floodThresholds: Float64Array;
  private readonly routeCache = new Map<string, number[] | null>();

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
    this.edgeOccupancy = new Int32Array(streets.edges.length);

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

    // Precompute exact walking surface elevation at every node (including rendered bridge decks over open water, F41)
    this.nodeSurfaceZ = new Float32Array(this.nodeCount);
    for (let i = 0; i < this.nodeCount; i += 1) {
      const raw = streets.nodes[i * 3 + 2];
      const deckZ = this.maxBridgeDeckZAt(streets.nodes[i * 3], streets.nodes[i * 3 + 1]);
      this.nodeSurfaceZ[i] = deckZ > raw ? deckZ : raw;
    }

    // Match each street bridge edge to its rendered BridgeData span so `elevationOnEdge` evaluates exact deck bounds (F20)!
    this.edgeBridgeIdx = new Int32Array(streets.edges.length).fill(-1);
    this.edgeBridgeBaseZ = new Float32Array(streets.edges.length);
    for (let i = 0; i < streets.edges.length; i += 1) {
      const e = streets.edges[i];
      if (e.kind !== 'bridge') continue;
      const ax = this.x(e.a);
      const ay = this.y(e.a);
      const bx = this.x(e.b);
      const by = this.y(e.b);
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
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
          this.edgeBridgeIdx[i] = bi;
          this.edgeBridgeBaseZ[i] = this.bridgeBaseZ[bi];
        }
      }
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

  private maxBridgeDeckZAt(px: number, py: number): number {
    let best = -Infinity;
    const bList = this.bridgeGrid.get(`${Math.floor(px / 32)},${Math.floor(py / 32)}`);
    if (!bList) return best;
    for (let i = 0; i < bList.length; i += 1) {
      const bi = bList[i];
      const br = this.streets.bridges[bi];
      const dx = br.x1 - br.x0;
      const dy = br.y1 - br.y0;
      const len2 = dx * dx + dy * dy;
      if (len2 < 1) continue;
      const u = ((px - br.x0) * dx + (py - br.y0) * dy) / len2;
      if (u < -1e-4 || u > 1 + 1e-4) continue;
      const uc = u < 0 ? 0 : u > 1 ? 1 : u;
      const cx = br.x0 + dx * uc;
      const cy = br.y0 + dy * uc;
      if (Math.hypot(px - cx, py - cy) <= br.width * 0.5 + 0.05) {
        const deckZ = this.bridgeBaseZ[bi] + 0.25 + bridgeArchOffset(uc, br.arch);
        if (deckZ > best) best = deckZ;
      }
    }
    return best;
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
   *  Cache key includes discretized 10 cm tide band and passerelle state so Acqua Alta costs never go stale. */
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
    const cacheKey = `${tideRegime}:${passBit}:${startNode}:${endNode}`;
    const cached = this.routeCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const n = this.nodeCount;
    const dist = new Float64Array(n).fill(Infinity);
    const prevNode = new Int32Array(n).fill(-1);
    const prevEdge = new Int32Array(n).fill(-1);
    const visited = new Uint8Array(n);

    const endX = this.x(endNode);
    const endY = this.y(endNode);

    const heapN: number[] = [startNode];
    const heapF: number[] = [0];
    dist[startNode] = 0;

    const push = (node: number, f: number): void => {
      heapN.push(node);
      heapF.push(f);
      let i = heapN.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heapF[p] <= heapF[i]) break;
        [heapN[p], heapN[i]] = [heapN[i], heapN[p]];
        [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
        i = p;
      }
    };
    const pop = (): number => {
      const top = heapN[0];
      const ln = heapN.pop()!;
      const lf = heapF.pop()!;
      if (heapN.length > 0) {
        heapN[0] = ln;
        heapF[0] = lf;
        let i = 0;
        const len = heapN.length;
        for (;;) {
          let best = i;
          const l = i * 2 + 1;
          const r = l + 1;
          if (l < len && heapF[l] < heapF[best]) best = l;
          if (r < len && heapF[r] < heapF[best]) best = r;
          if (best === i) break;
          [heapN[i], heapN[best]] = [heapN[best], heapN[i]];
          [heapF[i], heapF[best]] = [heapF[best], heapF[i]];
          i = best;
        }
      }
      return top;
    };

    // Budget exceeds total Venice street node count (8,387) so valid same-island routes ALWAYS resolve!
    let expanded = 0;
    const MAX_EXPAND = n + 64;
    while (heapN.length > 0 && expanded < MAX_EXPAND) {
      const u = pop();
      if (visited[u]) continue;
      visited[u] = 1;
      expanded += 1;
      if (u === endNode) break;
      const du = dist[u];
      for (const a of this.adj[u]) {
        if (visited[a.to]) continue;
        let cost = a.edge.length;
        if (tideRegime > 0 && this.isEdgeUnprotectedFlood(a.edgeIdx, lagoonLevelM, passerelleDeployed)) {
          cost *= 2.8;
        }
        const nd = du + cost;
        if (nd < dist[a.to]) {
          dist[a.to] = nd;
          prevNode[a.to] = u;
          prevEdge[a.to] = a.edgeIdx;
          const h = Math.hypot(this.x(a.to) - endX, this.y(a.to) - endY);
          push(a.to, nd + h);
        }
      }
    }

    let path: number[] | null = null;
    if (prevNode[endNode] !== -1) {
      path = [];
      let cur = endNode;
      while (cur !== startNode) {
        path.push(prevEdge[cur]);
        cur = prevNode[cur];
      }
      path.reverse();
    }

    if (this.routeCache.size > 6000) this.routeCache.clear();
    this.routeCache.set(cacheKey, path);
    return path;
  }

  /** Shared 3D walking surface elevation matching rendered bridge arches and deployed Acqua Alta passerelle. */
  elevationOnEdge(edgeIdx: number, t: number, passerelleDeployed = false): number {
    const e = this.streets.edges[edgeIdx];
    let z = this.rawElev(e.a) * (1 - t) + this.rawElev(e.b) * t;
    const px = this.x(e.a) + (this.x(e.b) - this.x(e.a)) * t;
    const py = this.y(e.a) + (this.y(e.b) - this.y(e.a)) * t;
    const deckZ = this.maxBridgeDeckZAt(px, py);
    if (deckZ > z) z = deckZ;
    if (passerelleDeployed && e.passerella && PASSERELLE_DECK_M > z) {
      z = PASSERELLE_DECK_M;
    }
    return z;
  }
}
