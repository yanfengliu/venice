// Places section builder: real Venetian businesses (hotels, restaurants, bacari, cafés, Rialto Market,
// artisan glass/mask shops, groceries, museums, hospital), named campi, Venetian lanterns and trees.

import { pointInFlatRing, project, ringCentroid, round1, type Vec2 } from '../../src/shared/geo.ts';
import type { BuildingData, BusinessKind, BusinessSite, CampoPlace, Canals, Land, Places, Streets } from '../../src/shared/layout.ts';
import { elevationAt, sestiereAt } from '../../src/shared/sestieri.ts';
import type { OsmData, Tags } from './lib/osm.ts';

function buildStreetComponents(streets: Streets): Int32Array {
  const n = streets.nodes.length / 3;
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const e of streets.edges) {
    adj[e.a].push(e.b);
    adj[e.b].push(e.a);
  }
  const comp = new Int32Array(n).fill(-1);
  let cid = 0;
  for (let i = 0; i < n; i += 1) {
    if (comp[i] !== -1) continue;
    const q = [i];
    comp[i] = cid;
    for (let h = 0; h < q.length; h += 1) {
      for (const v of adj[q[h]]) {
        if (comp[v] === -1) {
          comp[v] = cid;
          q.push(v);
        }
      }
    }
    cid += 1;
  }
  return comp;
}

function nearestStreetNode(
  streets: Streets,
  x: number,
  y: number,
  allowedComps?: ReadonlySet<number>,
  comp?: Int32Array,
  validMask?: Uint8Array,
  filterFn?: (sx: number, sy: number) => boolean,
  maxDist = Infinity,
): number {
  let best = -1;
  let bestD = maxDist;
  for (let i = 0; i < streets.nodes.length; i += 3) {
    const id = i / 3;
    if (validMask && !validMask[id]) continue;
    if (allowedComps && comp && !allowedComps.has(comp[id])) continue;
    const sx = streets.nodes[i];
    const sy = streets.nodes[i + 1];
    const d = Math.hypot(sx - x, sy - y);
    if (d >= bestD) continue;
    if (filterFn && !filterFn(sx, sy)) continue;
    bestD = d;
    best = id;
  }
  return best;
}

function nearestWharfIdOnComponent(canals: Canals, x: number, y: number, compId: number, comp: Int32Array): string {
  let best = '';
  let bestD = Infinity;
  for (const w of canals.wharves) {
    if (w.kind === 'waste') continue;
    if (comp[w.streetNode] !== compId) continue;
    const d = Math.hypot(w.x - x, w.y - y);
    if (d < bestD) {
      bestD = d;
      best = w.id;
    }
  }
  if (best) return best;
  // Fallback: nearest non-waste wharf
  for (const w of canals.wharves) {
    if (w.kind === 'waste') continue;
    const d = Math.hypot(w.x - x, w.y - y);
    if (d < bestD) {
      bestD = d;
      best = w.id;
    }
  }
  return best || canals.wharves[0]?.id || 'wharf-tronchetto';
}

function classifyBusiness(tags: Tags): { kind: BusinessKind; capacity: number; priceTier: 1 | 2 | 3 } | null {
  const { tourism, amenity, shop, craft } = tags;
  if (tourism === 'hotel' || tourism === 'guest_house' || tourism === 'hostel' || tourism === 'apartment') {
    const tier: 1 | 2 | 3 = tourism === 'hotel' ? (Number(tags.stars ?? 3) >= 4 ? 3 : 2) : 1;
    return { kind: 'hotel', capacity: tier === 3 ? 42 : tier === 2 ? 24 : 12, priceTier: tier };
  }
  if (amenity === 'hospital') return { kind: 'hospital', capacity: 80, priceTier: 1 };
  if (amenity === 'marketplace') return { kind: 'market', capacity: 60, priceTier: 1 };
  if (tourism === 'museum' || tourism === 'gallery' || tourism === 'attraction') {
    return { kind: 'museum', capacity: 90, priceTier: 2 };
  }
  if (amenity === 'restaurant') return { kind: 'restaurant', capacity: 44, priceTier: 2 };
  if (amenity === 'bar' || amenity === 'pub') return { kind: 'bacaro', capacity: 28, priceTier: 1 };
  if (amenity === 'cafe' || amenity === 'ice_cream') return { kind: 'cafe', capacity: 32, priceTier: 2 };
  if (shop === 'bakery' || shop === 'supermarket' || shop === 'convenience' || shop === 'greengrocer' || shop === 'seafood' || shop === 'butcher' || shop === 'deli' || shop === 'wine') {
    return { kind: 'grocery', capacity: 22, priceTier: 1 };
  }
  if (craft || shop === 'art' || shop === 'gift' || shop === 'jewelry' || shop === 'clothes' || shop === 'leather' || shop === 'antiques' || shop === 'books' || shop === 'craft') {
    return { kind: 'artisan', capacity: 18, priceTier: shop === 'jewelry' || shop === 'art' ? 3 : 2 };
  }
  return null;
}

export function buildPlaces(
  osm: OsmData,
  land: Land,
  canals: Canals,
  streets: Streets,
  buildings: readonly BuildingData[],
  log: (line: string) => void,
): Places {
  const bounds = land.bounds;
  const inBox = (x: number, y: number): boolean => x >= bounds[0] && x <= bounds[2] && y >= bounds[1] && y <= bounds[3];
  const streetComp = buildStreetComponents(streets);
  const wharfComps = new Set<number>();
  for (const w of canals.wharves) {
    if (w.kind !== 'waste') wharfComps.add(streetComp[w.streetNode]);
  }
  // Spatial index over all building footprints so EVERY business door sits strictly OUTSIDE all buildings
  // and has an unobstructed, same-bank dry line-of-sight to its receiving building façade (F7).
  const BCELL = 40;
  interface BldgBox {
    idx: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    poly: readonly number[];
    holes?: readonly (readonly number[])[];
  }
  const bldgBoxes: BldgBox[] = [];
  const bldgGrid = new Map<string, BldgBox[]>();
  for (let i = 0; i < buildings.length; i += 1) {
    const poly = buildings[i].poly;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < poly.length; k += 2) {
      const px = poly[k];
      const py = poly[k + 1];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const bb: BldgBox = { idx: i, minX, minY, maxX, maxY, poly, holes: buildings[i].holes };
    bldgBoxes.push(bb);
    for (let gx = Math.floor(minX / BCELL); gx <= Math.floor(maxX / BCELL); gx += 1) {
      for (let gy = Math.floor(minY / BCELL); gy <= Math.floor(maxY / BCELL); gy += 1) {
        const key = `${gx},${gy}`;
        let arr = bldgGrid.get(key);
        if (!arr) {
          arr = [];
          bldgGrid.set(key, arr);
        }
        arr.push(bb);
      }
    }
  }
  const bldgAt = (x: number, y: number): number => {
    const arr = bldgGrid.get(`${Math.floor(x / BCELL)},${Math.floor(y / BCELL)}`);
    if (!arr) return -1;
    for (let i = 0; i < arr.length; i += 1) {
      const bb = arr[i];
      if (x < bb.minX || x > bb.maxX || y < bb.minY || y > bb.maxY) continue;
      if (!pointInFlatRing(x, y, bb.poly)) continue;
      if (bb.holes?.some((h) => pointInFlatRing(x, y, h))) continue;
      return bb.idx;
    }
    return -1;
  };
  /** Outer-ring check (excluding interior courtyards) so street freight doors sit on public streets outside every building block (F7). */
  const bldgOuterAt = (x: number, y: number): number => {
    const arr = bldgGrid.get(`${Math.floor(x / BCELL)},${Math.floor(y / BCELL)}`);
    if (!arr) return -1;
    for (let i = 0; i < arr.length; i += 1) {
      const bb = arr[i];
      if (x < bb.minX || x > bb.maxX || y < bb.minY || y > bb.maxY) continue;
      if (pointInFlatRing(x, y, bb.poly)) return bb.idx;
    }
    return -1;
  };
  const nearestFacadePt = (x: number, y: number, poly: readonly number[]): { x: number; y: number; d: number } => {
    let bestD = Infinity;
    let bx = x;
    let by = y;
    for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
      const x0 = poly[j];
      const y0 = poly[j + 1];
      const x1 = poly[i];
      const y1 = poly[i + 1];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2)) : 0;
      const px = x0 + dx * t;
      const py = y0 + dy * t;
      const d = Math.hypot(x - px, y - py);
      if (d < bestD) {
        bestD = d;
        bx = px;
        by = py;
      }
    }
    return { x: bx, y: by, d: bestD };
  };
  const receivingBldg = (x: number, y: number): number => {
    const direct = bldgAt(x, y);
    if (direct !== -1) return direct;
    let best = -1;
    let bestD = 4.0;
    const gx0 = Math.floor((x - 4) / BCELL);
    const gx1 = Math.floor((x + 4) / BCELL);
    const gy0 = Math.floor((y - 4) / BCELL);
    const gy1 = Math.floor((y + 4) / BCELL);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const arr = bldgGrid.get(`${gx},${gy}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i += 1) {
          const bb = arr[i];
          if (x < bb.minX - 4 || x > bb.maxX + 4 || y < bb.minY - 4 || y > bb.maxY + 4) continue;
          const fp = nearestFacadePt(x, y, bb.poly);
          if (fp.d < bestD) {
            bestD = fp.d;
            best = bb.idx;
          }
        }
      }
    }
    return best;
  };
  // Exact solid-land check matching buildGround so EVERY business site AND door sits over solid ground (never water, F7)
  const islandPolys = land.islands.map((isl) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let k = 0; k < isl.poly.outer.length; k += 2) {
      const px = isl.poly.outer[k], py = isl.poly.outer[k + 1];
      if (px < minX) minX = px; if (px > maxX) maxX = px;
      if (py < minY) minY = py; if (py > maxY) maxY = py;
    }
    return { minX, minY, maxX, maxY, outer: isl.poly.outer, holes: isl.poly.holes ?? [] };
  });
  const cutoutPolys = land.canalCutouts.map((cut) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let k = 0; k < cut.outer.length; k += 2) {
      const px = cut.outer[k], py = cut.outer[k + 1];
      if (px < minX) minX = px; if (px > maxX) maxX = px;
      if (py < minY) minY = py; if (py > maxY) maxY = py;
    }
    return { minX, minY, maxX, maxY, outer: cut.outer, holes: cut.holes ?? [] };
  });
  const isOnLand = (x: number, y: number): boolean => {
    let inIsl = false;
    for (const ip of islandPolys) {
      if (x < ip.minX || x > ip.maxX || y < ip.minY || y > ip.maxY) continue;
      if (!pointInFlatRing(x, y, ip.outer)) continue;
      if (ip.holes.some((h) => pointInFlatRing(x, y, h))) continue;
      inIsl = true;
      break;
    }
    if (!inIsl) return false;
    for (const cp of cutoutPolys) {
      if (x < cp.minX || x > cp.maxX || y < cp.minY || y > cp.maxY) continue;
      if (!pointInFlatRing(x, y, cp.outer)) continue;
      if (cp.holes.some((h) => pointInFlatRing(x, y, h))) continue;
      return false;
    }
    return true;
  };
  const isSolidLand = (x: number, y: number, pad = 0.5): boolean =>
    isOnLand(x, y) && isOnLand(x + pad, y) && isOnLand(x - pad, y) && isOnLand(x, y + pad) && isOnLand(x, y - pad);

  const onAnyBridgeFootprint = (x: number, y: number, pad = 0.4): boolean => {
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
  const landStreetMask = new Uint8Array(streets.nodes.length / 3);
  const anyLandStreetMask = new Uint8Array(streets.nodes.length / 3);
  for (let i = 0; i < landStreetMask.length; i += 1) {
    const nx = streets.nodes[i * 3];
    const ny = streets.nodes[i * 3 + 1];
    // Street door nodes must sit strictly on solid stone ground AND outside every building footprint/courtyard and bridge (F7, R17)
    if (bldgOuterAt(nx, ny) === -1 && isOnLand(nx, ny) && !onAnyBridgeFootprint(nx, ny, 0.4)) {
      anyLandStreetMask[i] = 1;
      if (isSolidLand(nx, ny, 0.5)) landStreetMask[i] = 1;
    }
  }

  const p = (lat: number, lon: number): Vec2 => project(lat, lon);

  // ---- Seed iconic Venetian economic anchors first so they are always represented ----------
  const businesses: BusinessSite[] = [];
  const usedPositions: [number, number][] = [];
  const findClearDoorFor = (
    x: number,
    y: number,
    needsFreight: boolean,
  ): number => {
    const ownB = receivingBldg(x, y);
    const clearAccess = (sx: number, sy: number): boolean => {
      // 1. Dry same-bank line of sight from door to site
      const segL = Math.hypot(sx - x, sy - y);
      const steps = Math.max(10, Math.ceil(segL * 4));
      for (let k = 0; k <= steps; k += 1) {
        const t = k / steps;
        if (!isOnLand(x + (sx - x) * t, y + (sy - y) * t)) return false;
      }
      // 2. Unobstructed physical access from door to receiving building façade (or site) without piercing any other building (F7)
      const target = ownB !== -1 ? nearestFacadePt(sx, sy, bldgBoxes[ownB].poly) : { x, y, d: 0 };
      const fLen = Math.hypot(target.x - sx, target.y - sy);
      const fSteps = Math.max(12, Math.ceil(fLen * 5));
      let insideOtherM = 0;
      for (let k = 0; k <= fSteps; k += 1) {
        const t = k / fSteps;
        const px = sx + (target.x - sx) * t;
        const py = sy + (target.y - sy) * t;
        if (!isOnLand(px, py)) return false;
        const bi = bldgAt(px, py);
        if (bi !== -1 && bi !== ownB) {
          insideOtherM += fLen / fSteps;
          if (insideOtherM > 0.08) return false;
        }
      }
      return true;
    };
    const compFilter = needsFreight && wharfComps.size > 0 ? wharfComps : undefined;
    const solidDoor = nearestStreetNode(
      streets,
      x,
      y,
      compFilter,
      streetComp,
      landStreetMask,
      clearAccess,
      65.1,
    );
    if (solidDoor !== -1) return solidDoor;
    // Allow genuine waterfront fondamenta street nodes (strictly on solid land & outside all buildings, e.g. Campo S. Maria del Giglio at Gritti Palace, F7)
    return nearestStreetNode(
      streets,
      x,
      y,
      compFilter,
      streetComp,
      anyLandStreetMask,
      clearAccess,
      65.1,
    );
  };
  const addBiz = (
    id: string,
    name: string,
    kind: BusinessKind,
    rawX: number,
    rawY: number,
    capacity: number,
    priceTier: 1 | 2 | 3,
    isIconic = false,
  ): boolean => {
    // Ensure business site itself sits strictly on solid island land (nudge waterfront anchors like Danieli <= 14 m inland, F7)
    let x = rawX;
    let y = rawY;
    const needsFreight = kind !== 'museum' && kind !== 'hospital';
    if (!isSolidLand(x, y, 0.4)) {
      let found = false;
      for (let r = 2; r <= 14 && !found; r += 2) {
        for (let a = 0; a < 16; a += 1) {
          const ang = (a / 16) * Math.PI * 2;
          const tx = rawX + Math.cos(ang) * r;
          const ty = rawY + Math.sin(ang) * r;
          if (isSolidLand(tx, ty, 0.5)) {
            x = tx;
            y = ty;
            found = true;
            break;
          }
        }
      }
      if (!found) return false;
    }
    const origBldg = receivingBldg(x, y);
    let streetNode = findClearDoorFor(x, y, needsFreight);
    // For iconic Venetian landmarks whose nominal point lies behind a courtyard wall, nudge <= 22 m to the street-facing side
    // WITHOUT ever migrating out of the landmark's original OSM building footprint (F7)!
    if (streetNode === -1 && isIconic) {
      let bestDoor = -1;
      let bestX = x;
      let bestY = y;
      let bestScore = Infinity;
      for (let r = 3; r <= 24; r += 3) {
        for (let a = 0; a < 24; a += 1) {
          const ang = (a / 24) * Math.PI * 2;
          const tx = rawX + Math.cos(ang) * r;
          const ty = rawY + Math.sin(ang) * r;
          if (!isSolidLand(tx, ty, 0.5)) continue;
          if (origBldg !== -1 && receivingBldg(tx, ty) !== origBldg) continue;
          const candDoor = findClearDoorFor(tx, ty, needsFreight);
          if (candDoor === -1) continue;
          const sc = r + Math.hypot(streets.nodes[candDoor * 3] - tx, streets.nodes[candDoor * 3 + 1] - ty) * 0.25;
          if (sc < bestScore) {
            bestScore = sc;
            bestDoor = candDoor;
            bestX = tx;
            bestY = ty;
          }
        }
        if (bestDoor !== -1) break;
      }
      if (bestDoor !== -1) {
        x = bestX;
        y = bestY;
        streetNode = bestDoor;
      }
    }
    if (streetNode === -1 || !anyLandStreetMask[streetNode]) return false;
    const doorDist = Math.hypot(streets.nodes[streetNode * 3] - x, streets.nodes[streetNode * 3 + 1] - y);
    if (doorDist > 65) return false;
    const wharfId = nearestWharfIdOnComponent(canals, x, y, streetComp[streetNode], streetComp);
    businesses.push({
      id,
      name,
      kind,
      x: round1(x),
      y: round1(y),
      sestiere: sestiereAt(x, y),
      capacity,
      priceTier,
      wharfId,
      streetNode,
    });
    usedPositions.push([x, y]);
    return true;
  };

  const iconic: { id: string; name: string; kind: BusinessKind; pt: Vec2; capacity: number; tier: 1 | 2 | 3 }[] = [
    // Exact OSM anchors for Loggia della Pescaria (way 489951057) and Erbaria square (way 180119116), F7
    { id: 'rialto-pescheria', name: 'Mercato di Rialto — Pescheria', kind: 'market', pt: p(45.4398815, 12.3339593), capacity: 80, tier: 1 },
    { id: 'rialto-erberia', name: 'Mercato di Rialto — Erberia', kind: 'market', pt: p(45.4388734, 12.3356084), capacity: 70, tier: 1 },
    { id: 'caffe-florian', name: 'Caffè Florian', kind: 'cafe', pt: p(45.4339, 12.3381), capacity: 75, tier: 3 },
    { id: 'palazzo-ducale-museum', name: 'Museo di Palazzo Ducale', kind: 'museum', pt: p(45.4337, 12.3404), capacity: 160, tier: 3 },
    { id: 'gallerie-accademia', name: "Gallerie dell'Accademia", kind: 'museum', pt: p(45.4313, 12.3282), capacity: 120, tier: 2 },
    { id: 'peggy-guggenheim', name: 'Collezione Peggy Guggenheim', kind: 'museum', pt: p(45.4309, 12.3315), capacity: 100, tier: 2 },
    { id: 'ospedale-civile', name: 'Ospedale Civile SS. Giovanni e Paolo', kind: 'hospital', pt: p(45.4404, 12.3435), capacity: 120, tier: 1 },
    { id: 'hotel-danieli', name: 'Hotel Danieli', kind: 'hotel', pt: p(45.4336, 12.3422), capacity: 64, tier: 3 },
    { id: 'hotel-gritti', name: 'The Gritti Palace', kind: 'hotel', pt: p(45.4316384, 12.3331068), capacity: 48, tier: 3 },
  ];
  for (const ic of iconic) addBiz(ic.id, ic.name, ic.kind, ic.pt[0], ic.pt[1], ic.capacity, ic.tier, true);

  // ---- Gather real OSM Venetian businesses across every sestiere --------------------------
  const kindCounts: Record<BusinessKind, number> = {
    hotel: 2,
    restaurant: 0,
    bacaro: 0,
    cafe: 1,
    market: 2,
    artisan: 0,
    grocery: 0,
    museum: 3,
    hospital: 1,
  };
  const kindCap: Record<BusinessKind, number> = {
    hotel: 46,
    restaurant: 52,
    bacaro: 36,
    cafe: 36,
    market: 6,
    artisan: 44,
    grocery: 28,
    museum: 22,
    hospital: 2,
  };

  interface Candidate {
    name: string;
    x: number;
    y: number;
    kind: BusinessKind;
    capacity: number;
    priceTier: 1 | 2 | 3;
  }
  const candidates: Candidate[] = [];

  for (const n of osm.nodes.values()) {
    if (!n.tags?.name) continue;
    const cls = classifyBusiness(n.tags);
    if (!cls) continue;
    const [x, y] = osm.xy(n.id);
    if (!inBox(x, y)) continue;
    candidates.push({ name: n.tags.name, x, y, ...cls });
  }
  for (const w of osm.ways.values()) {
    if (!w.tags?.name) continue;
    const cls = classifyBusiness(w.tags);
    if (!cls) continue;
    const ring = osm.wayRing(w);
    if (!ring) continue;
    const [x, y] = ringCentroid(ring);
    if (!inBox(x, y)) continue;
    candidates.push({ name: w.tags.name, x, y, ...cls });
  }

  // Stratified round-robin sampling across every Venice sestiere so eastern districts
  // (San Marco, Castello) are represented fairly alongside western ones.
  const sestiereOrder = ['san-marco', 'san-polo', 'santa-croce', 'dorsoduro', 'cannaregio', 'castello', 'giudecca', 'san-giorgio', 'tronchetto'] as const;
  const byKindAndSestiere = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const s = sestiereAt(c.x, c.y);
    const key = `${c.kind}:${s}`;
    let arr = byKindAndSestiere.get(key);
    if (!arr) {
      arr = [];
      byKindAndSestiere.set(key, arr);
    }
    arr.push(c);
  }
  // Deterministic ordering inside each (kind, sestiere) bucket using spatial Morton-like hash
  for (const arr of byKindAndSestiere.values()) {
    arr.sort((a, b) => {
      const ha = Math.round(a.x * 13 + a.y * 29) & 0xffff;
      const hb = Math.round(b.x * 13 + b.y * 29) & 0xffff;
      return ha - hb || a.name.localeCompare(b.name);
    });
  }

  for (const kind of Object.keys(kindCap) as BusinessKind[]) {
    const cursors = sestiereOrder.map((s) => ({
      sestiere: s,
      list: byKindAndSestiere.get(`${kind}:${s}`) ?? [],
      idx: 0,
    }));
    let progressed = true;
    while (kindCounts[kind] < kindCap[kind] && progressed) {
      progressed = false;
      for (const bucket of cursors) {
        if (kindCounts[kind] >= kindCap[kind]) break;
        while (bucket.idx < bucket.list.length) {
          const c = bucket.list[bucket.idx++];
          let tooClose = false;
          for (const [ux, uy] of usedPositions) {
            if (Math.hypot(c.x - ux, c.y - uy) < 22) {
              tooClose = true;
              break;
            }
          }
          if (tooClose) continue;
          const nextIdx = kindCounts[kind] + 1;
          const id = `biz-${kind}-${nextIdx}`;
          const tier: 1 | 2 | 3 = bucket.sestiere === 'san-marco' && c.priceTier < 3 ? ((c.priceTier + 1) as 2 | 3) : c.priceTier;
          if (!addBiz(id, c.name, kind, c.x, c.y, c.capacity, tier)) continue;
          kindCounts[kind] = nextIdx;
          progressed = true;
          break;
        }
      }
    }
  }

  // ---- Iconic Venetian Campi (meeting plazas, outdoor cafés, market life, pigeons) --------
  const campoDefs: { id: string; name: string; pt: Vec2; radius: number }[] = [
    { id: 'piazza-san-marco', name: 'Piazza San Marco', pt: p(45.4342, 12.3385), radius: 68 },
    { id: 'campo-santa-margherita', name: 'Campo Santa Margherita', pt: p(45.4342, 12.3237), radius: 42 },
    { id: 'campo-san-polo', name: 'Campo San Polo', pt: p(45.4375, 12.3296), radius: 48 },
    { id: 'campo-santo-stefano', name: 'Campo Santo Stefano', pt: p(45.4332, 12.3309), radius: 44 },
    { id: 'campo-san-bartolomeo', name: 'Campo San Bartolomeo', pt: p(45.4375, 12.3367), radius: 26 },
    { id: 'campo-frari', name: 'Campo dei Frari', pt: p(45.4366, 12.3269), radius: 30 },
    { id: 'campo-zanipolo', name: 'Campo Santi Giovanni e Paolo', pt: p(45.4392, 12.3415), radius: 38 },
    { id: 'campo-san-giacomo-orio', name: "Campo San Giacomo dell'Orio", pt: p(45.4404, 12.3274), radius: 32 },
    { id: 'riva-schiavoni', name: 'Riva degli Schiavoni', pt: p(45.4335, 12.3442), radius: 45 },
    { id: 'zattere', name: 'Fondamenta delle Zattere', pt: p(45.4296, 12.3256), radius: 38 },
    { id: 'campo-ghetto', name: 'Campo del Ghetto Nuovo', pt: p(45.4452, 12.3266), radius: 34 },
    { id: 'via-garibaldi', name: 'Via Garibaldi', pt: p(45.4316, 12.3536), radius: 36 },
  ];

  const campi: CampoPlace[] = campoDefs.map((c) => ({
    id: c.id,
    name: c.name,
    x: round1(c.pt[0]),
    y: round1(c.pt[1]),
    radius: c.radius,
    elevation: elevationAt(c.pt[0], c.pt[1]),
    sestiere: sestiereAt(c.pt[0], c.pt[1]),
    streetNode: nearestStreetNode(streets, c.pt[0], c.pt[1]),
  }));

  // ---- Venetian wrought-iron lanterns along campi, piers, bridges and fondamenta ----------
  const lamps: number[] = [];
  const lampSet = new Set<string>();
  const addLamp = (x: number, y: number): void => {
    const key = `${Math.round(x / 18)},${Math.round(y / 18)}`;
    if (lampSet.has(key) || !inBox(x, y)) return;
    lampSet.add(key);
    lamps.push(round1(x), round1(y));
  };
  for (const c of campi) {
    const n = Math.max(4, Math.round(c.radius / 10));
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * Math.PI * 2;
      addLamp(c.x + Math.cos(a) * c.radius * 0.65, c.y + Math.sin(a) * c.radius * 0.65);
    }
  }
  for (const pier of canals.piers) addLamp(pier.x, pier.y);
  for (const br of streets.bridges) {
    if (br.style === 'rialto' || br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione' || br.id % 3 === 0) {
      addLamp(br.x0, br.y0);
    }
  }
  for (let i = 0; i < streets.edges.length; i += 5) {
    const e = streets.edges[i];
    if (e.kind === 'fondamenta' || e.kind === 'campo') {
      addLamp(streets.nodes[e.a * 3], streets.nodes[e.a * 3 + 1]);
    }
  }

  // ---- Park and garden trees (Giardini, Sant'Elena, Parco Savorgnan, Papadopoli, Giudecca) --
  const trees: number[] = [];
  const treeSet = new Set<string>();
  const addTree = (x: number, y: number): void => {
    const key = `${Math.round(x / 12)},${Math.round(y / 12)}`;
    if (treeSet.has(key) || !inBox(x, y)) return;
    treeSet.add(key);
    trees.push(round1(x), round1(y));
  };
  for (const s of land.surfaces) {
    if (s.kind !== 'park' && s.kind !== 'garden' && s.kind !== 'wood') continue;
    const outer = s.poly.outer;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < outer.length; i += 2) {
      minX = Math.min(minX, outer[i]);
      maxX = Math.max(maxX, outer[i]);
      minY = Math.min(minY, outer[i + 1]);
      maxY = Math.max(maxY, outer[i + 1]);
    }
    const step = s.kind === 'wood' ? 16 : 22;
    for (let x = minX + 8; x < maxX - 8; x += step) {
      for (let y = minY + 8; y < maxY - 8; y += step) {
        // Point-in-ring check
        let inside = false;
        for (let i = 0, j = outer.length - 2; i < outer.length; j = i, i += 2) {
          const yi = outer[i + 1];
          const yj = outer[j + 1];
          if (yi > y !== yj > y && x < outer[i] + ((y - yi) / (yj - yi)) * (outer[j] - outer[i])) inside = !inside;
        }
        if (inside && trees.length < 1800) addTree(x, y);
      }
    }
  }

  log(`places: ${businesses.length} businesses ${JSON.stringify(kindCounts)}, ${campi.length} campi, ${lamps.length / 2} lanterns, ${trees.length / 2} trees`);
  return { businesses, campi, lamps, trees };
}
