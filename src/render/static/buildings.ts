// Historic Venetian buildings & architectural landmarks: 6,224 real OSM footprints with
// warm Canaletto stucco pigments, arched window facades (glowing warmly at night), terracotta
// pantile roofs, Venetian chimneys and bespoke silhouettes for Venice's iconic monuments.

import * as THREE from 'three';
import { ringCentroid, type Vec2 } from '../../shared/geo.ts';
import { pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, fillFlatPolygon, mixRgb, rgb, tint, type RGB } from '../builder.ts';
import { roofTileTexture, venetianFacadeTextures } from '../textures.ts';

/** 16 authentic Venetian architectural pigments inspired by Canaletto & Turner. */
const VENICE_TONES: readonly RGB[] = [
  rgb(0xdcb47e), // Warm Venetian ochre
  rgb(0xc87456), // Terracotta sienna
  rgb(0xd7a08a), // Faded Venetian rose
  rgb(0xe0cfb6), // Sunlit cream stucco
  rgb(0xcf9b5e), // Golden mustard plaster
  rgb(0xb8664e), // Burnt Venetian red
  rgb(0xd8c39e), // Warm sandstone plaster
  rgb(0xc98d72), // Apricot terracotta
  rgb(0xd99c52), // Palazzo amber ochre
  rgb(0xc05e4b), // Deep Venetian crimson-ochre
  rgb(0xe3cbb8), // Palazzo pale rose
  rgb(0xded7c8), // Warm Istrian cream
  rgb(0xd0c6b5), // Civic limestone
  rgb(0xa85842), // Venetian campanile brick
  rgb(0xe7e1d4), // Istrian marble / Baroque church stone
  rgb(0x9b8e7e), // Weathered Arsenale brick
];

const ROOF_TONES: readonly RGB[] = [
  rgb(0xc87452), // Warm sunlit Venetian terracotta
  rgb(0xbd6548), // Weathered clay pantile
  rgb(0xd4885e), // Golden apricot tile
  rgb(0xb46246), // Aged terracotta sienna
  rgb(0xc98a5f), // Sun-bleached Venetian ochre-tile
];

export interface BuildingsWorld {
  group: THREE.Group;
  wallMaterial: THREE.MeshLambertMaterial;
}

function polyBounds(poly: readonly number[]): { cx: number; cy: number; rx: number; ry: number; minX: number; maxX: number; minY: number; maxY: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const ring: Vec2[] = [];
  for (let i = 0; i < poly.length; i += 2) {
    const x = poly[i];
    const y = poly[i + 1];
    ring.push([x, y]);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const [cx, cy] = ringCentroid(ring);
  return { cx, cy, rx: (maxX - minX) / 2, ry: (maxY - minY) / 2, minX, maxX, minY, maxY };
}

/** Exact inscribed radius from `(x, y)` to the nearest edge of polygon `poly` (0 if outside `poly`, F21). */
function inscribedRadius(x: number, y: number, poly: readonly number[]): number {
  if (!pointInFlatRing(x, y, poly)) return 0;
  let best = Infinity;
  const pn = poly.length;
  for (let i = 0; i < pn; i += 2) {
    const j = (i + 2) % pn;
    const ax = poly[i];
    const ay = poly[i + 1];
    const bx = poly[j];
    const by = poly[j + 1];
    const edx = bx - ax;
    const edy = by - ay;
    const l2 = edx * edx + edy * edy;
    const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - ax) * edx + (y - ay) * edy) / l2)) : 0;
    const d = Math.hypot(x - (ax + edx * t), y - (ay + edy * t));
    if (d < best) best = d;
  }
  return best === Infinity ? 0 : best;
}

function addLandmarkDetail(
  b: BuildingData,
  walls: MeshBuilder,
  roofs: MeshBuilder,
  stone: MeshBuilder,
  baseZ: number,
): boolean {
  const { cx, cy, rx, ry } = polyBounds(b.poly);
  const brick = rgb(0xb35942);
  const marble = rgb(0xebe5d8);
  const roseMarble = rgb(0xe4c2b5);
  const leadDome = rgb(0x9ea5a6);
  const gold = rgb(0xe8bd57);
  const copper = rgb(0x7c9684);

  if (b.landmark === 'campanile-san-marco') {
    // Iconic 98.6 m brick shaft, marble belfry loggia, attic and golden pyramid spire,
    // extruded over the exact rotated OSM footprint with every upper tier strictly inside b.poly (F21).
    extrudeFootprint(b, stone, baseZ - 1, baseZ + 48, brick, false);
    fillFlatPolygon(roofs, b.poly, undefined, () => baseZ + 48, brick, 0.04);
    // Align upper belfry, attic & pyramidal spire to the Campanile's actual footprint orientation
    let rot = 0;
    let bestEdgeLen = 0;
    for (let i = 0; i < b.poly.length; i += 2) {
      const j = (i + 2) % b.poly.length;
      const dx = b.poly[j] - b.poly[i];
      const dy = b.poly[j + 1] - b.poly[i + 1];
      const len = Math.hypot(dx, dy);
      if (len > bestEdgeLen) {
        bestEdgeLen = len;
        rot = Math.atan2(dy, dx);
      }
    }
    const cR = Math.cos(rot);
    const sR = Math.sin(rot);
    const squareFits = (hw: number): boolean => {
      for (const sx of [-hw, 0, hw]) {
        for (const sy of [-hw, 0, hw]) {
          if (sx === 0 && sy === 0) continue;
          const px = cx + sx * cR - sy * sR;
          const py = cy + sx * sR + sy * cR;
          if (!pointInFlatRing(px, py, b.poly)) return false;
        }
      }
      return true;
    };
    let maxHw = 2.0;
    for (let hw = 6.5; hw >= 2.0; hw -= 0.1) {
      if (squareFits(hw)) {
        maxHw = hw - 0.18;
        break;
      }
    }
    const belfryW = maxHw * 2;
    const shaftW = Math.max(4.0, belfryW - 0.5);
    // White Istrian marble belfry loggia strictly inside footprint
    stone.box(cx, cy, baseZ + 48, baseZ + 60, belfryW, belfryW, rot, marble, marble);
    // Dark arched bell chamber recesses inset flush with belfry faces
    const recessSpan = belfryW - 0.04;
    const recessW = Math.min(4.8, belfryW * 0.45);
    stone.box(cx, cy, baseZ + 50, baseZ + 58, recessSpan, recessW, rot, rgb(0x2a2420), rgb(0x2a2420));
    stone.box(cx, cy, baseZ + 50, baseZ + 58, recessW, recessSpan, rot, rgb(0x2a2420), rgb(0x2a2420));
    // Sculpted attic & balustrade
    stone.box(cx, cy, baseZ + 60, baseZ + 69, shaftW, shaftW, rot, tint(marble, 0.95), marble);
    // Iconic pyramidal spire (strictly inside footprint inscribed radius)
    const spireR = Math.min(5.6, inscribedRadius(cx, cy, b.poly) * 0.92);
    stone.cylinder(cx, cy, baseZ + 69, baseZ + 95, spireR, 0.01, 4, rgb(0xcf9b5e), gold);
    // Golden Archangel Gabriel finial
    stone.cylinder(cx, cy, baseZ + 95, baseZ + 99.5, 0.7, 0.05, 6, gold, gold);
    return true;
  }

  if (b.landmark === 'basilica-san-marco') {
    // Byzantine five-dome basilica on its real footprint
    const top = baseZ + 17;
    extrudeFootprint(b, walls, baseZ, top, marble, false);
    fillFlatPolygon(roofs, b.poly, b.holes, () => top, rgb(0x8c877c), 0.04);
    // Five iconic lead-covered Byzantine domes + golden lanterns in a Greek cross (strictly inside footprint, F21)
    const offsets: [number, number, number, number][] = [
      [0, 0, 9.5, 11.5],
      [-15, 0, 7.6, 9.2],
      [15, 0, 7.6, 9.2],
      [0, -14, 7.4, 9.0],
      [0, 14, 7.4, 9.0],
    ];
    for (const [dx, dy, r, h] of offsets) {
      const rIns = inscribedRadius(cx + dx, cy + dy, b.poly);
      const safeR = Math.min(r, rIns * 0.94);
      if (safeR < 2.2) continue;
      const safeH = h * (safeR / r);
      stone.cylinder(cx + dx, cy + dy, top, top + 2.8, safeR * 0.96, safeR * 0.96, 12, marble, marble);
      stone.dome(cx + dx, cy + dy, top + 2.6, safeR, safeH, 14, 6, leadDome);
      stone.cylinder(cx + dx, cy + dy, top + 2.6 + safeH, top + 5.6 + safeH, 1.1, 0.25, 6, gold, gold);
    }
    return true;
  }

  if (b.landmark === 'palazzo-ducale') {
    // Gothic colonnaded lower arcade + pale rose-and-white Istrian marble upper block + crenellations
    const mid = baseZ + 9;
    const top = baseZ + 21;
    extrudeFootprint(b, stone, baseZ, mid, rgb(0xdad4c7), false);
    extrudeFootprint(b, walls, mid, top, roseMarble, true);
    fillFlatPolygon(roofs, b.poly, b.holes, () => top, rgb(0x9a9387), 0.04);
    // Decorative white marble roof cornice band
    extrudeFootprint(b, stone, top - 0.8, top + 1.2, marble, false);
    return true;
  }

  if (b.landmark === 'salute') {
    // Santa Maria della Salute: monumental octagonal Baroque church (north-south axis) with giant main dome,
    // rear sanctuary dome & twin baroque bell towers — every vertex strictly inside b.poly (F21).
    const bodyTop = baseZ + 18;
    extrudeFootprint(b, stone, baseZ, bodyTop, marble, false);
    fillFlatPolygon(roofs, b.poly, b.holes, () => bodyTop, rgb(0x9c9990), 0.04);
    const mainX = cx;
    const mainY = inscribedRadius(cx, cy + 13.5, b.poly) > inscribedRadius(cx, cy, b.poly) ? cy + 13.5 : cy;
    const rIns = inscribedRadius(mainX, mainY, b.poly);
    const mainR = Math.min(14.5, Math.max(4.0, rIns * 0.74));
    const domeR = Math.min(14.2, mainR * 0.98);
    const domeH = Math.min(16.5, domeR * 1.15);
    // Main octagonal drum & soaring dome
    stone.cylinder(mainX, mainY, bodyTop, bodyTop + 11, mainR, mainR * 0.96, 8, marble, marble);
    stone.dome(mainX, mainY, bodyTop + 10.5, domeR, domeH, 16, 7, leadDome);
    stone.cylinder(mainX, mainY, bodyTop + 10.5 + domeH, bodyTop + 18.2 + domeH, Math.min(2.4, domeR * 0.18), Math.min(1.4, domeR * 0.1), 8, marble, gold);
    // Scroll buttresses (volute) around drum base strictly inside footprint
    const volDist = Math.max(mainR * 0.88, Math.min(16.2, rIns - 2.4));
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const vx = mainX + Math.cos(a) * volDist;
      const vy = mainY + Math.sin(a) * volDist;
      if (inscribedRadius(vx, vy, b.poly) >= 2.2) {
        stone.box(vx, vy, bodyTop, bodyTop + 7.5, 3.6, 2.4, a, tint(marble, 0.94), marble);
      }
    }
    // Rear sanctuary dome strictly inside Salute's south apse footprint
    const secX = cx;
    const secY = cy - 12;
    const secR = Math.min(7.5, inscribedRadius(secX, secY, b.poly) * 0.88);
    if (secR >= 2.5) {
      stone.dome(secX, secY, bodyTop + 2, secR, secR * 1.2, 12, 5, leadDome);
    }
    // Twin flanking baroque bell towers strictly inside Salute's rear sanctuary flanks (half-diag 2.83 m < 4.8 m)
    for (const [tx, ty] of [
      [cx - 8, cy - 18],
      [cx + 8, cy - 18],
    ]) {
      if (inscribedRadius(tx, ty, b.poly) >= 3.1) {
        stone.box(tx, ty, bodyTop, bodyTop + 18, 4.0, 4.0, 0, marble, copper);
      }
    }
    return true;
  }

  if (b.landmark === 'san-giorgio' || b.landmark === 'redentore' || b.landmark === 'san-giovanni-paolo') {
    const top = baseZ + 18;
    extrudeFootprint(b, stone, baseZ, top, b.landmark === 'san-giovanni-paolo' ? brick : marble, false);
    fillFlatPolygon(roofs, b.poly, b.holes, () => top, rgb(0xb35d40), 0.05);
    const rIns = inscribedRadius(cx, cy, b.poly);
    const safeDomeR = rIns > 0 ? Math.min(11, Math.min(rx, ry) * 0.48, rIns * 0.92) : 0;
    if (safeDomeR >= 2.5) {
      stone.cylinder(cx, cy, top, top + 5.5, safeDomeR * 0.95, safeDomeR * 0.92, 12, marble, marble);
      stone.dome(cx, cy, top + 5.2, safeDomeR, safeDomeR * 1.15, 14, 6, leadDome);
      stone.cylinder(cx, cy, top + 5.2 + safeDomeR * 1.15, top + 9 + safeDomeR * 1.15, 1.3, 0.3, 6, marble, gold);
    }
    if (b.landmark === 'san-giorgio' && inscribedRadius(cx + 22, cy + 12, b.poly) >= 6.2) {
      // Iconic San Giorgio Maggiore red-brick campanile with white conical spire
      stone.box(cx + 22, cy + 12, baseZ - 1, baseZ + 44, 8.2, 8.2, 0, brick, marble);
      stone.box(cx + 22, cy + 12, baseZ + 44, baseZ + 52, 8.6, 8.6, 0, marble, marble);
      stone.cylinder(cx + 22, cy + 12, baseZ + 52, baseZ + 66, 4.5, 0.05, 8, marble, gold);
    }
    return true;
  }

  return false;
}

/** True iff `(x, y)` lies strictly inside `poly` and outside all inner courtyard `holes`. */
function pointInBuildingFootprint(
  x: number,
  y: number,
  poly: readonly number[],
  holes?: readonly (readonly number[])[],
): boolean {
  if (!pointInFlatRing(x, y, poly)) return false;
  if (holes) {
    for (let i = 0; i < holes.length; i += 1) {
      if (pointInFlatRing(x, y, holes[i])) return false;
    }
  }
  return true;
}

/** Exact Euclidean distance from `(x, y)` to the closest boundary segment of a flat polygon ring. */
function distToRing(x: number, y: number, ring: readonly number[]): number {
  let best2 = Infinity;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    const ax = ring[i];
    const ay = ring[i + 1];
    const dx = ring[j] - ax;
    const dy = ring[j + 1] - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    const px = ax + dx * t - x;
    const py = ay + dy * t - y;
    const d2 = px * px + py * py;
    if (d2 < best2) best2 = d2;
  }
  return Math.sqrt(best2);
}

/** True iff the full continuous disk of radius `rad` around `(x, y)` lies strictly inside the owning building footprint (F21). */
function chimneyFitsFootprint(
  x: number,
  y: number,
  rad: number,
  poly: readonly number[],
  holes?: readonly (readonly number[])[],
): boolean {
  if (!pointInBuildingFootprint(x, y, poly, holes)) return false;
  if (distToRing(x, y, poly) < rad) return false;
  if (holes) {
    for (let i = 0; i < holes.length; i += 1) {
      if (distToRing(x, y, holes[i]) < rad) return false;
    }
  }
  return true;
}

/** Extrude a flat polygon building footprint (outer ring + optional CW inner courtyard walls) with Venetian waterline plinth. */
function extrudeFootprint(
  b: BuildingData,
  builder: MeshBuilder,
  z0: number,
  z1: number,
  color: RGB,
  textured: boolean,
): void {
  const plinthH = Math.min(z0 + 1.4, z1);
  const wetTint = mixRgb(color, rgb(0x4b5349), 0.35);
  const uvU = textured ? 1 / 12 : 0.1;
  const uvV = textured ? 1 / 12 : 0.1;

  const extrudeRing = (ring: readonly number[]): void => {
    const n = ring.length;
    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n;
      const ax = ring[i];
      const ay = ring[i + 1];
      const bx = ring[j];
      const by = ring[j + 1];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 0.1) continue;
      // Slight directional shading variation per wall orientation
      const dirShade = 0.91 + 0.09 * Math.abs((bx - ax) / len);
      const wallCol = tint(color, dirShade);
      const baseCol = tint(wetTint, dirShade);
      // Main facade with damp lower plinth gradient
      builder.quad(ax, ay, z0 - 0.5, bx, by, z0 - 0.5, bx, by, plinthH, ax, ay, plinthH, baseCol, 0, 0, len * uvU, 0.12, wallCol);
      if (z1 > plinthH + 0.1) {
        builder.quad(ax, ay, plinthH, bx, by, plinthH, bx, by, z1, ax, ay, z1, wallCol, 0, 0, len * uvU, (z1 - plinthH) * uvV, tint(wallCol, 1.04));
      }
    }
  };

  extrudeRing(b.poly);
  if (b.holes) {
    for (let h = 0; h < b.holes.length; h += 1) {
      extrudeRing(b.holes[h]);
    }
  }
}

export function buildBuildings(buildings: readonly BuildingData[]): BuildingsWorld {
  const group = new THREE.Group();
  group.name = 'venice-buildings';

  const walls = new MeshBuilder();
  const roofs = new MeshBuilder();
  const stone = new MeshBuilder();
  const istrianTrim = rgb(0xe2dcd0);

  for (let idx = 0; idx < buildings.length; idx += 1) {
    const b = buildings[idx];
    const { cx, cy, rx, ry } = polyBounds(b.poly);
    const baseZ = elevationAt(cx, cy);

    if (b.landmark && addLandmarkDetail(b, walls, roofs, stone, baseZ)) {
      continue;
    }

    const color = VENICE_TONES[b.tone % VENICE_TONES.length];
    const topZ = baseZ + b.h;
    const useWindowFacade = b.kind !== 'campanile' && b.kind !== 'warehouse';
    extrudeFootprint(b, useWindowFacade ? walls : stone, baseZ, topZ, color, useWindowFacade);

    // Roof silhouette
    const hasHoles = Boolean(b.holes && b.holes.length > 0);
    const roofCol = b.kind === 'warehouse' ? rgb(0x888177) : ROOF_TONES[idx % ROOF_TONES.length];
    if (b.roof === 'spire' || b.kind === 'campanile') {
      // Always cap the ENTIRE tower/campanile base footprint so 0 m² is ever left open (F21)
      fillFlatPolygon(roofs, b.poly, b.holes, () => topZ, tint(roofCol, 0.9), 0.06);
      // Compute exact inscribed radius from (cx, cy) to every polygon edge so belfry & spire stay 100% inside footprint (F21)
      let rInscribed = Math.min(rx, ry);
      const pn = b.poly.length;
      for (let i = 0; i < pn; i += 2) {
        const j = (i + 2) % pn;
        const ax = b.poly[i];
        const ay = b.poly[i + 1];
        const bx = b.poly[j];
        const by = b.poly[j + 1];
        const edx = bx - ax;
        const edy = by - ay;
        const l2 = edx * edx + edy * edy;
        const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((cx - ax) * edx + (cy - ay) * edy) / l2)) : 0;
        const d = Math.hypot(cx - (ax + edx * t), cy - (ay + edy * t));
        if (d < rInscribed) rInscribed = d;
      }
      if (!hasHoles && pointInFlatRing(cx, cy, b.poly) && rInscribed >= 1.5) {
        const r = Math.min(5.0, rInscribed * 0.65);
        stone.box(cx, cy, topZ - 3.5, topZ, r * 1.38, r * 1.38, 0, istrianTrim, istrianTrim);
        stone.cylinder(cx, cy, topZ, topZ + Math.min(16, r * 3.1), r * 0.92, 0.05, 4, roofCol, rgb(0xe2b859));
      }
    } else if (b.roof === 'dome') {
      fillFlatPolygon(roofs, b.poly, b.holes, () => topZ, roofCol, 0.06);
      const rIns = hasHoles ? 0 : inscribedRadius(cx, cy, b.poly);
      const r = Math.min(9, rIns * 0.92);
      if (r >= 2.0) stone.dome(cx, cy, topZ, r, r * 1.05, 10, 4, rgb(0x9ca4a4));
    } else if (b.roof === 'flat') {
      fillFlatPolygon(roofs, b.poly, b.holes, () => topZ, tint(roofCol, 0.85), 0.06);
    } else {
      // Sloped Venetian hip/pitched terracotta pantile roof raising gently toward building centre
      const ridgeLift = Math.min(3.4, Math.max(1.2, Math.min(rx, ry) * 0.28));
      const poly = b.poly;
      const n = poly.length;
      // Only fan to centroid if footprint has NO inner courtyards, is strictly star-shaped from (cx, cy), AND every fan triangle lies inside poly (F21)
      let starShaped = !hasHoles && n <= 24 && pointInFlatRing(cx, cy, poly);
      if (starShaped) {
        for (let i = 0; i < n; i += 2) {
          const j = (i + 2) % n;
          const ax = poly[i];
          const ay = poly[i + 1];
          const bx = poly[j];
          const by = poly[j + 1];
          const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
          if (cross <= 1e-4) {
            starShaped = false;
            break;
          }
          const tcx = (ax + bx + cx) / 3;
          const tcy = (ay + by + cy) / 3;
          // Test centroid and nudged midpoints of spokes (ax->cx, bx->cx) strictly inside footprint
          if (
            !pointInFlatRing(tcx, tcy, poly) ||
            !pointInFlatRing((ax + cx) * 0.5 * 0.98 + tcx * 0.02, (ay + cy) * 0.5 * 0.98 + tcy * 0.02, poly) ||
            !pointInFlatRing((bx + cx) * 0.5 * 0.98 + tcx * 0.02, (by + cy) * 0.5 * 0.98 + tcy * 0.02, poly)
          ) {
            starShaped = false;
            break;
          }
        }
      }
      if (starShaped) {
        // Fan triangles to centroid for crisp pitched terracotta roof
        for (let i = 0; i < n; i += 2) {
          const j = (i + 2) % n;
          const ax = poly[i];
          const ay = poly[i + 1];
          const bx = poly[j];
          const by = poly[j + 1];
          roofs.tri(ax, ay, topZ, bx, by, topZ, cx, cy, topZ + ridgeLift, roofCol, ax * 0.12, ay * 0.12, bx * 0.12, by * 0.12, cx * 0.12, cy * 0.12);
        }
      } else {
        fillFlatPolygon(roofs, poly, b.holes, () => topZ, roofCol, 0.09);
      }

      // Signature Venetian flared funnel chimney on ~25% of palazzi & houses, strictly inside owning footprint & outside courtyards (F21)
      if (idx % 4 === 0 && (b.kind === 'palazzo' || b.kind === 'house')) {
        const candPts: [number, number][] = [
          [cx + rx * 0.22, cy - ry * 0.18],
          [cx, cy],
        ];
        for (const [chx, chy] of candPts) {
          if (!chimneyFitsFootprint(chx, chy, 0.65, poly, b.holes)) continue;
          const chBase = topZ;
          const shaftTop = starShaped ? topZ + ridgeLift + 0.95 : topZ + 1.4;
          stone.cylinder(chx, chy, chBase, shaftTop, 0.28, 0.28, 5, rgb(0xc46b4d), rgb(0xc46b4d));
          stone.cylinder(chx, chy, shaftTop, shaftTop + 0.7, 0.28, 0.56, 5, rgb(0xd38866), rgb(0x453b34));
          break;
        }
      }
    }
  }

  const { map: facadeMap, emissiveMap } = venetianFacadeTextures();
  const wallMaterial = new THREE.MeshLambertMaterial({
    vertexColors: true,
    map: facadeMap,
    emissive: new THREE.Color(0xffbd6b),
    emissiveMap,
    emissiveIntensity: 0,
  });

  const wallMesh = new THREE.Mesh(walls.build(), wallMaterial);
  wallMesh.castShadow = true;
  wallMesh.receiveShadow = true;
  wallMesh.renderOrder = 6;
  wallMesh.name = 'venice-facades';
  group.add(wallMesh);

  const roofMesh = new THREE.Mesh(
    roofs.build(),
    new THREE.MeshLambertMaterial({ vertexColors: true, map: roofTileTexture() }),
  );
  roofMesh.castShadow = true;
  roofMesh.receiveShadow = true;
  roofMesh.renderOrder = 6;
  roofMesh.name = 'venice-roofs';
  group.add(roofMesh);

  const stoneMesh = new THREE.Mesh(stone.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  stoneMesh.castShadow = true;
  stoneMesh.receiveShadow = true;
  stoneMesh.renderOrder = 6;
  stoneMesh.name = 'venice-landmarks-and-stone';
  group.add(stoneMesh);

  return { group, wallMaterial };
}
