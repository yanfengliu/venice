// Places section builder: real Venetian businesses (hotels, restaurants, bacari, cafés, Rialto Market,
// artisan glass/mask shops, groceries, museums, hospital), named campi, Venetian lanterns and trees.

import { pointInFlatRing, project, ringCentroid, round1, type Vec2 } from '../../src/shared/geo.ts';
import type { BusinessKind, BusinessSite, CampoPlace, Canals, Land, Places, Streets } from '../../src/shared/layout.ts';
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

export function buildPlaces(osm: OsmData, land: Land, canals: Canals, streets: Streets, log: (line: string) => void): Places {
  const bounds = land.bounds;
  const inBox = (x: number, y: number): boolean => x >= bounds[0] && x <= bounds[2] && y >= bounds[1] && y <= bounds[3];
  const streetComp = buildStreetComponents(streets);
  const wharfComps = new Set<number>();
  for (const w of canals.wharves) {
    if (w.kind !== 'waste') wharfComps.add(streetComp[w.streetNode]);
  }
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

  const landStreetMask = new Uint8Array(streets.nodes.length / 3);
  for (let i = 0; i < landStreetMask.length; i += 1) {
    if (isSolidLand(streets.nodes[i * 3], streets.nodes[i * 3 + 1], 0.5)) landStreetMask[i] = 1;
  }

  const p = (lat: number, lon: number): Vec2 => project(lat, lon);

  // ---- Seed iconic Venetian economic anchors first so they are always represented ----------
  const businesses: BusinessSite[] = [];
  const usedPositions: [number, number][] = [];
  const addBiz = (id: string, name: string, kind: BusinessKind, rawX: number, rawY: number, capacity: number, priceTier: 1 | 2 | 3): boolean => {
    // Ensure business site itself sits strictly on solid island land (nudge waterfront anchors like Danieli <= 14 m inland, F7)
    let x = rawX;
    let y = rawY;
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
    // Keep EVERY business door strictly on solid ground on its OWN dry bank (no unbridged canal between site & door, <= 65 m, F7).
    const needsFreight = kind !== 'museum' && kind !== 'hospital';
    const sameBank = (sx: number, sy: number): boolean => {
      const segL = Math.hypot(sx - x, sy - y);
      const steps = Math.max(10, Math.ceil(segL * 3));
      for (let k = 0; k <= steps; k += 1) {
        const t = k / steps;
        if (!isOnLand(x + (sx - x) * t, y + (sy - y) * t)) return false;
      }
      return true;
    };
    const streetNode = nearestStreetNode(
      streets,
      x,
      y,
      needsFreight && wharfComps.size > 0 ? wharfComps : undefined,
      streetComp,
      landStreetMask,
      sameBank,
      65.1,
    );
    if (streetNode === -1 || !landStreetMask[streetNode]) return false;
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
    { id: 'rialto-pescheria', name: 'Mercato di Rialto — Pescheria', kind: 'market', pt: p(45.4392, 12.3347), capacity: 80, tier: 1 },
    { id: 'rialto-erberia', name: 'Mercato di Rialto — Erberia', kind: 'market', pt: p(45.4386, 12.3351), capacity: 70, tier: 1 },
    { id: 'caffe-florian', name: 'Caffè Florian', kind: 'cafe', pt: p(45.4339, 12.3381), capacity: 75, tier: 3 },
    { id: 'palazzo-ducale-museum', name: 'Museo di Palazzo Ducale', kind: 'museum', pt: p(45.4337, 12.3404), capacity: 160, tier: 3 },
    { id: 'gallerie-accademia', name: "Gallerie dell'Accademia", kind: 'museum', pt: p(45.4313, 12.3282), capacity: 120, tier: 2 },
    { id: 'peggy-guggenheim', name: 'Collezione Peggy Guggenheim', kind: 'museum', pt: p(45.4309, 12.3315), capacity: 100, tier: 2 },
    { id: 'ospedale-civile', name: 'Ospedale Civile SS. Giovanni e Paolo', kind: 'hospital', pt: p(45.4404, 12.3435), capacity: 120, tier: 1 },
    { id: 'hotel-danieli', name: 'Hotel Danieli', kind: 'hotel', pt: p(45.4336, 12.3422), capacity: 64, tier: 3 },
    { id: 'hotel-gritti', name: 'The Gritti Palace', kind: 'hotel', pt: p(45.4318, 12.3333), capacity: 48, tier: 3 },
  ];
  for (const ic of iconic) addBiz(ic.id, ic.name, ic.kind, ic.pt[0], ic.pt[1], ic.capacity, ic.tier);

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
