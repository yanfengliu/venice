// Canals section builder: real navigable Venice canal graph (Grand Canal, Giudecca Canal,
// Cannaregio Canal, Bacino di San Marco, Lagoon channels and internal rii), ACTV vaporetto piers,
// gondola stazi, traghetti, logistics wharves, bricole and Grand Canal mooring poles.

import { alongFlatPolyline, bridgeArchOffset, dist, pointInFlatRing, polylineLength, project, round1, simplify, type Vec2 } from '../../src/shared/geo.ts';
import type { BuildingData, CanalEdge, CanalKind, CanalNode, Canals, Land, Pier, Stazio, Streets, Wharf } from '../../src/shared/layout.ts';
import { resolvePontoons } from '../../src/shared/pontoons.ts';
import { elevationAt, railElevationAt, sestiereAt, subdividePolyline } from '../../src/shared/sestieri.ts';
import { CONFIG } from '../../src/sim/config.ts';
import type { OsmData } from './lib/osm.ts';
import { flat } from './land.ts';

function inBounds(p: Vec2, bounds: [number, number, number, number], pad = 120): boolean {
  return p[0] >= bounds[0] - pad && p[0] <= bounds[2] + pad && p[1] >= bounds[1] - pad && p[1] <= bounds[3] + pad;
}

function classifyCanal(name: string | undefined, isFerry: boolean, pts: readonly Vec2[]): { kind: CanalKind; width: number; depth: number; speedLimit: number } {
  const lower = (name ?? '').toLowerCase();
  if (lower.includes('canal grande') || lower.includes('canale grande')) {
    return { kind: 'grand', width: 46, depth: 5.0, speedLimit: 1.95 }; // 7 km/h real Venice Grand Canal limit
  }
  if (lower.includes('giudecca') || lower.includes('bacino di san marco') || lower.includes('bacino san marco')) {
    return { kind: 'giudecca', width: 150, depth: 11.0, speedLimit: 3.1 }; // 11 km/h
  }
  if (lower.includes('cannaregio') || lower.includes('rio nuovo') || lower.includes('scomenzera')) {
    return { kind: 'main', width: 22, depth: 3.8, speedLimit: 1.95 };
  }
  if (isFerry) {
    // Determine if this ferry corridor is Grand Canal, Giudecca/Bacino, or outer Lagoon
    const mid = pts[Math.floor(pts.length / 2)];
    if (mid[1] < -500 || mid[0] < -1400 || mid[0] > 1400 || mid[1] > 720) {
      return { kind: 'giudecca', width: 140, depth: 10.0, speedLimit: 3.6 };
    }
    // Inside central historic Venice along S-curve -> Grand Canal
    return { kind: 'grand', width: 44, depth: 4.8, speedLimit: 1.95 };
  }
  return { kind: 'rio', width: 8.5, depth: 2.2, speedLimit: 1.4 }; // 5 km/h inner rii limit
}

/** Find nearest street node index from packed [x, y, elev, ...] array. */
function nearestStreetNode(streets: Streets, x: number, y: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < streets.nodes.length; i += 3) {
    const d = Math.hypot(streets.nodes[i] - x, streets.nodes[i + 1] - y);
    if (d < bestD) {
      bestD = d;
      best = i / 3;
    }
  }
  return best;
}

interface BBoxPoly {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  ring: readonly number[];
}

function makeBBoxPoly(ring: readonly number[]): BBoxPoly {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    if (ring[i] < minX) minX = ring[i];
    if (ring[i] > maxX) maxX = ring[i];
    if (ring[i + 1] < minY) minY = ring[i + 1];
    if (ring[i + 1] > maxY) maxY = ring[i + 1];
  }
  return { minX, maxX, minY, maxY, ring };
}

function pointNearRing(x: number, y: number, poly: BBoxPoly, pad: number): boolean {
  if (x < poly.minX - pad || x > poly.maxX + pad || y < poly.minY - pad || y > poly.maxY + pad) return false;
  if (pointInFlatRing(x, y, poly.ring)) return true;
  if (pad <= 0) return false;
  const r = poly.ring;
  const padSq = pad * pad;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const ax = r[j];
    const ay = r[j + 1];
    const bx = r[i];
    const by = r[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    const px = ax + dx * t - x;
    const py = ay + dy * t - y;
    if (px * px + py * py <= padSq) return true;
  }
  return false;
}

export function buildCanals(
  osm: OsmData,
  land: Land,
  buildings: readonly BuildingData[],
  streets: Streets,
  log: (line: string) => void,
): Canals {
  const bounds = land.bounds;

  // ---- Spatial acceleration over all 6,224 building footprints and land/water polygons ----
  const CELL = 80;
  const bGrid = new Map<string, BBoxPoly[]>();
  const addBBoxToGrid = (grid: Map<string, BBoxPoly[]>, bp: BBoxPoly): void => {
    const x0 = Math.floor((bp.minX - 6) / CELL);
    const x1 = Math.floor((bp.maxX + 6) / CELL);
    const y0 = Math.floor((bp.minY - 6) / CELL);
    const y1 = Math.floor((bp.maxY + 6) / CELL);
    for (let gx = x0; gx <= x1; gx += 1) {
      for (let gy = y0; gy <= y1; gy += 1) {
        const k = `${gx},${gy}`;
        let arr = grid.get(k);
        if (!arr) {
          arr = [];
          grid.set(k, arr);
        }
        arr.push(bp);
      }
    }
  };
  for (const b of buildings) addBBoxToGrid(bGrid, makeBBoxPoly(b.poly));

  const islands = land.islands.map((isl) => ({
    outer: makeBBoxPoly(isl.poly.outer),
    holes: (isl.poly.holes ?? []).map(makeBBoxPoly),
  }));
  const cutouts = land.canalCutouts.map((c) => ({
    outer: makeBBoxPoly(c.outer),
    holes: (c.holes ?? []).map(makeBBoxPoly),
  }));

  const hitsBuilding = (x: number, y: number, pad = 0): boolean => {
    const arr = bGrid.get(`${Math.floor(x / CELL)},${Math.floor(y / CELL)}`);
    if (!arr) return false;
    for (let i = 0; i < arr.length; i += 1) {
      if (pointNearRing(x, y, arr[i], pad)) return true;
    }
    return false;
  };

  const inBBoxPoly = (x: number, y: number, bp: BBoxPoly): boolean =>
    x >= bp.minX && x <= bp.maxX && y >= bp.minY && y <= bp.maxY && pointInFlatRing(x, y, bp.ring);

  /** Exact analytic open-water test matching the 3D island/cutout stencil (outer rings + holes) & buildings. */
  const isOpenWater = (x: number, y: number, bldgPad = 1.0): boolean => {
    if (hitsBuilding(x, y, bldgPad)) return false;
    let inIsland = false;
    for (let i = 0; i < islands.length; i += 1) {
      const isl = islands[i];
      if (!inBBoxPoly(x, y, isl.outer)) continue;
      let inHole = false;
      for (let h = 0; h < isl.holes.length; h += 1) {
        if (inBBoxPoly(x, y, isl.holes[h])) {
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
    for (let i = 0; i < cutouts.length; i += 1) {
      const cut = cutouts[i];
      if (!inBBoxPoly(x, y, cut.outer)) continue;
      let inHole = false;
      for (let h = 0; h < cut.holes.length; h += 1) {
        if (inBBoxPoly(x, y, cut.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) return true;
    }
    return false;
  };

  // ---- Fast 5 m rasterized water + Chamfer medial-axis clearance field ---------------------
  // Guarantees every Grand Canal, Giudecca, Cannaregio & lagoon corridor follows true open water
  // dead-center down the channel without ever clipping an island corner or palazzo footprint.
  const GRID = 5;
  const gMinX = Math.floor((bounds[0] - 120) / GRID) * GRID;
  const gMinY = Math.floor((bounds[1] - 120) / GRID) * GRID;
  const gW = Math.ceil((bounds[2] + 120 - gMinX) / GRID) + 1;
  const gH = Math.ceil((bounds[3] + 120 - gMinY) / GRID) + 1;
  const waterMask = new Uint8Array(gW * gH).fill(1); // default open lagoon water

  const rasterizePoly = (bp: BBoxPoly, val: number): void => {
    const r = bp.ring;
    const n = r.length;
    if (n < 6) return;
    const iy0 = Math.max(0, Math.floor((bp.minY - gMinY) / GRID));
    const iy1 = Math.min(gH - 1, Math.ceil((bp.maxY - gMinY) / GRID));
    const xs: number[] = [];
    for (let iy = iy0; iy <= iy1; iy += 1) {
      const y = gMinY + (iy + 0.5) * GRID;
      xs.length = 0;
      for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
        const y0 = r[j + 1];
        const y1 = r[i + 1];
        if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
          xs.push(r[j] + ((y - y0) / (y1 - y0)) * (r[i] - r[j]));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      const row = iy * gW;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const ix0 = Math.max(0, Math.floor((xs[k] - gMinX) / GRID));
        const ix1 = Math.min(gW - 1, Math.floor((xs[k + 1] - gMinX) / GRID));
        for (let ix = ix0; ix <= ix1; ix += 1) waterMask[row + ix] = val;
      }
    }
  };

  for (const isl of islands) {
    rasterizePoly(isl.outer, 0);
    for (const h of isl.holes) rasterizePoly(h, 1);
  }
  for (const cut of cutouts) {
    rasterizePoly(cut.outer, 1);
    for (const h of cut.holes) rasterizePoly(h, 0);
  }
  for (const b of buildings) rasterizePoly(makeBBoxPoly(b.poly), 0);

  // Two-pass Chamfer distance transform (10/14 weights -> exact metres from shore/building)
  const INF_D = 100_000;
  const distGrid = new Int32Array(gW * gH);
  for (let i = 0; i < waterMask.length; i += 1) distGrid[i] = waterMask[i] ? INF_D : 0;
  for (let y = 0; y < gH; y += 1) {
    const row = y * gW;
    for (let x = 0; x < gW; x += 1) {
      const i = row + x;
      let d = distGrid[i];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, distGrid[i - 1] + 10);
      if (y > 0) {
        d = Math.min(d, distGrid[i - gW] + 10);
        if (x > 0) d = Math.min(d, distGrid[i - gW - 1] + 14);
        if (x + 1 < gW) d = Math.min(d, distGrid[i - gW + 1] + 14);
      }
      distGrid[i] = d;
    }
  }
  for (let y = gH - 1; y >= 0; y -= 1) {
    const row = y * gW;
    for (let x = gW - 1; x >= 0; x -= 1) {
      const i = row + x;
      let d = distGrid[i];
      if (d === 0) continue;
      if (x + 1 < gW) d = Math.min(d, distGrid[i + 1] + 10);
      if (y + 1 < gH) {
        d = Math.min(d, distGrid[i + gW] + 10);
        if (x + 1 < gW) d = Math.min(d, distGrid[i + gW + 1] + 14);
        if (x > 0) d = Math.min(d, distGrid[i + gW - 1] + 14);
      }
      distGrid[i] = d;
    }
  }
  const clearanceAtCell = (ix: number, iy: number): number => {
    if (ix < 0 || iy < 0 || ix >= gW || iy >= gH) return 0;
    return (distGrid[iy * gW + ix] / 10) * GRID;
  };
  const cellOf = (x: number, y: number): [number, number] => [
    Math.max(0, Math.min(gW - 1, Math.floor((x - gMinX) / GRID))),
    Math.max(0, Math.min(gH - 1, Math.floor((y - gMinY) / GRID))),
  ];
  const worldOfCell = (ix: number, iy: number): Vec2 => [gMinX + (ix + 0.5) * GRID, gMinY + (iy + 0.5) * GRID];

  /** Snap a world point to the nearest open-water grid cell maximizing wall clearance. */
  const snapToSafeWater = (pt: Vec2, minClear = 4.0, maxRadius = 85): Vec2 => {
    const [cx0, cy0] = cellOf(pt[0], pt[1]);
    if (clearanceAtCell(cx0, cy0) >= minClear && !hitsBuilding(pt[0], pt[1], 1.5)) return pt;
    const maxR = Math.ceil(maxRadius / GRID);
    for (let r = 1; r <= maxR; r += 1) {
      let best: Vec2 | null = null;
      let bestC = -1;
      for (let dy = -r; dy <= r; dy += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const ix = cx0 + dx;
          const iy = cy0 + dy;
          const c = clearanceAtCell(ix, iy);
          if (c < minClear) continue;
          const w = worldOfCell(ix, iy);
          if (hitsBuilding(w[0], w[1], 1.5)) continue;
          if (c > bestC) {
            bestC = c;
            best = w;
          }
        }
      }
      if (best) return best;
    }
    return pt;
  };

  /** Climb the water-clearance distance field from a snapped point to the channel medial axis. */
  const centerInChannel = (pt: Vec2, minClear = 5.0, maxRadius = 26): Vec2 => {
    const base = snapToSafeWater(pt, minClear, 85);
    let [cx, cy] = cellOf(base[0], base[1]);
    let bestC = clearanceAtCell(cx, cy);
    for (let step = 0; step < 6; step += 1) {
      let nx = cx;
      let ny = cy;
      let nc = bestC;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const tx = cx + dx;
          const ty = cy + dy;
          const tw = worldOfCell(tx, ty);
          if (Math.hypot(tw[0] - base[0], tw[1] - base[1]) > maxRadius) continue;
          const c = clearanceAtCell(tx, ty);
          if (c > nc && !hitsBuilding(tw[0], tw[1], 1.5)) {
            nc = c;
            nx = tx;
            ny = ty;
          }
        }
      }
      if (nx === cx && ny === cy) break;
      cx = nx;
      cy = ny;
      bestC = nc;
    }
    return worldOfCell(cx, cy);
  };

  /** Medial-axis A* on the 5 m water clearance field from A to B (stays centered in open canals). */
  const routeWaterGrid = (a: Vec2, b: Vec2): Vec2[] | null => {
    const sa = snapToSafeWater(a, 2.5, 70);
    const sb = snapToSafeWater(b, 2.5, 70);
    const [sx, sy] = cellOf(sa[0], sa[1]);
    const [ex, ey] = cellOf(sb[0], sb[1]);
    const start = sy * gW + sx;
    const goal = ey * gW + ex;
    if (start === goal) return [a, b];

    // Bounded local A* box around segment endpoints with generous detour margin
    const padCells = 160;
    const bx0 = Math.max(0, Math.min(sx, ex) - padCells);
    const bx1 = Math.min(gW - 1, Math.max(sx, ex) + padCells);
    const by0 = Math.max(0, Math.min(sy, ey) - padCells);
    const by1 = Math.min(gH - 1, Math.max(sy, ey) + padCells);

    const gCost = new Map<number, number>();
    const parent = new Map<number, number>();
    const closed = new Set<number>();
    const heapN: number[] = [start];
    const heapF: number[] = [Math.hypot(ex - sx, ey - sy)];
    gCost.set(start, 0);

    const push = (n: number, f: number): void => {
      heapN.push(n);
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

    const DIRS: [number, number, number][] = [
      [1, 0, 1],
      [-1, 0, 1],
      [0, 1, 1],
      [0, -1, 1],
      [1, 1, 1.4142],
      [1, -1, 1.4142],
      [-1, 1, 1.4142],
      [-1, -1, 1.4142],
    ];

    let found = false;
    let iters = 0;
    while (heapN.length > 0 && iters < 200_000) {
      iters += 1;
      const u = pop();
      if (closed.has(u)) continue;
      closed.add(u);
      if (u === goal) {
        found = true;
        break;
      }
      const ux = u % gW;
      const uy = (u - ux) / gW;
      const ug = gCost.get(u)!;
      for (const [dx, dy, stepLen] of DIRS) {
        const vx = ux + dx;
        const vy = uy + dy;
        if (vx < bx0 || vx > bx1 || vy < by0 || vy > by1) continue;
        const v = vy * gW + vx;
        if (closed.has(v) || !waterMask[v]) continue;
        const clr = (distGrid[v] / 10) * GRID;
        // Smoothly prefer medial axis (maximum clearance from both banks & buildings)
        const wallPenalty = 1.0 + 18.0 / Math.max(2.5, clr);
        const ng = ug + stepLen * wallPenalty;
        const prevG = gCost.get(v);
        if (prevG === undefined || ng < prevG) {
          gCost.set(v, ng);
          parent.set(v, u);
          push(v, ng + Math.hypot(ex - vx, ey - vy));
        }
      }
    }
    if (!found) return null;

    const raw: Vec2[] = [];
    let cur: number | undefined = goal;
    while (cur !== undefined) {
      const cx = cur % gW;
      const cy = (cur - cx) / gW;
      raw.push(worldOfCell(cx, cy));
      cur = parent.get(cur);
    }
    raw.reverse();
    raw[0] = a;
    raw[raw.length - 1] = b;
    // Light Laplacian smoothing keeping every interior point strictly in clear water
    for (let pass = 0; pass < 3; pass += 1) {
      for (let i = 1; i < raw.length - 1; i += 1) {
        const sx2 = raw[i - 1][0] * 0.25 + raw[i][0] * 0.5 + raw[i + 1][0] * 0.25;
        const sy2 = raw[i - 1][1] * 0.25 + raw[i][1] * 0.5 + raw[i + 1][1] * 0.25;
        const [cx, cy] = cellOf(sx2, sy2);
        if (waterMask[cy * gW + cx] && clearanceAtCell(cx, cy) >= 5.0 && !hitsBuilding(sx2, sy2, 2.0)) {
          raw[i] = [sx2, sy2];
        }
      }
    }
    return simplify(raw, 0.8);
  };

  /** Measure clear distance to any building or dry land along unit direction (ux, uy) up to maxDist. */
  const rayWaterDist = (x: number, y: number, ux: number, uy: number, maxDist: number, bldgPad: number): number => {
    for (let d = 1.0; d <= maxDist; d += 1.0) {
      if (!isOpenWater(x + ux * d, y + uy * d, bldgPad)) return Math.max(0, d - 1.0);
    }
    return maxDist;
  };

  /** Refine an edge polyline into water-centered subsegments clear of buildings and dry land. */
  const refineWaterPolyline = (rawPts: Vec2[], isSpine: boolean): Vec2[] => {
    if (!isSpine) {
      // Check if non-spine raw polyline already stays strictly in open water clear of buildings
      const flatRaw = flat(rawPts);
      const rawLen = Math.max(1, polylineLength(rawPts));
      const steps = Math.max(4, Math.ceil(rawLen));
      let clean = true;
      for (let s = 0; s <= steps; s += 1) {
        const sm = alongFlatPolyline(flatRaw, (s / steps) * rawLen);
        if (!isOpenWater(sm.x, sm.y, 1.05)) {
          clean = false;
          break;
        }
      }
      if (clean) return rawPts;
      // Attempt water-grid refinement for clipped inner rii without excessive detours
      const routed = routeWaterGrid(rawPts[0], rawPts[rawPts.length - 1]);
      if (routed && routed.length >= 2 && polylineLength(routed) <= rawLen * 1.45 + 15) {
        return routed;
      }
      return rawPts;
    }
    const routed: Vec2[] = [rawPts[0]];
    for (let i = 1; i < rawPts.length; i += 1) {
      const seg = routeWaterGrid(rawPts[i - 1], rawPts[i]);
      if (seg && seg.length >= 2) {
        for (let k = 1; k < seg.length; k += 1) routed.push(seg[k]);
      } else {
        routed.push(rawPts[i]);
      }
    }
    // Perpendicular bank-centering pass on interior vertices maximizing symmetric water+building clearance
    for (let pass = 0; pass < 4; pass += 1) {
      for (let i = 1; i < routed.length - 1; i += 1) {
        const dx = routed[i + 1][0] - routed[i - 1][0];
        const dy = routed[i + 1][1] - routed[i - 1][1];
        const dLen = Math.hypot(dx, dy);
        if (dLen < 0.5) continue;
        const sx = dy / dLen;
        const sy = -dx / dLen;
        const px = routed[i][0];
        const py = routed[i][1];
        const dR = rayWaterDist(px, py, sx, sy, 28, 1.8);
        const dL = rayWaterDist(px, py, -sx, -sy, 28, 1.8);
        if (Math.min(dR, dL) >= 16) continue;
        const shift = Math.max(-7, Math.min(7, (dR - dL) * 0.45));
        if (Math.abs(shift) < 0.5) continue;
        const nx = px + sx * shift;
        const ny = py + sy * shift;
        if (!isOpenWater(nx, ny, 2.0)) continue;
        const nR = rayWaterDist(nx, ny, sx, sy, 28, 1.8);
        const nL = rayWaterDist(nx, ny, -sx, -sy, 28, 1.8);
        if (Math.min(nR, nL) > Math.min(dR, dL) + 0.4) {
          routed[i] = [nx, ny];
        }
      }
    }
    return simplify(routed, 0.9);
  };
  // ---- Collect navigable polylines: OSM waterway=canal + key ACTV ferry routes --------------
  interface RawWaterway {
    pts: Vec2[];
    name?: string;
    isFerry: boolean;
  }
  const waterways: RawWaterway[] = [];

  // Count OSM node reuse across all waterway=canal ways so true Venetian canal T-junctions
  // (e.g. Rio San Luca x Rio dei Fuseri x Rio Orseolo x Bacino Orseolo) NEVER get skipped or merged away!
  const canalWays = [...osm.taggedWays('waterway', 'canal')];
  const canalNodeUse = new Map<number, number>();
  for (const w of canalWays) {
    for (const nid of w.nodes) {
      canalNodeUse.set(nid, (canalNodeUse.get(nid) ?? 0) + 1);
    }
  }
  for (const w of canalWays) {
    // Split every canal way at shared OSM junction nodes before 0.5 m simplification so every real
    // rio intersection becomes an exact shared graph node without chord-cutting palazzo corners (F0).
    const rawIds = w.nodes.filter((nid) => osm.hasNode(nid));
    if (rawIds.length < 2) continue;
    let segStart = 0;
    for (let i = 1; i < rawIds.length; i += 1) {
      const isJunction = i === rawIds.length - 1 || (canalNodeUse.get(rawIds[i]) ?? 0) >= 2;
      if (!isJunction) continue;
      const slicePts = rawIds.slice(segStart, i + 1).map((nid) => osm.xy(nid));
      segStart = i;
      const pts = simplify(slicePts, 0.5);
      if (pts.length < 2 || polylineLength(pts) < 4) continue;
      if (!pts.some((pt) => inBounds(pt, bounds, 60))) continue;
      waterways.push({ pts, name: w.tags?.name, isFerry: false });
    }
  }

  // Add ACTV ferry route geometries (Lines 1, 2, 4.1, 4.2, 5.1) for clean Grand Canal, Giudecca & Lagoon spine
  const wantedRefs = new Set(['1', '2', '4.1', '4.2', '5.1']);
  const seenWayIds = new Set<number>();
  for (const rel of osm.taggedRelations('route', 'ferry')) {
    const ref = rel.tags?.ref ?? '';
    if (!wantedRefs.has(ref)) continue;
    for (const m of rel.members) {
      if (m.type !== 'way' || seenWayIds.has(m.ref)) continue;
      const w = osm.ways.get(m.ref);
      if (!w) continue;
      seenWayIds.add(m.ref);
      const pts = simplify(osm.wayPoints(w), 4.0).filter((pt) => inBounds(pt, bounds, 200));
      if (pts.length < 2 || polylineLength(pts) < 15) continue;
      waterways.push({ pts, name: w.tags?.name ?? rel.tags?.name, isFerry: true });
    }
  }

  // Canonical Grand Canal + Giudecca + Bacino di San Marco + Cannaregio spines with dense S-curve
  // mid-channel waypoints so boats trace the actual open canal without cutting across palazzi.
  const p = (lat: number, lon: number): Vec2 => project(lat, lon);
  const grandCanalSpine: Vec2[] = [
    p(45.4398, 12.3095), // Tronchetto
    p(45.4426, 12.3135), // Canale del Tronchetto north entrance
    p(45.4414, 12.3174), // Canale di Santa Chiara
    p(45.4388, 12.3183), // Piazzale Roma
    p(45.4395, 12.3198), // Costituzione curve
    p(45.4408, 12.3212), // Ferrovia
    p(45.4413, 12.3229), // Scalzi
    p(45.4412, 12.3243), // Scalzi east
    p(45.4411, 12.3257), // Riva di Biasio
    p(45.4420, 12.3274), // Bend toward San Marcuola
    p(45.4426, 12.3289), // San Marcuola
    p(45.4421, 12.3302), // East of San Marcuola
    p(45.4414, 12.3311), // San Stae mid-channel
    p(45.4409, 12.3324), // Mid-channel San Stae -> Ca' d'Oro
    p(45.4404, 12.3338), // Ca' d'Oro
    p(45.4398, 12.3350), // Sofia bend
    p(45.4390, 12.3358), // Rialto Mercato
    p(45.4380, 12.3359), // Ponte di Rialto
    p(45.4373, 12.3355), // Rialto south
    p(45.4368, 12.3347), // San Silvestro
    p(45.4362, 12.3332), // Mid-channel Silvestro -> Sant'Angelo
    p(45.4357, 12.3315), // Sant'Angelo
    p(45.4357, 12.3296), // Mid-channel Sant'Angelo -> San Tomà
    p(45.4355, 12.3279), // San Tomà
    p(45.4345, 12.3269), // Ca' Foscari volta di canal
    p(45.4335, 12.3274), // Ca' Rezzonico mid-channel
    p(45.4325, 12.3279), // Mid-channel Rezzonico -> Accademia
    p(45.4317, 12.3289), // Ponte dell'Accademia
    p(45.4313, 12.3309), // Mid-channel Accademia -> Giglio
    p(45.4313, 12.3329), // Giglio
    p(45.4312, 12.3354), // Salute
    p(45.43225, 12.33805), // San Marco Vallaresso
    p(45.4324, 12.3426), // San Zaccaria
    p(45.4322, 12.3489), // Arsenale
    p(45.4290, 12.3555), // Giardini
    p(45.4256, 12.3622), // Sant'Elena
  ].map((pt) => centerInChannel(pt, 7.5, 22));
  const giudeccaSpine: Vec2[] = [
    grandCanalSpine[0], // Exact Tronchetto junction
    centerInChannel(p(45.4320, 12.3030), 8.0, 30), // Clean SW corner outside Tronchetto island (no self-crossing hairpin!)
    centerInChannel(p(45.4292, 12.3110), 8.0, 30), // Open Giudecca Canal south of Santa Marta peninsula
    centerInChannel(p(45.4305, 12.3183), 5.0, 26), // San Basilio
    centerInChannel(p(45.4291, 12.3254), 5.0, 26), // Zattere
    centerInChannel(p(45.4278, 12.3266), 5.0, 26), // Giudecca Palanca
    centerInChannel(p(45.4272, 12.3324), 5.0, 26), // Redentore
    centerInChannel(p(45.4282, 12.3385), 5.0, 26), // Zitelle
    centerInChannel(p(45.4302, 12.3422), 5.0, 26), // San Giorgio
    grandCanalSpine[32], // Exact San Zaccaria junction
  ];
  const northLagoonSpine: Vec2[] = [
    grandCanalSpine[9], // Exact San Geremia / Palazzo Labia -> Cannaregio Canal junction
    centerInChannel(p(45.4434, 12.3267), 3.0, 20), // Mid Cannaregio
    centerInChannel(p(45.4441, 12.3248), 3.0, 20), // Guglie
    centerInChannel(p(45.4448, 12.3229), 3.0, 20), // Mid Guglie -> Tre Archi
    centerInChannel(p(45.4455, 12.3210), 3.0, 20), // Tre Archi
    centerInChannel(p(45.4488, 12.3248), 5.0, 24), // North Cannaregio open lagoon
    centerInChannel(p(45.4470, 12.3345), 3.0, 20), // Madonna dell'Orto
    centerInChannel(p(45.4443, 12.3418), 3.0, 20), // Fondamente Nove
    centerInChannel(p(45.4420, 12.3490), 3.0, 20), // Ospedale / Celestia
    centerInChannel(p(45.4395, 12.3568), 3.0, 20), // Bacini
    centerInChannel(p(45.4335, 12.3635), 3.0, 20), // San Pietro / East Lagoon
    grandCanalSpine[grandCanalSpine.length - 1], // Exact Sant'Elena junction
  ];
  // Direct link branching north from Tronchetto's north entrance to Tre Archi (avoids overlapping edge 0/1)
  const westLagoonSpine: Vec2[] = [
    grandCanalSpine[1], // Exact Canale del Tronchetto north entrance
    centerInChannel(p(45.4452, 12.3145), 4.0, 22), // Open Western Lagoon
    northLagoonSpine[4], // Exact Tre Archi junction
  ];

  waterways.push({ pts: grandCanalSpine, name: 'Canal Grande', isFerry: true });
  waterways.push({ pts: giudeccaSpine, name: 'Canale della Giudecca', isFerry: true });
  waterways.push({ pts: northLagoonSpine, name: 'Canale di Cannaregio', isFerry: true });
  waterways.push({ pts: westLagoonSpine, name: 'Canale della Scomenzera', isFerry: true });

  // ---- Snap points into a connected canal graph -------------------------------------------
  const nodes: CanalNode[] = [];
  const SNAP_M = 16;
  let spineNodeCount = Infinity;

  const getOrCreateNode = (pt: Vec2, kind: CanalNode['kind'] = 'junction', name?: string, snapM = SNAP_M): number => {
    const safePt = isOpenWater(pt[0], pt[1], 1.2) ? pt : snapToSafeWater(pt, 1.5, 36);
    for (let i = 0; i < nodes.length; i += 1) {
      const lim = i < spineNodeCount ? SNAP_M : snapM;
      if (Math.hypot(nodes[i].x - safePt[0], nodes[i].y - safePt[1]) <= lim) {
        if (kind !== 'junction' && nodes[i].kind === 'junction') {
          nodes[i].kind = kind;
          if (name) nodes[i].name = name;
        }
        return i;
      }
    }
    const id = nodes.length;
    nodes.push({ id, x: round1(safePt[0]), y: round1(safePt[1]), kind, ...(name ? { name } : {}) });
    return id;
  };

  /** Check that an oriented full vessel hull box (dense perimeter/interior grid) stays strictly in open water
   *  and outside every building footprint (F0). */
  const hullClearsWater = (x: number, y: number, heading: number, halfLen: number, halfBeam: number, bldgPad = 0.4): boolean => {
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    const lSteps = Math.max(4, Math.ceil((halfLen * 2) / 3.0));
    for (let li = 0; li <= lSteps; li += 1) {
      const fl = -halfLen + (li / lSteps) * (halfLen * 2);
      for (const fb of [-halfBeam, -halfBeam * 0.5, 0, halfBeam * 0.5, halfBeam]) {
        const px = x + c * fl - s * fb;
        const py = y + s * fl + c * fb;
        if (!isOpenWater(px, py, bldgPad)) return false;
      }
    }
    return true;
  };

  /** Exact piecewise-linear bridge & rail viaduct soffit matching src/render/static/bridges.ts across full oriented hulls (F2). */
  const computeEdgeBridgeClearance = (ptsFlat: readonly number[], edgeLen: number, edgeW: number): number => {
    let clr = 99;
    const laneOff = edgeW < 18.5 ? 0 : Math.min(8.5, edgeW * 0.5 * CONFIG.marine.laneOffsetFraction);
    const hl = laneOff > 0 ? 11.9 : 5.4;
    const hb = laneOff > 0 ? 2.15 : 0.85;
    const laneCenters = laneOff > 0 ? [-laneOff, laneOff] : [0];
    const cSteps = Math.max(8, Math.ceil(edgeLen));

    // Exact AABB over the entire canal edge (never miss a mid-segment bridge like Ponte Manin on a 2-vertex straight edge!)
    let eMinX = Infinity;
    let eMaxX = -Infinity;
    let eMinY = Infinity;
    let eMaxY = -Infinity;
    for (let k = 0; k < ptsFlat.length; k += 2) {
      const px = ptsFlat[k];
      const py = ptsFlat[k + 1];
      if (px < eMinX) eMinX = px;
      if (px > eMaxX) eMaxX = px;
      if (py < eMinY) eMinY = py;
      if (py > eMaxY) eMaxY = py;
    }
    const edgePad = laneOff + hl + hb + 2;

    // Pre-filter candidate bridges and rail segments overlapping this canal edge's padded AABB
    const nearBridges: {
      br: (typeof streets.bridges)[number];
      bdx: number;
      bdy: number;
      bLen: number;
      bLen2: number;
      baseZ: number;
      deckThick: number;
      segs: number;
      halfBridgeW: number;
    }[] = [];
    for (const br of streets.bridges) {
      const bdx = br.x1 - br.x0;
      const bdy = br.y1 - br.y0;
      const bLen = Math.hypot(bdx, bdy);
      if (bLen < 1) continue;
      const halfBridgeW = br.width * 0.5 + 0.35;
      const bMinX = Math.min(br.x0, br.x1) - halfBridgeW;
      const bMaxX = Math.max(br.x0, br.x1) + halfBridgeW;
      const bMinY = Math.min(br.y0, br.y1) - halfBridgeW;
      const bMaxY = Math.max(br.y0, br.y1) + halfBridgeW;
      if (bMaxX < eMinX - edgePad || bMinX > eMaxX + edgePad || bMaxY < eMinY - edgePad || bMinY > eMaxY + edgePad) {
        continue;
      }
      const bmx = (br.x0 + br.x1) * 0.5;
      const bmy = (br.y0 + br.y1) * 0.5;
      const isMajor =
        br.style === 'rialto' || br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione';
      nearBridges.push({
        br,
        bdx,
        bdy,
        bLen,
        bLen2: bLen * bLen,
        baseZ: elevationAt(bmx, bmy),
        deckThick: br.style === 'rialto' ? 1.0 : 0.42,
        segs: isMajor ? 10 : 6,
        halfBridgeW,
      });
    }

    const nearRailSegs: { ax: number; ay: number; dx: number; dy: number; len2: number; za: number; zb: number }[] = [];
    const railHalfW = 1.4 + 0.35;
    for (const rawRail of streets.rails) {
      const rail = subdividePolyline(rawRail, 4);
      for (let k = 0; k < rail.length - 2; k += 2) {
        const ax = rail[k];
        const ay = rail[k + 1];
        const bx = rail[k + 2];
        const by = rail[k + 3];
        const rMinX = Math.min(ax, bx) - railHalfW;
        const rMaxX = Math.max(ax, bx) + railHalfW;
        const rMinY = Math.min(ay, by) - railHalfW;
        const rMaxY = Math.max(ay, by) + railHalfW;
        if (rMaxX < eMinX - edgePad || rMinX > eMaxX + edgePad || rMaxY < eMinY - edgePad || rMinY > eMaxY + edgePad) {
          continue;
        }
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy;
        if (len2 > 1e-4) {
          nearRailSegs.push({ ax, ay, dx, dy, len2, za: railElevationAt(ax, ay), zb: railElevationAt(bx, by) });
        }
      }
    }

    if (nearBridges.length === 0 && nearRailSegs.length === 0) return 99;

    for (let s = 0; s <= cSteps; s += 1) {
      const distS = (s / cSteps) * edgeLen;
      const sample = alongFlatPolyline(ptsFlat, distS);
      const pB = alongFlatPolyline(ptsFlat, Math.max(0, distS - 10));
      const pF = alongFlatPolyline(ptsFlat, Math.min(edgeLen, distS + 10));
      const h = Math.hypot(pF.x - pB.x, pF.y - pB.y) > 0.01 ? Math.atan2(pF.y - pB.y, pF.x - pB.x) : sample.heading;
      const ch = Math.cos(h);
      const sh = Math.sin(h);
      const sx = Math.sin(h);
      const sy = -Math.cos(h);
      for (const lc of laneCenters) {
        const cx0 = sample.x + sx * lc;
        const cy0 = sample.y + sy * lc;
        for (const fl of [-hl, -hl * 0.5, 0, hl * 0.5, hl]) {
          for (const fb of [-hb, 0, hb]) {
            const px = cx0 + ch * fl - sh * fb;
            const py = cy0 + sh * fl + ch * fb;
            for (const nb of nearBridges) {
              const uRaw = ((px - nb.br.x0) * nb.bdx + (py - nb.br.y0) * nb.bdy) / nb.bLen2;
              if (uRaw < -0.02 || uRaw > 1.02) continue;
              const u = Math.max(0, Math.min(1, uRaw));
              const bx = nb.br.x0 + nb.bdx * u;
              const by = nb.br.y0 + nb.bdy * u;
              if (Math.hypot(px - bx, py - by) <= nb.halfBridgeW) {
                const segF = u * nb.segs;
                const i0 = Math.min(nb.segs - 1, Math.floor(segF));
                const frac = segF - i0;
                const z0 = nb.baseZ + 0.25 + bridgeArchOffset(i0 / nb.segs, nb.br.arch);
                const z1 = nb.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / nb.segs, nb.br.arch);
                const soffit = z0 + (z1 - z0) * frac - nb.deckThick;
                if (soffit < clr) clr = Math.max(0.5, soffit);
              }
            }
            for (const rs of nearRailSegs) {
              const u = Math.max(0, Math.min(1, ((px - rs.ax) * rs.dx + (py - rs.ay) * rs.dy) / rs.len2));
              const rx = rs.ax + rs.dx * u;
              const ry = rs.ay + rs.dy * u;
              if (Math.hypot(px - rx, py - ry) <= railHalfW) {
                const soffit = rs.za + (rs.zb - rs.za) * u - 0.3;
                if (soffit < clr) clr = Math.max(0.5, soffit);
              }
            }
          }
        }
      }
    }
    return Math.floor(clr * 100) / 100;
  };

  // Pre-seed spine nodes first so rii snap cleanly onto the Grand Canal / Giudecca / Cannaregio nodes
  const edges: CanalEdge[] = [];
  const edgeKeys = new Set<string>();

  const pushCanalEdge = (
    a: number,
    b: number,
    pts: Vec2[],
    spec: ReturnType<typeof classifyCanal>,
    name?: string,
    isSpine = false,
  ): boolean => {
    if (a === b) return false;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = `${lo}:${hi}`;
    if (edgeKeys.has(key)) return false;

    const rawOriented = a === lo ? pts : [...pts].reverse();
    const refined = refineWaterPolyline(rawOriented, isSpine);
    const flatPts = flat(refined);
    let flatLen = 0;
    for (let k = 2; k < flatPts.length; k += 2) {
      flatLen += Math.hypot(flatPts[k] - flatPts[k - 2], flatPts[k + 1] - flatPts[k - 1]);
    }
    const len = Math.max(2, round1(flatLen));

    // Verify EVERY 0.5 m sample (including exact rounded endpoints!) against BOTH dry land and building footprints!
    let minClearHalf = spec.width * 0.5;
    let effectiveWidth = spec.width;
    const hullPad = spec.kind === 'rio' ? 1.05 : 2.2;
    if (!isSpine) {
      const endX = flatPts[flatPts.length - 2];
      const endY = flatPts[flatPts.length - 1];
      if (!isOpenWater(flatPts[0], flatPts[1], hullPad) || !isOpenWater(endX, endY, hullPad)) return false;
    }
    // Also test exact final-validator 1 m step coordinates so no rounding/grid-phase mismatch can slip through!
    if (!isSpine) {
      const vSteps = Math.max(8, Math.ceil(len));
      for (let s = 0; s <= vSteps; s += 1) {
        const sm = alongFlatPolyline(flatPts, (s / vSteps) * len);
        if (!isOpenWater(sm.x, sm.y, hullPad)) return false;
      }
    }
    const samples = Math.max(16, Math.ceil(len * 2));
    for (let s = 0; s <= samples; s += 1) {
      const distS = (s / samples) * len;
      const sample = alongFlatPolyline(flatPts, distS);
      if (!isOpenWater(sample.x, sample.y, hullPad)) {
        if (!isSpine) return false;
      }
      if (spec.kind === 'rio' && !isSpine) {
        const pB = alongFlatPolyline(flatPts, Math.max(0, distS - 6));
        const pF = alongFlatPolyline(flatPts, Math.min(len, distS + 6));
        const h = Math.hypot(pF.x - pB.x, pF.y - pB.y) > 0.01 ? Math.atan2(pF.y - pB.y, pF.x - pB.x) : sample.heading;
        const c = Math.cos(h);
        const si = Math.sin(h);
        // Clamp longitudinal probe within edge span near T-junctions (matching wide-canal line 925;
        // dead-end degree-1 tips are still trimmed with full +-5.6 m clearance below so sterns clear end walls!).
        const backLim = Math.min(5.4, distS + 1.2);
        const fwdLim = Math.min(5.4, len - distS + 1.2);
        for (const fl of [-backLim, -backLim * 0.5, 0, fwdLim * 0.5, fwdLim]) {
          for (const fb of [-0.72, 0.72]) {
            if (hitsBuilding(sample.x + c * fl - si * fb, sample.y + si * fl + c * fb, 0.15)) return false;
          }
        }
      }
      if (spec.kind !== 'rio') {
        const sx = Math.sin(sample.heading);
        const sy = -Math.cos(sample.heading);
        const dR = rayWaterDist(sample.x, sample.y, sx, sy, 26, 0.5);
        const dL = rayWaterDist(sample.x, sample.y, -sx, -sy, 26, 0.5);
        minClearHalf = Math.min(minClearHalf, Math.min(dR, dL));
      }
    }

    if (spec.kind !== 'rio') {
      // Clamp effective width so FULL starboard/port vessel hulls (23.8 m × 4.2 m) NEVER enter dry banks or buildings (F0)!
      const maxOffset = Math.max(0, minClearHalf - 2.3);
      const maxWidthForLanes = maxOffset / (0.5 * CONFIG.marine.laneOffsetFraction);
      // Inside straight Guglie stretch of Canale di Cannaregio, keep 18.6 m (2.65 m offset) so docked vaporetti
      // fit 100% wet beside traffic; keep the curved Palazzo Labia mouth (e66/e67) at 19.0 m (~3.99 m offset) so
      // turning vaporetti clear oncoming barges without bloating the Grand Canal n13 junction box!
      const midPt = alongFlatPolyline(flatPts, len * 0.5);
      const inGuglieCannaregio = name === 'Canale di Cannaregio' && midPt.x > -840 && midPt.x < -580 && midPt.y < 850;
      const inMouthCannaregio = name === 'Canale di Cannaregio' && midPt.x >= -580 && midPt.x < -460 && midPt.y < 850;
      const capW = inGuglieCannaregio ? 18.6 : inMouthCannaregio ? 19.0 : spec.width;
      effectiveWidth = Math.max(7.0, Math.min(capW, maxWidthForLanes));
      // Verify BOTH travel lanes across FULL 23.8 m × 4.2 m vaporetto hull every 1 m at exact runtime smooth-chord heading
      const checkLanesClean = (w: number): boolean => {
        const off = w < 18.5 ? 0 : Math.min(8.5, w * 0.5 * CONFIG.marine.laneOffsetFraction);
        if (off <= 0) return true;
        for (let s = 0; s <= samples; s += 1) {
          const distS = (s / samples) * len;
          const sample = alongFlatPolyline(flatPts, distS);
          const pB = alongFlatPolyline(flatPts, Math.max(0, distS - 10));
          const pF = alongFlatPolyline(flatPts, Math.min(len, distS + 10));
          const h = Math.hypot(pF.x - pB.x, pF.y - pB.y) > 0.01 ? Math.atan2(pF.y - pB.y, pF.x - pB.x) : sample.heading;
          const sx = Math.sin(h);
          const sy = -Math.cos(h);
          // Clamp bow/stern length check inside edge span near corners so sharp junction bends don't false-reject wide canals
          const hlEff = Math.min(11.9, Math.max(4.0, Math.min(distS, len - distS) + 3.0));
          if (
            !hullClearsWater(sample.x + sx * off, sample.y + sy * off, h, hlEff, 2.15, 0.15) ||
            !hullClearsWater(sample.x - sx * off, sample.y - sy * off, h, hlEff, 2.15, 0.15)
          ) {
            return false;
          }
        }
        return true;
      };
      while (effectiveWidth >= 19.0 && !checkLanesClean(effectiveWidth)) {
        effectiveWidth = Math.max(18.6, effectiveWidth - 1.5);
      }
      if (!checkLanesClean(effectiveWidth)) {
        if (isSpine) {
          // On a wide spine (e.g. Cannaregio pinch), keep two-way ONLY if full 23.8 m × 4.2 m hulls clear water; else narrow single-dir
          effectiveWidth = checkLanesClean(18.6) ? 18.6 : 14.0;
        } else {
          effectiveWidth = 14.0;
          return false;
        }
      }
    }

    edgeKeys.add(key);

    // Compute EXACT rendered bridge soffit clearance along full oriented vessel hulls (matches src/render/static/bridges.ts!)
    const clearance = computeEdgeBridgeClearance(flatPts, len, effectiveWidth);

    edges.push({
      id: edges.length,
      a: lo,
      b: hi,
      pts: flatPts,
      length: round1(len),
      width: round1(effectiveWidth),
      depth: spec.depth,
      clearance,
      speedLimit: spec.speedLimit,
      kind: isSpine ? spec.kind : effectiveWidth < 18.5 ? 'rio' : spec.kind,
      ...(name ? { name } : {}),
    });
    return true;
  };

  // Build spine edges first, splitting long lagoon spans (>220 m) so open-water segments keep full width
  const addPolylineSegments = (pts: Vec2[], spec: ReturnType<typeof classifyCanal>, name?: string): void => {
    let prev = getOrCreateNode(pts[0]);
    for (let i = 1; i < pts.length; i += 1) {
      const nextRaw = pts[i];
      const routed = routeWaterGrid([nodes[prev].x, nodes[prev].y], nextRaw);
      const chain = routed && routed.length >= 2 ? routed : [[nodes[prev].x, nodes[prev].y] as Vec2, nextRaw];
      let acc = 0;
      let segPts: Vec2[] = [[nodes[prev].x, nodes[prev].y]];
      for (let k = 1; k < chain.length; k += 1) {
        acc += dist(chain[k - 1], chain[k]);
        segPts.push(chain[k]);
        const isLast = k === chain.length - 1;
        if (isLast || acc >= 180) {
          const next = getOrCreateNode(chain[k]);
          if (next !== prev) {
            segPts[segPts.length - 1] = [nodes[next].x, nodes[next].y];
            pushCanalEdge(prev, next, segPts, spec, name, true);
            prev = next;
          }
          segPts = [[nodes[prev].x, nodes[prev].y]];
          acc = 0;
        }
      }
    }
  };

  addPolylineSegments(grandCanalSpine, { kind: 'grand', width: 46, depth: 5.0, speedLimit: 1.95 }, 'Canal Grande');
  addPolylineSegments(giudeccaSpine, { kind: 'giudecca', width: 150, depth: 11.0, speedLimit: 3.1 }, 'Canale della Giudecca');
  addPolylineSegments(northLagoonSpine, { kind: 'main', width: 24, depth: 3.8, speedLimit: 2.2 }, 'Canale di Cannaregio');
  addPolylineSegments(westLagoonSpine, { kind: 'main', width: 26, depth: 4.0, speedLimit: 2.4 }, 'Canale della Scomenzera');

  // Add real OSM internal rii & minor canals (skipping duplicate ways for the spine channels already built cleanly above)
  spineNodeCount = nodes.length;
  for (const ww of waterways) {
    if (ww.isFerry) continue;
    const lowerName = (ww.name ?? '').toLowerCase();
    if (
      lowerName.includes('canal grande') ||
      lowerName.includes('canale grande') ||
      lowerName.includes('canale della giudecca') ||
      lowerName.includes('canale di cannaregio') ||
      lowerName.includes('canale di scomenzera') ||
      lowerName.includes('bacino san marco') ||
      lowerName.includes('bacino di san marco')
    ) {
      continue;
    }
    const spec = classifyCanal(ww.name, false, ww.pts);
    // Use tight 6 m snap radius on internal rii so true OSM canal junctions merge cleanly without
    // bending a rio segment into an adjacent building corner!
    const rioSnap = 6;
    let startIdx = getOrCreateNode(ww.pts[0], 'junction', undefined, rioSnap);
    let segPts: Vec2[] = [[nodes[startIdx].x, nodes[startIdx].y]];
    let accum = 0;
    for (let i = 1; i < ww.pts.length; i += 1) {
      const pt = ww.pts[i];
      accum += dist(ww.pts[i - 1], pt);
      // Check if close to any existing node
      let hitNode = -1;
      for (let n = 0; n < nodes.length; n += 1) {
        const lim = n < spineNodeCount ? SNAP_M : rioSnap;
        if (n !== startIdx && Math.hypot(nodes[n].x - pt[0], nodes[n].y - pt[1]) <= lim) {
          hitNode = n;
          break;
        }
      }
      // Also catch straight rio segments that shoot directly over a spine junction node (avoids 180° overshoot hairpins!)
      if (hitNode === -1) {
        const ax = ww.pts[i - 1][0];
        const ay = ww.pts[i - 1][1];
        const dx = pt[0] - ax;
        const dy = pt[1] - ay;
        const l2 = dx * dx + dy * dy;
        if (l2 > 25) {
          let bestT = Infinity;
          for (let n = 0; n < spineNodeCount; n += 1) {
            if (n === startIdx) continue;
            const t = ((nodes[n].x - ax) * dx + (nodes[n].y - ay) * dy) / l2;
            if (t <= 0.05 || t >= 0.95) continue;
            const px = ax + dx * t;
            const py = ay + dy * t;
            if (Math.hypot(nodes[n].x - px, nodes[n].y - py) <= 12 && t < bestT) {
              bestT = t;
              hitNode = n;
            }
          }
        }
      }
      if (hitNode !== -1 || i === ww.pts.length - 1 || accum >= 75) {
        const endIdx = hitNode !== -1 ? hitNode : getOrCreateNode(pt, 'junction', undefined, rioSnap);
        segPts.push([nodes[endIdx].x, nodes[endIdx].y]);
        pushCanalEdge(startIdx, endIdx, segPts, spec, ww.name);
        startIdx = endIdx;
        segPts = [[nodes[startIdx].x, nodes[startIdx].y]];
        accum = 0;
      } else {
        segPts.push(pt);
      }
    }
  }

  // Connect nearby dangling canal endpoints (within 36 m direct, or up to 105 m via open-water grid routing
  // onto a wide Grand Canal / Giudecca spine node, e.g. Rio di San Moisè & Rio San Luca -> Bacino Orseolo!)
  const degree = new Int32Array(nodes.length);
  for (const e of edges) {
    degree[e.a] += 1;
    degree[e.b] += 1;
  }
  for (let i = 0; i < nodes.length; i += 1) {
    if (degree[i] > 1) continue;
    let best = -1;
    let bestD = 36;
    for (let j = 0; j < nodes.length; j += 1) {
      if (i === j) continue;
      const d = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
      if (d < bestD && !edgeKeys.has(`${Math.min(i, j)}:${Math.max(i, j)}`)) {
        bestD = d;
        best = j;
      }
    }
    if (best !== -1) {
      const added = pushCanalEdge(
        i,
        best,
        [
          [nodes[i].x, nodes[i].y],
          [nodes[best].x, nodes[best].y],
        ],
        { kind: 'rio', width: 8.5, depth: 2.2, speedLimit: 1.4 },
      );
      if (added) {
        degree[i] += 1;
        degree[best] += 1;
        continue;
      }
    }
    // Try open-water grid routing onto the nearest main spine node (<= 105 m) so canal mouths like Rio di San Moisè join the Grand Canal!
    let bestSpine = -1;
    let bestSpineD = 105;
    for (let j = 0; j < spineNodeCount; j += 1) {
      if (i === j || edgeKeys.has(`${Math.min(i, j)}:${Math.max(i, j)}`)) continue;
      const d = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
      if (d < bestSpineD) {
        bestSpineD = d;
        bestSpine = j;
      }
    }
    if (bestSpine !== -1) {
      const routed = routeWaterGrid([nodes[i].x, nodes[i].y], [nodes[bestSpine].x, nodes[bestSpine].y]);
      if (routed && routed.length >= 2 && polylineLength(routed) <= bestSpineD * 1.45 + 15) {
        routed[0] = [nodes[i].x, nodes[i].y];
        routed[routed.length - 1] = [nodes[bestSpine].x, nodes[bestSpine].y];
        // Never add a synthetic connector that runs collinearly on top of an existing spine edge
        // (would create duplicate parallel arms at a wide junction like n69 and bloat stop-lines to 88 m!).
        const rFlat = flat(routed);
        const rLen = polylineLength(routed);
        let overlapsSpine = false;
        if (rLen > 24) {
          for (const frac of [0.25, 0.45, 0.65]) {
            const p = alongFlatPolyline(rFlat, rLen * frac);
            for (const se of edges) {
              if (se.kind === 'rio' || se.a >= spineNodeCount || se.b >= spineNodeCount) continue;
              const na = nodes[se.a];
              const nb = nodes[se.b];
              const pad = 16;
              if (
                p.x < Math.min(na.x, nb.x) - pad ||
                p.x > Math.max(na.x, nb.x) + pad ||
                p.y < Math.min(na.y, nb.y) - pad ||
                p.y > Math.max(na.y, nb.y) + pad
              ) {
                continue;
              }
              for (let s = 0; s <= se.length; s += 6) {
                const q = alongFlatPolyline(se.pts, Math.min(se.length, s));
                if (Math.hypot(p.x - q.x, p.y - q.y) < 10) {
                  overlapsSpine = true;
                  break;
                }
              }
              if (overlapsSpine) break;
            }
            if (overlapsSpine) break;
          }
        }
        if (!overlapsSpine) {
          const added = pushCanalEdge(i, bestSpine, routed, { kind: 'rio', width: 8.5, depth: 2.2, speedLimit: 1.4 });
          if (added) {
            degree[i] += 1;
            degree[bestSpine] += 1;
          }
        }
      }
    }
  }

  // Keep only the largest connected component so every canal node is mutually reachable
  const adj: number[][] = Array.from({ length: nodes.length }, () => []);
  for (const e of edges) {
    adj[e.a].push(e.b);
    adj[e.b].push(e.a);
  }
  const visited = new Uint8Array(nodes.length);
  const queue = [0]; // Node 0 is Tronchetto on the Grand Canal/Giudecca spine
  visited[0] = 1;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    for (const v of adj[u]) {
      if (!visited[v]) {
        visited[v] = 1;
        queue.push(v);
      }
    }
  }
  const oldToNew = new Int32Array(nodes.length).fill(-1);
  const keptNodes: CanalNode[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (!visited[i]) continue;
    oldToNew[i] = keptNodes.length;
    keptNodes.push({ ...nodes[i], id: keptNodes.length });
  }
  const keptEdges: CanalEdge[] = [];
  for (const e of edges) {
    const a = oldToNew[e.a];
    const b = oldToNew[e.b];
    if (a === -1 || b === -1) continue;
    keptEdges.push({ ...e, id: keptEdges.length, a, b });
  }

  // Trim dead-end rio tips (e.g. Rio della Zecca beside Biblioteca Marciana) back from end walls/buildings
  // so launching a 10.8 m gondola from s = 0 never puts its stern inside a building façade (F0).
  const keptDeg = new Int32Array(keptNodes.length);
  for (const e of keptEdges) {
    keptDeg[e.a] += 1;
    keptDeg[e.b] += 1;
  }
  for (const e of keptEdges) {
    for (const side of [0, 1] as const) {
      const tipNode = side === 0 ? e.a : e.b;
      if (keptDeg[tipNode] !== 1 || e.length < 18) continue;
      const s0 = side === 0 ? 0 : e.length;
      const sm0 = alongFlatPolyline(e.pts, s0);
      if (hullClearsWater(sm0.x, sm0.y, sm0.heading, 5.6, 0.8, 0.3)) continue;
      const maxTrim = Math.min(18, e.length - 10);
      let trimDist = 0;
      for (let d = 1; d <= maxTrim; d += 1) {
        const s = side === 0 ? d : e.length - d;
        const sm = alongFlatPolyline(e.pts, s);
        if (hullClearsWater(sm.x, sm.y, sm.heading, 5.6, 0.8, 0.3)) {
          trimDist = d;
          break;
        }
      }
      if (trimDist <= 0) continue;
      const startS = side === 0 ? trimDist : 0;
      const endS = side === 0 ? e.length : e.length - trimDist;
      const newLen = Math.max(4, endS - startS);
      const segs = Math.max(2, Math.ceil(newLen / 2.5));
      const newPts: Vec2[] = [];
      for (let k = 0; k <= segs; k += 1) {
        const sm = alongFlatPolyline(e.pts, startS + (k / segs) * newLen);
        newPts.push([round1(sm.x), round1(sm.y)]);
      }
      const newFlat = flat(newPts);
      const newPolyLen = round1(polylineLength(newPts));
      const padCheck = e.kind === 'rio' ? 1.05 : 1.75;
      let trimOk = true;
      for (let k = 0; k <= Math.max(8, Math.ceil(newPolyLen)); k += 1) {
        const sm = alongFlatPolyline(newFlat, (k / Math.max(8, Math.ceil(newPolyLen))) * newPolyLen);
        if (!isOpenWater(sm.x, sm.y, padCheck)) {
          trimOk = false;
          break;
        }
      }
      if (!trimOk) continue;
      const tipPt = side === 0 ? newPts[0] : newPts[newPts.length - 1];
      keptNodes[tipNode].x = tipPt[0];
      keptNodes[tipNode].y = tipPt[1];
      e.pts = newFlat;
      e.length = newPolyLen;
      e.clearance = computeEdgeBridgeClearance(e.pts, e.length, e.width);
    }
  }

  // Collapse orphan degree-2 plain junction nodes splitting a single-direction narrow rio (e.g. Rio dei
  // Scoacamini / Rio Orseolo after OSM junction splitting & water pruning) so two boats can NEVER lock
  // opposing halves of one narrow 8.5 m corridor and meet nose-to-nose mid-rio (F1/F31)!
  {
    const aliveNodes = new Uint8Array(keptNodes.length).fill(1);
    const activeEdges: (CanalEdge | null)[] = keptEdges.map((e) => e);
    const orientPts = (pts: readonly number[], reverse: boolean): Vec2[] => {
      const out: Vec2[] = [];
      if (!reverse) {
        for (let i = 0; i < pts.length; i += 2) out.push([pts[i], pts[i + 1]]);
      } else {
        for (let i = pts.length - 2; i >= 0; i -= 2) out.push([pts[i], pts[i + 1]]);
      }
      return out;
    };
    let mergedAny = true;
    while (mergedAny) {
      mergedAny = false;
      const inc: number[][] = Array.from({ length: keptNodes.length }, () => []);
      for (let ei = 0; ei < activeEdges.length; ei += 1) {
        const e = activeEdges[ei];
        if (!e) continue;
        inc[e.a].push(ei);
        inc[e.b].push(ei);
      }
      for (let u = 0; u < keptNodes.length; u += 1) {
        if (!aliveNodes[u] || keptNodes[u].kind !== 'junction') continue;
        if (inc[u].length !== 2) continue;
        const ei1 = inc[u][0];
        const ei2 = inc[u][1];
        const e1 = activeEdges[ei1];
        const e2 = activeEdges[ei2];
        if (!e1 || !e2 || ei1 === ei2) continue;
        if (e1.kind !== 'rio' || e2.kind !== 'rio' || e1.width >= 18.5 || e2.width >= 18.5) continue;
        const a = e1.a === u ? e1.b : e1.a;
        const b = e2.a === u ? e2.b : e2.a;
        if (a === b) continue;
        // Avoid creating a duplicate parallel edge between a and b
        let hasParallel = false;
        for (const oei of inc[a]) {
          const oe = activeEdges[oei];
          if (!oe || oei === ei1 || oei === ei2) continue;
          if ((oe.a === a && oe.b === b) || (oe.a === b && oe.b === a)) {
            hasParallel = true;
            break;
          }
        }
        if (hasParallel) continue;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        // Assemble polyline from lo -> u -> hi
        const firstE = lo === a ? e1 : e2;
        const secondE = lo === a ? e2 : e1;
        const p1 = orientPts(firstE.pts, firstE.a !== lo);
        const p2 = orientPts(secondE.pts, secondE.a !== u);
        const combined: Vec2[] = [...p1, ...p2.slice(1)];
        const cFlat = flat(combined);
        const cLen = Math.max(2, round1(polylineLength(combined)));
        const cWidth = Math.min(e1.width, e2.width);
        activeEdges[ei1] = {
          id: ei1,
          a: lo,
          b: hi,
          pts: cFlat,
          length: cLen,
          width: cWidth,
          depth: Math.min(e1.depth, e2.depth),
          clearance: Math.min(e1.clearance, e2.clearance),
          speedLimit: Math.min(e1.speedLimit, e2.speedLimit),
          kind: 'rio',
          ...(firstE.name || secondE.name ? { name: firstE.name ?? secondE.name } : {}),
        };
        activeEdges[ei2] = null;
        aliveNodes[u] = 0;
        mergedAny = true;
        break;
      }
    }
    const compactMap = new Int32Array(keptNodes.length).fill(-1);
    const compactedNodes: CanalNode[] = [];
    for (let i = 0; i < keptNodes.length; i += 1) {
      if (!aliveNodes[i]) continue;
      compactMap[i] = compactedNodes.length;
      compactedNodes.push({ ...keptNodes[i], id: compactedNodes.length });
    }
    const compactedEdges: CanalEdge[] = [];
    for (const e of activeEdges) {
      if (!e) continue;
      compactedEdges.push({
        ...e,
        id: compactedEdges.length,
        a: compactMap[e.a],
        b: compactMap[e.b],
      });
    }
    keptNodes.length = 0;
    keptNodes.push(...compactedNodes);
    keptEdges.length = 0;
    keptEdges.push(...compactedEdges);
  }

  const nearestCanalNode = (pt: Vec2, preferWide = false, minExitClearance = 0): number => {
    const eligibleNodes = new Set<number>();
    for (const e of keptEdges) {
      if (minExitClearance > 0 && e.clearance < minExitClearance) continue;
      if (preferWide && !(e.kind === 'grand' || e.kind === 'giudecca' || e.kind === 'main' || e.kind === 'lagoon')) {
        continue;
      }
      eligibleNodes.add(e.a);
      eligibleNodes.add(e.b);
    }
    let best = 0;
    let bestD = Infinity;
    for (const n of keptNodes) {
      if ((preferWide || minExitClearance > 0) && eligibleNodes.size && !eligibleNodes.has(n.id)) continue;
      const d = Math.hypot(n.x - pt[0], n.y - pt[1]);
      if (d < bestD) {
        bestD = d;
        best = n.id;
      }
    }
    return best;
  };

  // ---- ACTV Vaporetto Piers (real Venice imbarcaderi, positioned on their actual shoreline riva) ----
  const pierSpecs: { id: string; name: string; pt: Vec2; lines: string[]; berths: number }[] = [
    { id: 'tronchetto', name: 'Tronchetto', pt: p(45.4404, 12.3095), lines: ['2'], berths: 2 },
    { id: 'piazzale-roma', name: 'Piazzale Roma', pt: p(45.4387, 12.3183), lines: ['1', '2', '4.1', '4.2'], berths: 3 },
    { id: 'ferrovia', name: 'Ferrovia (Santa Lucia)', pt: p(45.4408, 12.3212), lines: ['1', '2', '4.1', '4.2'], berths: 3 },
    { id: 'riva-di-biasio', name: 'Riva di Biasio', pt: p(45.4411, 12.3257), lines: ['1'], berths: 2 },
    { id: 'san-marcuola', name: 'San Marcuola', pt: p(45.4426, 12.3289), lines: ['1', '2'], berths: 2 },
    { id: 'san-stae', name: 'San Stae', pt: p(45.4414, 12.3309), lines: ['1'], berths: 1 },
    { id: 'ca-doro', name: "Ca' d'Oro", pt: p(45.44065, 12.33405), lines: ['1'], berths: 1 },
    { id: 'rialto-mercato', name: 'Rialto Mercato', pt: p(45.4390, 12.3358), lines: ['1'], berths: 2 },
    { id: 'rialto', name: 'Rialto', pt: p(45.4375, 12.3355), lines: ['1', '2'], berths: 3 },
    { id: 'san-silvestro', name: 'San Silvestro', pt: p(45.4368, 12.3347), lines: ['1'], berths: 1 },
    { id: 'sant-angelo', name: "Sant'Angelo", pt: p(45.4357, 12.3315), lines: ['1'], berths: 1 },
    { id: 'san-toma', name: 'San Tomà', pt: p(45.4356, 12.3279), lines: ['1', '2'], berths: 2 },
    { id: 'ca-rezzonico', name: "Ca' Rezzonico", pt: p(45.4335, 12.3269), lines: ['1'], berths: 1 },
    { id: 'accademia', name: 'Accademia', pt: p(45.4317, 12.3289), lines: ['1', '2'], berths: 2 },
    { id: 'giglio', name: 'Santa Maria del Giglio', pt: p(45.4313, 12.3329), lines: ['1'], berths: 1 },
    { id: 'salute', name: 'Salute', pt: p(45.4312, 12.3354), lines: ['1'], berths: 1 },
    { id: 'san-marco-vallaresso', name: 'San Marco Vallaresso', pt: p(45.4324, 12.3381), lines: ['1', '2'], berths: 3 },
    { id: 'san-zaccaria', name: 'San Marco San Zaccaria', pt: p(45.4333, 12.3422), lines: ['1', '2', '4.1', '4.2'], berths: 3 },
    { id: 'arsenale', name: 'Arsenale', pt: p(45.4325, 12.3489), lines: ['1', '4.1', '4.2'], berths: 2 },
    { id: 'giardini', name: 'Giardini', pt: p(45.4292, 12.3555), lines: ['1', '4.1', '4.2'], berths: 2 },
    { id: 'sant-elena', name: "Sant'Elena", pt: p(45.4258, 12.3622), lines: ['1', '4.1', '4.2'], berths: 2 },
    { id: 'san-giorgio', name: 'San Giorgio', pt: p(45.4295, 12.3428), lines: ['2'], berths: 2 },
    { id: 'zitelle', name: 'Zitelle', pt: p(45.4267, 12.3385), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'redentore', name: 'Redentore', pt: p(45.4259, 12.3324), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'palanca', name: 'Giudecca Palanca', pt: p(45.4266, 12.3266), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'zattere', name: 'Zattere', pt: p(45.4296, 12.3254), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'san-basilio', name: 'San Basilio', pt: p(45.4312, 12.3183), lines: ['2'], berths: 2 },
    { id: 'guglie', name: 'Guglie', pt: p(45.4448, 12.3230), lines: ['4.1', '4.2'], berths: 2 },
    { id: 'fondamente-nove', name: 'Fondamente Nove', pt: p(45.44305, 12.34075), lines: ['4.1', '4.2'], berths: 3 },
  ];

  const createdSpurNodes = new Set<number>();

  /** Add a short open-water quay approach node right beside a shoreline pier/wharf when the main lagoon spine
   *  passes offshore, keeping berth, pontoon and street handoff co-located on the real riva while guaranteeing
   *  a full 23.8 m × 4.2 m vaporetto hull clears every shoreline building along the spur (F0, F32). */
  const resolveQuayCanalNode = (targetPt: Vec2, name: string, allowSpur = true): { canalNode: number; shorePt: Vec2 } => {
    const shoreSn = nearestStreetNode(streets, targetPt[0], targetPt[1]);
    const snPt: Vec2 = [streets.nodes[shoreSn * 3], streets.nodes[shoreSn * 3 + 1]];
    const shorePt: Vec2 = Math.hypot(snPt[0] - targetPt[0], snPt[1] - targetPt[1]) <= 140 ? snPt : targetPt;
    const spineNode = nearestCanalNode(shorePt, true);
    const sn = keptNodes[spineNode];
    if (!allowSpur || Math.hypot(sn.x - shorePt[0], sn.y - shorePt[1]) <= 58) return { canalNode: spineNode, shorePt };
    // Reuse ONLY an already-created wide quay spur node if one sits right beside this shoreline (never a narrow rio node!)
    for (const nid of createdSpurNodes) {
      const kn = keptNodes[nid];
      if (Math.hypot(kn.x - shorePt[0], kn.y - shorePt[1]) <= 36) {
        return { canalNode: nid, shorePt };
      }
    }
    // Find nearest open-water point near shorePt with full vaporetto bow/building clearance
    const quayRaw = snapToSafeWater(shorePt, 8.0, 75);
    if (Math.hypot(quayRaw[0] - sn.x, quayRaw[1] - sn.y) <= 22) return { canalNode: spineNode, shorePt };
    if (!isOpenWater(quayRaw[0], quayRaw[1], 2.2)) return { canalNode: spineNode, shorePt };
    // Route cleanly across open water from spineNode to quayRaw
    const seg = routeWaterGrid([sn.x, sn.y], quayRaw);
    if (!seg || seg.length < 2) return { canalNode: spineNode, shorePt };
    const fullFlat = flat(seg);
    const fullLen = Math.max(4, polylineLength(seg));
    const wideOff = 24 * 0.5 * CONFIG.marine.laneOffsetFraction;
    // Walk from spine toward shore, stopping at the furthest distance where BOTH two-way lanes (if long lagoon
    // approach) or the centerline hull clears every shoreline building and dry land (F0, F32)!
    let maxCenterDist = 0;
    let maxWideDist = 0;
    let wideAlive = true;
    const nearExistingEdge = (px: number, py: number): boolean => {
      for (const oe of keptEdges) {
        const incident = oe.a === spineNode || oe.b === spineNode;
        // Quick bbox check on endpoints
        const na = keptNodes[oe.a];
        const nb = keptNodes[oe.b];
        const minX = Math.min(na.x, nb.x) - 24;
        const maxX = Math.max(na.x, nb.x) + 24;
        const minY = Math.min(na.y, nb.y) - 24;
        const maxY = Math.max(na.y, nb.y) + 24;
        if (px < minX || px > maxX || py < minY || py > maxY) continue;
        for (let t = 0; t <= oe.length; t += 4) {
          const q = alongFlatPolyline(oe.pts, t);
          if (incident && Math.hypot(q.x - sn.x, q.y - sn.y) < 38) continue;
          if (Math.hypot(px - q.x, py - q.y) < 18) return true;
        }
      }
      return false;
    };
    const steps = Math.max(8, Math.ceil(fullLen));
    for (let s = 1; s <= steps; s += 1) {
      const distS = (s / steps) * fullLen;
      const sm = alongFlatPolyline(fullFlat, distS);
      const pB = alongFlatPolyline(fullFlat, Math.max(0, distS - 8));
      const pF = alongFlatPolyline(fullFlat, Math.min(fullLen, distS + 8));
      const h = Math.hypot(pF.x - pB.x, pF.y - pB.y) > 0.01 ? Math.atan2(pF.y - pB.y, pF.x - pB.x) : sm.heading;
      if (!isOpenWater(sm.x, sm.y, 2.0) || !hullClearsWater(sm.x, sm.y, h, 12.1, 2.2, 0.35)) break;
      if (distS > 12 && nearExistingEdge(sm.x, sm.y)) break;
      maxCenterDist = distS;
      if (wideAlive) {
        const sx = Math.sin(h);
        const sy = -Math.cos(h);
        if (
          hullClearsWater(sm.x + sx * wideOff, sm.y + sy * wideOff, h, 12.1, 2.2, 0.3) &&
          hullClearsWater(sm.x - sx * wideOff, sm.y - sy * wideOff, h, 12.1, 2.2, 0.3)
        ) {
          maxWideDist = distS;
        } else {
          wideAlive = false;
        }
      }
    }
    // Only create a dedicated quay approach spur when a full 24 m two-way corridor clears land & buildings!
    const useWide = maxWideDist >= 16 && (maxCenterDist - maxWideDist <= 22 || maxWideDist >= 35);
    if (!useWide) return { canalNode: spineNode, shorePt };
    const maxSafeDist = maxWideDist;
    // Re-sample trimmed safe spur polyline
    const safePts: Vec2[] = [[sn.x, sn.y]];
    const segCount = Math.max(2, Math.ceil(maxSafeDist / 12));
    for (let k = 1; k <= segCount; k += 1) {
      const pSm = alongFlatPolyline(fullFlat, (k / segCount) * maxSafeDist);
      safePts.push([round1(pSm.x), round1(pSm.y)]);
    }
    const quayPt = safePts[safePts.length - 1];
    if (Math.hypot(quayPt[0] - sn.x, quayPt[1] - sn.y) < 14) return { canalNode: spineNode, shorePt };
    // Reuse an existing spur node if trimming landed within 25 m of one
    for (const nid of createdSpurNodes) {
      if (Math.hypot(keptNodes[nid].x - quayPt[0], keptNodes[nid].y - quayPt[1]) <= 25) {
        return { canalNode: nid, shorePt };
      }
    }
    const flatSeg = flat(safePts);
    const len = Math.max(4, polylineLength(safePts));
    const qId = keptNodes.length;
    createdSpurNodes.add(qId);
    keptNodes.push({ id: qId, x: round1(quayPt[0]), y: round1(quayPt[1]), kind: 'pier', name });
    const spurW = useWide ? 24 : 16;
    keptEdges.push({
      id: keptEdges.length,
      a: spineNode,
      b: qId,
      pts: flatSeg,
      length: round1(len),
      width: spurW,
      depth: 4.5,
      clearance: computeEdgeBridgeClearance(flatSeg, len, spurW),
      speedLimit: 1.95,
      kind: useWide ? 'main' : 'rio',
      name: `${name} Approach`,
    });
    return { canalNode: qId, shorePt };
  };

  /** Check that the full rendered 11.5 m x 4.4 m axis-aligned ACTV pontoon hull sits strictly in open water (F32). */
  const pontoonHullWet = (x: number, y: number): boolean => {
    for (const cx of [-5.85, 0, 5.85]) {
      for (const cy of [-2.3, 0, 2.3]) {
        if (!isOpenWater(x + cx, y + cy, 0.25)) return false;
      }
    }
    return true;
  };

  /** Place a pier/wharf pontoon in open water beside its canalNode toward the shoreline (<= 14 m, ALL 4 pontoon corners wet!). */
  const waterSidePontoon = (cn: CanalNode, shoreTarget: Vec2, maxOffset = 14, requireFullBox = true): Vec2 => {
    const dx = shoreTarget[0] - cn.x;
    const dy = shoreTarget[1] - cn.y;
    const d = Math.hypot(dx, dy);
    const ux = d > 0.5 ? dx / d : 1;
    const uy = d > 0.5 ? dy / d : 0;
    const limit = Math.min(maxOffset, Math.max(2, d));
    const okAt = (tx: number, ty: number): boolean => (requireFullBox ? pontoonHullWet(tx, ty) : isOpenWater(tx, ty, 1.2));

    let best: Vec2 | null = okAt(cn.x, cn.y) ? [cn.x, cn.y] : null;
    for (let step = 2; step <= limit; step += 1.5) {
      const tx = cn.x + ux * step;
      const ty = cn.y + uy * step;
      if (okAt(tx, ty)) {
        best = [tx, ty];
      } else if (best) {
        break;
      }
    }
    if (best) return best;
    // Radial search around `cn` (<= 18 m) to keep all 4 pontoon corners strictly in open water (F32)
    let radBest: Vec2 | null = null;
    let radScore = Infinity;
    for (let r = 2; r <= 18; r += 2) {
      for (let a = 0; a < 16; a += 1) {
        const ang = (a / 16) * Math.PI * 2;
        const tx = cn.x + Math.cos(ang) * r;
        const ty = cn.y + Math.sin(ang) * r;
        if (!okAt(tx, ty)) continue;
        const sc = Math.hypot(tx - shoreTarget[0], ty - shoreTarget[1]);
        if (sc < radScore) {
          radScore = sc;
          radBest = [tx, ty];
        }
      }
    }
    return radBest ?? [cn.x, cn.y];
  };

  /** Solid dry-land check with 0.5 m inset so downward ground rays at every passenger/freight handoff hit solid stone (F32). */
  const isSolidLandInset = (x: number, y: number, pad = 0.5): boolean => {
    if (isOpenWater(x, y, 0)) return false;
    if (pad <= 0) return true;
    return (
      !isOpenWater(x + pad, y, 0) &&
      !isOpenWater(x - pad, y, 0) &&
      !isOpenWater(x, y + pad, 0) &&
      !isOpenWater(x, y - pad, 0)
    );
  };

  /** Connect a strictly land-backed shoreline street node beside every pier/wharf/stazio so ZERO passengers
   *  or cargo porters ever alight or load over open water (<= 38 m, F32). */
  const resolveQuayStreetNode = (px: number, py: number): number => {
    // First search the nearest STRICTLY land-backed existing street node!
    let bestLandSn = -1;
    const onBridgeSolid = (x: number, y: number, pad = 0.45): boolean => {
      for (let bi = 0; bi < streets.bridges.length; bi += 1) {
        const br = streets.bridges[bi];
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const hw = (br.style === 'accademia' ? br.width * 0.5 + 0.04 : br.width * 0.5) + pad;
        const proj = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
        if (proj < -pad || proj > len + pad) continue;
        const perp = Math.abs(-(x - br.x0) * dy + (y - br.y0) * dx) / len;
        if (perp <= hw) return true;
      }
      return false;
    };
    let bestLandD = Infinity;
    for (const inset of [0.5, 0.1, 0]) {
      for (let i = 0; i < streets.nodes.length; i += 3) {
        const sx = streets.nodes[i];
        const sy = streets.nodes[i + 1];
        const d = Math.hypot(sx - px, sy - py);
        if (d >= bestLandD) continue;
        if (!isSolidLandInset(sx, sy, inset) || onBridgeSolid(sx, sy, 0.4)) continue;
        bestLandD = d;
        bestLandSn = i / 3;
      }
      if (bestLandSn !== -1 && bestLandD <= 30) return bestLandSn;
    }
    if (bestLandSn !== -1 && bestLandD <= 24) return bestLandSn;
    const baseSn = bestLandSn !== -1 ? bestLandSn : nearestStreetNode(streets, px, py);
    const sx = streets.nodes[baseSn * 3];
    const sy = streets.nodes[baseSn * 3 + 1];
    const d = Math.hypot(sx - px, sy - py);
    const ux = d > 0.5 ? (sx - px) / d : 1;
    const uy = d > 0.5 ? (sy - py) / d : 0;
    const segmentStaysOnLand = (ax: number, ay: number, bx: number, by: number): boolean => {
      const segL = Math.hypot(bx - ax, by - ay);
      const st = Math.max(16, Math.ceil(segL * 6));
      for (let k = 0; k <= st; k += 1) {
        const t = k / st;
        const qx = ax + (bx - ax) * t;
        const qy = ay + (by - ay) * t;
        if (isOpenWater(qx, qy, 0) || onBridgeSolid(qx, qy, 0.35)) return false;
      }
      return true;
    };
    let landPt: Vec2 | null = null;
    for (let step = 5; step <= Math.min(34, Math.max(6, d - 1)); step += 1.5) {
      const tx = px + ux * step;
      const ty = py + uy * step;
      if (isSolidLandInset(tx, ty, 0.6) && !hitsBuilding(tx, ty, 0.4) && !onBridgeSolid(tx, ty, 0.45) && segmentStaysOnLand(tx, ty, sx, sy)) {
        landPt = [round1(tx), round1(ty)];
        break;
      }
    }
    if (!landPt) {
      // Fan search around pier/wharf for closest open solid-stone fondamenta riva point whose connector to baseSn stays 100% dry!
      let bestScore = Infinity;
      for (const reqInset of [0.8, 0.6]) {
        for (let r = 6; r <= 48; r += 1) {
          for (let a = 0; a < 24; a += 1) {
            const ang = (a / 24) * Math.PI * 2;
            const tx = px + Math.cos(ang) * r;
            const ty = py + Math.sin(ang) * r;
            if (!isSolidLandInset(tx, ty, reqInset) || hitsBuilding(tx, ty, 0.35) || onBridgeSolid(tx, ty, 0.45)) continue;
            if (!segmentStaysOnLand(tx, ty, sx, sy)) continue;
            const sc = r + Math.hypot(tx - sx, ty - sy) * 0.35;
            if (sc < bestScore) {
              bestScore = sc;
              landPt = [round1(tx), round1(ty)];
            }
          }
          if (landPt) break;
        }
        if (landPt) break;
      }
    }
    if (!landPt) return baseSn;
    const newId = streets.nodes.length / 3;
    const elev = elevationAt(landPt[0], landPt[1]);
    streets.nodes.push(landPt[0], landPt[1], elev);
    const segLen = Math.max(1, Math.hypot(landPt[0] - sx, landPt[1] - sy));
    streets.edges.push({
      a: Math.min(baseSn, newId),
      b: Math.max(baseSn, newId),
      length: round1(segLen),
      width: 6.0,
      kind: 'fondamenta',
      elevation: Math.min(elev, streets.nodes[baseSn * 3 + 2]),
    });
    return newId;
  };

  const piers: Pier[] = pierSpecs.map((s) => {
    const { canalNode, shorePt } = resolveQuayCanalNode(s.pt, s.name);
    const cn = keptNodes[canalNode];
    cn.kind = 'pier';
    cn.name = s.name;
    const [px, py] = waterSidePontoon(cn, shorePt, 17);
    return {
      id: s.id,
      name: s.name,
      x: round1(px),
      y: round1(py),
      canalNode,
      streetNode: resolveQuayStreetNode(px, py),
      sestiere: sestiereAt(px, py),
      lines: s.lines,
      berths: s.berths,
    };
  });
  // Align every pier's passenger boarding streetNode directly behind its resolved quay-flush floating pontoon
  // so waiting riders stand immediately beside the pontoon gangway rather than 30-50 m away (F0)!
  const resolvedPontoons = resolvePontoons(
    { nodes: keptNodes, edges: keptEdges, piers, stazi: [], wharves: [], bricole: [], mooringPoles: [] },
    land,
    buildings,
  );
  for (const pt of resolvedPontoons) {
    const pier = piers.find((item) => item.id === pt.pierId);
    if (pier) pier.streetNode = resolveQuayStreetNode(pt.x, pt.y);
  }

  // ---- Gondola Stazi & Traghetti Crossings ------------------------------------------------
  const staziSpecs: { id: string; name: string; pt: Vec2; kind: 'gondola' | 'traghetto'; pairPt?: Vec2; capacity: number }[] = [
    { id: 'stazio-molo', name: 'Stazio San Marco Molo', pt: p(45.4326, 12.3395), kind: 'gondola', capacity: 8 },
    { id: 'stazio-bacino-orseolo', name: 'Stazio Bacino Orseolo', pt: p(45.43426, 12.33689), kind: 'gondola', capacity: 6 },
    { id: 'stazio-rialto', name: 'Stazio Riva del Carbon (Rialto)', pt: p(45.4372, 12.3358), kind: 'gondola', capacity: 6 },
    { id: 'stazio-san-toma', name: 'Stazio San Tomà', pt: p(45.4356, 12.3278), kind: 'gondola', capacity: 5 },
    { id: 'stazio-santa-sofia', name: 'Stazio Santa Sofia', pt: p(45.4402, 12.3340), kind: 'gondola', capacity: 5 },
    { id: 'stazio-daniel', name: 'Stazio Danieli', pt: p(45.4332, 12.3418), kind: 'gondola', capacity: 5 },
    { id: 'stazio-dogana', name: 'Stazio Punta della Dogana', pt: p(45.4310, 12.3364), kind: 'gondola', capacity: 4 },
    { id: 'stazio-ferrovia', name: 'Stazio Ferrovia', pt: p(45.4408, 12.3220), kind: 'gondola', capacity: 4 },
    { id: 'traghetto-sofia', name: 'Traghetto Santa Sofia–Pescheria', pt: p(45.4402, 12.3342), kind: 'traghetto', pairPt: p(45.4396, 12.3348), capacity: 2 },
    { id: 'traghetto-san-toma', name: 'Traghetto San Tomà–Sant’Angelo', pt: p(45.4356, 12.3282), kind: 'traghetto', pairPt: p(45.4355, 12.3302), capacity: 2 },
    { id: 'traghetto-giglio', name: 'Traghetto Santa Maria del Giglio–Salute', pt: p(45.4314, 12.3332), kind: 'traghetto', pairPt: p(45.4310, 12.3342), capacity: 2 },
  ];

  const stazi: Stazio[] = staziSpecs.map((s) => {
    // Require >= 2.35 m exit bridge clearance for all gondola stazi so moored gondolas have legal exits at
    // normal tides; keep Grand Canal / Bacino di San Marco stazi on wide canals while placing Stazio Bacino Orseolo
    // directly inside its real enclosed Bacino Orseolo gondola basin behind Piazza San Marco (F0)!
    const wantWide = s.id !== 'stazio-bacino-orseolo';
    const canalNode = nearestCanalNode(s.pt, wantWide, s.kind === 'gondola' ? 2.35 : 0);
    const pairCanalNode = s.pairPt ? nearestCanalNode(s.pairPt, true) : undefined;
    const cn = keptNodes[canalNode];
    // Place every stazio marker strictly in open water beside its canalNode (<= 14 m, clear of buildings, F0/F32)
    const [sx, sy] = waterSidePontoon(cn, s.pt, 14, false);
    return {
      id: s.id,
      name: s.name,
      x: round1(sx),
      y: round1(sy),
      canalNode,
      streetNode: resolveQuayStreetNode(sx, sy),
      kind: s.kind,
      ...(pairCanalNode !== undefined ? { pairCanalNode } : {}),
      sestiere: sestiereAt(sx, sy),
      capacity: s.capacity,
    };
  });

  // ---- Logistics Wharves (Rive di Carico) & Mainland/Market Hubs --------------------------
  const wharfSpecs: { id: string; name: string; pt: Vec2; kind: Wharf['kind']; berths: number }[] = [
    { id: 'wharf-tronchetto', name: 'Tronchetto Freight Hub', pt: p(45.4417, 12.3100), kind: 'hub', berths: 6 },
    { id: 'wharf-santa-marta', name: 'Santa Marta Logistics Dock', pt: p(45.4314, 12.3178), kind: 'hub', berths: 4 },
    { id: 'wharf-rialto-mercato', name: 'Rialto Mercato Wholesale Riva', pt: p(45.4390, 12.3358), kind: 'market', berths: 4 },
    { id: 'wharf-san-marco', name: 'Riva San Marco / San Zaccaria', pt: p(45.4333, 12.3422), kind: 'wharf', berths: 3 },
    { id: 'wharf-dorsoduro', name: 'Zattere / San Basilio Wharf', pt: p(45.4296, 12.3248), kind: 'wharf', berths: 3 },
    { id: 'wharf-cannaregio', name: 'Riva Tre Archi & Cannaregio Wharf', pt: p(45.4455, 12.3210), kind: 'wharf', berths: 3 },
    { id: 'wharf-fondamente-nove', name: 'Fondamente Nove Supply Wharf', pt: p(45.4417, 12.3425), kind: 'wharf', berths: 3 },
    { id: 'wharf-castello', name: 'Arsenale / Via Garibaldi Wharf', pt: p(45.4326, 12.3492), kind: 'wharf', berths: 2 },
    { id: 'wharf-giudecca', name: 'Giudecca Palanca Wharf', pt: p(45.4266, 12.3266), kind: 'wharf', berths: 2 },
    { id: 'wharf-veritas-san-polo', name: 'Veritas Refuse Wharf (San Polo)', pt: p(45.4368, 12.3347), kind: 'waste', berths: 2 },
    { id: 'wharf-veritas-castello', name: 'Veritas Refuse Wharf (Castello)', pt: p(45.4339, 12.3444), kind: 'waste', berths: 2 },
  ];

  const wharves: Wharf[] = wharfSpecs.map((w) => {
    const { canalNode, shorePt } = resolveQuayCanalNode(w.pt, w.name, w.id !== 'wharf-tronchetto');
    const cn = keptNodes[canalNode];
    const [wx, wy] = waterSidePontoon(cn, shorePt, 17);
    return {
      id: w.id,
      name: w.name,
      x: round1(wx),
      y: round1(wy),
      canalNode,
      streetNode: resolveQuayStreetNode(wx, wy),
      kind: w.kind,
      sestiere: sestiereAt(wx, wy),
      berths: w.berths,
    };
  });

  // ---- Iconic Venetian Bricole (oak lagoon channel markers) & Pali da Casada --------------
  // Strictly keep every channel marker & mooring pole in open water AND outside all navigable canal
  // travel lanes, berths, piers, wharves, stazi and bridges so 0 vessels ever collide with poles (F0)!
  const isPoleClear = (px: number, py: number, poleRadius: number): boolean => {
    if (!isOpenWater(px, py, poleRadius + 0.6)) return false;
    for (const p of piers) if (Math.hypot(px - p.x, py - p.y) < 34) return false;
    for (const pt of resolvedPontoons) if (Math.hypot(px - pt.x, py - pt.y) < 42) return false;
    for (const w of wharves) if (Math.hypot(px - w.x, py - w.y) < 36) return false;
    for (const st of stazi) if (Math.hypot(px - st.x, py - st.y) < 26) return false;
    for (const br of streets.bridges) {
      const bdx = br.x1 - br.x0;
      const bdy = br.y1 - br.y0;
      const bl2 = bdx * bdx + bdy * bdy;
      const u = bl2 > 0 ? Math.max(0, Math.min(1, ((px - br.x0) * bdx + (py - br.y0) * bdy) / bl2)) : 0;
      if (Math.hypot(px - (br.x0 + bdx * u), py - (br.y0 + bdy * u)) < br.width * 0.5 + 6) return false;
    }
    for (const e of keptEdges) {
      const off = e.kind === 'rio' || e.width < 18.5 ? 0 : Math.min(8.5, e.width * 0.5 * CONFIG.marine.laneOffsetFraction);
      // Reserve full fairway + widest vessel half-length sweep clearance around every canal edge
      const pad = Math.max(off + 14.5, e.width * 0.5 + 4.5, 16.5) + poleRadius;
      for (let k = 0; k < e.pts.length - 2; k += 2) {
        const x0 = e.pts[k];
        const y0 = e.pts[k + 1];
        const x1 = e.pts[k + 2];
        const y1 = e.pts[k + 3];
        const dx = x1 - x0;
        const dy = y1 - y0;
        const l2 = dx * dx + dy * dy;
        const u = l2 > 0 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / l2)) : 0;
        if (Math.hypot(px - (x0 + dx * u), py - (y0 + dy * u)) < pad) return false;
      }
    }
    return true;
  };

  const bricole: number[] = [];
  for (let i = 1; i < giudeccaSpine.length; i += 1) {
    const a = giudeccaSpine[i - 1];
    const b = giudeccaSpine[i];
    const segLen = dist(a, b);
    const nx = -(b[1] - a[1]) / (segLen || 1);
    const ny = (b[0] - a[0]) / (segLen || 1);
    const steps = Math.max(1, Math.floor(segLen / 110));
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      const cx = a[0] + (b[0] - a[0]) * t;
      const cy = a[1] + (b[1] - a[1]) * t;
      for (const side of [62, -62]) {
        const bx = round1(cx + nx * side);
        const by = round1(cy + ny * side);
        if (isPoleClear(bx, by, 1.0)) bricole.push(bx, by);
      }
    }
  }
  // Lagoon channels north & east
  for (let i = 2; i < northLagoonSpine.length; i += 1) {
    const a = northLagoonSpine[i - 1];
    const b = northLagoonSpine[i];
    const segLen = dist(a, b);
    const nx = -(b[1] - a[1]) / (segLen || 1);
    const ny = (b[0] - a[0]) / (segLen || 1);
    const steps = Math.max(1, Math.floor(segLen / 120));
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      const cx = a[0] + (b[0] - a[0]) * t;
      const cy = a[1] + (b[1] - a[1]) * t;
      const bx = round1(cx + nx * 36);
      const by = round1(cy + ny * 36);
      if (isPoleClear(bx, by, 1.0)) bricole.push(bx, by);
    }
  }

  // Painted mooring poles hugging both embankments of the Grand Canal (strictly clear of travel lanes & berths!)
  const mooringPoles: number[] = [];
  for (let i = 1; i < grandCanalSpine.length - 3; i += 1) {
    const a = grandCanalSpine[i - 1];
    const b = grandCanalSpine[i];
    const segLen = dist(a, b);
    const nx = -(b[1] - a[1]) / (segLen || 1);
    const ny = (b[0] - a[0]) / (segLen || 1);
    const count = Math.max(1, Math.floor(segLen / 38));
    for (let k = 0; k < count; k += 1) {
      const t = (k + 0.5) / count;
      const cx = a[0] + (b[0] - a[0]) * t;
      const cy = a[1] + (b[1] - a[1]) * t;
      for (const side of [1, -1]) {
        // Place pole ~1.6 m off the stone embankment where open water meets quay (never out in the lane!)
        const dBank = rayWaterDist(cx, cy, nx * side, ny * side, 48, 0.5);
        if (dBank < 18 || dBank >= 47.5) continue;
        const off = dBank - 1.6;
        const px = round1(cx + nx * side * off);
        const py = round1(cy + ny * side * off);
        if (isPoleClear(px, py, 0.4)) mooringPoles.push(px, py);
      }
    }
  }

  // Final hard 1 m invariant check: zero centerline or travel-lane points on dry land or within hull half-beam of buildings!
  let laneViolations = 0;
  for (const e of keptEdges) {
    const off = e.kind === 'rio' || e.width < 18.5 ? 0 : Math.min(8.5, e.width * 0.5 * CONFIG.marine.laneOffsetFraction);
    const pad = e.kind === 'rio' ? 0.95 : 1.7;
    const steps = Math.max(8, Math.ceil(e.length));
    for (let s = 0; s <= steps; s += 1) {
      const distS = (s / steps) * e.length;
      const sample = alongFlatPolyline(e.pts, distS);
      const pB = alongFlatPolyline(e.pts, Math.max(0, distS - 10));
      const pF = alongFlatPolyline(e.pts, Math.min(e.length, distS + 10));
      const h = Math.hypot(pF.x - pB.x, pF.y - pB.y) > 0.01 ? Math.atan2(pF.y - pB.y, pF.x - pB.x) : sample.heading;
      const sx = Math.sin(h);
      const sy = -Math.cos(h);
      if (
        !isOpenWater(sample.x, sample.y, pad) ||
        (off > 0 &&
          (!isOpenWater(sample.x + sx * off, sample.y + sy * off, pad) ||
            !isOpenWater(sample.x - sx * off, sample.y - sy * off, pad)))
      ) {
        laneViolations += 1;
        if (laneViolations <= 8) {
          log(`VIOLATION edge ${e.id} (${e.kind} ${e.name ?? ''}) w=${e.width} s=${distS.toFixed(1)} (${sample.x.toFixed(1)},${sample.y.toFixed(1)})`);
        }
      }
    }
  }
  log(
    `canals: ${keptNodes.length} nodes, ${keptEdges.length} edges (${keptEdges.filter((e) => e.clearance < 90).length} bridged, ${laneViolations} lane-water/building violations), ${piers.length} ACTV piers, ${stazi.length} stazi, ${wharves.length} wharves`,
  );
  if (laneViolations > 0) {
    throw new Error(`Canal builder invariant failed: ${laneViolations} travel-lane sample(s) hit dry land or building hull margin`);
  }

  // Filter raw OSM fixed timber piers (`land.piers`) so none protrude into navigable canal fairways,
  // berth envelopes, or floating ACTV pontoons (eliminates vessel-vs-fixed-pier & pontoon overlaps, F0/F32).
  const pierEncroaches = (line: readonly number[]): boolean => {
    for (let i = 0; i < line.length - 2; i += 2) {
      const ax = line[i];
      const ay = line[i + 1];
      const bx = line[i + 2];
      const by = line[i + 3];
      const segL = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(2, Math.ceil(segL / 2));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const px = ax + (bx - ax) * t;
        const py = ay + (by - ay) * t;
        for (const p of piers) if (Math.hypot(px - p.x, py - p.y) < 28) return true;
        for (const w of wharves) if (Math.hypot(px - w.x, py - w.y) < 30) return true;
        for (const st of stazi) if (Math.hypot(px - st.x, py - st.y) < 22) return true;
        for (const e of keptEdges) {
          const pad = Math.max(e.width * 0.5 + 3.5, 16);
          for (let k = 0; k < e.pts.length - 2; k += 2) {
            const x0 = e.pts[k];
            const y0 = e.pts[k + 1];
            const x1 = e.pts[k + 2];
            const y1 = e.pts[k + 3];
            const dx = x1 - x0;
            const dy = y1 - y0;
            const l2 = dx * dx + dy * dy;
            const u = l2 > 0 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / l2)) : 0;
            const d = Math.hypot(px - (x0 + dx * u), py - (y0 + dy * u));
            if (d < pad) return true;
          }
        }
      }
    }
    return false;
  };
  const beforePiers = land.piers.length;
  land.piers = land.piers.filter((line) => !pierEncroaches(line));
  log(`filtered fixed timber piers clear of canals & berths: ${beforePiers} -> ${land.piers.length}`);

  return { nodes: keptNodes, edges: keptEdges, piers, stazi, wharves, bricole, mooringPoles };
}
