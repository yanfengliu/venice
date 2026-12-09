// Navigable Venetian canal graph: indexed adjacency, polyline interpolation, dynamic bridge
// clearance routing against live tide height, and canal-closure rerouting.

import { alongIndexedPolyline, indexFlatPolyline, POLYLINE_SAMPLE, type FlatPolylineIndex } from '../../shared/geo.ts';
import type { CanalEdge, CanalNode, Canals } from '../../shared/layout.ts';
import { CONFIG } from '../config.ts';

export interface DirectedEdge {
  edgeId: number;
  from: number;
  to: number;
  reversed: boolean;
  edge: CanalEdge;
}

export class CanalNet {
  readonly canals: Canals;
  readonly nodes: readonly CanalNode[];
  readonly edges: readonly CanalEdge[];
  readonly adj: readonly (readonly DirectedEdge[])[];
  readonly pierById: ReadonlyMap<string, Canals['piers'][number]>;
  readonly wharfById: ReadonlyMap<string, Canals['wharves'][number]>;
  readonly stazioById: ReadonlyMap<string, Canals['stazi'][number]>;
  /** Each edge's centreline with its segments measured once (looked up by the edge object). */
  private readonly polylines = new Map<CanalEdge, FlatPolylineIndex>();
  // The last centreline sample taken by `sampleDirected`: callers ask for the same place at several lane
  // offsets, and everything but the final offset depends only on (edge, direction, distance).
  private memoEdge: CanalEdge | null = null;
  private memoPts: readonly number[] | null = null;
  private memoReversed = false;
  private memoS = Number.NaN;
  private memoLen = Number.NaN;
  private memoX = 0;
  private memoY = 0;
  private memoHeading = 0;
  private memoSx = 0;
  private memoSy = 0;

  constructor(canals: Canals) {
    this.canals = canals;
    this.nodes = canals.nodes;
    this.edges = canals.edges;
    const adj: DirectedEdge[][] = Array.from({ length: canals.nodes.length }, () => []);
    for (const edge of canals.edges) {
      adj[edge.a].push({ edgeId: edge.id, from: edge.a, to: edge.b, reversed: false, edge });
      adj[edge.b].push({ edgeId: edge.id, from: edge.b, to: edge.a, reversed: true, edge });
    }
    this.adj = adj;
    this.pierById = new Map(canals.piers.map((p) => [p.id, p]));
    this.wharfById = new Map(canals.wharves.map((w) => [w.id, w]));
    this.stazioById = new Map(canals.stazi.map((s) => [s.id, s]));
  }

  /** Whether a vessel with given airDraft & beam can legally pass edge at current lagoonLevelM. */
  canPass(edge: CanalEdge, airDraftM: number, beamM: number, lagoonLevelM: number, closedEdges?: ReadonlySet<number>): boolean {
    if (closedEdges?.has(edge.id)) return false;
    if (edge.width < beamM * 1.45) return false;
    if (edge.clearance < 50 && edge.clearance - lagoonLevelM < airDraftM + CONFIG.marine.bridgeSafetyMarginM) return false;
    return true;
  }

  /**
   * Shortest navigable route from startNode to endNode respecting real bridge air-draft clearance
   * at `lagoonLevelM` and channel widths. Returns directed edge sequence or null if blocked.
   */
  findRoute(
    startNode: number,
    endNode: number,
    options: {
      airDraftM: number;
      beamM: number;
      lagoonLevelM: number;
      preferWide?: boolean;
      preferRio?: boolean;
      closedEdges?: ReadonlySet<number>;
    },
  ): DirectedEdge[] | null {
    if (startNode === endNode) return [];
    const n = this.nodes.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prevNode = new Int32Array(n).fill(-1);
    const prevEdge: (DirectedEdge | null)[] = new Array(n).fill(null);
    const visited = new Uint8Array(n);

    // Simple binary min-heap for deterministic fast A* over 806 canal nodes
    const heapNode: number[] = [startNode];
    const heapCost: number[] = [0];
    dist[startNode] = 0;

    const endX = this.nodes[endNode].x;
    const endY = this.nodes[endNode].y;

    const push = (node: number, f: number): void => {
      heapNode.push(node);
      heapCost.push(f);
      let i = heapNode.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heapCost[p] <= heapCost[i]) break;
        [heapNode[p], heapNode[i]] = [heapNode[i], heapNode[p]];
        [heapCost[p], heapCost[i]] = [heapCost[i], heapCost[p]];
        i = p;
      }
    };
    const pop = (): number => {
      const top = heapNode[0];
      const lastN = heapNode.pop()!;
      const lastC = heapCost.pop()!;
      if (heapNode.length > 0) {
        heapNode[0] = lastN;
        heapCost[0] = lastC;
        let i = 0;
        const len = heapNode.length;
        for (;;) {
          let best = i;
          const l = i * 2 + 1;
          const r = l + 1;
          if (l < len && heapCost[l] < heapCost[best]) best = l;
          if (r < len && heapCost[r] < heapCost[best]) best = r;
          if (best === i) break;
          [heapNode[i], heapNode[best]] = [heapNode[best], heapNode[i]];
          [heapCost[i], heapCost[best]] = [heapCost[best], heapCost[i]];
          i = best;
        }
      }
      return top;
    };

    while (heapNode.length > 0) {
      const u = pop();
      if (visited[u]) continue;
      visited[u] = 1;
      if (u === endNode) break;
      const du = dist[u];
      for (const de of this.adj[u]) {
        if (visited[de.to]) continue;
        if (!this.canPass(de.edge, options.airDraftM, options.beamM, options.lagoonLevelM, options.closedEdges)) continue;
        let weight = de.edge.length / Math.max(0.8, de.edge.speedLimit);
        if (options.preferWide && de.edge.kind === 'rio') weight *= 4.5;
        if (options.preferRio && de.edge.kind === 'rio') weight *= 0.65;
        if (options.preferRio && de.edge.kind === 'giudecca') weight *= 3.5;
        const nd = du + weight;
        if (nd < dist[de.to]) {
          dist[de.to] = nd;
          prevNode[de.to] = u;
          prevEdge[de.to] = de;
          const h = Math.hypot(this.nodes[de.to].x - endX, this.nodes[de.to].y - endY) / 5.5;
          push(de.to, nd + h);
        }
      }
    }

    if (prevNode[endNode] === -1) return null;
    const route: DirectedEdge[] = [];
    let cur = endNode;
    while (cur !== startNode) {
      const de = prevEdge[cur]!;
      route.push(de);
      cur = prevNode[cur];
    }
    route.reverse();
    return route;
  }

  /** Sample position and smooth chord-averaged heading along a directed canal edge with starboard lane offset.
   *  Using a smooth chord tangent over ±10 m eliminates discontinuous lateral jumps at polyline corners. */
  sampleDirected(de: DirectedEdge, sAlong: number, starboardOffsetM: number): { x: number; y: number; heading: number } {
    const edge = de.edge;
    const pts = edge.pts;
    const len = edge.length;
    if (edge !== this.memoEdge || pts !== this.memoPts || de.reversed !== this.memoReversed || sAlong !== this.memoS || len !== this.memoLen) {
      let line = this.polylines.get(edge);
      if (!line || line.pts !== pts) {
        line = indexFlatPolyline(pts);
        this.polylines.set(edge, line);
      }
      const rawS = de.reversed ? Math.max(0, len - sAlong) : Math.min(len, sAlong);
      alongIndexedPolyline(line, rawS);
      const sampleX = POLYLINE_SAMPLE.x;
      const sampleY = POLYLINE_SAMPLE.y;
      const sampleHeading = POLYLINE_SAMPLE.heading;
      alongIndexedPolyline(line, Math.max(0, rawS - 10));
      const backX = POLYLINE_SAMPLE.x;
      const backY = POLYLINE_SAMPLE.y;
      alongIndexedPolyline(line, Math.min(len, rawS + 10));
      const dx = POLYLINE_SAMPLE.x - backX;
      const dy = POLYLINE_SAMPLE.y - backY;
      const rawH = dx * dx + dy * dy > 1e-4 ? Math.atan2(dy, dx) : sampleHeading;
      const heading = de.reversed ? Math.atan2(-Math.sin(rawH), -Math.cos(rawH)) : rawH;
      this.memoEdge = edge;
      this.memoPts = pts;
      this.memoReversed = de.reversed;
      this.memoS = sAlong;
      this.memoLen = len;
      this.memoX = sampleX;
      this.memoY = sampleY;
      this.memoHeading = heading;
      // Starboard (right-hand side of vessel travel) in map coordinates (+x east, +y north): (sin(h), -cos(h))
      this.memoSx = Math.sin(heading);
      this.memoSy = -Math.cos(heading);
    }
    return {
      x: this.memoX + this.memoSx * starboardOffsetM,
      y: this.memoY + this.memoSy * starboardOffsetM,
      heading: this.memoHeading,
    };
  }
}
