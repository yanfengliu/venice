// Buildings section builder: real Venetian palazzi, townhouses, churches, campanili and
// iconic landmarks from OpenStreetMap, split west/east of Rialto so each JSON stays well under 1 MiB.

import { pointInFlatRing, project, ringArea, ringCentroid, round1, simplifyRing, type Vec2 } from '../../src/shared/geo.ts';
import type { BuildingData, BuildingKind, LandmarkId, RoofKind } from '../../src/shared/layout.ts';
import { sestiereAt } from '../../src/shared/sestieri.ts';
import { numberTag, type OsmData, type Tags } from './lib/osm.ts';

const p = (lat: number, lon: number): Vec2 => project(lat, lon);

const LANDMARK_ANCHORS: { id: LandmarkId; pos: Vec2; radius: number; match?: RegExp; height: number; roof: RoofKind; kind: BuildingKind; name: string }[] = [
  { id: 'campanile-san-marco', pos: p(45.43404, 12.33902), radius: 22, match: /campanile/i, height: 98.6, roof: 'spire', kind: 'campanile', name: 'Campanile di San Marco' },
  { id: 'basilica-san-marco', pos: p(45.43455, 12.33971), radius: 55, match: /san marco|basilica/i, height: 22, roof: 'dome', kind: 'church', name: 'Basilica di San Marco' },
  { id: 'palazzo-ducale', pos: p(45.43370, 12.34040), radius: 65, match: /ducale|doge/i, height: 21, roof: 'flat', kind: 'palazzo', name: 'Palazzo Ducale' },
  { id: 'salute', pos: p(45.43075, 12.33470), radius: 55, match: /salute/i, height: 34, roof: 'dome', kind: 'church', name: 'Santa Maria della Salute' },
  { id: 'san-giorgio', pos: p(45.42935, 12.34330), radius: 55, match: /giorgio/i, height: 24, roof: 'dome', kind: 'church', name: 'San Giorgio Maggiore' },
  { id: 'redentore', pos: p(45.42512, 12.33245), radius: 50, match: /redentore/i, height: 26, roof: 'dome', kind: 'church', name: 'Chiesa del Redentore' },
  { id: 'frari', pos: p(45.43665, 12.32665), radius: 55, match: /frari|gloriosa/i, height: 24, roof: 'pitched', kind: 'church', name: 'Santa Maria Gloriosa dei Frari' },
  { id: 'san-giovanni-paolo', pos: p(45.43935, 12.34220), radius: 55, match: /giovanni.*paolo|zanipolo/i, height: 24, roof: 'dome', kind: 'church', name: 'Santi Giovanni e Paolo' },
  { id: 'santa-lucia', pos: p(45.44140, 12.32070), radius: 70, match: /santa lucia|stazione/i, height: 14, roof: 'flat', kind: 'civic', name: 'Stazione Venezia Santa Lucia' },
  { id: 'fenice', pos: p(45.43360, 12.33380), radius: 42, match: /fenice/i, height: 19, roof: 'hip', kind: 'civic', name: 'Teatro La Fenice' },
  { id: 'arsenale', pos: p(45.43480, 12.35020), radius: 60, match: /arsenale/i, height: 15, roof: 'pitched', kind: 'warehouse', name: 'Arsenale di Venezia' },
];

/** Top of the capital of a monumental column, above the paving (m); the figure stands on it. */
const COLUMN_HEIGHT_M = 14.5;

/**
 * Cupolas as the map marks them. Mappers draw a dome as a building part with `roof:shape=dome`. A part under
 * this radius is a lantern, a chapel's cap or the crown of a bell tower, which does not make the church under
 * it a domed church (the widest of those in the city is 3.7 m, the narrowest real dome 4.0 m).
 */
const CUPOLA_MIN_RADIUS_M = 3.8;
/** A cupola is kept only where it stands at least this far inside the simplified footprint, and no wider than that. */
const CUPOLA_MIN_CLEAR_M = 2.5;
/** Domed churches whose dome nobody has drawn as a part on the map yet. */
const DOMED_BY_NAME = /zitelle|san salvador|san zaccaria|santa maria assunta|miracoli/i;

interface Cupola {
  x: number;
  y: number;
  r: number;
}

function mappedCupolas(osm: OsmData): Cupola[] {
  const out: Cupola[] = [];
  for (const w of osm.ways.values()) {
    const tags = w.tags;
    if (!tags || tags['roof:shape'] !== 'dome' || !tags['building:part'] || tags['building:part'] === 'no') continue;
    const ring = osm.wayRing(w);
    if (!ring) continue;
    const r = Math.sqrt(Math.abs(ringArea(ring)) / Math.PI);
    if (r < CUPOLA_MIN_RADIUS_M) continue;
    const [x, y] = ringCentroid(ring);
    out.push({ x, y, r });
  }
  // A dome mapped as several parts (its drum, its shell) is one dome: the widest part stands for all that
  // have their centre inside it. Sorted first, so the result does not depend on the order of the extract.
  out.sort((a, b) => b.r - a.r || a.x - b.x || a.y - b.y);
  const kept: Cupola[] = [];
  for (const c of out) {
    if (!kept.some((k) => Math.hypot(c.x - k.x, c.y - k.y) < k.r)) kept.push(c);
  }
  return kept.sort((a, b) => a.x - b.x || a.y - b.y);
}

/**
 * The mapped cupolas standing on a footprint, as flat [x, y, radius, ...]: each where the map puts it, its
 * radius held to its clearance from the nearest wall so that it is drawn wholly on the building.
 */
function cupolasOn(cupolas: readonly Cupola[], outer: readonly number[], holes: readonly number[][]): number[] {
  const clearance = (x: number, y: number, ring: readonly number[]): number => {
    let best = Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const j = (i + 2) % ring.length;
      best = Math.min(best, pointToSegDist(x, y, ring[i], ring[i + 1], ring[j], ring[j + 1]));
    }
    return best;
  };
  const out: number[] = [];
  for (const c of cupolas) {
    if (!pointInFlatRing(c.x, c.y, outer) || holes.some((h) => pointInFlatRing(c.x, c.y, h))) continue;
    const clear = Math.min(clearance(c.x, c.y, outer), ...holes.map((h) => clearance(c.x, c.y, h)));
    if (clear < CUPOLA_MIN_CLEAR_M) continue;
    out.push(round1(c.x), round1(c.y), round1(Math.min(c.r, clear)));
  }
  return out;
}

/** A free-standing monumental column mapped as a building (San Marco's and San Todaro's on the Molo). What is mapped is its stepped base. */
function isMonumentalColumn(tags: Tags): boolean {
  return tags.building === 'column' && tags.historic === 'column';
}

function hash2d(x: number, y: number): number {
  let h = (Math.imul(Math.round(x * 3), 374761393) ^ Math.imul(Math.round(y * 3), 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function isBellTowerTags(tags: Tags): boolean {
  // Exclude historic defensive watchtowers (e.g. Arsenale gatehouse towers) from church campanile classification.
  if (tags['tower:type'] === 'defensive' || tags.historic === 'castle') return false;
  const b = tags.building;
  const part = tags['building:part'];
  return (
    b === 'tower' ||
    b === 'bell_tower' ||
    part === 'bell_tower' ||
    part === 'tower' ||
    tags.man_made === 'tower' ||
    tags.tower === 'bell_tower' ||
    tags['tower:type'] === 'bell_tower' ||
    /campanile/i.test(tags.name ?? '')
  );
}

function classifyBuilding(tags: Tags, area: number, cx: number, cy: number): { kind: BuildingKind; roof: RoofKind; h: number; tone: number; landmark?: LandmarkId; name?: string } {
  const b = tags.building ?? 'yes';
  const name = tags.name;
  const hHash = hash2d(cx, cy);
  const explicitBellTower = isBellTowerTags(tags);

  // Check landmark anchors (never let a church/civic landmark anchor swallow an adjacent mapped bell-tower part like Frari's 55 m campanile!)
  for (const lm of LANDMARK_ANCHORS) {
    if (explicitBellTower && lm.kind !== 'campanile') continue;
    const d = Math.hypot(cx - lm.pos[0], cy - lm.pos[1]);
    if (d <= lm.radius && ((name && lm.match?.test(name)) || d <= lm.radius * 0.45)) {
      const explicitH = numberTag(tags, 'height');
      return {
        kind: lm.kind,
        roof: lm.roof,
        h: round1(explicitH && explicitH > 8 ? Math.max(explicitH, lm.height * 0.85) : lm.height),
        tone: lm.kind === 'church' || lm.id === 'palazzo-ducale' ? 14 : lm.id === 'campanile-san-marco' ? 13 : 12,
        landmark: lm.id,
        name: name ?? lm.name,
      };
    }
  }

  let kind: BuildingKind = 'house';
  let roof: RoofKind = 'pitched';
  if (explicitBellTower || (area < 90 && (numberTag(tags, 'height') ?? 0) > 22)) {
    kind = 'campanile';
    roof = 'spire';
  } else if (b === 'church' || b === 'cathedral' || b === 'chapel' || tags.amenity === 'place_of_worship') {
    kind = 'church';
    // Most Venetian churches are tiled halls. Which few carry a dome is settled where the footprint is known
    // (`cupolasOn`), from the cupolas the map itself marks: a dome on every large church filled the city with them
    roof = 'pitched';
  } else if (/palazzo|ca['’]/i.test(name ?? '') || b === 'palace' || (area > 420 && area < 3500 && tags.historic)) {
    kind = 'palazzo';
    roof = 'hip';
  } else if (b === 'warehouse' || b === 'industrial' || b === 'hangar' || b === 'garages' || b === 'parking') {
    kind = 'warehouse';
    // Sheds and halls (the Arsenale's tese and Corderie, the shipyards and works of Giudecca) carry pitched
    // roofs; a car park (the Autorimessa at Piazzale Roma) or a row of garages carries a flat deck
    roof = b === 'garages' || b === 'parking' || tags.amenity === 'parking' ? 'flat' : 'pitched';
  } else if (b === 'civic' || b === 'public' || b === 'hospital' || b === 'university' || b === 'school' || b === 'train_station' || b === 'museum') {
    kind = 'civic';
    roof = 'hip';
  } else if (b === 'commercial' || b === 'retail' || b === 'hotel') {
    kind = 'commercial';
    roof = 'hip';
  }

  const rawHeight = numberTag(tags, 'height');
  const rawLevels = numberTag(tags, 'building:levels');
  let h: number;
  if (rawHeight && rawHeight >= 3 && rawHeight <= 105) {
    h = rawHeight;
  } else if (rawLevels && rawLevels >= 1 && rawLevels <= 10) {
    h = rawLevels * 3.35 + 1.2;
  } else {
    const jitter = ((hHash % 100) / 100) * 3.4;
    if (kind === 'campanile') h = 34 + jitter * 5;
    else if (kind === 'church') h = 16 + jitter * 2;
    else if (kind === 'palazzo') h = 13.5 + jitter;
    else if (kind === 'warehouse') h = 7.5 + jitter * 0.8;
    else if (kind === 'civic') h = 12.5 + jitter;
    else h = 9.8 + jitter;
  }

  // Tone 0..11 = Venetian warm stucco/terracotta/ochre/rose/sienna/cream; 12..15 = Istrian stone / brick
  let tone = hHash % 12;
  if (kind === 'church' || kind === 'civic') tone = 14;
  else if (kind === 'campanile' || kind === 'warehouse') tone = 13;
  else if (kind === 'palazzo') tone = (hHash % 4) + 8; // Rich Venetian ochre, terracotta, faded rose, warm cream

  return { kind, roof, h: round1(h), tone, ...(name && (kind === 'palazzo' || kind === 'church' || kind === 'civic') ? { name } : {}) };
}

function segsProperlyCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const d1 = (d[0] - c[0]) * (a[1] - c[1]) - (d[1] - c[1]) * (a[0] - c[0]);
  const d2 = (d[0] - c[0]) * (b[1] - c[1]) - (d[1] - c[1]) * (b[0] - c[0]);
  const d3 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const d4 = (b[0] - a[0]) * (d[1] - a[1]) - (b[1] - a[1]) * (d[0] - a[0]);
  return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
}

/** Quantize to 0.125 m (exact dyadic 1/8 m so Math.fround(x) === x with 0.000 mm Float32 spillover),
 *  remove collinear/hairpin sliver spikes, and untangle any OSM self-intersecting building polygon via
 *  2-opt reversal so roof triangulation covers 100% of every building footprint with 0 gaps (F21). */
const round8 = (v: number): number => Math.round(v * 8) / 8;
const flatExact = (pts: readonly Vec2[]): number[] => {
  const out: number[] = [];
  for (const [x, y] of pts) out.push(round8(x), round8(y));
  return out;
};

function pointToSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function cleanBuildingRing(ring: Vec2[]): Vec2[] {
  const pts: Vec2[] = [];
  for (const [x, y] of ring) {
    const rx = round8(x);
    const ry = round8(y);
    if (pts.length === 0 || Math.hypot(rx - pts[pts.length - 1][0], ry - pts[pts.length - 1][1]) >= 0.25) {
      pts.push([rx, ry]);
    }
  }
  while (pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 0.25) {
    pts.pop();
  }
  if (pts.length < 3) return [];
  // 2-opt untangle any self-crossing non-adjacent edges, then prune near-collinear sliver spikes
  for (let outerPass = 0; outerPass < 4; outerPass += 1) {
    for (let pass = 0; pass < 32; pass += 1) {
      let swapped = false;
      const n = pts.length;
      for (let i = 0; i < n && !swapped; i += 1) {
        const i2 = (i + 1) % n;
        for (let j = i + 2; j < n; j += 1) {
          const j2 = (j + 1) % n;
          if (j2 === i) continue;
          if (segsProperlyCross(pts[i], pts[i2], pts[j], pts[j2])) {
            for (let l = i + 1, r = j; l < r; l += 1, r -= 1) {
              const tmp = pts[l];
              pts[l] = pts[r];
              pts[r] = tmp;
            }
            swapped = true;
            break;
          }
        }
      }
      if (!swapped) break;
    }
    // Prune collinear vertices / tiny <= 0.12 m spikes that create degenerate earcut slivers
    let removed = false;
    for (let i = 0; i < pts.length && pts.length > 3; i += 1) {
      const prev = pts[(i - 1 + pts.length) % pts.length];
      const cur = pts[i];
      const next = pts[(i + 1) % pts.length];
      if (pointToSegDist(cur[0], cur[1], prev[0], prev[1], next[0], next[1]) < 0.14) {
        pts.splice(i, 1);
        i -= 1;
        removed = true;
      }
    }
    if (!removed) break;
  }
  if (pts.length < 3) return [];
  if (ringArea(pts) < 0) pts.reverse();
  return pts;
}

export function buildBuildings(
  osm: OsmData,
  bounds: [number, number, number, number],
  log: (line: string) => void,
): { west: BuildingData[]; east: BuildingData[] } {
  const west: BuildingData[] = [];
  const east: BuildingData[] = [];
  const seenLandmarks = new Set<LandmarkId>();
  const cupolas = mappedCupolas(osm);

  const rialtoCenter = p(45.43798, 12.33588);

  const ringsCrossOrTouch = (a: readonly Vec2[], b: readonly Vec2[]): boolean => {
    for (let i = 0; i < a.length; i += 1) {
      const a0 = a[i];
      const a1 = a[(i + 1) % a.length];
      for (let j = 0; j < b.length; j += 1) {
        const b0 = b[j];
        const b1 = b[(j + 1) % b.length];
        if (segsProperlyCross(a0, a1, b0, b1)) return true;
        if (pointToSegDist(a0[0], a0[1], b0[0], b0[1], b1[0], b1[1]) < 0.08) return true;
        if (pointToSegDist(b0[0], b0[1], a0[0], a0[1], a1[0], a1[1]) < 0.08) return true;
      }
    }
    return false;
  };

  const pushPoly = (ring: Vec2[], tags: Tags, rawHoles: readonly Vec2[][] = []): void => {
    const isExplicitTower = isBellTowerTags(tags);
    const minArea = isExplicitTower ? 4 : 18;
    const area = Math.abs(ringArea(ring));
    if (area < minArea || area > 55_000) return;
    const [cx, cy] = ringCentroid(ring);
    if (cx < bounds[0] - 40 || cx > bounds[2] + 40 || cy < bounds[1] - 40 || cy > bounds[3] + 40) return;
    // Skip bridge-mounted buildings (e.g. Ponte di Rialto arcade shops drawn as part of our bespoke Rialto bridge)
    if (tags.building === 'bridge' || tags.bridge === 'yes') return;
    if (Math.hypot(cx - rialtoCenter[0], cy - rialtoCenter[1]) < 28 && area < 1500) return;

    const tol = isExplicitTower ? 0.25 : area > 400 ? 0.7 : 0.45;
    const simple = simplifyRing(ring, tol);
    if (simple.length < 3) return;
    // Cap super-noisy rings while keeping architectural silhouette, then untangle any self-intersections (F21)
    const trimmed = cleanBuildingRing(simple.length > 26 ? simplifyRing(simple, 1.3) : simple);
    if (trimmed.length < 3 || Math.abs(ringArea(trimmed)) < minArea) return;
    const flatOuter = flatExact(trimmed);

    // Preserve ALL real Venetian inner courtyard holes >= 0.5 m² (clockwise winding, exact 0.125 m grid, F21)
    const cleanHoleRings: Vec2[][] = [];
    const cleanHoles: number[][] = [];
    for (const rawH of rawHoles) {
      const hArea = Math.abs(ringArea(rawH));
      if (hArea < 0.5) continue;
      const hSimple = simplifyRing(rawH, hArea < 12 ? 0.15 : 0.45);
      if (hSimple.length < 3) continue;
      const hClean = cleanBuildingRing(hSimple.length > 18 ? simplifyRing(hSimple, hArea < 12 ? 0.4 : 1.0) : hSimple);
      if (hClean.length < 3 || Math.abs(ringArea(hClean)) < 0.5) continue;
      // Every vertex and edge midpoint of the hole must lie strictly inside the outer ring without crossing outer or other holes
      let insideOuter = true;
      for (let i = 0; i < hClean.length; i += 1) {
        const cur = hClean[i];
        const nxt = hClean[(i + 1) % hClean.length];
        if (!pointInFlatRing(cur[0], cur[1], flatOuter) || !pointInFlatRing((cur[0] + nxt[0]) * 0.5, (cur[1] + nxt[1]) * 0.5, flatOuter)) {
          insideOuter = false;
          break;
        }
      }
      if (!insideOuter || ringsCrossOrTouch(hClean, trimmed)) continue;
      let overlapsPrev = false;
      for (const prevH of cleanHoleRings) {
        const flatPrev = flatExact(prevH);
        if (
          ringsCrossOrTouch(hClean, prevH) ||
          pointInFlatRing(hClean[0][0], hClean[0][1], flatPrev) ||
          pointInFlatRing(prevH[0][0], prevH[0][1], flatExact(hClean))
        ) {
          overlapsPrev = true;
          break;
        }
      }
      if (overlapsPrev) continue;
      // Store inner courtyard holes in clockwise winding (opposite of CCW outer ring)
      const cwHole = [...hClean].reverse();
      cleanHoleRings.push(hClean);
      cleanHoles.push(flatExact(cwHole));
    }

    const info: ReturnType<typeof classifyBuilding> = isMonumentalColumn(tags)
      ? { kind: 'civic', roof: 'flat', h: COLUMN_HEIGHT_M, tone: 12, landmark: 'colonna', name: tags.name }
      : area < 34 && !isExplicitTower
        ? { kind: 'warehouse', roof: 'flat', h: round1(Math.min(12, Math.max(6, numberTag(tags, 'height') ?? 9))), tone: 14 }
        : classifyBuilding(tags, area, cx, cy);
    if (info.landmark) seenLandmarks.add(info.landmark);

    // A church carries a dome where the map marks a cupola on it, or where it is one the map has yet to model.
    // Landmark churches keep the roof their anchor gives them: each is drawn by hand.
    let roof = info.roof;
    let domes: number[] = [];
    if (info.kind === 'church' && !info.landmark) {
      domes = cupolasOn(cupolas, flatOuter, cleanHoles);
      roof = domes.length > 0 || DOMED_BY_NAME.test(info.name ?? '') ? 'dome' : 'pitched';
    }

    const entry: BuildingData = {
      poly: flatOuter,
      ...(cleanHoles.length > 0 ? { holes: cleanHoles } : {}),
      h: info.h,
      roof,
      ...(domes.length > 0 ? { domes } : {}),
      tone: info.tone,
      kind: info.kind,
      sestiere: sestiereAt(cx, cy),
      ...(info.name ? { name: info.name } : {}),
      ...(info.landmark ? { landmark: info.landmark } : {}),
    };
    if (cx < 0) west.push(entry);
    else east.push(entry);
  };

  // Collect ONLY outer member way IDs of tagged building multipolygon relations so we NEVER emit a duplicate
  // solid outer building on top of a relation's open courtyard, while PRESERVING independently tagged inner-courtyard
  // buildings (e.g. Questura tower, Campo Santa Margherita huts) and inheriting outer-way names/metadata (F21)!
  const relOuterWayIds = new Set<number>();
  for (const r of osm.taggedRelations('building')) {
    if (!r.tags || r.tags.building === 'no') continue;
    for (const m of r.members) {
      if (m.type === 'way' && m.role !== 'inner') relOuterWayIds.add(m.ref);
    }
  }

  // Skip floating OSM ferry/vaporetto pontoon shelters (rendered dynamically as tide-following ACTV pontoons in props.ts)
  // so raw static OSM pontoon roofs never sit as terracotta houses in the water blocking ACTV berths (F0).
  const isFloatingFerryShelter = (tags: Tags): boolean =>
    tags.man_made === 'pier' ||
    tags.ferry === 'yes' ||
    (tags.public_transport === 'platform' && tags.building !== 'train_station' && tags.train !== 'yes');

  for (const r of osm.taggedRelations('building')) {
    if (!r.tags || r.tags.building === 'no' || isFloatingFerryShelter(r.tags)) continue;
    // Inherit missing metadata (name, specific building type, height, levels, amenity, tourism) from outer member ways
    const mergedTags: Tags = {};
    for (const m of r.members) {
      if (m.type !== 'way' || m.role === 'inner') continue;
      const w = osm.ways.get(m.ref);
      if (!w?.tags) continue;
      for (const [k, v] of Object.entries(w.tags)) {
        if (!mergedTags[k] || (k === 'building' && mergedTags[k] === 'yes' && v !== 'yes')) {
          mergedTags[k] = v;
        }
      }
    }
    for (const [k, v] of Object.entries(r.tags)) {
      if (k === 'building' && v === 'yes' && mergedTags.building && mergedTags.building !== 'yes') continue;
      mergedTags[k] = v;
    }
    if (isFloatingFerryShelter(mergedTags)) continue;
    for (const poly of osm.relationPolygons(r)) {
      pushPoly(poly.outer, mergedTags, poly.holes);
    }
  }

  for (const w of osm.taggedWays('building')) {
    if (!w.tags || w.tags.building === 'no' || w.tags.building === 'roof' || isFloatingFerryShelter(w.tags)) continue;
    if (relOuterWayIds.has(w.id)) continue;
    const ring = osm.wayRing(w);
    if (ring) pushPoly(ring, w.tags);
  }

  // Also include standalone OSM bell-tower / tower building:part ways without a `building` tag
  // (e.g. Sant'Elena's 45 m brick campanile and 27 other historic Venetian church bell towers).
  for (const w of osm.ways.values()) {
    const tags = w.tags;
    if (!tags || tags.building || isFloatingFerryShelter(tags)) continue;
    if (relOuterWayIds.has(w.id)) continue;
    const part = tags['building:part'];
    const isTowerPart =
      part === 'bell_tower' ||
      part === 'tower' ||
      (Boolean(part) && part !== 'no' && (tags.man_made === 'tower' || tags['tower:type'] === 'bell_tower'));
    if (!isTowerPart) continue;
    const ring = osm.wayRing(w);
    if (ring) pushPoly(ring, tags);
  }

  // Deduplicate any remaining standalone solid (hole-less) building polygon that duplicates a multipolygon's
  // outer footprint over its preserved courtyard hole, NEVER erasing smaller/exact inner-courtyard buildings (F21).
  const dropDuplicateOverCourtyard = (list: BuildingData[], allOwners: BuildingData[]): BuildingData[] => {
    const holeOwners = allOwners.filter((o) => o.holes && o.holes.length > 0);
    return list.filter((b) => {
      if (b.holes && b.holes.length > 0) return true;
      if (b.landmark) return true;
      let bArea = 0;
      for (let i = 0, j = b.poly.length - 2; i < b.poly.length; j = i, i += 2) {
        bArea += b.poly[j] * b.poly[i + 1] - b.poly[i] * b.poly[j + 1];
      }
      bArea = Math.abs(bArea) * 0.5;
      for (const o of holeOwners) {
        if (o === b) continue;
        for (const h of o.holes!) {
          let hArea = 0;
          let hx = 0;
          let hy = 0;
          for (let i = 0, j = h.length - 2; i < h.length; j = i, i += 2) {
            hArea += h[j] * h[i + 1] - h[i] * h[j + 1];
            hx += h[i];
            hy += h[i + 1];
          }
          hArea = Math.abs(hArea) * 0.5;
          hx /= h.length / 2;
          hy /= h.length / 2;
          // Only drop when solid building is strictly larger than the courtyard hole (> 1.35x) AND covers >= 60% of
          // its vertices — i.e., a duplicate solid outer silhouette covering both building and courtyard, never an inner annex/tower/hut!
          if (bArea > hArea * 1.35 && pointInFlatRing(hx, hy, b.poly)) {
            let coveredVerts = 0;
            const hn = h.length / 2;
            for (let k = 0; k < h.length; k += 2) {
              if (pointInFlatRing(h[k], h[k + 1], b.poly)) coveredVerts += 1;
            }
            if (coveredVerts >= Math.ceil(hn * 0.6)) return false;
          }
        }
      }
      return true;
    });
  };
  const combinedPre = [...west, ...east];
  const keptWest = dropDuplicateOverCourtyard(west, combinedPre);
  const keptEast = dropDuplicateOverCourtyard(east, combinedPre);
  west.length = 0;
  west.push(...keptWest);
  east.length = 0;
  east.push(...keptEast);

  // Guarantee Campanile di San Marco exists explicitly (sometimes mapped only as building:part or tower)
  if (!seenLandmarks.has('campanile-san-marco')) {
    const [cx, cy] = p(45.43404, 12.33902);
    const half = 6.0;
    east.push({
      poly: flatExact([
        [cx - half, cy - half],
        [cx + half, cy - half],
        [cx + half, cy + half],
        [cx - half, cy + half],
      ]),
      h: 98.6,
      roof: 'spire',
      tone: 13,
      kind: 'campanile',
      sestiere: 'san-marco',
      name: 'Campanile di San Marco',
      landmark: 'campanile-san-marco',
    });
    seenLandmarks.add('campanile-san-marco');
  }

  // Prevent any neighboring building's simplified/grid-snapped corner from protruding into another building's
  // preserved empty courtyard hole (e.g. building 2920 encroaching into house 3120's courtyard, F21).
  const allB = [...west, ...east];
  const bboxOf = (flat: readonly number[]) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < flat.length; i += 2) {
      const x = flat[i], y = flat[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    return { x0, y0, x1, y1 };
  };
  const bBoxes = allB.map((b) => bboxOf(b.poly));
  let nudgedCourtyardVerts = 0;
  for (let bi = 0; bi < allB.length; bi += 1) {
    const owner = allB[bi];
    if (!owner.holes || owner.holes.length === 0) continue;
    for (const hFlat of owner.holes) {
      const hb = bboxOf(hFlat);
      const hPts: Vec2[] = [];
      for (let k = 0; k < hFlat.length; k += 2) hPts.push([hFlat[k], hFlat[k + 1]]);
      for (let ai = 0; ai < allB.length; ai += 1) {
        if (ai === bi) continue;
        const ab = bBoxes[ai];
        if (ab.x1 < hb.x0 - 0.1 || ab.x0 > hb.x1 + 0.1 || ab.y1 < hb.y0 - 0.1 || ab.y0 > hb.y1 + 0.1) continue;
        const other = allB[ai];
        const aPts: Vec2[] = [];
        let insideCnt = 0;
        let acx = 0;
        let acy = 0;
        for (let k = 0; k < other.poly.length; k += 2) {
          const px = other.poly[k], py = other.poly[k + 1];
          aPts.push([px, py]);
          acx += px;
          acy += py;
          if (pointInFlatRing(px, py, hFlat)) insideCnt += 1;
        }
        acx /= aPts.length;
        acy /= aPts.length;
        // Distinct inner courtyard pavilions/annexes whose body sits inside the courtyard stay untouched
        if (insideCnt === aPts.length || pointInFlatRing(acx, acy, hFlat)) continue;
        // Nudge any exterior neighbor vertex sitting inside an empty courtyard hole outside the nearest hole boundary edge!
        if (insideCnt === 0) continue;
        let changed = false;
        for (let k = 0; k < aPts.length; k += 1) {
          const [px, py] = aPts[k];
          if (!pointInFlatRing(px, py, hFlat)) continue;
          let bestD2 = Infinity;
          let projX = px;
          let projY = py;
          let outNx = 0;
          let outNy = 0;
          for (let e = 0; e < hPts.length; e += 1) {
            const e0 = hPts[e];
            const e1 = hPts[(e + 1) % hPts.length];
            const dx = e1[0] - e0[0];
            const dy = e1[1] - e0[1];
            const l2 = dx * dx + dy * dy;
            if (l2 < 1e-9) continue;
            const t = Math.max(0, Math.min(1, ((px - e0[0]) * dx + (py - e0[1]) * dy) / l2));
            const qx = e0[0] + dx * t;
            const qy = e0[1] + dy * t;
            const d2 = (px - qx) * (px - qx) + (py - qy) * (py - qy);
            if (d2 < bestD2) {
              bestD2 = d2;
              projX = qx;
              projY = qy;
              const inv = 1 / Math.sqrt(l2);
              // Hole ring is clockwise, so left-hand normal (-dy, dx) points OUTWARD from the hole
              outNx = -dy * inv;
              outNy = dx * inv;
            }
          }
          // Try outward step distances until snapped 0.125 m vertex lies strictly outside `hFlat`
          for (const push of [0.15, 0.25, 0.4, 0.65]) {
            const nx = Math.round((projX + outNx * push) * 8) / 8;
            const ny = Math.round((projY + outNy * push) * 8) / 8;
            if (!pointInFlatRing(nx, ny, hFlat)) {
              aPts[k] = [nx, ny];
              changed = true;
              nudgedCourtyardVerts += 1;
              break;
            }
          }
        }
        if (changed) {
          const cleaned = cleanBuildingRing(aPts);
          if (cleaned.length >= 3 && Math.abs(ringArea(cleaned)) >= 12) {
            other.poly = flatExact(cleaned);
            bBoxes[ai] = bboxOf(other.poly);
          }
        }
      }
    }
  }
  if (nudgedCourtyardVerts > 0) {
    log(`buildings courtyard clearance: nudged ${nudgedCourtyardVerts} encroaching neighbor vertices outside empty courtyards`);
  }

  log(`buildings: ${west.length} west + ${east.length} east = ${west.length + east.length} total, ${seenLandmarks.size} landmarks (${[...seenLandmarks].join(', ')})`);
  return { west, east };
}
