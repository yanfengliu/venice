// Walkable Venetian street & bridge network: indexed adjacency, fast A* with route caching,
// per-edge live pedestrian density tracking and Acqua Alta flooding speed/cost penalties.

import type { StreetEdge, Streets } from '../../shared/layout.ts';
import { crowdSpeedFactor } from '../behaviour/crowd.ts';
import { CONFIG } from '../config.ts';

export interface WalkAdjEdge {
  edgeIdx: number;
  to: number;
  edge: StreetEdge;
}

export class WalkNet {
  readonly streets: Streets;
  readonly nodeCount: number;
  readonly adj: readonly (readonly WalkAdjEdge[])[];
  /** Number of active walkers currently occupying each edge (updated every sim tick). */
  readonly edgeOccupancy: Int32Array;
  /** Connected component ID per node so we know instantly if a destination needs a vaporetto (e.g. Giudecca). */
  readonly component: Int32Array;
  private readonly routeCache = new Map<string, number[] | null>();

  constructor(streets: Streets) {
    this.streets = streets;
    this.nodeCount = streets.nodes.length / 3;
    const adj: WalkAdjEdge[][] = Array.from({ length: this.nodeCount }, () => []);
    streets.edges.forEach((edge, edgeIdx) => {
      adj[edge.a].push({ edgeIdx, to: edge.b, edge });
      adj[edge.b].push({ edgeIdx, to: edge.a, edge });
    });
    this.adj = adj;
    this.edgeOccupancy = new Int32Array(streets.edges.length);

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

  elev(node: number): number {
    return this.streets.nodes[node * 3 + 2];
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
    if (lagoonLevelM > edge.elevation + 0.04) {
      if (!(passerelleDeployed && edge.passerella)) {
        mult *= CONFIG.people.floodWadeFactor;
      }
    }

    return mult;
  }

  /** Fast A* path returning sequence of edge indices from startNode to endNode (or null if disconnected). */
  findPath(startNode: number, endNode: number, avoidFlood = false, lagoonLevelM = 0.35): number[] | null {
    if (startNode === endNode) return [];
    if (!this.sameIsland(startNode, endNode)) return null;

    const cacheKey = avoidFlood && lagoonLevelM > 0.85 ? `f:${startNode}:${endNode}` : `${startNode}:${endNode}`;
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

    let expanded = 0;
    const MAX_EXPAND = 2600;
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
        if (avoidFlood && lagoonLevelM > a.edge.elevation + 0.04 && !a.edge.passerella) cost *= 2.8;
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

    if (this.routeCache.size > 4500) this.routeCache.clear();
    this.routeCache.set(cacheKey, path);
    return path;
  }

  /** Edge bridge arch lift at interpolation t in [0, 1] for 3D pedestrian elevation. */
  elevationOnEdge(edgeIdx: number, t: number): number {
    const e = this.streets.edges[edgeIdx];
    const base = this.elev(e.a) * (1 - t) + this.elev(e.b) * t;
    if (e.kind === 'bridge') return base + 4 * t * (1 - t) * 2.0;
    return base;
  }
}
