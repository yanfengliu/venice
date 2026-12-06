// Land section builder: real Venetian islands from Laguna di Venezia, canal water cutouts,
// campi/parks ground cover, piers and Acqua Alta wooden passerelle routes.

import { polylineLength, project, ringArea, ringCentroid, round1, simplify, simplifyRing, type Vec2 } from '../../src/shared/geo.ts';
import type { IslandData, Land, PolygonData, Surface, SurfaceKind } from '../../src/shared/layout.ts';
import { elevationAt, sestiereAt } from '../../src/shared/sestieri.ts';
import type { OsmData, Polygon, Tags } from './lib/osm.ts';

export function flat(pts: readonly Vec2[]): number[] {
  const out: number[] = [];
  for (const [x, y] of pts) out.push(round1(x), round1(y));
  return out;
}

function overlapsBox(ring: readonly Vec2[], bounds: [number, number, number, number]): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of ring) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return maxX >= bounds[0] && minX <= bounds[2] && maxY >= bounds[1] && minY <= bounds[3];
}

function toPolyData(p: Polygon, tolerance: number): PolygonData | null {
  const outer = simplifyRing(p.outer, tolerance);
  if (outer.length < 3 || Math.abs(ringArea(outer)) < 35) return null;
  const holes = p.holes
    .map((h) => simplifyRing(h, tolerance))
    .filter((h) => h.length >= 3 && Math.abs(ringArea(h)) > 35);
  const data: PolygonData = { outer: flat(outer) };
  if (holes.length) data.holes = holes.map(flat);
  return data;
}

function surfaceKind(tags: Tags): SurfaceKind | null {
  const { place, highway, leisure, landuse, natural, railway } = tags;
  if (place === 'square' || (highway === 'pedestrian' && tags.area === 'yes')) return 'campo';
  if (leisure === 'park') return 'park';
  if (leisure === 'garden' || leisure === 'pitch' || leisure === 'playground') return 'garden';
  if (natural === 'wood' || landuse === 'forest') return 'wood';
  if (natural === 'grass' || landuse === 'grass' || landuse === 'meadow' || landuse === 'recreation_ground') return 'grass';
  if (leisure === 'marina') return 'marina';
  if (landuse === 'railway' || railway === 'station') return 'rail';
  if (landuse === 'industrial' || landuse === 'port' || landuse === 'harbour' || landuse === 'commercial') return 'industrial';
  return null;
}

/** Assemble all closed inner island rings from the Laguna di Venezia multipolygon. */
function extractLagoonIslands(osm: OsmData, bounds: [number, number, number, number]): { outer: Vec2[]; name?: string }[] {
  const results: { outer: Vec2[]; name?: string }[] = [];
  for (const rel of osm.taggedRelations('natural', 'water')) {
    const segs: { nodes: number[]; name?: string }[] = [];
    for (const m of rel.members) {
      if (m.type !== 'way' || m.role !== 'inner') continue;
      const way = osm.ways.get(m.ref);
      if (way && way.nodes.length >= 2 && way.nodes.every((id) => osm.hasNode(id))) {
        segs.push({ nodes: [...way.nodes], name: way.tags?.name });
      }
    }
    while (segs.length) {
      const cur = segs.pop()!;
      const chain = cur.nodes;
      let name = cur.name;
      let grew = true;
      while (chain[0] !== chain[chain.length - 1] && grew) {
        grew = false;
        for (let i = 0; i < segs.length; i += 1) {
          const s = segs[i];
          const tail = chain[chain.length - 1];
          if (s.nodes[0] === tail) chain.push(...s.nodes.slice(1));
          else if (s.nodes[s.nodes.length - 1] === tail) chain.push(...s.nodes.slice(0, -1).reverse());
          else continue;
          if (!name && s.name) name = s.name;
          segs.splice(i, 1);
          grew = true;
          break;
        }
      }
      if (chain.length >= 4 && chain[0] === chain[chain.length - 1]) {
        const pts = chain.slice(0, -1).map((id) => osm.xy(id));
        if (overlapsBox(pts, bounds) && Math.abs(ringArea(pts)) > 150) {
          const ccw = ringArea(pts) < 0 ? pts.reverse() : pts;
          results.push({ outer: ccw, name });
        }
      }
    }
  }
  return results;
}

/** Real raised wooden passerelle routes deployed across Piazza San Marco and low Rialto riva during Acqua Alta. */
function buildPasserelle(): number[][] {
  const p = (lat: number, lon: number): Vec2 => project(lat, lon);
  const paths: Vec2[][] = [
    // Piazzetta San Marco from Molo vaporetto edge to Basilica entrance
    [p(45.4331, 12.3393), p(45.4338, 12.3391), p(45.4342, 12.3392), p(45.4345, 12.3394)],
    // Piazza San Marco south & north colonnade loops
    [p(45.4340, 12.3391), p(45.4339, 12.3372), p(45.4344, 12.3371), p(45.4345, 12.3392)],
    // San Marco Vallaresso -> Calle Vallaresso -> Piazza
    [p(45.4326, 12.3374), p(45.4335, 12.3373), p(45.4340, 12.3374)],
    // Riva degli Schiavoni waterfront promenade from Palazzo Ducale to San Zaccaria
    [p(45.4332, 12.3398), p(45.4333, 12.3414), p(45.4335, 12.3432)],
    // Rialto Riva del Ferro / San Bartolomeo low pavement
    [p(45.4378, 12.3364), p(45.4375, 12.3367), p(45.4371, 12.3368)],
    // Rialto Mercato / Erberia waterfront
    [p(45.4383, 12.3353), p(45.4390, 12.3351), p(45.4396, 12.3348)],
  ];
  return paths.map(flat);
}

export function buildLand(osm: OsmData, bbox: [number, number, number, number], log: (line: string) => void): Land {
  const [south, west, north, east] = bbox;
  const sw = project(south, west);
  const ne = project(north, east);
  const bounds: [number, number, number, number] = [Math.round(sw[0]), Math.round(sw[1]), Math.round(ne[0]), Math.round(ne[1])];

  // ---- Islands from Laguna di Venezia ------------------------------------------------------
  const rawIslands = extractLagoonIslands(osm, bounds);
  const islands: IslandData[] = [];
  let nextId = 0;
  for (const item of rawIslands) {
    const outer = simplifyRing(item.outer, 0.7);
    if (outer.length < 3) continue;
    const area = Math.abs(ringArea(outer));
    // Skip far-off islands whose centroid is well outside our focus Venice box (e.g. northern Murano edge)
    const [cx, cy] = ringCentroid(outer);
    if (cx < bounds[0] - 450 || cx > bounds[2] + 450 || cy < bounds[1] - 450 || cy > bounds[3] + 450) continue;
    if (area < 200) continue;
    const sestiere = sestiereAt(cx, cy);
    islands.push({
      id: nextId++,
      ...(item.name ? { name: item.name } : {}),
      sestiere,
      elevation: elevationAt(cx, cy),
      poly: { outer: flat(outer) },
    });
  }
  log(`islands: ${islands.length} closed lagoon islands`);

  // ---- Canal water cutouts (Grand Canal, internal rii, Arsenale basins) --------------------
  // Only keep water polygons that carve INTO an island (never open-lagoon channels like Giudecca
  // or Bacino di San Marco, whose boundaries would otherwise draw stone walls across open water).
  const islandRings: Vec2[][] = islands.map((isl) => {
    const r: Vec2[] = [];
    for (let i = 0; i < isl.poly.outer.length; i += 2) r.push([isl.poly.outer[i], isl.poly.outer[i + 1]]);
    return r;
  });
  const isInsideAnyIsland = (pt: Vec2): boolean => {
    for (const r of islandRings) {
      let inside = false;
      for (let i = 0, j = r.length - 1; i < r.length; j = i, i += 1) {
        const [xi, yi] = r[i];
        const [xj, yj] = r[j];
        if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  };
  const isInternalCanal = (ring: Vec2[], name: string | undefined, area: number): boolean => {
    if (area < 40 || area > 350_000) return false;
    // Exclude open-lagoon sea basins (Giudecca, Bacino di San Marco, etc.) while preserving enclosed
    // historic inner basins like Bacino Orseolo right behind Piazza San Marco (F0)!
    if (/giudecca|bacino di san marco|bacino san marco|canale di san marco|san nicol|marani|orfanello|laguna|fusina|scomenzera|brentella|san secondo|san michele/i.test(name ?? '')) {
      return false;
    }
    // Check that a majority of sampled boundary points lie inside an island polygon
    const step = Math.max(1, Math.floor(ring.length / 16));
    let hits = 0;
    let total = 0;
    for (let i = 0; i < ring.length; i += step) {
      total += 1;
      if (isInsideAnyIsland(ring[i])) hits += 1;
    }
    return hits / Math.max(1, total) >= 0.45;
  };

  const canalCutouts: PolygonData[] = [];
  for (const w of osm.taggedWays('natural', 'water')) {
    if (!w.tags) continue;
    if (w.tags.water === 'lagoon' || w.tags.water === 'sea') continue;
    const ring = osm.wayRing(w);
    if (!ring || !overlapsBox(ring, bounds)) continue;
    const area = Math.abs(ringArea(ring));
    if (!isInternalCanal(ring, w.tags.name, area)) continue;
    const poly = toPolyData({ outer: ring, holes: [] }, area > 20_000 ? 0.6 : 0.35);
    if (poly) canalCutouts.push(poly);
  }
  for (const r of osm.taggedRelations('natural', 'water')) {
    if (!r.tags || r.tags.name === 'Laguna di Venezia' || r.tags.water === 'lagoon') continue;
    for (const p of osm.relationPolygons(r)) {
      const area = Math.abs(ringArea(p.outer));
      if (!overlapsBox(p.outer, bounds) || !isInternalCanal(p.outer, r.tags.name, area)) continue;
      const poly = toPolyData(p, 0.6);
      if (poly) canalCutouts.push(poly);
    }
  }
  log(`canal cutouts: ${canalCutouts.length} internal water polygons (Grand Canal, rii, basins)`);

  // ---- Ground surfaces (campi, parks, gardens, rail yards) ---------------------------------
  const found: { kind: SurfaceKind; name?: string; poly: Polygon; area: number; cx: number; cy: number }[] = [];
  for (const w of osm.ways.values()) {
    if (!w.tags || w.tags.building) continue;
    const kind = surfaceKind(w.tags);
    if (!kind) continue;
    const ring = osm.wayRing(w);
    if (!ring || !overlapsBox(ring, bounds)) continue;
    const area = Math.abs(ringArea(ring));
    if (area < (kind === 'campo' ? 120 : 180)) continue;
    const [cx, cy] = ringCentroid(ring);
    found.push({ kind, name: w.tags.name, poly: { outer: ring, holes: [] }, area, cx, cy });
  }
  found.sort((a, b) => b.area - a.area);
  const surfaces: Surface[] = [];
  const counts: Record<string, number> = {};
  for (const f of found) {
    const data = toPolyData(f.poly, f.area > 15_000 ? 1.0 : 0.5);
    if (!data) continue;
    surfaces.push({
      kind: f.kind,
      ...(f.name && f.area > 600 ? { name: f.name } : {}),
      elevation: elevationAt(f.cx, f.cy),
      poly: data,
    });
    counts[f.kind] = (counts[f.kind] ?? 0) + 1;
  }
  log(`surfaces: ${surfaces.length} ${JSON.stringify(counts)}`);

  // ---- Piers and Passerelle ----------------------------------------------------------------
  // Exclude long seasonal cross-channel pontoon bridges (e.g. Redentore / Salute) mapped as piers
  const piers = [...osm.taggedWays('man_made', 'pier')]
    .filter((w) => !osm.isClosed(w))
    .map((w) => simplify(osm.wayPoints(w), 0.5))
    .filter((pts) => pts.length >= 2 && polylineLength(pts) > 8 && polylineLength(pts) <= 65 && overlapsBox(pts, bounds))
    .map(flat);
  const passerelle = buildPasserelle();
  log(`piers: ${piers.length}, passerelle routes: ${passerelle.length}`);

  return { bounds, islands, canalCutouts, surfaces, piers, passerelle };
}
