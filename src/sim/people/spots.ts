// Standing places off the walking line. People who stop outdoors (waiting for a boat, looking round a campo, a porter
// between jobs) stand on their own patch of paving near where their walk ended, not all on one point: in a campo,
// anywhere on its open paving in sight of the node; elsewhere, along the streets that meet there. A node's places are
// laid out once, the first time someone stops there, at least SPOT_APART_M apart, on dry land clear of buildings,
// trees, lamp posts and the edge of the paving. Each is held by one person at a time, and no place is taken within
// SPOT_APART_M of one already held, whichever node it belongs to (the nodes of a campo share its paving). Each place
// comes with the way to walk to it from its node (straight across a campo; along the streets, then across, elsewhere).

import { pointInFlatRing, pointSegmentDistance } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import type { WalkNet } from '../city/walk-net.ts';
import { hash01 } from './traits.ts';

/** Two standing people are at least this far apart, centre to centre (shoulder to shoulder is about 0.45 m). */
export const SPOT_APART_M = 0.75;
/** A standing place keeps this far from the edge of its street or campo. */
export const SPOT_EDGE_CLEAR_M = 0.6;
/** A standing place keeps this far from a tree trunk or a lamp post. */
export const SPOT_OBSTACLE_CLEAR_M = 0.7;
/** A standing place keeps this far from a building's wall. */
export const SPOT_WALL_CLEAR_M = 0.45;
/** A standing place keeps this far beyond the side of a bridge's deck (people do not stand on a bridge's ramp), and
 *  BRIDGE_END_CLEAR_M clear of either end. */
export const SPOT_BRIDGE_CLEAR_M = 1.0;
const BRIDGE_END_CLEAR_M = 0.6;
/** How far over a campo's paving its places spread from the node. */
const CAMPO_REACH_M = 80;
/** How far along the streets meeting at a node its places run; further, up to STREET_REACH_MAX_M, where the
 *  streets there are too narrow, built up or watery to give MIN_STREET_PLACES places nearer. */
const STREET_REACH_M = 11;
const STREET_REACH_MAX_M = 80;
const MIN_STREET_PLACES = 48;
/** A node whose streets give fewer places than this (one beside a bridge, say) also gets places on the open ground
 *  around it, within AROUND_REACH_M and in a straight line from it. */
const MIN_PLACES = 8;
const AROUND_REACH_M = 14;
const AROUND_GRID_M = 0.9;
const ENTRY_M = 4;
/** Grid of a campo's places before jitter. */
const CAMPO_GRID_M = 1.15;
const STANDING_EDGE_KINDS: ReadonlySet<string> = new Set(['calle', 'fondamenta', 'campo']);

/** `near-first`: a free place near the node (a crowd at a pier gathers by the gangway);
 *  `spread`: a free place anywhere (people looking round a campo spread over it). */
export type SpotOrder = 'near-first' | 'spread';

interface NodeSpots {
  /** Flat [x, y, z, ...], nearest the node first. */
  xyz: Float64Array;
  /** The node each place is reached from in a straight line (the node itself in a campo). */
  anchor: Int32Array;
  /** How to walk back from an anchor to the node: each street node's previous node on the way. */
  parent: Map<number, number>;
  taken: Uint8Array;
  free: number;
}

interface Ring {
  outer: readonly number[];
  holes: readonly (readonly number[])[];
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Place {
  x: number;
  y: number;
  anchor: number;
}

export class StandingSpots {
  private readonly byNode = new Map<number, NodeSpots>();
  /** Places held now, from every node, in SPOT_APART_M cells: flat [x, y, ...]. */
  private readonly held = new Map<number, number[]>();
  private readonly campi: Ring[] = [];
  /** Trees and lamp posts in 4 m cells. */
  private readonly obstacles = new Map<number, number[]>();
  /** Bridge decks as [x0, y0, x1, y1, half-width], in 20 m cells. */
  private readonly bridgeCells = new Map<number, number[][]>();
  private readonly walkNet: WalkNet;
  /** Dry land at least `clearM` from every building (the marine simulation's land index). */
  private readonly isOpenGround: (x: number, y: number, clearM: number) => boolean;

  constructor(walkNet: WalkNet, layout: Layout, isOpenGround: (x: number, y: number, clearM: number) => boolean) {
    this.walkNet = walkNet;
    this.isOpenGround = isOpenGround;
    for (const s of layout.land.surfaces) {
      if (s.kind !== 'campo') continue;
      const outer = s.poly.outer;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < outer.length; i += 2) {
        x0 = Math.min(x0, outer[i]);
        x1 = Math.max(x1, outer[i]);
        y0 = Math.min(y0, outer[i + 1]);
        y1 = Math.max(y1, outer[i + 1]);
      }
      this.campi.push({ outer, holes: s.poly.holes ?? [], x0, y0, x1, y1 });
    }
    const addObstacles = (flat: readonly number[]): void => {
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const key = cellKey(Math.floor(flat[i] / 4), Math.floor(flat[i + 1] / 4));
        const list = this.obstacles.get(key);
        if (list) list.push(flat[i], flat[i + 1]);
        else this.obstacles.set(key, [flat[i], flat[i + 1]]);
      }
    };
    addObstacles(layout.places.trees);
    addObstacles(layout.places.lamps);
    for (const br of layout.streets.bridges) {
      const reach = br.width / 2 + SPOT_BRIDGE_CLEAR_M;
      const deck = [br.x0, br.y0, br.x1, br.y1, br.width / 2];
      const cx0 = Math.floor((Math.min(br.x0, br.x1) - reach) / 20);
      const cx1 = Math.floor((Math.max(br.x0, br.x1) + reach) / 20);
      const cy0 = Math.floor((Math.min(br.y0, br.y1) - reach) / 20);
      const cy1 = Math.floor((Math.max(br.y0, br.y1) + reach) / 20);
      for (let cx = cx0; cx <= cx1; cx += 1) {
        for (let cy = cy0; cy <= cy1; cy += 1) {
          const key = cellKey(cx, cy);
          const list = this.bridgeCells.get(key);
          if (list) list.push(deck);
          else this.bridgeCells.set(key, [deck]);
        }
      }
    }
  }

  /** Takes a free standing place near `node` (`salt`, from the person, varies the pick between people) and returns its
   *  index, or -1 if there is none (on a bridge, say), when the person stands at the node itself. */
  take(node: number, order: SpotOrder, salt: number): number {
    const spots = this.spotsAt(node);
    const n = spots.taken.length;
    if (spots.free === 0) return -1;
    if (order === 'spread') {
      for (let k = 0; k < 10; k += 1) {
        const i = Math.floor(hash01(salt, node * 31 + k) * n);
        if (this.canHold(spots, i)) return this.hold(spots, i);
      }
    } else {
      // Nearest first, but not strictly: now and then someone stands a place or two further out.
      const skip = Math.floor(hash01(salt, node) * 3);
      let seen = 0;
      let first = -1;
      for (let i = 0; i < n; i += 1) {
        if (!this.canHold(spots, i)) continue;
        if (first < 0) first = i;
        if (seen === skip) return this.hold(spots, i);
        seen += 1;
      }
      return first < 0 ? -1 : this.hold(spots, first);
    }
    for (let i = 0; i < n; i += 1) if (this.canHold(spots, i)) return this.hold(spots, i);
    return -1;
  }

  release(node: number, index: number): void {
    const spots = this.byNode.get(node);
    if (!spots || index < 0 || index >= spots.taken.length || !spots.taken[index]) return;
    spots.taken[index] = 0;
    spots.free += 1;
    const x = spots.xyz[index * 3];
    const y = spots.xyz[index * 3 + 1];
    const list = this.held.get(cellKey(Math.floor(x / SPOT_APART_M), Math.floor(y / SPOT_APART_M)));
    if (!list) return;
    for (let i = 0; i < list.length; i += 2) {
      if (list[i] === x && list[i + 1] === y) {
        list.splice(i, 2);
        return;
      }
    }
  }

  /** How many places are held now, from every node. */
  heldCount(): number {
    let n = 0;
    for (const list of this.held.values()) n += list.length / 2;
    return n;
  }

  /** The way from (x, y, z), where the person stands at `node`, to the node's place `index`: flat [x, y, z, ...],
   *  starting at (x, y, z) and ending at the place, over the node and any streets between. */
  routeTo(x: number, y: number, z: number, node: number, index: number): number[] {
    const spots = this.spotsAt(node);
    const wn = this.walkNet;
    const pts = [x, y, z, wn.x(node), wn.y(node), elevationAt(wn.x(node), wn.y(node))];
    const chain: number[] = [];
    for (let n = spots.anchor[index]; n !== node; ) {
      chain.push(n);
      const up = spots.parent.get(n);
      if (up === undefined) break;
      n = up;
    }
    for (let k = chain.length - 1; k >= 0; k -= 1) {
      const n = chain[k];
      pts.push(wn.x(n), wn.y(n), elevationAt(wn.x(n), wn.y(n)));
    }
    pts.push(spots.xyz[index * 3], spots.xyz[index * 3 + 1], spots.xyz[index * 3 + 2]);
    return pts;
  }

  /** How many standing places a node has, taken or not. */
  count(node: number): number {
    return this.spotsAt(node).taken.length;
  }

  /** How many of a node's places are free. */
  freeAt(node: number): number {
    return this.spotsAt(node).free;
  }

  /** The node's standing places as flat [x, y, z, ...], nearest first (for tests and studies). */
  placesAt(node: number): Float64Array {
    return this.spotsAt(node).xyz;
  }

  private campoAt(x: number, y: number): Ring | null {
    for (const r of this.campi) {
      if (x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) continue;
      if (!pointInFlatRing(x, y, r.outer)) continue;
      if (r.holes.some((h) => pointInFlatRing(x, y, h))) continue;
      return r;
    }
    return null;
  }

  /** Free, and not within SPOT_APART_M of a place held from any node. */
  private canHold(spots: NodeSpots, index: number): boolean {
    if (spots.taken[index]) return false;
    const x = spots.xyz[index * 3];
    const y = spots.xyz[index * 3 + 1];
    const cx = Math.floor(x / SPOT_APART_M);
    const cy = Math.floor(y / SPOT_APART_M);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = this.held.get(cellKey(cx + dx, cy + dy));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          if (Math.hypot(list[i] - x, list[i + 1] - y) < SPOT_APART_M) return false;
        }
      }
    }
    return true;
  }

  private hold(spots: NodeSpots, index: number): number {
    spots.taken[index] = 1;
    spots.free -= 1;
    const x = spots.xyz[index * 3];
    const y = spots.xyz[index * 3 + 1];
    const key = cellKey(Math.floor(x / SPOT_APART_M), Math.floor(y / SPOT_APART_M));
    const list = this.held.get(key);
    if (list) list.push(x, y);
    else this.held.set(key, [x, y]);
    return index;
  }

  private spotsAt(node: number): NodeSpots {
    const cached = this.byNode.get(node);
    if (cached) return cached;
    const nx = this.walkNet.x(node);
    const ny = this.walkNet.y(node);
    const ring = this.campoAt(nx, ny);
    const parent = new Map<number, number>();
    const pts = ring ? this.campoPlaces(node, nx, ny, ring) : this.streetPlaces(node, parent);
    if (pts.length < MIN_PLACES) pts.push(...this.placesAround(node, nx, ny, pts));
    const order = pts.map((_, i) => i);
    const dist = pts.map((p) => Math.hypot(p.x - nx, p.y - ny) + hash01(node, Math.round(p.x * 7) ^ Math.round(p.y * 13)) * 0.35);
    order.sort((a, b) => dist[a] - dist[b] || a - b);
    const xyz = new Float64Array(pts.length * 3);
    const anchor = new Int32Array(pts.length);
    order.forEach((src, i) => {
      xyz[i * 3] = pts[src].x;
      xyz[i * 3 + 1] = pts[src].y;
      xyz[i * 3 + 2] = elevationAt(pts[src].x, pts[src].y);
      anchor[i] = pts[src].anchor;
    });
    const spots: NodeSpots = { xyz, anchor, parent, taken: new Uint8Array(pts.length), free: pts.length };
    this.byNode.set(node, spots);
    return spots;
  }

  /** Places over a campo's open paving in sight of the node, on a jittered grid. */
  private campoPlaces(node: number, nx: number, ny: number, ring: Ring): Place[] {
    const out: Place[] = [];
    const grid = new SpacingGrid();
    const x0 = Math.max(ring.x0, nx - CAMPO_REACH_M);
    const x1 = Math.min(ring.x1, nx + CAMPO_REACH_M);
    const y0 = Math.max(ring.y0, ny - CAMPO_REACH_M);
    const y1 = Math.min(ring.y1, ny + CAMPO_REACH_M);
    for (let gx = Math.floor(x0 / CAMPO_GRID_M); gx * CAMPO_GRID_M <= x1; gx += 1) {
      for (let gy = Math.floor(y0 / CAMPO_GRID_M); gy * CAMPO_GRID_M <= y1; gy += 1) {
        const x = (gx + 0.5 + (hash01(gx, gy) - 0.5) * 0.45) * CAMPO_GRID_M;
        const y = (gy + 0.5 + (hash01(gy + 7919, gx) - 0.5) * 0.45) * CAMPO_GRID_M;
        if (Math.hypot(x - nx, y - ny) > CAMPO_REACH_M) continue;
        if (!pointInFlatRing(x, y, ring.outer)) continue;
        if (ring.holes.some((h) => pointInFlatRing(x, y, h))) continue;
        if (ringDistance(x, y, ring.outer) < SPOT_EDGE_CLEAR_M) continue;
        if (ring.holes.some((h) => ringDistance(x, y, h) < SPOT_EDGE_CLEAR_M)) continue;
        // Walked to in a straight line from the node, so the line must stay on the paving.
        if (segmentCrossesRing(nx, ny, x, y, ring.outer) || ring.holes.some((h) => segmentCrossesRing(nx, ny, x, y, h))) continue;
        if (this.nearObstacle(x, y) || this.nearBridge(x, y)) continue;
        if (!this.isOpenGround(x, y, SPOT_WALL_CLEAR_M)) continue;
        if (!grid.claim(x, y)) continue;
        out.push({ x, y, anchor: node });
      }
    }
    return out;
  }

  /** Places on the open ground around a node, reached in a straight line from it over open, level ground clear of
   *  bridges, keeping apart from `have` (places the node already has). */
  private placesAround(node: number, nx: number, ny: number, have: readonly Place[]): Place[] {
    const out: Place[] = [];
    const grid = new SpacingGrid();
    for (const p of have) grid.claim(p.x, p.y);
    const nz = elevationAt(nx, ny);
    for (let gx = Math.floor((nx - AROUND_REACH_M) / AROUND_GRID_M); gx * AROUND_GRID_M <= nx + AROUND_REACH_M; gx += 1) {
      for (let gy = Math.floor((ny - AROUND_REACH_M) / AROUND_GRID_M); gy * AROUND_GRID_M <= ny + AROUND_REACH_M; gy += 1) {
        const x = (gx + 0.5 + (hash01(gx + 104729, gy) - 0.5) * 0.4) * AROUND_GRID_M;
        const y = (gy + 0.5 + (hash01(gy, gx + 104729) - 0.5) * 0.4) * AROUND_GRID_M;
        const d = Math.hypot(x - nx, y - ny);
        if (d > AROUND_REACH_M || d < 0.6) continue;
        if (this.nearObstacle(x, y) || this.nearBridge(x, y)) continue;
        if (!this.isOpenGround(x, y, SPOT_WALL_CLEAR_M)) continue;
        if (Math.abs(elevationAt(x, y) - nz) > 0.35) continue;
        // Such a node often sits on a dock, at a bridge's foot or at the water's edge, so the line may start off open
        // ground; it must reach open ground within ENTRY_M of the node and stay on it, clear of bridges, from there.
        let clear = true;
        let entered = false;
        const steps = Math.ceil(d / 0.6);
        for (let k = 1; k < steps && clear; k += 1) {
          const sx = nx + ((x - nx) * k) / steps;
          const sy = ny + ((y - ny) * k) / steps;
          const open = this.isOpenGround(sx, sy, 0.15) && !this.nearBridge(sx, sy);
          if (open) entered = true;
          else if (entered || Math.hypot(sx - nx, sy - ny) > ENTRY_M) clear = false;
        }
        if (!clear || !grid.claim(x, y)) continue;
        out.push({ x, y, anchor: node });
      }
    }
    return out;
  }

  /** Places along the streets that meet at the node, within their paved width, up to STREET_REACH_M away (further
   *  where the near streets give too few). Fills `parent` with the way back to the node from each street node used. */
  private streetPlaces(node: number, parent: Map<number, number>): Place[] {
    const out: Place[] = [];
    const grid = new SpacingGrid();
    const reach = new Map<number, number>([[node, 0]]);
    const queue = [node];
    const done = new Set<number>();
    while (queue.length > 0) {
      const at = queue.shift()!;
      const atReach = reach.get(at)!;
      for (const { edgeIdx, to, edge } of this.walkNet.adj[at]) {
        if (!STANDING_EDGE_KINDS.has(edge.kind) || edge.passerella === true || done.has(edgeIdx)) continue;
        if (this.walkNet.edgeBridgeIdx[edgeIdx] !== -1) continue;
        done.add(edgeIdx);
        const ax = this.walkNet.x(at);
        const ay = this.walkNet.y(at);
        const bx = this.walkNet.x(to);
        const by = this.walkNet.y(to);
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 0.05) continue;
        const ux = (bx - ax) / len;
        const uy = (by - ay) / len;
        const half = Math.max(0, edge.width / 2 - SPOT_EDGE_CLEAR_M);
        const lanes = half < SPOT_APART_M * 0.5 ? [0] : lanesAcross(half);
        const reachM = out.length < MIN_STREET_PLACES ? STREET_REACH_MAX_M : STREET_REACH_M;
        for (let s = atReach === 0 ? 0.7 : 0.35; s < len && atReach + s <= reachM; s += SPOT_APART_M) {
          for (const off of lanes) {
            const x = ax + ux * s - uy * off;
            const y = ay + uy * s + ux * off;
            if (this.nearObstacle(x, y) || this.nearBridge(x, y)) continue;
            if (!this.isOpenGround(x, y, SPOT_WALL_CLEAR_M)) continue;
            // Walked to in a straight line from `at`: the middle of that line must be open too.
            if (Math.abs(off) > 1 && !this.isOpenGround((ax + x) / 2, (ay + y) / 2, 0.1)) continue;
            if (!grid.claim(x, y)) continue;
            out.push({ x, y, anchor: at });
          }
        }
        const toReach = atReach + len;
        const furthest = out.length < MIN_STREET_PLACES ? STREET_REACH_MAX_M : STREET_REACH_M;
        if (toReach < furthest && (reach.get(to) ?? Infinity) > toReach) {
          if (!reach.has(to)) queue.push(to);
          reach.set(to, toReach);
          parent.set(to, at);
        }
      }
    }
    return out;
  }

  /** Beside a bridge's deck or ramp (within SPOT_BRIDGE_CLEAR_M of its sides, along its length and up to
   *  BRIDGE_END_CLEAR_M past either end). Standing in front of a bridge's foot is fine. Walkers keep their lane off
   *  the same ground, so nobody passing a bridge's foot drifts onto its steps. */
  nearBridge(x: number, y: number): boolean {
    const list = this.bridgeCells.get(cellKey(Math.floor(x / 20), Math.floor(y / 20)));
    if (!list) return false;
    for (const [x0, y0, x1, y1, half] of list) {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len2 = dx * dx + dy * dy;
      if (len2 < 1e-6) continue;
      const u = ((x - x0) * dx + (y - y0) * dy) / len2;
      const margin = BRIDGE_END_CLEAR_M / Math.sqrt(len2);
      if (u < -margin || u > 1 + margin) continue;
      const uc = u < 0 ? 0 : u > 1 ? 1 : u;
      if (Math.hypot(x - (x0 + dx * uc), y - (y0 + dy * uc)) < half + SPOT_BRIDGE_CLEAR_M) return true;
    }
    return false;
  }

  private nearObstacle(x: number, y: number): boolean {
    const cx = Math.floor(x / 4);
    const cy = Math.floor(y / 4);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = this.obstacles.get(cellKey(cx + dx, cy + dy));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          if (Math.hypot(list[i] - x, list[i + 1] - y) < SPOT_OBSTACLE_CLEAR_M) return true;
        }
      }
    }
    return false;
  }
}

/** Lateral offsets across a street's usable half-width, SPOT_APART_M apart and centred. */
function lanesAcross(half: number): number[] {
  const count = Math.floor((2 * half) / SPOT_APART_M) + 1;
  const span = (count - 1) * SPOT_APART_M;
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push(-span / 2 + i * SPOT_APART_M);
  return out;
}

function ringDistance(x: number, y: number, ring: readonly number[]): number {
  let best = Infinity;
  const n = ring.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    best = Math.min(best, pointSegmentDistance(x, y, ring[i], ring[i + 1], ring[j], ring[j + 1]));
  }
  return best;
}

/** Whether segment (ax, ay)–(bx, by) properly crosses any side of `ring`. */
function segmentCrossesRing(ax: number, ay: number, bx: number, by: number, ring: readonly number[]): boolean {
  const n = ring.length;
  const minX = Math.min(ax, bx);
  const maxX = Math.max(ax, bx);
  const minY = Math.min(ay, by);
  const maxY = Math.max(ay, by);
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    const cx = ring[i];
    const cy = ring[i + 1];
    const dx = ring[j];
    const dy = ring[j + 1];
    if (Math.max(cx, dx) < minX || Math.min(cx, dx) > maxX || Math.max(cy, dy) < minY || Math.min(cy, dy) > maxY) continue;
    const d1 = cross(cx, cy, dx, dy, ax, ay);
    const d2 = cross(cx, cy, dx, dy, bx, by);
    const d3 = cross(ax, ay, bx, by, cx, cy);
    const d4 = cross(ax, ay, bx, by, dx, dy);
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  }
  return false;
}

function cross(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

function cellKey(cx: number, cy: number): number {
  return (cx + 32768) * 65536 + (cy + 32768);
}

/** Accepts points no closer than SPOT_APART_M to any accepted before. */
class SpacingGrid {
  private readonly cells = new Map<number, number[]>();

  claim(x: number, y: number): boolean {
    const cx = Math.floor(x / SPOT_APART_M);
    const cy = Math.floor(y / SPOT_APART_M);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = this.cells.get(cellKey(cx + dx, cy + dy));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          if (Math.hypot(list[i] - x, list[i + 1] - y) < SPOT_APART_M) return false;
        }
      }
    }
    const key = cellKey(cx, cy);
    const list = this.cells.get(key);
    if (list) list.push(x, y);
    else this.cells.set(key, [x, y]);
    return true;
  }
}
