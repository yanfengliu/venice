// Historic Venetian buildings & architectural landmarks: 6,220 real OSM footprints with
// 512px PBR Canaletto lime-stucco facades, Gothic/Renaissance arched windows & louvered shutters,
// eave-aligned curved terracotta coppi pantile roofs, rooftop altane & Venetian funnel chimneys,
// metallic ribbed lead domes and detailed iconic monuments.

import * as THREE from 'three';
import { pointInFlatRing, ringCentroid, type Vec2 } from '../../shared/geo.ts';
import type { BuildingData } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, fillFlatPolygon, mixRgb, rgb, tint, type RGB } from '../builder.ts';
import { coppiPitch, emitPitchedRoof, pitchedRoof, roofRiseNear, shedBayRoofs, type PitchedRoof } from './roofs.ts';
import {
  enhanceVeniceMaterial,
  istrianStoneTextures,
  leadDomeTextures,
  palazzoDucaleTexture,
  roofTileTexture,
  venetianFacadeTextures,
} from '../textures.ts';

/** 16 authentic Venetian architectural pigments inspired by Canaletto & Turner. */
const VENICE_TONES: readonly RGB[] = [
  rgb(0xdcb47e), // Warm Venetian ochre
  rgb(0xc67152), // Terracotta sienna
  rgb(0xd49c85), // Faded Venetian rose
  rgb(0xded0b9), // Sunlit cream stucco
  rgb(0xcc9658), // Golden mustard plaster
  rgb(0xb46148), // Burnt Venetian red
  rgb(0xd6c09a), // Warm sandstone plaster
  rgb(0xc7896e), // Apricot terracotta
  rgb(0xd5974e), // Palazzo amber ochre
  rgb(0xba5a47), // Deep Venetian crimson-ochre
  rgb(0xdfc7b4), // Palazzo pale rose
  rgb(0xdad2c2), // Warm Istrian cream
  rgb(0xccc2b0), // Civic limestone
  rgb(0xa4543e), // Venetian campanile brick
  rgb(0xe3ddd0), // Istrian marble / Baroque church stone
  rgb(0x968978), // Weathered Arsenale brick
];

/** Coppi roofs seen from above are a patchwork: new tile, sun-bleached tile, and tile gone brown or grey with age. */
const ROOF_TONES: readonly RGB[] = [
  rgb(0xc6714d), // Warm sunlit Venetian terracotta
  rgb(0xb86143), // Weathered clay pantile
  rgb(0xd08358), // Golden apricot tile
  rgb(0xae5c41), // Aged terracotta sienna
  rgb(0xc4855a), // Sun-bleached Venetian ochre-tile
  rgb(0xb56d4e), // Dusty lagoon rose-terracotta
  rgb(0x9c5a44), // Old tile darkened by soot and lichen
  rgb(0xbd7a5c), // Faded rose tile
  rgb(0xa8694f), // Brown-red tile
  rgb(0xcf9069), // Pale re-laid tile
  rgb(0x8f6650), // Lichen-grey old tile
];

export interface BuildingsWorld {
  group: THREE.Group;
  wallMaterial: THREE.MeshStandardMaterial;
  ducaleMaterial: THREE.MeshStandardMaterial | null;
  /** Decorative cornice trim mesh excluded from planar reflections to keep GPU frame rates high. */
  reflectionHidden: THREE.Object3D[];
}

function polyBounds(poly: readonly number[]): {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  rot: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let rot = 0;
  let bestEdgeLen = 0;
  const ring: Vec2[] = [];
  for (let i = 0; i < poly.length; i += 2) {
    const x = poly[i];
    const y = poly[i + 1];
    ring.push([x, y]);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    const j = (i + 2) % poly.length;
    const dx = poly[j] - x;
    const dy = poly[j + 1] - y;
    const len = Math.hypot(dx, dy);
    if (len > bestEdgeLen) {
      bestEdgeLen = len;
      rot = Math.atan2(dy, dx);
    }
  }
  const [cx, cy] = ringCentroid(ring);
  return { cx, cy, rx: (maxX - minX) / 2, ry: (maxY - minY) / 2, minX, maxX, minY, maxY, rot };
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

/**
 * Where a dome fits best on a footprint: the point farthest from every wall, the walls of its courtyards
 * included, and how far that is. A church with a cloister beside it has its centre in the cloister or outside
 * the walls altogether, and a dome placed there was never drawn.
 */
function widestSpot(poly: readonly number[], holes: readonly number[][] | undefined): { x: number; y: number; r: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < poly.length; i += 2) {
    minX = Math.min(minX, poly[i]);
    maxX = Math.max(maxX, poly[i]);
    minY = Math.min(minY, poly[i + 1]);
    maxY = Math.max(maxY, poly[i + 1]);
  }
  const clear = (x: number, y: number): number => {
    let r = inscribedRadius(x, y, poly);
    for (const hole of holes ?? []) {
      if (r <= 0) break;
      // Inside a courtyard there is no roof to stand on; outside it, its walls are walls like any other
      r = pointInFlatRing(x, y, hole) ? 0 : Math.min(r, distanceToRing(x, y, hole));
    }
    return r;
  };
  let best = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, r: 0 };
  best.r = clear(best.x, best.y);
  // A coarse grid over the footprint, then twice a finer one around the best point: fixed work, fixed answer
  let step = Math.max(0.5, Math.max(maxX - minX, maxY - minY) / 32);
  let x0 = minX;
  let x1 = maxX;
  let y0 = minY;
  let y1 = maxY;
  for (let pass = 0; pass < 3; pass += 1) {
    for (let y = y0; y <= y1 + 1e-9; y += step) {
      for (let x = x0; x <= x1 + 1e-9; x += step) {
        const r = clear(x, y);
        if (r > best.r) best = { x, y, r };
      }
    }
    x0 = best.x - step;
    x1 = best.x + step;
    y0 = best.y - step;
    y1 = best.y + step;
    step /= 4;
  }
  return best;
}

/** Distance from `(x, y)` to the nearest edge of ring `ring`. */
function distanceToRing(x: number, y: number, ring: readonly number[]): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const j = (i + 2) % ring.length;
    const edx = ring[j] - ring[i];
    const edy = ring[j + 1] - ring[i + 1];
    const l2 = edx * edx + edy * edy;
    const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - ring[i]) * edx + (y - ring[i + 1]) * edy) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (ring[i] + edx * t), y - (ring[i + 1] + edy * t)));
  }
  return best;
}

/** Lead sheet is laid at a low pitch, in bays about 0.75 m wide between rolled seams. */
const LEAD_PITCH = 0.22;
const LEAD_UV_SCALE = 1 / 24;
const LEAD_ROOF: RGB = rgb(0xa9aeab);

/**
 * Roofs a landmark's footprint with a low hip roof and returns it (null, with a flat roof laid instead, when the
 * footprint has no skeleton). `sheet` receives a lead roof; a tiled one goes to `roofs`.
 */
function landmarkRoof(
  b: BuildingData,
  roofs: MeshBuilder,
  sheet: MeshBuilder | null,
  eaveZ: number,
  maxRise: number,
  tile: RGB,
  rot: number,
): PitchedRoof | null {
  const roof = pitchedRoof(b.poly, b.holes, sheet ? LEAD_PITCH : coppiPitch(0.5), maxRise);
  if (!roof) {
    fillFlatPolygon(roofs, b.poly, b.holes, () => eaveZ, tile, 0.12, 0, -rot);
    return null;
  }
  if (sheet) emitPitchedRoof(sheet, roof, eaveZ, LEAD_ROOF, LEAD_UV_SCALE, 0, 0);
  else emitPitchedRoof(roofs, roof, eaveZ, tile, 0.14, 0, 0);
  return roof;
}

function addLandmarkDetail(
  b: BuildingData,
  walls: MeshBuilder,
  roofs: MeshBuilder,
  stone: MeshBuilder,
  domes: MeshBuilder,
  ducale: MeshBuilder,
  baseZ: number,
): boolean {
  const { cx, cy, rx, ry, rot } = polyBounds(b.poly);
  const brick = rgb(0xae553e);
  const brickRib = rgb(0x9a4834);
  const marble = rgb(0xebe5d7);
  const marbleWarm = rgb(0xdfd6c6);
  const leadDome = rgb(0xa4acab);
  const darkRecess = rgb(0x282320);
  const gold = rgb(0xe6ba52);
  const copper = rgb(0x6f8e7a);

  if (b.landmark === 'campanile-san-marco') {
    // Iconic 98.6 m brick shaft with pilaster ribs, open 3-bay marble belfry loggia,
    // sculpted marble attic, copper-terracotta pyramid spire & golden Archangel Gabriel —
    // every single vertex strictly inside the rotated OSM footprint (F21).
    extrudeFootprint(b, stone, baseZ - 1, baseZ + 48, brick, false, 0);
    fillFlatPolygon(roofs, b.poly, undefined, () => baseZ + 48, brick, 0.08, 0, -rot);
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
    // Recessed marble cornice collar between brick shaft and belfry
    stone.box(cx, cy, baseZ + 47.0, baseZ + 49.0, belfryW, belfryW, rot, marble, marble);
    // Open 3-bay Istrian marble belfry loggia: dark inner bell chamber + 4 corner piers + 8 marble columns
    const coreW = Math.max(2.6, belfryW - 1.35);
    stone.box(cx, cy, baseZ + 49.0, baseZ + 59.5, coreW, coreW, rot, darkRecess, darkRecess);
    const colOff = maxHw - 0.42;
    const pts: [number, number][] = [
      [-colOff, -colOff],
      [colOff, -colOff],
      [colOff, colOff],
      [-colOff, colOff],
      [-colOff * 0.34, -colOff],
      [colOff * 0.34, -colOff],
      [-colOff * 0.34, colOff],
      [colOff * 0.34, colOff],
      [-colOff, -colOff * 0.34],
      [-colOff, colOff * 0.34],
      [colOff, -colOff * 0.34],
      [colOff, colOff * 0.34],
    ];
    for (let p = 0; p < pts.length; p += 1) {
      const [lx, ly] = pts[p];
      const wx = cx + lx * cR - ly * sR;
      const wy = cy + lx * sR + ly * cR;
      const cw = p < 4 ? 0.82 : 0.46;
      stone.box(wx, wy, baseZ + 49.0, baseZ + 59.8, cw, cw, rot, marble, marble);
    }
    // Belfry entablature cornice & balustrade
    stone.box(cx, cy, baseZ + 59.5, baseZ + 61.2, belfryW, belfryW, rot, marble, marbleWarm);
    // Sculpted Istrian marble attic with golden Lion of St. Mark relief band
    stone.box(cx, cy, baseZ + 61.2, baseZ + 68.8, shaftW, shaftW, rot, marbleWarm, marble);
    stone.box(cx, cy, baseZ + 63.6, baseZ + 66.2, shaftW + 0.08, shaftW * 0.48, rot, gold, gold);
    stone.box(cx, cy, baseZ + 63.6, baseZ + 66.2, shaftW * 0.48, shaftW + 0.08, rot, gold, gold);
    // Subtle vertical pilaster shadow bands inset inside upper shaft
    stone.box(cx, cy, baseZ + 48.0, baseZ + 48.2, shaftW, shaftW, rot, brickRib, marble);
    // Iconic tapered pyramid spire (strictly inside footprint inscribed radius)
    const spireR = Math.min(5.6, inscribedRadius(cx, cy, b.poly) * 0.92);
    stone.cylinder(cx, cy, baseZ + 68.8, baseZ + 95.0, spireR, 0.02, 4, rgb(0x7e9c86), gold);
    // Golden Archangel Gabriel finial
    stone.cylinder(cx, cy, baseZ + 95.0, baseZ + 99.6, 0.72, 0.06, 8, gold, gold);
    return true;
  }

  if (b.landmark === 'basilica-san-marco') {
    // Byzantine five-dome basilica on its real footprint with smooth ribbed lead domes & golden lanterns
    const top = baseZ + 17;
    extrudeFootprint(b, stone, baseZ, baseZ + 10.5, marbleWarm, false, 1);
    extrudeFootprint(b, walls, baseZ + 10.5, top, marble, true, 1);
    // Lead-sheet roof between the domes
    const lead = landmarkRoof(b, roofs, domes, top, 2.4, rgb(0x888378), rot);
    // Five iconic lead-covered Byzantine domes + windowed drums + golden lanterns in a Greek cross (F21)
    const offsets: [number, number, number, number][] = [
      [0, 0, 9.5, 11.8],
      [-15, 0, 7.6, 9.4],
      [15, 0, 7.6, 9.4],
      [0, -14, 7.4, 9.2],
      [0, 14, 7.4, 9.2],
    ];
    for (const [dx, dy, r, h] of offsets) {
      const rIns = inscribedRadius(cx + dx, cy + dy, b.poly);
      const safeR = Math.min(r, rIns * 0.94);
      if (safeR < 2.2) continue;
      const safeH = h * (safeR / r);
      // Each drum stands clear of the roof around it
      const drum = top + (lead ? roofRiseNear(lead, cx + dx, cy + dy, safeR) : 0);
      // Marble windowed drum + dark clerestory ring
      stone.cylinder(cx + dx, cy + dy, top, drum + 3.2, safeR * 0.96, safeR * 0.95, 20, marble, marble);
      stone.cylinder(cx + dx, cy + dy, drum + 0.8, drum + 2.4, safeR * 0.98, safeR * 0.98, 12, darkRecess, marble);
      // Smooth 24-segment ribbed Byzantine lead dome
      domes.dome(cx + dx, cy + dy, drum + 3.0, safeR, safeH, 24, 9, leadDome);
      // Golden Byzantine cupola lantern + orb
      stone.cylinder(cx + dx, cy + dy, drum + 2.9 + safeH, drum + 6.4 + safeH, 1.15, 0.30, 10, gold, gold);
      stone.cylinder(cx + dx, cy + dy, drum + 6.2 + safeH, drum + 8.0 + safeH, 0.16, 0.06, 6, gold, gold);
    }
    return true;
  }

  if (b.landmark === 'palazzo-ducale') {
    // Iconic Gothic double-tier colonnade + quatrefoil loggia + rose-and-ivory Verona marble diamond facade!
    const top = baseZ + 21.4;
    const pureWhite = rgb(0xfbf8f2);
    const extrudeDucaleRing = (ring: readonly number[]): void => {
      const n = ring.length;
      for (let i = 0; i < n; i += 2) {
        const j = (i + 2) % n;
        const ax = ring[i];
        const ay = ring[i + 1];
        const bx = ring[j];
        const by = ring[j + 1];
        const len = Math.hypot(bx - ax, by - ay);
        if (len < 0.1) continue;
        const shade = 0.92 + 0.08 * Math.abs((bx - ax) / len);
        const col = tint(pureWhite, shade);
        ducale.quad(ax, ay, baseZ - 0.3, bx, by, baseZ - 0.3, bx, by, top, ax, ay, top, col, 0, 0, len / 18.0, 1.0, col);
      }
    };
    extrudeDucaleRing(b.poly);
    if (b.holes) {
      for (let h = 0; h < b.holes.length; h += 1) extrudeDucaleRing(b.holes[h]);
    }
    // The palace is roofed in lead sheet, pitched low towards the courtyard and the quay
    landmarkRoof(b, roofs, domes, top, 2.6, rgb(0x989185), rot);
    // Decorative Istrian white marble cornice & Gothic rooftop cresting band
    extrudeFootprint(b, stone, top - 0.6, top + 1.35, marble, false, 2);
    return true;
  }

  if (b.landmark === 'colonna') {
    // The granite columns of the Molo, San Marco's winged lion and San Todaro on his dragon. The mapped
    // footprint is the lowest of three stone steps; on them stand a plinth, one tapering shaft, a capital
    // with its abacus and the figure. Everything above the first step is well inside the footprint.
    const rIn = inscribedRadius(cx, cy, b.poly);
    if (rIn < 1.6) return false;
    const lion = /marco/i.test(b.name ?? '');
    const granite = lion ? rgb(0x8d8c8a) : rgb(0xa58b84);
    const bronze = rgb(0x4b5146);
    const top = baseZ + b.h;
    extrudeFootprint(b, stone, baseZ - 1, baseZ + 0.26, marbleWarm, false, 0);
    fillFlatPolygon(stone, b.poly, undefined, () => baseZ + 0.26, marbleWarm, 0.12, 0, -rot);
    stone.cylinder(cx, cy, baseZ + 0.26, baseZ + 0.52, rIn * 0.8, rIn * 0.8, 16, marbleWarm, marbleWarm);
    stone.cylinder(cx, cy, baseZ + 0.52, baseZ + 0.78, rIn * 0.6, rIn * 0.6, 16, marbleWarm, marbleWarm);
    stone.box(cx, cy, baseZ + 0.78, baseZ + 2.1, 1.7, 1.7, rot, marble, marble);
    stone.cylinder(cx, cy, baseZ + 2.1, baseZ + 2.4, 0.84, 0.7, 14, marble, marble);
    // One stone each: the shaft, the capital and the figure take their texture from inside a single block of
    // the masonry texture, so no course line crosses them
    const ONE = [0.0035, 0.03, 0.012] as const;
    stone.cylinder(cx, cy, baseZ + 2.4, top - 1.25, 0.66, 0.56, 14, granite, granite, ...ONE);
    stone.cylinder(cx, cy, top - 1.25, top - 0.35, 0.58, 0.98, 14, marble, marble, ...ONE);
    stone.box(cx, cy, top - 0.35, top, 2.0, 2.0, rot, marble, marble, ...ONE);
    const cR = Math.cos(rot);
    const sR = Math.sin(rot);
    const at = (along: number, across: number): [number, number] => [cx + along * cR - across * sR, cy + along * sR + across * cR];
    if (lion) {
      // Body on its legs, head raised at one end, wings swept back over the body
      for (const leg of [-0.7, 0.7]) {
        const [lx, ly] = at(leg, 0);
        stone.box(lx, ly, top, top + 0.42, 0.32, 0.5, rot, bronze, bronze, ...ONE);
      }
      stone.box(cx, cy, top + 0.42, top + 1.05, 2.0, 0.56, rot, bronze, bronze, ...ONE);
      const [hx, hy] = at(0.95, 0);
      stone.box(hx, hy, top + 0.9, top + 1.55, 0.5, 0.46, rot, bronze, bronze, ...ONE);
      const [wx, wy] = at(-0.25, 0);
      stone.box(wx, wy, top + 1.05, top + 1.75, 1.0, 0.2, rot, bronze, bronze, ...ONE);
    } else {
      // The saint standing on the dragon, spear in hand
      const [dx, dy] = at(0.1, 0);
      stone.box(dx, dy, top, top + 0.32, 1.5, 0.45, rot, marbleWarm, marbleWarm, ...ONE);
      stone.box(cx, cy, top + 0.32, top + 1.95, 0.5, 0.38, rot, marble, marble, ...ONE);
      stone.cylinder(cx, cy, top + 1.95, top + 2.3, 0.17, 0.15, 8, marble, marble, ...ONE);
      const [sx, sy] = at(0.1, 0.34);
      stone.cylinder(sx, sy, top + 0.3, top + 2.75, 0.035, 0.035, 5, bronze, bronze, ...ONE);
    }
    return true;
  }

  if (b.landmark === 'santa-lucia') {
    // 1950s modernist Venezia Santa Lucia terminal: pale Istrian limestone facade, dark panoramic concourse
    // glass band, and silver-grey zinc & skylight station roof (strictly inside b.poly!)
    const top = baseZ + Math.max(10.5, b.h);
    extrudeFootprint(b, stone, baseZ, baseZ + 4.0, marble, false, 5);
    extrudeFootprint(b, stone, baseZ + 4.0, top - 2.2, rgb(0x36444e), false, 5);
    extrudeFootprint(b, stone, top - 2.2, top, marbleWarm, false, 5);
    fillFlatPolygon(roofs, b.poly, b.holes, () => top, rgb(0x9ba2a6), 0.10, 0, -rot);
    return true;
  }

  if (b.landmark === 'salute') {
    // Santa Maria della Salute: monumental octagonal Baroque marble church with soaring 28-segment
    // ribbed metallic lead dome, windowed tambour, curved Baroque scroll volutes, lantern cupola,
    // rear sanctuary dome & twin domed campanili — every vertex strictly inside b.poly (F21).
    const bodyTop = baseZ + 18.2;
    extrudeFootprint(b, stone, baseZ, bodyTop, marble, false, 3);
    // Low lead roof over the ambulatory and chapels that ring the drum
    landmarkRoof(b, roofs, domes, bodyTop, 1.6, rgb(0x98948b), rot);
    const mainX = cx;
    const mainY = inscribedRadius(cx, cy + 13.5, b.poly) > inscribedRadius(cx, cy, b.poly) ? cy + 13.5 : cy;
    const rIns = inscribedRadius(mainX, mainY, b.poly);
    const mainR = Math.min(14.5, Math.max(4.0, rIns * 0.74));
    const domeR = Math.min(14.2, mainR * 0.98);
    const domeH = Math.min(17.2, domeR * 1.2);
    // Octagonal Baroque tambour drum with recessed arched clerestory windows + cornice rings
    stone.cylinder(mainX, mainY, bodyTop, bodyTop + 11.4, mainR, mainR * 0.97, 16, marble, marble);
    stone.cylinder(mainX, mainY, bodyTop + 9.8, bodyTop + 11.5, mainR * 1.01, mainR * 1.01, 16, marbleWarm, marble);
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const wx = mainX + Math.cos(a) * (mainR * 0.94);
      const wy = mainY + Math.sin(a) * (mainR * 0.94);
      if (inscribedRadius(wx, wy, b.poly) >= 1.5) {
        stone.box(wx, wy, bodyTop + 2.8, bodyTop + 8.6, 1.3, 2.4, a, darkRecess, darkRecess);
      }
    }
    // Smooth 28-segment metallic ribbed Baroque lead dome!
    domes.dome(mainX, mainY, bodyTop + 11.0, domeR, domeH, 28, 10, leadDome);
    // Columned marble lantern cupola + dark arched openings + metallic dome cap + golden orb
    const lantZ = bodyTop + 10.8 + domeH;
    const lantR = Math.min(2.5, domeR * 0.19);
    stone.cylinder(mainX, mainY, lantZ, lantZ + 5.6, lantR, lantR * 0.92, 12, marble, marble);
    stone.cylinder(mainX, mainY, lantZ + 1.0, lantZ + 4.4, lantR * 1.03, lantR * 1.03, 8, darkRecess, marble);
    domes.dome(mainX, mainY, lantZ + 5.4, lantR * 0.96, lantR * 1.15, 14, 5, leadDome);
    stone.cylinder(mainX, mainY, lantZ + 5.4 + lantR * 1.15, lantZ + 8.2 + lantR * 1.15, 0.25, 0.08, 6, gold, gold);
    // Stepped Baroque scroll buttresses (volute) curving around the drum base strictly inside footprint
    const volDist = Math.max(mainR * 0.90, Math.min(16.2, rIns - 2.4));
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const vx = mainX + Math.cos(a) * volDist;
      const vy = mainY + Math.sin(a) * volDist;
      if (inscribedRadius(vx, vy, b.poly) >= 2.2) {
        stone.box(vx, vy, bodyTop, bodyTop + 7.2, 3.6, 2.2, a, marbleWarm, marble);
        // Sculpted upper scroll curl
        const sx = mainX + Math.cos(a) * (volDist - 0.8);
        const sy = mainY + Math.sin(a) * (volDist - 0.8);
        if (inscribedRadius(sx, sy, b.poly) >= 1.4) {
          stone.box(sx, sy, bodyTop + 7.2, bodyTop + 9.4, 2.2, 1.8, a, marble, marble);
        }
      }
    }
    // Rear sanctuary drum & smooth 20-segment lead dome strictly inside Salute's south apse footprint
    const secX = cx;
    const secY = cy - 12;
    const secR = Math.min(7.5, inscribedRadius(secX, secY, b.poly) * 0.88);
    if (secR >= 2.5) {
      stone.cylinder(secX, secY, bodyTop, bodyTop + 3.2, secR * 0.96, secR * 0.94, 16, marble, marble);
      domes.dome(secX, secY, bodyTop + 3.0, secR, secR * 1.22, 20, 8, leadDome);
      stone.cylinder(secX, secY, bodyTop + 2.9 + secR * 1.22, bodyTop + 6.2 + secR * 1.22, 1.0, 0.25, 8, marble, gold);
    }
    // Twin flanking baroque bell towers with recessed belfry openings & copper onion caps
    for (const [tx, ty] of [
      [cx - 8, cy - 18],
      [cx + 8, cy - 18],
    ]) {
      if (inscribedRadius(tx, ty, b.poly) >= 3.1) {
        stone.box(tx, ty, bodyTop, bodyTop + 13.5, 4.0, 4.0, 0, marble, marbleWarm);
        stone.box(tx, ty, bodyTop + 13.5, bodyTop + 17.5, 3.2, 3.2, 0, darkRecess, marble);
        stone.box(tx, ty, bodyTop + 17.3, bodyTop + 18.6, 4.1, 4.1, 0, marble, marble);
        domes.dome(tx, ty, bodyTop + 18.5, 1.85, 3.2, 12, 5, copper);
      }
    }
    return true;
  }

  if (b.landmark === 'san-giorgio' || b.landmark === 'redentore' || b.landmark === 'san-giovanni-paolo') {
    const top = baseZ + 18;
    extrudeFootprint(b, stone, baseZ, top, b.landmark === 'san-giovanni-paolo' ? brick : marble, false, 4);
    // Tiled nave and transept roofs, with the drum lifted clear of them
    const nave = landmarkRoof(b, roofs, null, top, 4.2, rgb(0xb35d40), rot);
    const rIns = inscribedRadius(cx, cy, b.poly);
    const safeDomeR = rIns > 0 ? Math.min(11, Math.min(rx, ry) * 0.48, rIns * 0.92) : 0;
    if (safeDomeR >= 2.5) {
      const drum = top + (nave ? roofRiseNear(nave, cx, cy, safeDomeR) : 0);
      stone.cylinder(cx, cy, top, drum + 5.8, safeDomeR * 0.95, safeDomeR * 0.92, 20, marble, marble);
      domes.dome(cx, cy, drum + 5.5, safeDomeR, safeDomeR * 1.18, 22, 8, leadDome);
      stone.cylinder(cx, cy, drum + 5.4 + safeDomeR * 1.18, drum + 9.4 + safeDomeR * 1.18, 1.3, 0.3, 8, marble, gold);
    }
    if (b.landmark === 'san-giorgio' && inscribedRadius(cx + 22, cy + 12, b.poly) >= 6.2) {
      // Iconic San Giorgio Maggiore red-brick campanile with open marble belfry & white conical spire
      stone.box(cx + 22, cy + 12, baseZ - 1, baseZ + 44, 8.2, 8.2, 0, brick, marble);
      stone.box(cx + 22, cy + 12, baseZ + 44, baseZ + 52, 7.6, 7.6, 0, darkRecess, marble);
      stone.box(cx + 22, cy + 12, baseZ + 51.5, baseZ + 53.0, 8.6, 8.6, 0, marble, marble);
      stone.cylinder(cx + 22, cy + 12, baseZ + 53.0, baseZ + 67.5, 4.4, 0.06, 12, marble, gold);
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

/** The brick of Venetian church walls, a shade browner than a campanile's. */
const CHURCH_BRICK = rgb(0xa85f47);
/** Dark glass in the windows of a church. Exported for the test that finds them by this colour. */
export const CHURCH_GLASS = rgb(0x232b34);
/** A church window stands this far proud of the wall plane (m), enough never to fight it for depth. */
export const CHURCH_WINDOW_OUT_M = 0.04;
const CHURCH_WINDOW_WIDTH_M = 1.15;

/**
 * Tall round-headed windows high on the long outer walls of a church, its only openings: one every four and a
 * half metres or so, from above head height of the nave's side chapels to just under the eaves.
 */
function addChurchWindows(stone: MeshBuilder, ring: readonly number[], z0: number, z1: number): void {
  const h = z1 - z0;
  const sill = z0 + Math.max(3.2, h * 0.42);
  const head = z1 - Math.max(1.2, h * 0.09);
  const half = CHURCH_WINDOW_WIDTH_M / 2;
  const spring = head - half;
  // A wall too low for a window taller than it is wide has none
  if (spring - sill < 1.6) return;
  // One point of the masonry texture, inside a block: glass has no courses
  const u = 0.03;
  const v = 0.012;
  const n = ring.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    const ax = ring[i];
    const ay = ring[i + 1];
    const len = Math.hypot(ring[j] - ax, ring[j + 1] - ay);
    if (len < 7) continue;
    const ux = (ring[j] - ax) / len;
    const uy = (ring[j + 1] - ay) / len;
    // Outward of a counter-clockwise ring
    const ox = uy * CHURCH_WINDOW_OUT_M;
    const oy = -ux * CHURCH_WINDOW_OUT_M;
    const count = Math.max(1, Math.floor((len - 2.5) / 4.5));
    for (let k = 0; k < count; k += 1) {
      const t = ((k + 0.5) / count) * len;
      const mx = ax + ux * t + ox;
      const my = ay + uy * t + oy;
      const lx = mx - ux * half;
      const ly = my - uy * half;
      const rx = mx + ux * half;
      const ry = my + uy * half;
      stone.quad(lx, ly, sill, rx, ry, sill, rx, ry, spring, lx, ly, spring, CHURCH_GLASS, u, v, u, v);
      // The round head, as a fan from the middle of the springing line
      const SEGS = 6;
      for (let q = 0; q < SEGS; q += 1) {
        const a0 = (Math.PI * q) / SEGS;
        const a1 = (Math.PI * (q + 1)) / SEGS;
        const c0 = Math.cos(a0) * half;
        const c1 = Math.cos(a1) * half;
        stone.tri(
          mx,
          my,
          spring,
          mx + ux * c0,
          my + uy * c0,
          spring + Math.sin(a0) * half,
          mx + ux * c1,
          my + uy * c1,
          spring + Math.sin(a1) * half,
          CHURCH_GLASS,
          u,
          v,
          u,
          v,
          u,
          v,
        );
      }
    }
  }
}

/** Extrude a flat polygon building footprint (outer ring + CW inner courtyard walls) with damp Istrian plinth & sculpted 3D roof eave cornice. */
function extrudeFootprint(
  b: BuildingData,
  builder: MeshBuilder,
  z0: number,
  z1: number,
  color: RGB,
  textured: boolean,
  uPhase: number,
  cornices?: MeshBuilder,
): void {
  const plinthH = Math.min(z0 + 1.5, z1);
  const hasCornice = textured && (b.kind === 'palazzo' || b.kind === 'house') && z1 > plinthH + 2.4;
  const corniceH = hasCornice ? (b.kind === 'palazzo' ? 0.40 : 0.28) : 0;
  // Projecting 3D sculpted cornice ledge emitted on dedicated non-shadow/non-reflection trim mesh for all palazzi
  const has3dCornice = Boolean(cornices) && hasCornice && b.kind === 'palazzo';
  const corniceOut = has3dCornice ? 0.18 : 0;
  const wallTop = z1 - corniceH;
  const wetTint = mixRgb(color, rgb(0x4c5347), 0.32);
  const istrianPlinth = textured && b.kind === 'palazzo' ? mixRgb(color, rgb(0xdad3c4), 0.34) : color;
  const istrianCornice = rgb(0xe4ddd0);
  // 512px facade atlas holds 6 bays (~16.5 m) horizontally x 4 storeys (~12.8 m) vertically
  const uvU = textured ? 1 / 16.5 : 0.14;
  const uvV = textured ? 1 / 12.8 : 0.14;
  const u0 = textured ? (uPhase * 0.1667) % 1 : 0;

  const extrudeRing = (ring: readonly number[], isOuter: boolean): void => {
    const n = ring.length;
    const verts = n >> 1;
    // Precompute mitered outward vertex offsets for watertight 3D sculpted roof eave cornices on outer walls
    let offX: Float64Array | null = null;
    let offY: Float64Array | null = null;
    if (isOuter && corniceOut > 0 && verts >= 3) {
      offX = new Float64Array(verts);
      offY = new Float64Array(verts);
      for (let vi = 0; vi < verts; vi += 1) {
        const pi = (vi + verts - 1) % verts;
        const ni = (vi + 1) % verts;
        const px = ring[pi * 2];
        const py = ring[pi * 2 + 1];
        const cx = ring[vi * 2];
        const cy = ring[vi * 2 + 1];
        const nxPt = ring[ni * 2];
        const nyPt = ring[ni * 2 + 1];
        const l0 = Math.hypot(cx - px, cy - py) || 1;
        const l1 = Math.hypot(nxPt - cx, nyPt - cy) || 1;
        const n0x = (cy - py) / l0;
        const n0y = -(cx - px) / l0;
        const n1x = (nyPt - cy) / l1;
        const n1y = -(nxPt - cx) / l1;
        const mx = n0x + n1x;
        const my = n0y + n1y;
        const ml = Math.hypot(mx, my);
        if (ml > 0.25) {
          const ux = mx / ml;
          const uy = my / ml;
          const miter = Math.min(1.35, 1 / Math.max(0.5, ux * n1x + uy * n1y));
          offX[vi] = ux * corniceOut * miter;
          offY[vi] = uy * corniceOut * miter;
        } else {
          offX[vi] = n1x * corniceOut;
          offY[vi] = n1y * corniceOut;
        }
      }
    }

    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n;
      const vi = i >> 1;
      const vj = j >> 1;
      const ax = ring[i];
      const ay = ring[i + 1];
      const bx = ring[j];
      const by = ring[j + 1];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 0.1) continue;
      // Subtle orientation variation between sunlit east-west and shaded north-south walls
      const dirShade = 0.90 + 0.10 * Math.abs((bx - ax) / len);
      const wallCol = tint(color, dirShade);
      const baseCol = tint(wetTint, dirShade);
      const plinthTopCol = tint(istrianPlinth, dirShade);
      const u1 = u0 + len * uvU;
      // Ground-floor Istrian stone & damp waterline plinth (maps v = 0..0.05 stone stringcourse band)
      builder.quad(ax, ay, z0 - 0.5, bx, by, z0 - 0.5, bx, by, plinthH, ax, ay, plinthH, baseCol, u0, 0, u1, textured ? 0.055 : 0.25, plinthTopCol);
      if (wallTop > plinthH + 0.1) {
        builder.quad(
          ax,
          ay,
          plinthH,
          bx,
          by,
          plinthH,
          bx,
          by,
          wallTop,
          ax,
          ay,
          wallTop,
          wallCol,
          u0,
          0,
          u1,
          (wallTop - plinthH) * uvV,
          tint(wallCol, 1.03),
        );
      }
      // Sculpted 3D projecting Istrian stone roof cornice ledge (on separate non-shadow/non-reflection trim mesh)
      if (corniceH > 0) {
        if (offX && offY && cornices && len >= 2.5) {
          const axO = ax + offX[vi];
          const ayO = ay + offY[vi];
          const bxO = bx + offX[vj];
          const byO = by + offY[vj];
          const soffitCol = tint(istrianCornice, dirShade * 0.60);
          const faceCol = tint(istrianCornice, dirShade);
          const topCol = tint(istrianCornice, 0.96);
          // Flush backing strip on main wall keeps reflections & shadow-map hulls watertight
          builder.quad(ax, ay, wallTop, bx, by, wallTop, bx, by, z1, ax, ay, z1, faceCol, 0, 0, len * 0.15, 0.04, tint(faceCol, 1.03));
          // Projecting 3D stone ledge on dedicated trim mesh (zero shadow-map or reflection-pass overhead!)
          cornices.quad(ax, ay, wallTop, bx, by, wallTop, bxO, byO, wallTop, axO, ayO, wallTop, soffitCol, 0, 0, len * 0.15, 0.03);
          cornices.quad(axO, ayO, wallTop, bxO, byO, wallTop, bxO, byO, z1, axO, ayO, z1, faceCol, 0, 0, len * 0.15, 0.04, tint(faceCol, 1.05));
          cornices.quad(ax, ay, z1, axO, ayO, z1, bxO, byO, z1, bx, by, z1, topCol, 0, 0, len * 0.15, 0.03);
        } else {
          builder.quad(
            ax,
            ay,
            wallTop,
            bx,
            by,
            wallTop,
            bx,
            by,
            z1,
            ax,
            ay,
            z1,
            tint(istrianCornice, dirShade),
            0,
            0,
            len * 0.15,
            0.04,
            tint(istrianCornice, dirShade * 1.03),
          );
        }
      }
    }
  };

  extrudeRing(b.poly, true);
  if (b.holes) {
    for (let h = 0; h < b.holes.length; h += 1) {
      extrudeRing(b.holes[h], false);
    }
  }
}

/** A repeatable number in 0..1 from a building's index. */
function hashUnit(idx: number, salt: number): number {
  return (Math.imul(idx + 1, salt) >>> 8) / 0xffffff;
}

/** Salt for the pitch each building's roof is laid at. */
const PITCH_SALT = 0x51ed270b;

export function buildBuildings(buildings: readonly BuildingData[]): BuildingsWorld {
  const group = new THREE.Group();
  group.name = 'venice-buildings';

  const walls = new MeshBuilder();
  const cornices = new MeshBuilder();
  const roofs = new MeshBuilder();
  const stone = new MeshBuilder();
  const domes = new MeshBuilder();
  const ducale = new MeshBuilder();
  const istrianTrim = rgb(0xe4ded0);

  for (let idx = 0; idx < buildings.length; idx += 1) {
    const b = buildings[idx];
    const { cx, cy, rx, ry, rot } = polyBounds(b.poly);
    const baseZ = elevationAt(cx, cy);

    if (b.landmark && addLandmarkDetail(b, walls, roofs, stone, domes, ducale, baseZ)) {
      continue;
    }

    const baseTone = VENICE_TONES[b.tone % VENICE_TONES.length];
    // Per-building organic pigment variation so neighboring houses never share flat identical stucco
    const jitter = 0.93 + ((idx * 2654435761) >>> 24) / 255 * 0.14;
    const color = tint(baseTone, jitter);
    const topZ = baseZ + b.h;
    // A church is a hall of bare brick with a few tall windows, not four storeys of shuttered casements: the
    // house facade on its walls made every church an apartment block with a dome
    const isChurch = b.kind === 'church';
    const useWindowFacade = b.kind !== 'campanile' && b.kind !== 'warehouse' && !isChurch;
    const wallColor = isChurch ? tint(CHURCH_BRICK, jitter) : color;
    extrudeFootprint(b, useWindowFacade ? walls : stone, baseZ, topZ, wallColor, useWindowFacade, idx, useWindowFacade ? cornices : undefined);
    if (isChurch) addChurchWindows(stone, b.poly, baseZ, topZ);

    // Roof silhouette with building-aligned UVs (ZERO diagonal world-axis graph paper!)
    const hasHoles = Boolean(b.holes && b.holes.length > 0);
    // The tone comes from a hash of the building's index, so neighbours built in a row do not share one
    const roofPick = (Math.imul(idx + 1, 2246822519) >>> 16) % ROOF_TONES.length;
    // Sheds keep the grey of sheet and felt on the modern quays of Tronchetto and under a flat deck; the old
    // halls of the Arsenale and Giudecca are tiled like the city around them, a shade darker with age
    const roofBase =
      b.kind !== 'warehouse'
        ? ROOF_TONES[roofPick]
        : b.roof === 'flat' || b.sestiere === 'tronchetto'
          ? rgb(0x888076)
          : tint(ROOF_TONES[roofPick], 0.9);
    const roofCol = tint(roofBase, 0.84 + ((idx * 1597334677) >>> 24) / 255 * 0.28);
    const uvOffU = ((idx * 0.371) % 1);
    const uvOffV = ((idx * 0.619) % 1);

    if (b.roof === 'spire' || b.kind === 'campanile') {
      fillFlatPolygon(roofs, b.poly, b.holes, () => topZ, tint(roofCol, 0.9), 0.14, 0, -rot, uvOffU, uvOffV);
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
      // A parish church: tiled nave roof with a lead dome over the crossing
      const roof = pitchedRoof(b.poly, b.holes, coppiPitch(hashUnit(idx, PITCH_SALT)));
      if (roof) emitPitchedRoof(roofs, roof, topZ, roofCol, 0.14, uvOffU, uvOffV);
      else fillFlatPolygon(roofs, b.poly, b.holes, () => topZ, roofCol, 0.14, 0, -rot, uvOffU, uvOffV);
      const lead = rgb(0xa0a8a7);
      const cupola = (x: number, y: number, r: number): void => {
        // A stone drum lifts the dome clear of the roof it stands in, and a lantern closes its eye
        const drumTop = topZ + (roof ? roofRiseNear(roof, x, y, r) : 0) + 1.5;
        stone.cylinder(x, y, topZ, drumTop, r * 0.97, r * 0.97, 18, istrianTrim, istrianTrim);
        // A little taller than a hemisphere, as Venetian lead domes are
        const rise = r * 1.08;
        domes.dome(x, y, drumTop - 0.05, r, rise, 18, 7, lead);
        const crown = drumTop - 0.05 + rise;
        stone.cylinder(x, y, crown - r * 0.06, crown + r * 0.3, r * 0.13, r * 0.13, 8, istrianTrim, istrianTrim);
        domes.cylinder(x, y, crown + r * 0.3, crown + r * 0.52, r * 0.17, 0.02, 8, lead, lead);
      };
      const marked = b.domes;
      if (marked && marked.length >= 3) {
        // The cupolas the map marks, each where it stands and as wide as it is
        for (let k = 0; k + 2 < marked.length; k += 3) cupola(marked[k], marked[k + 1], marked[k + 2]);
      } else {
        // No cupola mapped: one dome over the widest part of the church, where its crossing would be
        const spot = widestSpot(b.poly, b.holes);
        const r = Math.min(9, spot.r * 0.92);
        if (r >= 2.0) cupola(spot.x, spot.y, r);
      }
    } else if (b.roof === 'flat') {
      fillFlatPolygon(roofs, b.poly, b.holes, () => topZ, tint(roofCol, 0.88), 0.14, 0, -rot, uvOffU, uvOffV);
    } else {
      // Hip roof of terracotta coppi: one slope per wall, meeting in hips, valleys and ridges, courtyards open.
      // A footprint without a usable skeleton keeps a flat roof at the wall top.
      const poly = b.poly;
      const pitch = coppiPitch(hashUnit(idx, PITCH_SALT));
      // A wide shed is a row of bays, each under its own ridge (the Arsenale's tese)
      const bayRoofs = b.kind === 'warehouse' && !hasHoles ? shedBayRoofs(poly, pitch) : null;
      const roof = bayRoofs ? null : pitchedRoof(poly, b.holes, pitch);
      if (bayRoofs) {
        for (let k = 0; k < bayRoofs.length; k += 1) {
          // Sheds re-tiled in different decades: each bay a little apart in tone from the next
          const bayCol = tint(roofCol, 0.93 + 0.14 * hashUnit(idx * 31 + k, PITCH_SALT));
          emitPitchedRoof(roofs, bayRoofs[k], topZ, bayCol, 0.14, uvOffU, uvOffV);
        }
      } else if (roof) emitPitchedRoof(roofs, roof, topZ, roofCol, 0.14, uvOffU, uvOffV);
      else fillFlatPolygon(roofs, poly, b.holes, () => topZ, roofCol, 0.14, 0, -rot, uvOffU, uvOffV);

      // Signature Venetian flared funnel chimneys (~46% of palazzi & houses) + wooden rooftop altane
      // Strictly verified via `chimneyFitsFootprint` inside owning polygon & outside all courtyards (F21)
      if (idx % 2 === 0 && (b.kind === 'palazzo' || b.kind === 'house')) {
        const signX = idx % 4 === 0 ? 1 : -1;
        const signY = idx % 6 === 0 ? 1 : -1;
        const candPts: [number, number][] = [
          [cx + rx * 0.22 * signX, cy - ry * 0.18 * signY],
          [cx, cy],
        ];
        for (const [chx, chy] of candPts) {
          if (!chimneyFitsFootprint(chx, chy, 0.68, poly, b.holes)) continue;
          // The stack starts inside the roof and stands a good metre clear of the tiles around it
          const shaftTop = topZ + (roof ? roofRiseNear(roof, chx, chy, 0.3) : 0) + 1.25;
          const stackCol = idx % 6 === 0 ? rgb(0xd3c4ae) : rgb(0xc2694b);
          const bellCol = idx % 6 === 0 ? rgb(0xddd0bc) : rgb(0xd08360);
          stone.cylinder(chx, chy, topZ, shaftTop, 0.28, 0.27, 6, stackCol, stackCol);
          stone.cylinder(chx, chy, shaftTop, shaftTop + 0.72, 0.27, 0.56, 6, bellCol, rgb(0x3f3630));
          break;
        }
      }
      // Altana: a level timber deck with a rail, carried on posts above the slope of ~14% of wide roofs
      if (idx % 7 === 1 && (b.kind === 'palazzo' || b.kind === 'house') && rx >= 5 && ry >= 5) {
        const ax = cx + rx * 0.15;
        const ay = cy + ry * 0.12;
        // Bounding half-diagonal of the 3.2 m x 2.2 m deck is 1.94 m -> require 2.35 m strict disk clearance!
        if (chimneyFitsFootprint(ax, ay, 2.35, poly, b.holes)) {
          const woodDeck = rgb(0x8c6645);
          const woodRail = rgb(0x6d4d34);
          const deckZ = topZ + (roof ? roofRiseNear(roof, ax, ay, 1.95) : 0) + 0.4;
          const cR = Math.cos(rot);
          const sR = Math.sin(rot);
          for (const [lx, ly] of [
            [-1.5, -1.0],
            [1.5, -1.0],
            [1.5, 1.0],
            [-1.5, 1.0],
          ]) {
            stone.box(ax + lx * cR - ly * sR, ay + lx * sR + ly * cR, topZ + 0.02, deckZ + 1.0, 0.16, 0.16, rot, woodRail, woodRail);
          }
          stone.box(ax, ay, deckZ, deckZ + 0.14, 3.2, 2.2, rot, woodDeck, woodDeck);
          for (const [lx, ly, len, across] of [
            [0, -1.0, 3.1, 0.08],
            [0, 1.0, 3.1, 0.08],
            [-1.5, 0, 0.08, 2.1],
            [1.5, 0, 0.08, 2.1],
          ]) {
            stone.box(ax + lx * cR - ly * sR, ay + lx * sR + ly * cR, deckZ + 0.92, deckZ + 1.0, len, across, rot, woodRail, woodRail);
          }
        }
      }
    }
  }

  const facadePbr = venetianFacadeTextures();
  const wallMaterial = enhanceVeniceMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: facadePbr.map,
      normalMap: facadePbr.normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap: facadePbr.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
      emissive: new THREE.Color(0xffbe68),
      emissiveMap: facadePbr.emissiveMap,
      emissiveIntensity: 0,
    }),
    { macroStrength: 0.24, groundAo: true, verticalStreaks: true, hueDrift: 0.06, key: 'buildings-facades-pbr' },
  );
  wallMaterial.userData.skipEnvMap = true;

  const wallMesh = new THREE.Mesh(walls.build(), wallMaterial);
  wallMesh.castShadow = true;
  wallMesh.receiveShadow = true;
  wallMesh.renderOrder = 6;
  wallMesh.name = 'venice-facades';
  group.add(wallMesh);

  const reflectionHidden: THREE.Object3D[] = [];
  if (cornices.count > 0) {
    const corniceMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.72,
      metalness: 0.0,
    });
    corniceMat.userData.skipEnvMap = true;
    const corniceMesh = new THREE.Mesh(cornices.build(), corniceMat);
    corniceMesh.castShadow = false;
    corniceMesh.receiveShadow = true;
    corniceMesh.renderOrder = 6;
    corniceMesh.name = 'venice-cornices';
    group.add(corniceMesh);
    reflectionHidden.push(corniceMesh);
  }

  const roofPbr = roofTileTexture();
  const roofMat = enhanceVeniceMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: roofPbr.map,
      normalMap: roofPbr.normalMap,
      normalScale: new THREE.Vector2(1.05, 1.05),
      roughnessMap: roofPbr.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    }),
    { macroStrength: 0.28, hueDrift: 0.06, key: 'buildings-roofs-pbr' },
  );
  roofMat.userData.skipEnvMap = true;
  const roofMesh = new THREE.Mesh(roofs.build(), roofMat);
  roofMesh.castShadow = true;
  roofMesh.receiveShadow = true;
  roofMesh.renderOrder = 6;
  roofMesh.name = 'venice-roofs';
  group.add(roofMesh);

  const stonePbr = istrianStoneTextures();
  const stoneMat = enhanceVeniceMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: stonePbr.map,
      normalMap: stonePbr.normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap: stonePbr.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    }),
    { macroStrength: 0.20, groundAo: true, hueDrift: 0.04, key: 'buildings-stone-pbr' },
  );
  stoneMat.userData.skipEnvMap = true;
  const stoneMesh = new THREE.Mesh(stone.build(), stoneMat);
  stoneMesh.castShadow = true;
  stoneMesh.receiveShadow = true;
  stoneMesh.renderOrder = 6;
  stoneMesh.name = 'venice-landmarks-and-stone';
  group.add(stoneMesh);

  if (domes.count > 0) {
    const domePbr = leadDomeTextures();
    const domeMesh = new THREE.Mesh(
      domes.build(),
      enhanceVeniceMaterial(
        new THREE.MeshStandardMaterial({
          vertexColors: true,
          map: domePbr.map,
          normalMap: domePbr.normalMap,
          normalScale: new THREE.Vector2(0.85, 0.85),
          roughnessMap: domePbr.roughnessMap,
          roughness: 1.0,
          metalness: 0.0,
        }),
        { macroStrength: 0.16, hueDrift: 0.03, key: 'buildings-domes-pbr' },
      ),
    );
    (domeMesh.material as THREE.MeshStandardMaterial).userData.skipEnvMap = true;
    domeMesh.castShadow = true;
    domeMesh.receiveShadow = true;
    domeMesh.renderOrder = 6;
    domeMesh.name = 'venice-domes';
    group.add(domeMesh);
  }

  let ducaleMaterial: THREE.MeshStandardMaterial | null = null;
  if (ducale.count > 0) {
    const ducaleTex = palazzoDucaleTexture();
    ducaleMaterial = enhanceVeniceMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        map: ducaleTex.map,
        normalMap: ducaleTex.normalMap,
        normalScale: new THREE.Vector2(0.95, 0.95),
        roughnessMap: ducaleTex.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
        emissive: new THREE.Color(0xffc988),
        emissiveMap: ducaleTex.map,
        emissiveIntensity: 0,
      }),
      { macroStrength: 0.12, groundAo: true, hueDrift: 0.02, key: 'buildings-ducale-pbr' },
    );
    ducaleMaterial.userData.envScale = 0.48;
    const ducaleMesh = new THREE.Mesh(ducale.build(), ducaleMaterial);
    ducaleMesh.castShadow = true;
    ducaleMesh.receiveShadow = true;
    ducaleMesh.renderOrder = 6;
    ducaleMesh.name = 'venice-palazzo-ducale';
    group.add(ducaleMesh);
  }

  return { group, wallMaterial, ducaleMaterial, reflectionHidden };
}
