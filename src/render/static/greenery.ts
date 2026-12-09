// Where Venice is green, and where it is not paved.
//
// The map marks 44 hectares of gardens, parks, woods and lawns but only 639 single trees, and it draws the outer
// islands of the lagoon (La Certosa, the banks north of the Arsenale, the edge of Murano) as bare outlines.
// Drawn literally, a walled garden is a flat green rectangle and an empty island is a slab of city paving.
// This module supplies what the eye expects there: which islands are left to grass and scrub, and where trees
// stand in the green ground, placed by a fixed rule so every run and every machine draws the same city.

import { pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData, IslandData, Land, Streets, SurfaceKind } from '../../shared/layout.ts';

/**
 * The islands with no building on them and no street across them. Venice paves what it walks on; land that
 * carries neither is open ground, and is drawn as grass and scrub rather than as paving.
 */
export function wildIslands(land: Land, buildings: readonly BuildingData[], streets: Streets): IslandData[] {
  const wild: IslandData[] = [];
  for (const island of land.islands) {
    const outer = island.poly.outer;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < outer.length; i += 2) {
      if (outer[i] < minX) minX = outer[i];
      if (outer[i] > maxX) maxX = outer[i];
      if (outer[i + 1] < minY) minY = outer[i + 1];
      if (outer[i + 1] > maxY) maxY = outer[i + 1];
    }
    const inside = (x: number, y: number): boolean =>
      x >= minX && x <= maxX && y >= minY && y <= maxY && pointInFlatRing(x, y, outer);
    let used = false;
    // A building stands on one island, so one of its corners is enough to place it
    for (let b = 0; b < buildings.length && !used; b += 1) used = inside(buildings[b].poly[0], buildings[b].poly[1]);
    const nodes = streets.nodes;
    for (let i = 0; i < nodes.length && !used; i += 3) used = inside(nodes[i], nodes[i + 1]);
    if (!used) wild.push(island);
  }
  return wild;
}

/** How far apart trees stand in each kind of green ground (metres), and the share of those places that hold one. */
export const TREE_SPACING: Partial<Record<SurfaceKind, { spacing: number; share: number }>> = {
  wood: { spacing: 8, share: 0.85 },
  park: { spacing: 11, share: 0.6 },
  garden: { spacing: 13, share: 0.5 },
};
/** Open ground on an unbuilt island: clumps of trees among scrub. */
export const WILD_TREES = { spacing: 22, share: 0.38 };
/** A tree keeps this far from the edge of its ground and from walls and water (metres): its crown is about this wide. */
export const TREE_EDGE_CLEAR_M = 2.2;
/** A tree keeps this far from the edge of a street or path (metres), so nobody walks through a trunk. */
export const TREE_PATH_CLEAR_M = 1.4;

function hash2(ix: number, iy: number, salt: number): number {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(salt | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Streets and paths in a coarse grid, to ask how close a point is to the nearest one. */
class PathIndex {
  private readonly cell = 24;
  private readonly cells = new Map<number, number[]>();
  private readonly segs: number[] = [];

  constructor(streets: Streets | undefined) {
    if (!streets) return;
    const nodes = streets.nodes;
    for (const e of streets.edges) {
      const ax = nodes[e.a * 3];
      const ay = nodes[e.a * 3 + 1];
      const bx = nodes[e.b * 3];
      const by = nodes[e.b * 3 + 1];
      const id = this.segs.length / 5;
      this.segs.push(ax, ay, bx, by, e.width * 0.5);
      const reach = e.width * 0.5 + TREE_PATH_CLEAR_M;
      const x0 = Math.floor((Math.min(ax, bx) - reach) / this.cell);
      const x1 = Math.floor((Math.max(ax, bx) + reach) / this.cell);
      const y0 = Math.floor((Math.min(ay, by) - reach) / this.cell);
      const y1 = Math.floor((Math.max(ay, by) + reach) / this.cell);
      for (let cx = x0; cx <= x1; cx += 1) {
        for (let cy = y0; cy <= y1; cy += 1) {
          const key = cx * 65536 + cy;
          const list = this.cells.get(key);
          if (list) list.push(id);
          else this.cells.set(key, [id]);
        }
      }
    }
  }

  /** True when the point is on a street or within TREE_PATH_CLEAR_M of its edge. */
  near(x: number, y: number): boolean {
    const list = this.cells.get(Math.floor(x / this.cell) * 65536 + Math.floor(y / this.cell));
    if (!list) return false;
    const s = this.segs;
    for (const id of list) {
      const ax = s[id * 5];
      const ay = s[id * 5 + 1];
      const dx = s[id * 5 + 2] - ax;
      const dy = s[id * 5 + 3] - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      const reach = s[id * 5 + 4] + TREE_PATH_CLEAR_M;
      const px = x - (ax + dx * t);
      const py = y - (ay + dy * t);
      if (px * px + py * py < reach * reach) return true;
    }
    return false;
  }
}

/** Points already holding a tree, in a grid, to keep new ones from standing in their crowns. */
class TakenIndex {
  private readonly cell = 16;
  private readonly cells = new Map<number, number[]>();

  add(x: number, y: number): void {
    const key = Math.floor(x / this.cell) * 65536 + Math.floor(y / this.cell);
    const list = this.cells.get(key);
    if (list) list.push(x, y);
    else this.cells.set(key, [x, y]);
  }

  within(x: number, y: number, radius: number): boolean {
    const cx = Math.floor(x / this.cell);
    const cy = Math.floor(y / this.cell);
    for (let ox = -1; ox <= 1; ox += 1) {
      for (let oy = -1; oy <= 1; oy += 1) {
        const list = this.cells.get((cx + ox) * 65536 + (cy + oy));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const dx = list[i] - x;
          const dy = list[i + 1] - y;
          if (dx * dx + dy * dy < radius * radius) return true;
        }
      }
    }
    return false;
  }
}

export interface TreeSites {
  /** Flat [x, y, x, y, ...] of trees in gardens, parks and woods. */
  planted: number[];
  /** Flat [x, y, x, y, ...] of trees on unbuilt islands. */
  wild: number[];
}

/**
 * Where trees stand beyond the single trees the map records: scattered through gardens, parks and woods, and in
 * clumps on the unbuilt islands. Each place is one cell of a grid, moved off-centre and kept or left empty by
 * a fixed hash, so the result is the same on every run. A tree keeps clear of the edge of its ground, of
 * buildings and water (`blocked`), of streets and paths, and of the trees already there (`existing`).
 */
export function scatterTreeSites(
  land: Land,
  wild: readonly IslandData[],
  streets: Streets | undefined,
  existing: readonly number[],
  blocked: (x: number, y: number) => boolean,
): TreeSites {
  const paths = new PathIndex(streets);
  let isBlocked = blocked;
  const taken = new TakenIndex();
  for (let i = 0; i < existing.length; i += 2) taken.add(existing[i], existing[i + 1]);

  const scatter = (
    outer: readonly number[],
    holes: readonly (readonly number[])[] | undefined,
    spacing: number,
    share: number,
    salt: number,
    out: number[],
  ): void => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < outer.length; i += 2) {
      if (outer[i] < minX) minX = outer[i];
      if (outer[i] > maxX) maxX = outer[i];
      if (outer[i + 1] < minY) minY = outer[i + 1];
      if (outer[i + 1] > maxY) maxY = outer[i + 1];
    }
    const onGround = (x: number, y: number): boolean => {
      if (!pointInFlatRing(x, y, outer)) return false;
      if (holes) for (const hole of holes) if (pointInFlatRing(x, y, hole)) return false;
      return !isBlocked(x, y);
    };
    const c = TREE_EDGE_CLEAR_M;
    const d = c * Math.SQRT1_2;
    /** The place and eight points around it at the clearance are all on the ground: a crown's width from any edge. */
    const clear = (x: number, y: number): boolean =>
      onGround(x, y) &&
      onGround(x + c, y) &&
      onGround(x - c, y) &&
      onGround(x, y + c) &&
      onGround(x, y - c) &&
      onGround(x + d, y + d) &&
      onGround(x - d, y + d) &&
      onGround(x + d, y - d) &&
      onGround(x - d, y - d);
    // Grid cells are numbered in world space, so two grounds side by side do not line their trees up
    for (let ix = Math.floor(minX / spacing); ix <= Math.floor(maxX / spacing); ix += 1) {
      for (let iy = Math.floor(minY / spacing); iy <= Math.floor(maxY / spacing); iy += 1) {
        if (hash2(ix, iy, salt) >= share) continue;
        const x = (ix + 0.15 + 0.7 * hash2(ix, iy, salt + 1)) * spacing;
        const y = (iy + 0.15 + 0.7 * hash2(ix, iy, salt + 2)) * spacing;
        if (x < minX || x > maxX || y < minY || y > maxY) continue;
        if (!clear(x, y)) continue;
        if (paths.near(x, y) || taken.within(x, y, spacing * 0.5)) continue;
        taken.add(x, y);
        out.push(x, y);
      }
    }
  };

  const planted: number[] = [];
  for (let s = 0; s < land.surfaces.length; s += 1) {
    const surf = land.surfaces[s];
    const rule = TREE_SPACING[surf.kind];
    if (rule) scatter(surf.poly.outer, surf.poly.holes, rule.spacing, rule.share, 1009 + s * 3, planted);
  }
  const wildSites: number[] = [];
  if (wild.length > 0) {
    // On open ground a quay, yard or square (any surface that is not green) stays clear of trees
    const hard = land.surfaces.filter((surf) => !TREE_SPACING[surf.kind] && surf.kind !== 'grass');
    isBlocked = (x, y) => blocked(x, y) || hard.some((surf) => pointInFlatRing(x, y, surf.poly.outer));
    for (const island of wild) {
      scatter(island.poly.outer, island.poly.holes, WILD_TREES.spacing, WILD_TREES.share, 7919 + island.id * 3, wildSites);
    }
  }
  return { planted, wild: wildSites };
}
