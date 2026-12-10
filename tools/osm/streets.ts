// Streets & bridges section builder: real OSM Venetian calli, fondamenta, campi paths,
// arched footbridges, Santa Lucia railway approaches and arrival portals.

import { bridgeArchOffset, closestOnSegment, dist, pointInFlatRing, polylineLength, project, round1, simplify, type Vec2 } from '../../src/shared/geo.ts';
import type { BridgeData, BridgeStyle, BuildingData, Land, Portal, StreetEdge, StreetKind, Streets } from '../../src/shared/layout.ts';
import { elevationAt, sestiereAt } from '../../src/shared/sestieri.ts';
import type { OsmData, OsmWay } from './lib/osm.ts';
import { flat } from './land.ts';

const WALKABLE_HIGHWAYS = new Set([
  'footway',
  'pedestrian',
  'steps',
  'path',
  'residential',
  'living_street',
  'unclassified',
  'tertiary',
  'secondary',
  'primary',
  'service',
]);

function inBounds(p: Vec2, bounds: [number, number, number, number], pad = 60): boolean {
  return p[0] >= bounds[0] - pad && p[0] <= bounds[2] + pad && p[1] >= bounds[1] - pad && p[1] <= bounds[3] + pad;
}

function classifyBridge(name: string | undefined, len: number): { style: BridgeStyle; arch: number; width: number } {
  const lower = (name ?? '').toLowerCase();
  if (lower.includes('rialto')) return { style: 'rialto', arch: 5.8, width: 16.0 };
  if (lower.includes('accademia')) return { style: 'accademia', arch: 4.8, width: 7.5 };
  if (lower.includes('scalzi')) return { style: 'scalzi', arch: 4.8, width: 8.5 };
  if (lower.includes('costituzione') || lower.includes('calatrava')) return { style: 'costituzione', arch: 4.6, width: 9.0 };
  if (lower.includes('guglie') || lower.includes('tre archi')) return { style: 'stone', arch: 4.5, width: 5.4 };
  if (lower.includes('sospiri')) return { style: 'stone', arch: 6.2, width: 2.8 };
  if (lower.includes('manin')) return { style: 'stone', arch: 0.35, width: 2.6 };
  if (len > 30) return { style: 'stone', arch: 5.2, width: 5.6 };
  if (lower.includes('ferro') || lower.includes('acciaio')) return { style: 'iron', arch: 2.1, width: 3.0 };
  return { style: 'stone', arch: Math.min(2.6, Math.max(1.85, len * 0.15)), width: Math.min(4.2, Math.max(2.4, len * 0.22)) };
}

function streetKind(way: OsmWay): StreetKind {
  const hw = way.tags?.highway ?? 'footway';
  if (way.tags?.bridge && way.tags.bridge !== 'no') return 'bridge';
  if (hw === 'steps') return 'steps';
  if (hw === 'primary' || hw === 'secondary' || hw === 'tertiary' || hw === 'trunk' || hw === 'service') return 'road';
  if (hw === 'pedestrian') {
    const name = (way.tags?.name ?? '').toLowerCase();
    if (name.includes('campo') || name.includes('piazza') || name.includes('campiello')) return 'campo';
    if (name.includes('fondamenta') || name.includes('riva') || name.includes('zattere')) return 'fondamenta';
  }
  const name = (way.tags?.name ?? '').toLowerCase();
  if (name.includes('fondamenta') || name.includes('riva') || name.includes('zattere')) return 'fondamenta';
  return 'calle';
}

function streetWidth(kind: StreetKind, way: OsmWay): number {
  const raw = Number.parseFloat(way.tags?.width ?? '');
  if (Number.isFinite(raw) && raw > 1 && raw < 40) return round1(raw);
  switch (kind) {
    case 'campo':
      return 12;
    case 'fondamenta':
      return 5.5;
    case 'bridge':
      return 3.4;
    case 'steps':
      return 2.6;
    case 'road':
      return 8.0;
    default:
      return 3.2;
  }
}

export function buildStreets(
  osm: OsmData,
  land: Land,
  log: (line: string) => void,
  buildings: readonly BuildingData[] = [],
): Streets {
  const bounds = land.bounds;
  const passerelleLines = land.passerelle;

  // Exact solid-land check matching buildGround (islands MINUS internal canalCutouts!) so ZERO
  // walking edges ever cross unsupported open water (F41, F32, F7).
  const makePolyBox = (outer: readonly number[], holes: readonly (readonly number[])[] = []) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < outer.length; k += 2) {
      const px = outer[k];
      const py = outer[k + 1];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    return { minX, minY, maxX, maxY, outer, holes };
  };
  const inPolyBox = (x: number, y: number, p: { minX: number; minY: number; maxX: number; maxY: number; outer: readonly number[]; holes: readonly (readonly number[])[] }): boolean => {
    if (x < p.minX || x > p.maxX || y < p.minY || y > p.maxY) return false;
    if (!pointInFlatRing(x, y, p.outer)) return false;
    for (const h of p.holes) {
      if (pointInFlatRing(x, y, h)) return false;
    }
    return true;
  };
  const islandPolys = land.islands.map((isl) => makePolyBox(isl.poly.outer, isl.poly.holes ?? []));
  const cutoutPolys = land.canalCutouts.map((cut) => makePolyBox(cut.outer, cut.holes ?? []));
  const islandIdxAt = (x: number, y: number): number => {
    let hit = -1;
    for (let pIdx = 0; pIdx < islandPolys.length; pIdx += 1) {
      if (inPolyBox(x, y, islandPolys[pIdx])) {
        hit = pIdx;
        break;
      }
    }
    if (hit === -1) return -1;
    for (let cIdx = 0; cIdx < cutoutPolys.length; cIdx += 1) {
      if (inPolyBox(x, y, cutoutPolys[cIdx])) return -1;
    }
    return hit;
  };
  const onSolidGround = (x: number, y: number): boolean => islandIdxAt(x, y) !== -1;
  const nudgeOntoLand = (pt: Vec2, maxR = 4.5): Vec2 | null => {
    if (onSolidGround(pt[0], pt[1])) return pt;
    for (const r of [0.8, 1.8, 3.0, maxR]) {
      for (let a = 0; a < 12; a += 1) {
        const ang = (a / 12) * Math.PI * 2;
        const nx = pt[0] + Math.cos(ang) * r;
        const ny = pt[1] + Math.sin(ang) * r;
        if (onSolidGround(nx, ny)) return [nx, ny];
      }
    }
    return null;
  };

  // ---- Extract real footbridges for 3D rendering and canal clearance intersection -----------
  const rawBridges: BridgeData[] = [];
  let bridgeId = 0;

  // Exact 2D SAT oriented-rectangle overlap test between two BridgeData footprints (zero penetrating bridges, R17!)
  const bridgeCorners2D = (b: { x0: number; y0: number; x1: number; y1: number; width: number }, pad = 0): [number, number][] => {
    const dx = b.x1 - b.x0;
    const dy = b.y1 - b.y0;
    const l = Math.hypot(dx, dy) || 1;
    const ux = dx / l;
    const uy = dy / l;
    const nx = -uy * (b.width * 0.5 + pad);
    const ny = ux * (b.width * 0.5 + pad);
    const sx0 = b.x0 - ux * pad;
    const sy0 = b.y0 - uy * pad;
    const sx1 = b.x1 + ux * pad;
    const sy1 = b.y1 + uy * pad;
    return [
      [sx0 - nx, sy0 - ny],
      [sx1 - nx, sy1 - ny],
      [sx1 + nx, sy1 + ny],
      [sx0 + nx, sy0 + ny],
    ];
  };
  const bridgesOverlapOBB = (
    a: { x0: number; y0: number; x1: number; y1: number; width: number },
    b: { x0: number; y0: number; x1: number; y1: number; width: number },
    pad = 0,
  ): boolean => {
    const maxR =
      (Math.hypot(a.x1 - a.x0, a.y1 - a.y0) + Math.hypot(b.x1 - b.x0, b.y1 - b.y0)) * 0.5 +
      (a.width + b.width) * 0.5 +
      pad * 2 +
      2;
    if (Math.hypot((a.x0 + a.x1 - b.x0 - b.x1) * 0.5, (a.y0 + a.y1 - b.y0 - b.y1) * 0.5) > maxR) return false;
    const p1 = bridgeCorners2D(a, pad);
    const p2 = bridgeCorners2D(b, pad);
    for (const poly of [p1, p2]) {
      for (let i = 0; i < 4; i += 1) {
        const u = poly[i];
        const v = poly[(i + 1) % 4];
        const ax = -(v[1] - u[1]);
        const ay = v[0] - u[0];
        let min1 = Infinity;
        let max1 = -Infinity;
        let min2 = Infinity;
        let max2 = -Infinity;
        for (const pt of p1) {
          const pr = pt[0] * ax + pt[1] * ay;
          if (pr < min1) min1 = pr;
          if (pr > max1) max1 = pr;
        }
        for (const pt of p2) {
          const pr = pt[0] * ax + pt[1] * ay;
          if (pr < min2) min2 = pr;
          if (pr > max2) max2 = pr;
        }
        if (max1 <= min2 + 1e-3 || max2 <= min1 + 1e-3) return false;
      }
    }
    return true;
  };
  const overlapsAnyBridge = (
    cand: { x0: number; y0: number; x1: number; y1: number; width: number },
    skipIdx = -1,
    pad = 0.05,
  ): number => {
    for (let i = 0; i < rawBridges.length; i += 1) {
      if (i === skipIdx) continue;
      if (bridgesOverlapOBB(cand, rawBridges[i], pad)) return i;
    }
    return -1;
  };

  // Ensure the 6 iconic Grand Canal & Cannaregio bridges always have crisp canonical entries
  const p = (lat: number, lon: number): Vec2 => project(lat, lon);
  const canonicalBridges: { name: string; a: Vec2; b: Vec2; style: BridgeStyle; arch: number; width: number }[] = [
    { name: 'Ponte di Rialto', a: p(45.43813, 12.33560), b: p(45.43782, 12.33616), style: 'rialto', arch: 6.8, width: 18.0 },
    { name: "Ponte dell'Accademia", a: p(45.43146, 12.32872), b: p(45.43195, 12.32914), style: 'accademia', arch: 6.2, width: 7.5 },
    { name: 'Ponte degli Scalzi', a: p(45.44156, 12.32270), b: p(45.44088, 12.32312), style: 'scalzi', arch: 6.6, width: 8.5 },
    { name: 'Ponte della Costituzione', a: p(45.43839, 12.31868), b: p(45.43928, 12.31968), style: 'costituzione', arch: 6.6, width: 9.0 },
    { name: 'Ponte delle Guglie', a: p(45.44357, 12.32528), b: p(45.44374, 12.32580), style: 'stone', arch: 5.2, width: 6.2 },
    // OpenStreetMap's span (step and footway ways 240496271-240496281), seated 1.5 m onto each fondamenta; the earlier
    // hand-entered ends sat 22 m downstream with the north-east foot on the building line, blocking its landing. The
    // true span is 30 m, not 44, so the arch rises to 5.8 m to keep the canal lanes' soffit clearance above 5.3 m.
    { name: 'Ponte dei Tre Archi', a: p(45.445478, 12.320599), b: p(45.445672, 12.320876), style: 'stone', arch: 5.8, width: 5.4 },
  ];
  for (const cb of canonicalBridges) {
    rawBridges.push({
      id: bridgeId++,
      name: cb.name,
      x0: round1(cb.a[0]),
      y0: round1(cb.a[1]),
      x1: round1(cb.b[0]),
      y1: round1(cb.b[1]),
      width: cb.width,
      arch: cb.arch,
      style: cb.style,
    });
  }

  // Stage A: Collect OSM bridge ways and chain collinear/connected split fragments (e.g. Ponte della Paglia's
  // 3 split step+deck+step ways!) into single continuous spans before abutment seating & SAT deduplication (R17).
  interface BridgeFrag {
    a: Vec2;
    b: Vec2;
    name?: string;
    used: boolean;
  }
  const frags: BridgeFrag[] = [];
  for (const w of osm.taggedWays('bridge')) {
    if (!w.tags || w.tags.bridge === 'no' || w.tags.railway || w.tags.highway === 'motorway') continue;
    const pts = osm.wayPoints(w);
    if (pts.length < 2) continue;
    const a = pts[0];
    const b = pts[pts.length - 1];
    if (!inBounds(a, bounds, 0) || !inBounds(b, bounds, 0)) continue;
    const len = dist(a, b);
    if (len < 1.2 || len > 85) continue;
    const cx = (a[0] + b[0]) / 2;
    const cy = (a[1] + b[1]) / 2;
    // Skip unnamed Ponte della Libertà multi-way highway viaduct split fragments that drop piers mid-channel
    if (cx < -1240 && cy > 420 && !w.tags.name && len > 25) continue;
    const lowerBr = (w.tags.name ?? '').toLowerCase();
    const spec0 = classifyBridge(w.tags.name, len);
    if (
      spec0.style === 'rialto' ||
      spec0.style === 'accademia' ||
      spec0.style === 'scalzi' ||
      spec0.style === 'costituzione' ||
      lowerBr.includes('guglie') ||
      lowerBr.includes('tre archi')
    ) {
      continue;
    }
    frags.push({ a: [a[0], a[1]], b: [b[0], b[1]], ...(w.tags.name ? { name: w.tags.name } : {}), used: false });
  }
  const chained: { a: Vec2; b: Vec2; name?: string }[] = [];
  for (let i = 0; i < frags.length; i += 1) {
    if (frags[i].used) continue;
    frags[i].used = true;
    let pa: Vec2 = [...frags[i].a];
    let pb: Vec2 = [...frags[i].b];
    let cname = frags[i].name;
    let grew = true;
    while (grew) {
      grew = false;
      const clen = dist(pa, pb);
      if (clen > 55) break;
      const ux = (pb[0] - pa[0]) / Math.max(0.01, clen);
      const uy = (pb[1] - pa[1]) / Math.max(0.01, clen);
      for (let j = 0; j < frags.length; j += 1) {
        const f = frags[j];
        if (f.used) continue;
        if (cname && f.name && cname !== f.name) continue;
        const flen = dist(f.a, f.b);
        const fx = (f.b[0] - f.a[0]) / Math.max(0.01, flen);
        const fy = (f.b[1] - f.a[1]) / Math.max(0.01, flen);
        // Must continue forward within ~42 deg
        if (Math.abs(ux * fx + uy * fy) < 0.74) continue;
        // Check endpoint attachment (<= 1.2 m)
        if (dist(pb, f.a) <= 1.2 && (f.b[0] - pb[0]) * ux + (f.b[1] - pb[1]) * uy > 0) {
          pb = [...f.b];
          if (!cname && f.name) cname = f.name;
          f.used = true;
          grew = true;
        } else if (dist(pb, f.b) <= 1.2 && (f.a[0] - pb[0]) * ux + (f.a[1] - pb[1]) * uy > 0) {
          pb = [...f.a];
          if (!cname && f.name) cname = f.name;
          f.used = true;
          grew = true;
        } else if (dist(pa, f.b) <= 1.2 && (pa[0] - f.a[0]) * ux + (pa[1] - f.a[1]) * uy > 0) {
          pa = [...f.a];
          if (!cname && f.name) cname = f.name;
          f.used = true;
          grew = true;
        } else if (dist(pa, f.a) <= 1.2 && (pa[0] - f.b[0]) * ux + (pa[1] - f.b[1]) * uy > 0) {
          pa = [...f.b];
          if (!cname && f.name) cname = f.name;
          f.used = true;
          grew = true;
        }
      }
    }
    if (dist(pa, pb) >= 3.5 && dist(pa, pb) <= 85) {
      chained.push({ a: pa, b: pb, ...(cname ? { name: cname } : {}) });
    }
  }
  // Prefer named & longer spans first so primary Venetian bridges own each canal crossing cleanly
  chained.sort((u, v) => {
    const un = u.name ? 1 : 0;
    const vn = v.name ? 1 : 0;
    if (un !== vn) return vn - un;
    return dist(v.a, v.b) - dist(u.a, u.b);
  });

  for (const ch of chained) {
    const a = ch.a;
    const b = ch.b;
    const len = dist(a, b);
    const cx = (a[0] + b[0]) / 2;
    const cy = (a[1] + b[1]) / 2;
    // Skip fragments near the 6 canonical Grand Canal/Cannaregio spans (a differently named bridge nearby, such as
    // Ponte de la Saponela 23 m from Ponte dei Tre Archi, is its own crossing and stays)
    let nearCanonical = false;
    for (let bi = 0; bi < canonicalBridges.length; bi += 1) {
      const cb = rawBridges[bi];
      if (ch.name && ch.name !== cb.name) continue;
      if (Math.hypot(cx - (cb.x0 + cb.x1) * 0.5, cy - (cb.y0 + cb.y1) * 0.5) < 28) {
        nearCanonical = true;
        break;
      }
    }
    if (nearCanonical) continue;

    // Seat onto BOTH solid stone banks without extending across into another bridge
    const ux = (b[0] - a[0]) / len;
    const uy = (b[1] - a[1]) / len;
    const baseSeat = Math.min(1.4, len * 0.2);
    let ext0 = baseSeat;
    if (!onSolidGround(a[0] - ux * ext0, a[1] - uy * ext0)) {
      for (let d = baseSeat + 0.5; d <= 12; d += 0.5) {
        if (onSolidGround(a[0] - ux * d, a[1] - uy * d)) {
          ext0 = d + 1.0;
          break;
        }
      }
    }
    let ext1 = baseSeat;
    if (!onSolidGround(b[0] + ux * ext1, b[1] + uy * ext1)) {
      for (let d = baseSeat + 0.5; d <= 12; d += 0.5) {
        if (onSolidGround(b[0] + ux * d, b[1] + uy * d)) {
          ext1 = d + 1.0;
          break;
        }
      }
    }
    const spec = classifyBridge(ch.name, len);
    const cand: BridgeData = {
      id: bridgeId,
      ...(ch.name ? { name: ch.name } : {}),
      x0: round1(a[0] - ux * ext0),
      y0: round1(a[1] - uy * ext0),
      x1: round1(b[0] + ux * ext1),
      y1: round1(b[1] + uy * ext1),
      width: round1(Math.max(2.6, spec.width)),
      arch: round1(spec.arch),
      style: spec.style,
    };

    // Deduplicate against same-name bridges within 32 m OR any SAT-overlapping / near-duplicate bridge (R17!)
    let conflictIdx = overlapsAnyBridge(cand, -1, 0.2);
    if (conflictIdx === -1) {
      for (let bi = canonicalBridges.length; bi < rawBridges.length; bi += 1) {
        const ex = rawBridges[bi];
        const dMid = Math.hypot((cand.x0 + cand.x1 - ex.x0 - ex.x1) * 0.5, (cand.y0 + cand.y1 - ex.y0 - ex.y1) * 0.5);
        if (cand.name && ex.name && cand.name === ex.name && dMid < 32) {
          conflictIdx = bi;
          break;
        }
      }
    }
    if (conflictIdx !== -1) {
      // If collinear with a non-canonical existing bridge (e.g. parallel ramp or split span of the SAME bridge),
      // merge into the single existing span only if the union remains overlap-free against all other bridges!
      if (conflictIdx >= canonicalBridges.length) {
        const ex = rawBridges[conflictIdx];
        const edx = ex.x1 - ex.x0;
        const edy = ex.y1 - ex.y0;
        const elen = Math.hypot(edx, edy) || 1;
        const eux = edx / elen;
        const euy = edy / elen;
        const cdx = cand.x1 - cand.x0;
        const cdy = cand.y1 - cand.y0;
        const clen = Math.hypot(cdx, cdy) || 1;
        const dot = Math.abs((eux * cdx + euy * cdy) / clen);
        const perp0 = Math.abs(-(cand.x0 - ex.x0) * euy + (cand.y0 - ex.y0) * eux);
        const perp1 = Math.abs(-(cand.x1 - ex.x0) * euy + (cand.y1 - ex.y0) * eux);
        if (dot > 0.85 && Math.max(perp0, perp1) <= Math.max(ex.width, cand.width) * 0.85 + 1.5) {
          const p0 = (cand.x0 - ex.x0) * eux + (cand.y0 - ex.y0) * euy;
          const p1 = (cand.x1 - ex.x0) * eux + (cand.y1 - ex.y0) * euy;
          const newMin = Math.min(0, p0, p1);
          const newMax = Math.max(elen, p0, p1);
          if (newMax - newMin <= Math.min(55, elen + 18)) {
            const merged = {
              ...ex,
              x0: round1(ex.x0 + eux * newMin),
              y0: round1(ex.y0 + euy * newMin),
              x1: round1(ex.x0 + eux * newMax),
              y1: round1(ex.y0 + euy * newMax),
              width: round1(Math.max(ex.width, cand.width)),
            };
            if (overlapsAnyBridge(merged, conflictIdx, 0.05) === -1) {
              ex.x0 = merged.x0;
              ex.y0 = merged.y0;
              ex.x1 = merged.x1;
              ex.y1 = merged.y1;
              ex.width = merged.width;
              if (!ex.name && cand.name) ex.name = cand.name;
            }
          }
        }
      }
      continue;
    }

    cand.id = bridgeId++;
    rawBridges.push(cand);
  }

  /** Exact rectangular bridge deck footprint matching src/render/static/bridges.ts (square ends, len >= 1 m, F41). */
  const pointOnBridgeDeck = (x: number, y: number, pad = 0.0): boolean => {
    for (const br of rawBridges) {
      const dx = br.x1 - br.x0;
      const dy = br.y1 - br.y0;
      const len = Math.hypot(dx, dy);
      if (len < 1.0) continue;
      const halfW = Math.max(0.1, br.width * 0.5 + pad);
      const minX = Math.min(br.x0, br.x1) - halfW;
      const maxX = Math.max(br.x0, br.x1) + halfW;
      const minY = Math.min(br.y0, br.y1) - halfW;
      const maxY = Math.max(br.y0, br.y1) + halfW;
      if (x < minX || x > maxX || y < minY || y > maxY) continue;
      const proj = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
      if (proj < -pad || proj > len + pad) continue;
      const perp = Math.abs(-(x - br.x0) * dy + (y - br.y0) * dx) / len;
      if (perp <= halfW) return true;
    }
    return false;
  };
  /** Analytically exact 1D clipper: tests endpoints AND the exact midpoint of every interval > 0.01 mm
   *  partitioned by island rings, canal cutouts, and bridge deck edges so not even a 0.1 mm water gap slips past (F41). */
  const segmentCrossesUnsupportedWater = (pa: Vec2, pb: Vec2, bridgePad = -0.05): boolean => {
    const ax = pa[0];
    const ay = pa[1];
    const sdx = pb[0] - ax;
    const sdy = pb[1] - ay;
    const len = Math.hypot(sdx, sdy);
    if (!onSolidGround(ax, ay) && !pointOnBridgeDeck(ax, ay, bridgePad)) return true;
    if (!onSolidGround(pb[0], pb[1]) && !pointOnBridgeDeck(pb[0], pb[1], bridgePad)) return true;
    if (len <= 1e-5) return false;

    const minX = Math.min(ax, pb[0]) - 0.1;
    const maxX = Math.max(ax, pb[0]) + 0.1;
    const minY = Math.min(ay, pb[1]) - 0.1;
    const maxY = Math.max(ay, pb[1]) + 0.1;
    const ts: number[] = [0, 1];

    let collinearOnShore = false;
    const addSegHit = (x0: number, y0: number, x1: number, y1: number, isShore: boolean): void => {
      if (Math.max(x0, x1) < minX || Math.min(x0, x1) > maxX || Math.max(y0, y1) < minY || Math.min(y0, y1) > maxY) return;
      const rdx = x1 - x0;
      const rdy = y1 - y0;
      const rLen = Math.hypot(rdx, rdy);
      if (rLen <= 1e-6) return;
      const denom = sdx * rdy - sdy * rdx;
      if (Math.abs(denom) <= 1e-6 * len * rLen) {
        if (!isShore) return;
        const perp = Math.abs((ax - x0) * rdy - (ay - y0) * rdx) / rLen;
        if (perp <= 1e-3) {
          const t0 = ((x0 - ax) * sdx + (y0 - ay) * sdy) / (len * len);
          const t1 = ((x1 - ax) * sdx + (y1 - ay) * sdy) / (len * len);
          const lo = Math.max(0, Math.min(t0, t1));
          const hi = Math.min(1, Math.max(t0, t1));
          if (hi - lo > 1e-4) {
            const tm = 0.5 * (lo + hi);
            if (!pointOnBridgeDeck(ax + sdx * tm, ay + sdy * tm, bridgePad)) {
              collinearOnShore = true;
            }
          }
        }
        return;
      }
      const t = ((x0 - ax) * rdy - (y0 - ay) * rdx) / denom;
      if (t <= 1e-9 || t >= 1 - 1e-9) return;
      const u = ((x0 - ax) * sdy - (y0 - ay) * sdx) / denom;
      if (u >= -1e-9 && u <= 1 + 1e-9) ts.push(t);
    };
    const addRingHits = (ring: readonly number[]): void => {
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        addSegHit(ring[j], ring[j + 1], ring[i], ring[i + 1], true);
        if (collinearOnShore) return;
      }
    };

    for (let i = 0; i < islandPolys.length; i += 1) {
      const p = islandPolys[i];
      if (p.maxX < minX || p.minX > maxX || p.maxY < minY || p.minY > maxY) continue;
      addRingHits(p.outer);
      if (collinearOnShore) return true;
      for (let h = 0; h < p.holes.length; h += 1) {
        addRingHits(p.holes[h]);
        if (collinearOnShore) return true;
      }
    }
    for (let i = 0; i < cutoutPolys.length; i += 1) {
      const p = cutoutPolys[i];
      if (p.maxX < minX || p.minX > maxX || p.maxY < minY || p.minY > maxY) continue;
      addRingHits(p.outer);
      if (collinearOnShore) return true;
      for (let h = 0; h < p.holes.length; h += 1) {
        addRingHits(p.holes[h]);
        if (collinearOnShore) return true;
      }
    }
    for (let i = 0; i < rawBridges.length; i += 1) {
      const br = rawBridges[i];
      const bdx = br.x1 - br.x0;
      const bdy = br.y1 - br.y0;
      const bLen = Math.hypot(bdx, bdy);
      if (bLen < 1.0) continue;
      const hw = Math.max(0.1, br.width * 0.5 + bridgePad);
      const bMinX = Math.min(br.x0, br.x1) - hw - Math.abs(bridgePad);
      const bMaxX = Math.max(br.x0, br.x1) + hw + Math.abs(bridgePad);
      const bMinY = Math.min(br.y0, br.y1) - hw - Math.abs(bridgePad);
      const bMaxY = Math.max(br.y0, br.y1) + hw + Math.abs(bridgePad);
      if (bMaxX < minX || bMinX > maxX || bMaxY < minY || bMinY > maxY) continue;
      const ux = bdx / bLen;
      const uy = bdy / bLen;
      const nx = -uy;
      const ny = ux;
      const sx0 = br.x0 - ux * bridgePad;
      const sy0 = br.y0 - uy * bridgePad;
      const sx1 = br.x1 + ux * bridgePad;
      const sy1 = br.y1 + uy * bridgePad;
      const c0x = sx0 - nx * hw;
      const c0y = sy0 - ny * hw;
      const c1x = sx1 - nx * hw;
      const c1y = sy1 - ny * hw;
      const c2x = sx1 + nx * hw;
      const c2y = sy1 + ny * hw;
      const c3x = sx0 + nx * hw;
      const c3y = sy0 + ny * hw;
      addSegHit(c0x, c0y, c1x, c1y, false);
      addSegHit(c1x, c1y, c2x, c2y, false);
      addSegHit(c2x, c2y, c3x, c3y, false);
      addSegHit(c3x, c3y, c0x, c0y, false);
    }

    // Dense interior points guard against strictly collinear boundary overlaps
    const uniformSteps = Math.max(10, Math.ceil(len * 4));
    for (let s = 1; s < uniformSteps; s += 1) ts.push(s / uniformSteps);

    ts.sort((a, b) => a - b);
    for (let k = 0; k + 1 < ts.length; k += 1) {
      if ((ts[k + 1] - ts[k]) * len <= 1e-5) continue;
      const tm = (ts[k] + ts[k + 1]) * 0.5;
      const mx = ax + sdx * tm;
      const my = ay + sdy * tm;
      if (!onSolidGround(mx, my) && !pointOnBridgeDeck(mx, my, bridgePad)) return true;
    }
    return false;
  };
  /** True when any part of segment pa->pb leaves solid ground. Unlike `segmentCrossesUnsupportedWater`, bridge decks
   *  do not count as support (a ground link must not run under another span's arch), except the deck of `ownBi`:
   *  a link leaving that bridge's own abutment may start on its deck. */
  const segmentLeavesLand = (pa: Vec2, pb: Vec2, ownBi = -1): boolean => {
    const own = ownBi === -1 ? null : rawBridges[ownBi];
    const ownLen = own ? Math.hypot(own.x1 - own.x0, own.y1 - own.y0) : 0;
    const onOwnDeck = (x: number, y: number): boolean => {
      if (!own || ownLen < 1) return false;
      const proj = ((x - own.x0) * (own.x1 - own.x0) + (y - own.y0) * (own.y1 - own.y0)) / ownLen;
      if (proj < 0 || proj > ownLen) return false;
      return Math.abs(-(x - own.x0) * (own.y1 - own.y0) + (y - own.y0) * (own.x1 - own.x0)) / ownLen <= own.width * 0.5 - 0.05;
    };
    const supported = (x: number, y: number): boolean => onSolidGround(x, y) || onOwnDeck(x, y);
    const ax = pa[0];
    const ay = pa[1];
    const sdx = pb[0] - ax;
    const sdy = pb[1] - ay;
    const len = Math.hypot(sdx, sdy);
    if (!supported(ax, ay) || !supported(pb[0], pb[1])) return true;
    if (len <= 1e-5) return false;
    const minX = Math.min(ax, pb[0]) - 0.1;
    const maxX = Math.max(ax, pb[0]) + 0.1;
    const minY = Math.min(ay, pb[1]) - 0.1;
    const maxY = Math.max(ay, pb[1]) + 0.1;
    const ts: number[] = [0, 1];
    const addSeg = (x0: number, y0: number, x1: number, y1: number): void => {
      if (Math.max(x0, x1) < minX || Math.min(x0, x1) > maxX || Math.max(y0, y1) < minY || Math.min(y0, y1) > maxY) return;
      const rdx = x1 - x0;
      const rdy = y1 - y0;
      const denom = sdx * rdy - sdy * rdx;
      if (Math.abs(denom) <= 1e-12) return;
      const t = ((x0 - ax) * rdy - (y0 - ay) * rdx) / denom;
      const u = ((x0 - ax) * sdy - (y0 - ay) * sdx) / denom;
      if (t > 0 && t < 1 && u >= -1e-9 && u <= 1 + 1e-9) ts.push(t);
    };
    const addRing = (ring: readonly number[]): void => {
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) addSeg(ring[j], ring[j + 1], ring[i], ring[i + 1]);
    };
    for (const polys of [islandPolys, cutoutPolys]) {
      for (const poly of polys) {
        if (poly.maxX < minX || poly.minX > maxX || poly.maxY < minY || poly.minY > maxY) continue;
        addRing(poly.outer);
        for (const h of poly.holes) addRing(h);
      }
    }
    if (own && ownLen >= 1) {
      const ux = (own.x1 - own.x0) / ownLen;
      const uy = (own.y1 - own.y0) / ownLen;
      const hw = own.width * 0.5 - 0.05;
      const c = [own.x0 - uy * hw, own.y0 + ux * hw, own.x1 - uy * hw, own.y1 + ux * hw, own.x1 + uy * hw, own.y1 - ux * hw, own.x0 + uy * hw, own.y0 - ux * hw];
      addRing(c);
    }
    const steps = Math.max(10, Math.ceil(len * 4));
    for (let k = 1; k < steps; k += 1) ts.push(k / steps);
    ts.sort((u, v) => u - v);
    for (let k = 0; k + 1 < ts.length; k += 1) {
      if ((ts[k + 1] - ts[k]) * len <= 1e-5) continue;
      const tm = (ts[k] + ts[k + 1]) * 0.5;
      if (!supported(ax + sdx * tm, ay + sdy * tm)) return true;
    }
    return false;
  };
  const segmentCrossesLandWater = (pa: Vec2, pb: Vec2): boolean => {
    const len = dist(pa, pb);
    const steps = Math.max(3, Math.ceil(len / 1.5));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      if (!onSolidGround(pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t)) return true;
    }
    return false;
  };

  // ---- Build compact walkable pedestrian graph --------------------------------------------
  // Snap coordinates to a 14.4 m grid without EVER merging opposite sides of a canal/rio,
  // keeping streets.json compact (< 960 KiB) and 100% supported by solid ground or rendered bridges.
  const CELL = 14.4;
  const cellBuckets = new Map<string, number[]>();
  const coords: Vec2[] = [];
  const nodeIndex = (pt: Vec2, exactBridge = false): number => {
    const qPt: Vec2 = [round1(pt[0]), round1(pt[1])];
    const gx = Math.round(qPt[0] / CELL);
    const gy = Math.round(qPt[1] / CELL);
    const key = `${gx},${gy}`;
    let bucket = cellBuckets.get(key);
    if (!bucket) {
      bucket = [];
      cellBuckets.set(key, bucket);
    }
    const maxSnap = exactBridge ? 0.5 : CELL * 0.9;
    for (const idx of bucket) {
      const d = dist(coords[idx], qPt);
      if (d > maxSnap) continue;
      if (exactBridge) return idx;
      if (!segmentCrossesLandWater(coords[idx], qPt)) return idx;
    }
    const idx = coords.length;
    coords.push(qPt);
    bucket.push(idx);
    return idx;
  };

  interface RawEdge {
    a: number;
    b: number;
    length: number;
    width: number;
    kind: StreetKind;
  }
  const edgeMap = new Map<string, RawEdge>();
  const addEdge = (a: number, b: number, length: number, width: number, kind: StreetKind): void => {
    if (a === b || length < 0.8) return;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = `${lo}:${hi}`;
    const existing = edgeMap.get(key);
    if (!existing || length < existing.length) {
      edgeMap.set(key, { a: lo, b: hi, length, width, kind });
    }
  };

  for (const w of osm.ways.values()) {
    const hw = w.tags?.highway;
    const isSquare = w.tags?.place === 'square';
    if (!isSquare && (!hw || !WALKABLE_HIGHWAYS.has(hw))) continue;
    if (w.tags?.access === 'private' || w.tags?.foot === 'no') continue;
    const rawPts = osm.wayPoints(w);
    if (rawPts.length < 2) continue;
    if (!inBounds(rawPts[0], bounds, 20) && !inBounds(rawPts[rawPts.length - 1], bounds, 20)) continue;
    const isArea = isSquare || (w.tags?.area === 'yes' && osm.isClosed(w));
    const pts = simplify(rawPts, isArea ? 8.0 : 4.0);
    const kind: StreetKind = isArea ? 'campo' : streetKind(w);
    const width = isArea ? 14 : streetWidth(kind, w);
    for (let i = 1; i < pts.length; i += 1) {
      if (!inBounds(pts[i - 1], bounds, 30) && !inBounds(pts[i], bounds, 30)) continue;
      let p0: Vec2 | null = pts[i - 1];
      let p1: Vec2 | null = pts[i];
      if (kind !== 'bridge') {
        p0 = onSolidGround(p0[0], p0[1]) ? p0 : pointOnBridgeDeck(p0[0], p0[1], 1.2) ? p0 : nudgeOntoLand(p0, 4.5);
        p1 = onSolidGround(p1[0], p1[1]) ? p1 : pointOnBridgeDeck(p1[0], p1[1], 1.2) ? p1 : nudgeOntoLand(p1, 4.5);
        if (!p0 || !p1) continue;
      }
      if (kind === 'bridge') {
        // Skip fragmented OSM bridge way segments when an extracted canonical BridgeData deck already spans this crossing
        const mx = (p0[0] + p1[0]) * 0.5;
        const my = (p0[1] + p1[1]) * 0.5;
        let nearCanonical = false;
        for (let bi = 0; bi < canonicalBridges.length; bi += 1) {
          const cb = rawBridges[bi];
          if (closestOnSegment([mx, my], [cb.x0, cb.y0], [cb.x1, cb.y1]).distance <= 36) {
            nearCanonical = true;
            break;
          }
        }
        // Also skip Ponte della Libertà / Ciclabile parallel viaduct fragments over Tronchetto/Scomenzera
        if (nearCanonical || (mx < -1240 && my > 420) || pointOnBridgeDeck(mx, my, 12.0)) continue;
      }
      const a = nodeIndex(p0, kind === 'bridge');
      const b = nodeIndex(p1, kind === 'bridge');
      const segLen = dist(coords[a], coords[b]);
      if (segLen > 120) continue;
      if (kind !== 'bridge' && segmentCrossesUnsupportedWater(coords[a], coords[b], -0.05)) continue;
      addEdge(a, b, segLen, width, kind);
    }
    // For open campi/piazzas, connect perimeter corners through the centre so walkers cross directly
    if (isArea && pts.length >= 4) {
      let cx = 0;
      let cy = 0;
      for (const pt of pts) {
        cx += pt[0];
        cy += pt[1];
      }
      cx /= pts.length;
      cy /= pts.length;
      const cLand = nudgeOntoLand([cx, cy], 4.0);
      if (cLand) {
        const center = nodeIndex(cLand);
        const step = Math.max(1, Math.floor(pts.length / 5));
        for (let i = 0; i < pts.length; i += step) {
          const pLand = nudgeOntoLand(pts[i], 4.0);
          if (!pLand) continue;
          const v = nodeIndex(pLand);
          const segLen = dist(coords[center], coords[v]);
          if (segLen > 2 && segLen < 120 && !segmentCrossesUnsupportedWater(coords[center], coords[v], -0.05)) {
            addEdge(center, v, segLen, 14, 'campo');
          }
        }
      }
    }
  }

  // Also link every extracted footbridge's two ends explicitly on the exact rendered deck
  // and tie each bridge abutment cleanly to the nearest solid-land street node.
  const bridgeEndNodes: number[] = [];
  for (const br of rawBridges) {
    const a = nodeIndex([br.x0, br.y0], true);
    const b = nodeIndex([br.x1, br.y1], true);
    addEdge(a, b, dist(coords[a], coords[b]), br.width, 'bridge');
    bridgeEndNodes.push(a, b);
  }
  const landSnapGrid = new Map<string, number[]>();
  for (let i = 0; i < coords.length; i += 1) {
    if (!onSolidGround(coords[i][0], coords[i][1])) continue;
    const key = `${Math.floor(coords[i][0] / 18)},${Math.floor(coords[i][1] / 18)}`;
    let list = landSnapGrid.get(key);
    if (!list) {
      list = [];
      landSnapGrid.set(key, list);
    }
    list.push(i);
  }
  for (const bn of bridgeEndNodes) {
    const pBn = coords[bn];
    const gx = Math.floor(pBn[0] / 18);
    const gy = Math.floor(pBn[1] / 18);
    let best = -1;
    let bestD = 16;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = landSnapGrid.get(`${gx + dx},${gy + dy}`);
        if (!list) continue;
        for (const cand of list) {
          if (cand === bn) continue;
          const d = dist(pBn, coords[cand]);
          if (d >= bestD) continue;
          if (segmentCrossesUnsupportedWater(pBn, coords[cand], -0.05)) continue;
          bestD = d;
          best = cand;
        }
      }
    }
    if (best !== -1) addEdge(bn, best, bestD, 3.6, 'calle');
  }

  // Contract degree-2 non-bridge chains to compact the graph while preserving true distances & shapes
  const adj: number[][] = Array.from({ length: coords.length }, () => []);
  const rawEdges = [...edgeMap.values()];
  rawEdges.forEach((e, idx) => {
    adj[e.a].push(idx);
    adj[e.b].push(idx);
  });

  // Keep nodes that are junctions (deg != 2), bridge endpoints, or spaced > 28 m along long runs
  const removedEdge = new Uint8Array(rawEdges.length);
  const finalEdges: RawEdge[] = [];

  const isAnchor = (n: number): boolean => {
    const inc = adj[n];
    if (inc.length !== 2) return true;
    const e0 = rawEdges[inc[0]];
    const e1 = rawEdges[inc[1]];
    if (e0.kind === 'bridge' || e1.kind === 'bridge') return true;
    if (e0.kind !== e1.kind) return true;
    const o0 = e0.a === n ? e0.b : e0.a;
    const o1 = e1.a === n ? e1.b : e1.a;
    // Keep corners sharper than 22 degrees so winding Venetian calli keep real curvature
    const v0x = coords[n][0] - coords[o0][0];
    const v0y = coords[n][1] - coords[o0][1];
    const v1x = coords[o1][0] - coords[n][0];
    const v1y = coords[o1][1] - coords[n][1];
    const l0 = Math.hypot(v0x, v0y) || 1;
    const l1 = Math.hypot(v1x, v1y) || 1;
    const dot = (v0x * v1x + v0y * v1y) / (l0 * l1);
    return dot < 0.8;
  };

  const anchor = new Uint8Array(coords.length);
  for (let i = 0; i < coords.length; i += 1) if (isAnchor(i)) anchor[i] = 1;

  for (let i = 0; i < rawEdges.length; i += 1) {
    if (removedEdge[i]) continue;
    const e = rawEdges[i];
    if (anchor[e.a] && anchor[e.b]) {
      finalEdges.push(e);
      removedEdge[i] = 1;
      continue;
    }
    // Walk to anchors in both directions from an uncontracted chain
    if (!anchor[e.a] && !anchor[e.b]) continue;
    let start = anchor[e.a] ? e.a : e.b;
    let cur = anchor[e.a] ? e.b : e.a;
    let edgeIdx = i;
    let totalLen = e.length;
    removedEdge[edgeIdx] = 1;
    let guard = 0;
    while (!anchor[cur] && guard < 200) {
      guard += 1;
      const nextIdx = adj[cur].find((idx) => !removedEdge[idx]);
      if (nextIdx === undefined) break;
      const ne = rawEdges[nextIdx];
      removedEdge[nextIdx] = 1;
      totalLen += ne.length;
      const nextNode = ne.a === cur ? ne.b : ne.a;
      if (totalLen > 52 || segmentCrossesUnsupportedWater(coords[start], coords[nextNode], -0.05)) {
        finalEdges.push({ a: start, b: cur, length: totalLen - ne.length, width: e.width, kind: e.kind });
        start = cur;
        totalLen = ne.length;
      }
      cur = nextNode;
    }
    if (start !== cur) finalEdges.push({ a: start, b: cur, length: totalLen, width: e.width, kind: e.kind });
  }
  for (let i = 0; i < rawEdges.length; i += 1) {
    if (!removedEdge[i]) finalEdges.push(rawEdges[i]);
  }

  // Stitch tiny OSM gaps (<= 16 m) and fragmented walking components on solid land, emitting a real
  // rendered BridgeData span ONLY if it does not SAT-penetrate any existing bridge (R17, F41).
  const tryStitchedBridgeCand = (pa: Vec2, pb: Vec2, len: number, width: number): BridgeData | null => {
    const dx = pb[0] - pa[0];
    const dy = pb[1] - pa[1];
    const rawLen = Math.hypot(dx, dy);
    const ux = rawLen > 1e-4 ? dx / rawLen : 1;
    const uy = rawLen > 1e-4 ? dy / rawLen : 0;
    const arch = round1(Math.min(4.2, Math.max(2.0, Math.max(len, rawLen + 0.9) * 0.14)));
    const wClamped = round1(Math.max(2.8, Math.min(4.2, width)));
    // Try seating extensions from 0.45 m down to 0 so stitched spans never clip into an adjacent bridge
    for (const baseExt of [0.45, 0.2, 0.0]) {
      const ext = Math.max(baseExt, (1.6 - rawLen) * 0.5);
      const cand: BridgeData = {
        id: bridgeId,
        x0: round1(pa[0] - ux * ext),
        y0: round1(pa[1] - uy * ext),
        x1: round1(pb[0] + ux * ext),
        y1: round1(pb[1] + uy * ext),
        width: wClamped,
        arch,
        style: 'stone',
      };
      if (overlapsAnyBridge(cand, -1, 0.08) === -1) return cand;
    }
    return null;
  };
  const emitStitchedBridge = (pa: Vec2, pb: Vec2, len: number, width: number): boolean => {
    const cand = tryStitchedBridgeCand(pa, pb, len, width);
    if (!cand) return false;
    cand.id = bridgeId++;
    rawBridges.push(cand);
    return true;
  };
  const stitchComponents = (): void => {
    const parent = Int32Array.from({ length: coords.length }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const unite = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };
    for (const e of finalEdges) unite(e.a, e.b);

    // Spatial hash at 16 m cells to stitch adjacent solid-land components cleanly in O(N)
    const CELL_S = 16;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < coords.length; i += 1) {
      if (!onSolidGround(coords[i][0], coords[i][1])) continue;
      const gx = Math.floor(coords[i][0] / CELL_S);
      const gy = Math.floor(coords[i][1] / CELL_S);
      const key = `${gx},${gy}`;
      let list = grid.get(key);
      if (!list) {
        list = [];
        grid.set(key, list);
      }
      list.push(i);
    }
    for (let i = 0; i < coords.length; i += 1) {
      if (!onSolidGround(coords[i][0], coords[i][1])) continue;
      const gx = Math.floor(coords[i][0] / CELL_S);
      const gy = Math.floor(coords[i][1] / CELL_S);
      let best = -1;
      let bestD = 16;
      let bestDry = false;
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          const bucket = grid.get(`${gx + dx},${gy + dy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (find(i) === find(j)) continue;
            const d = dist(coords[i], coords[j]);
            if (d >= 16) continue;
            const dry = !segmentCrossesUnsupportedWater(coords[i], coords[j], -0.05);
            if (!dry && !tryStitchedBridgeCand(coords[i], coords[j], d, 3.5)) continue;
            if (best === -1 || (dry && !bestDry) || (dry === bestDry && d < bestD)) {
              bestD = d;
              best = j;
              bestDry = dry;
            }
          }
        }
      }
      if (best !== -1) {
        if (!bestDry && !emitStitchedBridge(coords[i], coords[best], bestD, 3.5)) continue;
        finalEdges.push({ a: i, b: best, length: bestD, width: 3.5, kind: bestDry ? 'calle' : 'bridge' });
        unite(i, best);
      }
    }

    // Pass 2: stitch fragmented walking sub-components within the SAME walkable zone, preferring dry
    // land-only links first and emitting real rendered stone bridges for any water crossing (F41).
    const zoneOf = (x: number, y: number): number => {
      if (x > 680 && x < 1180 && y > -1060 && y < -720) return 3; // San Giorgio Maggiore
      if (y < -980 && x < 680) return 2; // Giudecca + Sacca Fisola
      if (x < -1680 && y > -50) return 1; // Tronchetto
      if (y > 900 && x > 500 && x < 1450) return 4; // San Michele
      return 0; // Centro Storico + Santa Marta + Sant'Elena
    };
    const compNodes = new Map<number, number[]>();
    for (let i = 0; i < coords.length; i += 1) {
      if (!onSolidGround(coords[i][0], coords[i][1])) continue;
      const r = find(i);
      let list = compNodes.get(r);
      if (!list) {
        list = [];
        compNodes.set(r, list);
      }
      list.push(i);
    }
    const bigComps = [...compNodes.entries()].filter(([, list]) => list.length >= 6);
    const links: { a: number; b: number; d: number; dry: boolean }[] = [];
    for (let ci = 0; ci < bigComps.length; ci += 1) {
      const listA = bigComps[ci][1];
      for (let cj = ci + 1; cj < bigComps.length; cj += 1) {
        const listB = bigComps[cj][1];
        let bestDryA = -1;
        let bestDryB = -1;
        let bestDryD = Infinity;
        let bestWetA = -1;
        let bestWetB = -1;
        let bestWetD = Infinity;
        for (const a of listA) {
          const za = zoneOf(coords[a][0], coords[a][1]);
          for (const b of listB) {
            if (za !== zoneOf(coords[b][0], coords[b][1])) continue;
            const d = dist(coords[a], coords[b]);
            const maxDry = 140;
            const maxWet = za === 2 ? 75 : 48;
            if (d > maxDry) continue;
            if (d < bestDryD && !segmentCrossesUnsupportedWater(coords[a], coords[b], -0.05)) {
              bestDryD = d;
              bestDryA = a;
              bestDryB = b;
            } else if (d <= maxWet && d < bestWetD && tryStitchedBridgeCand(coords[a], coords[b], d, 3.8)) {
              bestWetD = d;
              bestWetA = a;
              bestWetB = b;
            }
          }
        }
        if (bestDryA !== -1) {
          links.push({ a: bestDryA, b: bestDryB, d: bestDryD, dry: true });
        } else if (bestWetA !== -1) {
          links.push({ a: bestWetA, b: bestWetB, d: bestWetD, dry: false });
        }
      }
    }
    links.sort((u, v) => (u.dry !== v.dry ? (u.dry ? -1 : 1) : u.d - v.d));
    for (const lk of links) {
      if (find(lk.a) === find(lk.b)) continue;
      const wet = segmentCrossesUnsupportedWater(coords[lk.a], coords[lk.b], -0.05);
      if (wet && !emitStitchedBridge(coords[lk.a], coords[lk.b], lk.d, 3.8)) continue;
      finalEdges.push({ a: lk.a, b: lk.b, length: lk.d, width: 3.8, kind: wet ? 'bridge' : 'calle' });
      unite(lk.a, lk.b);
    }
  };
  stitchComponents();

  // ---- Early water-support audit (F41) BEFORE bridge-solid clearance so ALL bridge spans are 100% frozen! ----
  {
    const keepPre = new Uint8Array(finalEdges.length).fill(1);
    const preAdj: number[][] = Array.from({ length: coords.length }, () => []);
    finalEdges.forEach((e, idx) => {
      preAdj[e.a].push(idx);
      preAdj[e.b].push(idx);
    });
    const stillConnPre = (skipIdx: number, start: number, goal: number): boolean => {
      const seen = new Uint8Array(coords.length);
      const q = [start];
      seen[start] = 1;
      let h = 0;
      while (h < q.length) {
        const u = q[h++];
        for (const ei of preAdj[u]) {
          if (ei === skipIdx || !keepPre[ei]) continue;
          const ed = finalEdges[ei];
          const v = ed.a === u ? ed.b : ed.a;
          if (v === goal) return true;
          if (!seen[v]) {
            seen[v] = 1;
            q.push(v);
          }
        }
      }
      return false;
    };
    let preDropped = 0;
    let preExtended = 0;
    let preBridged = 0;
    for (let ei = 0; ei < finalEdges.length; ei += 1) {
      const e = finalEdges[ei];
      const pa = coords[e.a];
      const pb = coords[e.b];
      if (!segmentCrossesUnsupportedWater(pa, pb, -0.05)) continue;
      if (stillConnPre(ei, e.a, e.b)) {
        keepPre[ei] = 0;
        preDropped += 1;
      } else {
        const mx = (pa[0] + pb[0]) * 0.5;
        const my = (pa[1] + pb[1]) * 0.5;
        let coveredByExtend = false;
        for (let bi = canonicalBridges.length; bi < rawBridges.length; bi += 1) {
          const br = rawBridges[bi];
          const bmx = (br.x0 + br.x1) * 0.5;
          const bmy = (br.y0 + br.y1) * 0.5;
          if (Math.hypot(mx - bmx, my - bmy) > Math.max(6, e.length * 0.6)) continue;
          const bdx = br.x1 - br.x0;
          const bdy = br.y1 - br.y0;
          const bLen = Math.hypot(bdx, bdy);
          if (bLen < 1) continue;
          const bux = bdx / bLen;
          const buy = bdy / bLen;
          const pA = (pa[0] - br.x0) * bux + (pa[1] - br.y0) * buy;
          const pB = (pb[0] - br.x0) * bux + (pb[1] - br.y0) * buy;
          const perpA = Math.abs(-(pa[0] - br.x0) * buy + (pa[1] - br.y0) * bux);
          const perpB = Math.abs(-(pb[0] - br.x0) * buy + (pb[1] - br.y0) * bux);
          const maxPerp = Math.max(perpA, perpB);
          if (maxPerp <= Math.min(3.5, br.width * 0.5 + 1.4)) {
            const newMin = Math.min(0, pA - 0.5, pB - 0.5);
            const newMax = Math.max(bLen, pA + 0.5, pB + 0.5);
            if (newMax - newMin <= bLen + 6.0) {
              const oX0 = br.x0, oY0 = br.y0, oX1 = br.x1, oY1 = br.y1, oW = br.width;
              br.x0 = round1(oX0 + bux * newMin);
              br.y0 = round1(oY0 + buy * newMin);
              br.x1 = round1(oX0 + bux * newMax);
              br.y1 = round1(oY0 + buy * newMax);
              br.width = round1(Math.max(oW, maxPerp * 2 + 0.4));
              if (overlapsAnyBridge(br, bi, 0.05) === -1 && !segmentCrossesUnsupportedWater(pa, pb, -0.05)) {
                coveredByExtend = true;
                preExtended += 1;
                break;
              }
              br.x0 = oX0; br.y0 = oY0; br.x1 = oX1; br.y1 = oY1; br.width = oW;
            }
          }
        }
        if (!coveredByExtend) {
          if (emitStitchedBridge(pa, pb, e.length, Math.max(3.2, e.width))) {
            e.kind = 'bridge';
            preBridged += 1;
          } else {
            keepPre[ei] = 0;
            preDropped += 1;
          }
        }
      }
    }
    const keptPre = finalEdges.filter((_, idx) => keepPre[idx] === 1);
    finalEdges.length = 0;
    for (const e of keptPre) finalEdges.push(e);
    if (preDropped > 0 || preExtended > 0 || preBridged > 0) {
      log(`streets pre-pass water-support audit: dropped ${preDropped}, extended ${preExtended} spans, added ${preBridged} footbridges`);
    }
  }

  // Record pre-post-pass connected components so the bridge-solid post-pass NEVER splits any previously connected bank (R19)!
  const preNodesCount = coords.length;
  const preParent = Int32Array.from({ length: preNodesCount }, (_, i) => i);
  const preFind = (x: number): number => {
    while (preParent[x] !== x) {
      preParent[x] = preParent[preParent[x]];
      x = preParent[x];
    }
    return x;
  };
  for (const e of finalEdges) {
    const ra = preFind(e.a);
    const rb = preFind(e.b);
    if (ra !== rb) preParent[ra] = rb;
  }

  // ---- Post-pass: clear ground walking nodes & edges from all 3D low bridge solids (R17/R19) ----
  // Runs AFTER all bridge geometries are frozen so zero ground nodes or edges ever sit inside any final bridge slab,
  // and preserves 100% of pre-post-pass graph connectivity (zero disconnected banks like Guglie!).
  const bldgBoxesEarly = buildings.map((b) => makePolyBox(b.poly, b.holes ?? []));
  const inAnyBldgEarly = (x: number, y: number): boolean => {
    for (let i = 0; i < bldgBoxesEarly.length; i += 1) {
      if (inPolyBox(x, y, bldgBoxesEarly[i])) return true;
    }
    return false;
  };
  // How deep a point lies inside a building: its distance to the nearest ring (outer or courtyard) of the footprint
  // that contains it, 0 outside every footprint. Footprints are found through a 20 m grid.
  const BLDG_CELL = 20;
  const bldgGridEarly = new Map<string, number[]>();
  for (let i = 0; i < bldgBoxesEarly.length; i += 1) {
    const b = bldgBoxesEarly[i];
    for (let gx = Math.floor(b.minX / BLDG_CELL); gx <= Math.floor(b.maxX / BLDG_CELL); gx += 1) {
      for (let gy = Math.floor(b.minY / BLDG_CELL); gy <= Math.floor(b.maxY / BLDG_CELL); gy += 1) {
        const k = `${gx},${gy}`;
        let list = bldgGridEarly.get(k);
        if (!list) bldgGridEarly.set(k, (list = []));
        list.push(i);
      }
    }
  }
  const ringDistance = (x: number, y: number, ring: readonly number[]): number => {
    let best = Infinity;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const ax = ring[j];
      const ay = ring[j + 1];
      const dx = ring[i] - ax;
      const dy = ring[i + 1] - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(x - (ax + dx * t), y - (ay + dy * t)));
    }
    return best;
  };
  const bldgDepthAt = (x: number, y: number): number => {
    for (const i of bldgGridEarly.get(`${Math.floor(x / BLDG_CELL)},${Math.floor(y / BLDG_CELL)}`) ?? []) {
      const b = bldgBoxesEarly[i];
      if (!inPolyBox(x, y, b)) continue;
      let d = ringDistance(x, y, b.outer);
      for (const h of b.holes) d = Math.min(d, ringDistance(x, y, h));
      return d;
    }
    return 0;
  };
  const bGeoms = rawBridges.map((br) => {
    const dx = br.x1 - br.x0;
    const dy = br.y1 - br.y0;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;
    const outerHW = br.style === 'accademia' ? br.width * 0.5 + 0.04 : br.width * 0.5;
    const deckThick = br.style === 'rialto' ? 1.05 : 0.44;
    const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
    const segs =
      br.style === 'rialto'
        ? 16
        : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
          ? 12
          : 6;
    const padMax = outerHW + 0.6;
    return {
      br,
      dx,
      dy,
      len,
      ux,
      uy,
      nx,
      ny,
      outerHW,
      deckThick,
      baseZ,
      segs,
      minX: Math.min(br.x0, br.x1) - padMax,
      maxX: Math.max(br.x0, br.x1) + padMax,
      minY: Math.min(br.y0, br.y1) - padMax,
      maxY: Math.max(br.y0, br.y1) + padMax,
    };
  });
  const bDeckZ = (bg: (typeof bGeoms)[number], proj: number): number => {
    const u = Math.max(0, Math.min(1, proj / bg.len));
    const f = u * bg.segs;
    const i0 = Math.min(bg.segs - 1, Math.floor(f));
    const frac = f - i0;
    const z0 = bg.baseZ + 0.25 + bridgeArchOffset(i0 / bg.segs, bg.br.arch);
    const z1 = bg.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / bg.segs, bg.br.arch);
    return z0 + (z1 - z0) * frac;
  };
  const hitLowBridgeAt = (x: number, y: number, padPerp = 0.34, padProj = 0.06, skipIdx = -1): number => {
    const gz = elevationAt(x, y);
    for (let bi = 0; bi < bGeoms.length; bi += 1) {
      if (bi === skipIdx) continue;
      const bg = bGeoms[bi];
      if (bg.len < 1.0) continue;
      if (x < bg.minX || x > bg.maxX || y < bg.minY || y > bg.maxY) continue;
      const proj = ((x - bg.br.x0) * bg.dx + (y - bg.br.y0) * bg.dy) / bg.len;
      if (proj < -padProj || proj > bg.len + padProj) continue;
      const perp = Math.abs(-(x - bg.br.x0) * bg.dy + (y - bg.br.y0) * bg.dx) / bg.len;
      if (perp > bg.outerHW + padPerp) continue;
      if (bDeckZ(bg, proj) - bg.deckThick < gz + 2.15) return bi;
    }
    return -1;
  };
  const hitLowBridgeSeg = (pa: Vec2, pb: Vec2, padPerp = 0.30, padProj = 0.05, skipIdx = -1): number => {
    const len = dist(pa, pb);
    const steps = Math.max(4, Math.ceil(len / 0.25));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const qx = pa[0] + (pb[0] - pa[0]) * t;
      const qy = pa[1] + (pb[1] - pa[1]) * t;
      const hit = hitLowBridgeAt(qx, qy, padPerp, padProj, skipIdx);
      if (hit !== -1) return hit;
      // Even when departing an abutment of `skipIdx`, NEVER re-enter `skipIdx`'s own interior slab!
      if (skipIdx !== -1 && s > 0 && s < steps) {
        const bg = bGeoms[skipIdx];
        if (bg.len >= 1.0 && qx >= bg.minX && qx <= bg.maxX && qy >= bg.minY && qy <= bg.maxY) {
          const proj = ((qx - bg.br.x0) * bg.dx + (qy - bg.br.y0) * bg.dy) / bg.len;
          if (proj > 0.04 && proj < bg.len - 0.04) {
            const perp = Math.abs(-(qx - bg.br.x0) * bg.dy + (qy - bg.br.y0) * bg.dx) / bg.len;
            if (perp < bg.outerHW + 0.05 && bDeckZ(bg, proj) - bg.deckThick < elevationAt(qx, qy) + 2.15) {
              return skipIdx;
            }
          }
        }
      }
    }
    return -1;
  };

  // 1. Give every rendered bridge dedicated exact abutment end nodes + collinear outward landing nodes
  const bridgeEndNodeSet = new Set<number>();
  const protectedPostNodes = new Set<number>();
  const edgeKeyOf = (u: number, v: number): string => (u < v ? `${u}:${v}` : `${v}:${u}`);
  const bEnd0 = new Int32Array(bGeoms.length).fill(-1);
  const bEnd1 = new Int32Array(bGeoms.length).fill(-1);
  const bLand0 = new Int32Array(bGeoms.length).fill(-1);
  const bLand1 = new Int32Array(bGeoms.length).fill(-1);

  const pushRawNode = (pt: Vec2, reuseClearR = 0, fromPt?: Vec2, skipBi = -1): number => {
    const qx = round1(pt[0]);
    const qy = round1(pt[1]);
    if (reuseClearR > 0) {
      for (let i = coords.length - 1; i >= 0; i -= 1) {
        if (bridgeEndNodeSet.has(i)) continue;
        if (Math.hypot(coords[i][0] - qx, coords[i][1] - qy) <= reuseClearR) {
          if (hitLowBridgeAt(coords[i][0], coords[i][1], 0.34, 0.34) !== -1) continue;
          if (
            fromPt &&
            (segmentCrossesUnsupportedWater(fromPt, coords[i], -0.05) ||
              hitLowBridgeSeg(fromPt, coords[i], 0.30, 0.05, skipBi) !== -1)
          ) {
            continue;
          }
          return i;
        }
      }
    }
    const idx = coords.length;
    coords.push([qx, qy]);
    return idx;
  };
  const pickOutwardLanding = (bi: number, ex: number, ey: number, ox: number, oy: number): Vec2 | null => {
    const nx = -oy;
    const ny = ox;
    for (const dOut of [0.75, 1.0, 1.35, 1.75, 2.25, 0.55]) {
      const cx = round1(ex + ox * dOut);
      const cy = round1(ey + oy * dOut);
      if (
        onSolidGround(cx, cy) &&
        !inAnyBldgEarly(cx, cy) &&
        hitLowBridgeAt(cx, cy, 0.34, 0.34) === -1 &&
        !segmentCrossesUnsupportedWater([ex, ey], [cx, cy], -0.05) &&
        hitLowBridgeSeg([ex, ey], [cx, cy], 0.30, 0.05, bi) === -1
      ) {
        return [cx, cy];
      }
    }
    for (const dOut of [0.75, 1.05, 1.45, 1.9, 2.4, 0.55, 3.0]) {
      for (const lat of [0, 0.3, -0.3, 0.65, -0.65, 1.0, -1.0, 1.6, -1.6, 2.4, -2.4]) {
        const cx = round1(ex + ox * dOut + nx * lat);
        const cy = round1(ey + oy * dOut + ny * lat);
        if (
          onSolidGround(cx, cy) &&
          hitLowBridgeAt(cx, cy, 0.34, 0.34) === -1 &&
          !segmentCrossesUnsupportedWater([ex, ey], [cx, cy], -0.10) &&
          hitLowBridgeSeg([ex, ey], [cx, cy], 0.30, 0.05, bi) === -1
        ) {
          return [cx, cy];
        }
      }
    }
    return null;
  };

  for (let bi = 0; bi < bGeoms.length; bi += 1) {
    const bg = bGeoms[bi];
    const e0 = pushRawNode([bg.br.x0, bg.br.y0]);
    const e1 = pushRawNode([bg.br.x1, bg.br.y1]);
    bEnd0[bi] = e0;
    bEnd1[bi] = e1;
    bridgeEndNodeSet.add(e0);
    bridgeEndNodeSet.add(e1);
    const l0Pt = pickOutwardLanding(bi, bg.br.x0, bg.br.y0, -bg.ux, -bg.uy);
    const l1Pt = pickOutwardLanding(bi, bg.br.x1, bg.br.y1, bg.ux, bg.uy);
    bLand0[bi] = l0Pt ? pushRawNode(l0Pt, 1.1, [bg.br.x0, bg.br.y0], bi) : e0;
    bLand1[bi] = l1Pt ? pushRawNode(l1Pt, 1.1, [bg.br.x1, bg.br.y1], bi) : e1;
    protectedPostNodes.add(bLand0[bi]);
    protectedPostNodes.add(bLand1[bi]);
  }

  // Map every old bridge-kind edge to its owning `bGeoms[bi]`, rewiring its former endpoint nodes onto `bLand0`/`bLand1`
  const matchBridgeForEdge = (pa: Vec2, pb: Vec2): number => {
    const mx = (pa[0] + pb[0]) * 0.5;
    const my = (pa[1] + pb[1]) * 0.5;
    let best = -1;
    let bestScore = Infinity;
    for (let bi = 0; bi < bGeoms.length; bi += 1) {
      const bg = bGeoms[bi];
      const u = ((mx - bg.br.x0) * bg.ux + (my - bg.br.y0) * bg.uy) / bg.len;
      if (u < -0.15 || u > 1.15) continue;
      const perp = Math.abs(-(mx - bg.br.x0) * bg.uy + (my - bg.br.y0) * bg.ux);
      if (perp > bg.outerHW + 2.5) continue;
      const sc = perp + Math.abs(u - 0.5) * 2.0;
      if (sc < bestScore) {
        bestScore = sc;
        best = bi;
      }
    }
    return best;
  };

  const oldEndToLanding = new Map<number, number>();
  const postEdges: RawEdge[] = [];
  const postEdgeSet = new Set<string>();
  const pushPostEdge = (a: number, b: number, width: number, kind: StreetKind): void => {
    if (a === b) return;
    const d = dist(coords[a], coords[b]);
    if (d < 0.1) return;
    const key = edgeKeyOf(a, b);
    if (postEdgeSet.has(key)) return;
    postEdgeSet.add(key);
    postEdges.push({ a: Math.min(a, b), b: Math.max(a, b), length: Math.max(0.8, d), width, kind });
  };

  // Emit all canonical bridge spans & straight outward approaches
  for (let bi = 0; bi < bGeoms.length; bi += 1) {
    const bg = bGeoms[bi];
    pushPostEdge(bEnd0[bi], bEnd1[bi], bg.br.width, 'bridge');
    if (bLand0[bi] !== bEnd0[bi]) pushPostEdge(bEnd0[bi], bLand0[bi], Math.min(3.6, bg.br.width), 'calle');
    if (bLand1[bi] !== bEnd1[bi]) pushPostEdge(bEnd1[bi], bLand1[bi], Math.min(3.6, bg.br.width), 'calle');
  }

  // Record old bridge-edge endpoints that sat right on bridge abutments so their non-bridge neighbors rewire cleanly onto `bLand`
  const bridgeReplacedEdges: RawEdge[] = [];
  for (const e of finalEdges) {
    if (e.kind === 'bridge') {
      const bi = matchBridgeForEdge(coords[e.a], coords[e.b]);
      if (bi !== -1) {
        const bg = bGeoms[bi];
        const da0 = dist(coords[e.a], [bg.br.x0, bg.br.y0]);
        const da1 = dist(coords[e.a], [bg.br.x1, bg.br.y1]);
        const db0 = dist(coords[e.b], [bg.br.x0, bg.br.y0]);
        const db1 = dist(coords[e.b], [bg.br.x1, bg.br.y1]);
        const aTo0 = da0 + db1 <= da1 + db0;
        const landA = aTo0 ? bLand0[bi] : bLand1[bi];
        const landB = aTo0 ? bLand1[bi] : bLand0[bi];
        if (da0 < 0.6 || da1 < 0.6) oldEndToLanding.set(e.a, landA);
        else bridgeReplacedEdges.push({ a: e.a, b: landA, length: dist(coords[e.a], coords[landA]), width: 3.6, kind: 'calle' });
        if (db0 < 0.6 || db1 < 0.6) oldEndToLanding.set(e.b, landB);
        else bridgeReplacedEdges.push({ a: e.b, b: landB, length: dist(coords[e.b], coords[landB]), width: 3.6, kind: 'calle' });
        continue;
      }
      postEdges.push(e);
      postEdgeSet.add(edgeKeyOf(e.a, e.b));
    }
  }

  // 2. Evict every non-bridge ground node sitting inside any low bridge solid onto the closest clear dry point
  const groundCandidates: RawEdge[] = [];
  for (const e of finalEdges) {
    if (e.kind === 'bridge') continue;
    const na = oldEndToLanding.get(e.a) ?? e.a;
    const nb = oldEndToLanding.get(e.b) ?? e.b;
    if (na === nb) continue;
    groundCandidates.push({ a: na, b: nb, length: dist(coords[na], coords[nb]), width: e.width, kind: e.kind });
  }
  for (const e of bridgeReplacedEdges) {
    const na = oldEndToLanding.get(e.a) ?? e.a;
    const nb = oldEndToLanding.get(e.b) ?? e.b;
    if (na !== nb) groundCandidates.push({ a: na, b: nb, length: dist(coords[na], coords[nb]), width: e.width, kind: e.kind });
  }

  const evictedTo = new Map<number, number>();
  for (let i = 0; i < coords.length; i += 1) {
    if (bridgeEndNodeSet.has(i) || oldEndToLanding.has(i)) continue;
    const hitBi = hitLowBridgeAt(coords[i][0], coords[i][1], 0.34, 0.08);
    if (hitBi === -1) continue;
    const [ox, oy] = coords[i];
    let bestPt: Vec2 | null = null;
    searchEvict: for (const preferNoBldg of [true, false]) {
      for (const r of [0.45, 0.85, 1.3, 1.85, 2.5, 3.3, 4.3, 5.5]) {
        for (let a = 0; a < 16; a += 1) {
          const ang = (a / 16) * Math.PI * 2;
          const nx = round1(ox + Math.cos(ang) * r);
          const ny = round1(oy + Math.sin(ang) * r);
          if (!onSolidGround(nx, ny)) continue;
          if (preferNoBldg && inAnyBldgEarly(nx, ny)) continue;
          if (hitLowBridgeAt(nx, ny, 0.38, 0.14) !== -1) continue;
          bestPt = [nx, ny];
          break searchEvict;
        }
      }
    }
    if (bestPt) {
      coords[i] = bestPt;
    } else {
      // Snap onto the closer clear landing node of the colliding bridge
      const d0 = dist(coords[i], coords[bLand0[hitBi]]);
      const d1 = dist(coords[i], coords[bLand1[hitBi]]);
      evictedTo.set(i, d0 <= d1 ? bLand0[hitBi] : bLand1[hitBi]);
    }
  }

  // 3. Separate clear ground edges from bridge-piercing ground edges, then reroute cut edges cleanly around abutments!
  const blockedGround: RawEdge[] = [];
  for (const e of groundCandidates) {
    const a = evictedTo.get(e.a) ?? e.a;
    const b = evictedTo.get(e.b) ?? e.b;
    if (a === b) continue;
    if (segmentCrossesUnsupportedWater(coords[a], coords[b], -0.05)) {
      blockedGround.push({ ...e, a, b });
      continue;
    }
    if (hitLowBridgeSeg(coords[a], coords[b], 0.30, 0.05) !== -1) {
      blockedGround.push({ ...e, a, b });
      continue;
    }
    pushPostEdge(a, b, e.width, e.kind);
  }

  // Helper to route a single clear 1-hop or 2-hop bypass around bridge `bi`
  const tryElbowLink = (u: number, v: number, bi: number, width: number, kind: StreetKind): boolean => {
    if (u === v) return true;
    if (!segmentCrossesUnsupportedWater(coords[u], coords[v], -0.05) && hitLowBridgeSeg(coords[u], coords[v], 0.30, 0.05) === -1) {
      pushPostEdge(u, v, width, kind);
      return true;
    }
    const bg = bGeoms[bi];
    const cands: Vec2[] = [];
    for (const endSign of [-1, 1]) {
      const ex = endSign === -1 ? bg.br.x0 : bg.br.x1;
      const ey = endSign === -1 ? bg.br.y0 : bg.br.y1;
      const ox = endSign === -1 ? -bg.ux : bg.ux;
      const oy = endSign === -1 ? -bg.uy : bg.uy;
      for (const dOut of [0.85, 1.5, 2.3, 3.2]) {
        cands.push([round1(ex + ox * dOut), round1(ey + oy * dOut)]);
        for (const latSign of [1, -1]) {
          cands.push([
            round1(ex + ox * dOut + bg.nx * latSign * (bg.outerHW + 0.75)),
            round1(ey + oy * dOut + bg.ny * latSign * (bg.outerHW + 0.75)),
          ]);
        }
      }
    }
    let bestPt: Vec2 | null = null;
    let bestLen = Infinity;
    for (const pt of cands) {
      if (!onSolidGround(pt[0], pt[1]) || hitLowBridgeAt(pt[0], pt[1], 0.34, 0.12) !== -1) continue;
      const total = dist(coords[u], pt) + dist(pt, coords[v]);
      if (total >= bestLen || total > dist(coords[u], coords[v]) + 24) continue;
      if (segmentCrossesUnsupportedWater(coords[u], pt, -0.05) || segmentCrossesUnsupportedWater(pt, coords[v], -0.05)) continue;
      if (hitLowBridgeSeg(coords[u], pt, 0.30, 0.05) !== -1 || hitLowBridgeSeg(pt, coords[v], 0.30, 0.05) !== -1) continue;
      bestLen = total;
      bestPt = pt;
    }
    if (bestPt) {
      const mid = pushRawNode(bestPt, 0.65);
      protectedPostNodes.add(mid);
      pushPostEdge(u, mid, width, kind);
      pushPostEdge(mid, v, width, kind);
      return true;
    }
    return false;
  };

  // Track connectivity with Union-Find over clear edges so redundant chords are simply dropped and cut edges reroute cleanly
  const ufParent: number[] = Array.from({ length: coords.length + blockedGround.length * 3 + 64 }, (_, i) => i);
  const ufFind = (x: number): number => {
    while (ufParent.length <= x) ufParent.push(ufParent.length);
    while (ufParent[x] !== x) {
      ufParent[x] = ufParent[ufParent[x]];
      x = ufParent[x];
    }
    return x;
  };
  const ufUnite = (a: number, b: number): void => {
    const ra = ufFind(a);
    const rb = ufFind(b);
    if (ra !== rb) ufParent[ra] = rb;
  };
  for (const e of postEdges) ufUnite(e.a, e.b);

  let reroutedBridgeEdges = 0;
  let droppedBridgeEdges = 0;
  for (const e of blockedGround) {
    if (ufFind(e.a) === ufFind(e.b)) {
      droppedBridgeEdges += 1;
      continue;
    }
    const bi = hitLowBridgeSeg(coords[e.a], coords[e.b], 0.30, 0.05);
    if (bi !== -1) {
      const bg = bGeoms[bi];
      const pA = ((coords[e.a][0] - bg.br.x0) * bg.dx + (coords[e.a][1] - bg.br.y0) * bg.dy) / bg.len;
      const pB = ((coords[e.b][0] - bg.br.x0) * bg.dx + (coords[e.b][1] - bg.br.y0) * bg.dy) / bg.len;
      const oppSides = (pA < bg.len * 0.5) !== (pB < bg.len * 0.5);
      if (oppSides) {
        const lA = pA < bg.len * 0.5 ? bLand0[bi] : bLand1[bi];
        const lB = pA < bg.len * 0.5 ? bLand1[bi] : bLand0[bi];
        const okA = tryElbowLink(e.a, lA, bi, e.width, e.kind);
        const okB = tryElbowLink(e.b, lB, bi, e.width, e.kind);
        if (okA) ufUnite(e.a, lA);
        if (okB) ufUnite(e.b, lB);
        if (okA || okB) {
          reroutedBridgeEdges += 1;
          continue;
        }
      } else {
        if (tryElbowLink(e.a, e.b, bi, e.width, e.kind)) {
          ufUnite(e.a, e.b);
          reroutedBridgeEdges += 1;
          continue;
        }
        // Fallback: route both endpoints to the closer bridge landing node
        const land = (pA + pB) * 0.5 < bg.len * 0.5 ? bLand0[bi] : bLand1[bi];
        const okA = tryElbowLink(e.a, land, bi, e.width, e.kind);
        const okB = tryElbowLink(e.b, land, bi, e.width, e.kind);
        if (okA) ufUnite(e.a, land);
        if (okB) ufUnite(e.b, land);
        if (okA || okB) {
          reroutedBridgeEdges += 1;
          continue;
        }
      }
    }
    droppedBridgeEdges += 1;
  }

  // Ensure every bridge landing node connects to its nearest clear street node on that bank if still isolated
  const dryGrid = new Map<string, number[]>();
  for (let i = 0; i < coords.length; i += 1) {
    if (bridgeEndNodeSet.has(i) || oldEndToLanding.has(i)) continue;
    if (!onSolidGround(coords[i][0], coords[i][1])) continue;
    if (hitLowBridgeAt(coords[i][0], coords[i][1], 0.34, 0.08) !== -1) continue;
    const key = `${Math.floor(coords[i][0] / 18)},${Math.floor(coords[i][1] / 18)}`;
    let list = dryGrid.get(key);
    if (!list) {
      list = [];
      dryGrid.set(key, list);
    }
    list.push(i);
  }
  const landDeg = new Int32Array(coords.length);
  for (const e of postEdges) {
    landDeg[e.a] += 1;
    landDeg[e.b] += 1;
  }
  for (let bi = 0; bi < bGeoms.length; bi += 1) {
    for (const ln of [bLand0[bi], bLand1[bi]]) {
      if (landDeg[ln] >= 2) continue;
      const gx = Math.floor(coords[ln][0] / 18);
      const gy = Math.floor(coords[ln][1] / 18);
      let best = -1;
      let bestD = 22;
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          const list = dryGrid.get(`${gx + dx},${gy + dy}`);
          if (!list) continue;
          for (const cand of list) {
            if (cand === ln || cand === bEnd0[bi] || cand === bEnd1[bi]) continue;
            const d = dist(coords[ln], coords[cand]);
            if (d >= bestD) continue;
            if (segmentCrossesUnsupportedWater(coords[ln], coords[cand], -0.05)) continue;
            if (hitLowBridgeSeg(coords[ln], coords[cand], 0.30, 0.05) !== -1) continue;
            bestD = d;
            best = cand;
          }
        }
      }
      if (best !== -1) {
        pushPostEdge(ln, best, 3.6, 'calle');
        ufUnite(ln, best);
      }
    }
  }

  // Guaranteed connectivity preservation (R19): reconnect EVERY endpoint pair or bank split by blockedGround
  // via clear bridge-free dry paths (direct, 1-bend dry elbow, or shortest bank-to-bank clear link) so ZERO
  // previously connected destinations (like Santa Lucia -> Guglie) ever disconnect!
  const tryClearBridgeFreePath = (u: number, v: number, width: number, kind: StreetKind, skipBi = -1): boolean => {
    const pu = coords[u];
    const pv = coords[v];
    if (!segmentCrossesUnsupportedWater(pu, pv, -0.10) && hitLowBridgeSeg(pu, pv, 0.30, 0.05, skipBi) === -1) {
      pushPostEdge(u, v, width, kind);
      ufUnite(u, v);
      return true;
    }
    const dx = pv[0] - pu[0];
    const dy = pv[1] - pu[1];
    const d = Math.hypot(dx, dy);
    if (d < 0.2 || d > 45) return false;
    const ux = dx / d;
    const uy = dy / d;
    const nx = -uy;
    const ny = ux;
    // Try single-waypoint clear elbows offset laterally or along-segment around any blocking bridge abutment
    for (const frac of [0.5, 0.3, 0.7, 0.15, 0.85, 0.0, 1.0]) {
      const bx = pu[0] + dx * frac;
      const by = pu[1] + dy * frac;
      for (const off of [1.2, -1.2, 2.4, -2.4, 3.8, -3.8, 5.5, -5.5, 7.5, -7.5, 10.0, -10.0]) {
        const cx = round1(bx + nx * off);
        const cy = round1(by + ny * off);
        if (!onSolidGround(cx, cy) || inAnyBldgEarly(cx, cy)) continue;
        if (hitLowBridgeAt(cx, cy, 0.34, 0.08) !== -1) continue;
        if (
          !segmentCrossesUnsupportedWater(pu, [cx, cy], -0.10) &&
          !segmentCrossesUnsupportedWater([cx, cy], pv, -0.10) &&
          hitLowBridgeSeg(pu, [cx, cy], 0.30, 0.05, skipBi) === -1 &&
          hitLowBridgeSeg([cx, cy], pv, 0.30, 0.05, skipBi) === -1
        ) {
          const mid = pushRawNode([cx, cy], 1.1);
          protectedPostNodes.add(mid);
          pushPostEdge(u, mid, width, kind);
          pushPostEdge(mid, v, width, kind);
          ufUnite(u, mid);
          ufUnite(mid, v);
          return true;
        }
      }
    }
    return false;
  };

  // First pass: retry any blockedGround edge whose endpoints are still disconnected, including via bridge landings
  let healedPairs = 0;
  for (const e of blockedGround) {
    if (ufFind(e.a) === ufFind(e.b)) continue;
    const bi = hitLowBridgeSeg(coords[e.a], coords[e.b], 0.30, 0.05);
    if (bi !== -1) {
      const bg = bGeoms[bi];
      const pA = ((coords[e.a][0] - bg.br.x0) * bg.dx + (coords[e.a][1] - bg.br.y0) * bg.dy) / bg.len;
      const pB = ((coords[e.b][0] - bg.br.x0) * bg.dx + (coords[e.b][1] - bg.br.y0) * bg.dy) / bg.len;
      const lA = pA < bg.len * 0.5 ? bLand0[bi] : bLand1[bi];
      const lB = pB < bg.len * 0.5 ? bLand0[bi] : bLand1[bi];
      if (ufFind(e.a) !== ufFind(lA)) tryClearBridgeFreePath(e.a, lA, e.width, e.kind);
      if (ufFind(e.b) !== ufFind(lB)) tryClearBridgeFreePath(e.b, lB, e.width, e.kind);
      if (ufFind(e.a) === ufFind(e.b)) {
        healedPairs += 1;
        continue;
      }
    }
    if (tryClearBridgeFreePath(e.a, e.b, e.width, e.kind)) {
      healedPairs += 1;
    }
  }

  // Second pass: if ANY pre-post-pass connected component was split into multiple post-pass components,
  // merge them iteratively via the shortest bridge-solid-clear, water-clear dry link (direct or 1-bend elbow)!
  const activeDryNodes: number[] = [];
  const degNow = new Int32Array(coords.length);
  for (const e of postEdges) {
    degNow[e.a] += 1;
    degNow[e.b] += 1;
  }
  for (let i = 0; i < preNodesCount; i += 1) {
    if (degNow[i] === 0 || bridgeEndNodeSet.has(i) || oldEndToLanding.has(i)) continue;
    if (!onSolidGround(coords[i][0], coords[i][1])) continue;
    if (hitLowBridgeAt(coords[i][0], coords[i][1], 0.34, 0.08) !== -1) continue;
    activeDryNodes.push(i);
  }
  // Also include all bridge landing nodes (even when a landing fell back to bEnd) so split banks can attach cleanly!
  const landingBridgeOf = new Map<number, number>();
  for (let bi = 0; bi < bGeoms.length; bi += 1) {
    for (const ln of [bLand0[bi], bLand1[bi]]) {
      if (!landingBridgeOf.has(ln)) {
        landingBridgeOf.set(ln, bi);
        activeDryNodes.push(ln);
      }
    }
  }
  const byPreRoot = new Map<number, number[]>();
  for (const n of activeDryNodes) {
    const pr = n < preNodesCount ? preFind(n) : -1;
    if (pr === -1) continue;
    let list = byPreRoot.get(pr);
    if (!list) {
      list = [];
      byPreRoot.set(pr, list);
    }
    list.push(n);
  }
  // Map landing nodes into the preRoot of their adjacent non-bridge nodes (or dominant preRoot)
  let healedComps = 0;
  for (const [, preNodes] of byPreRoot) {
    if (preNodes.length < 2) continue;
    for (let iter = 0; iter < 32; iter += 1) {
      const subComps = new Map<number, number[]>();
      for (const n of preNodes) {
        const r = ufFind(n);
        let list = subComps.get(r);
        if (!list) {
          list = [];
          subComps.set(r, list);
        }
        list.push(n);
      }
      if (subComps.size <= 1) break;
      // Pick the largest sub-component as target and reconnect every smaller split component to it
      let mainRoot = -1;
      let mainSize = -1;
      for (const [r, list] of subComps) {
        if (list.length > mainSize) {
          mainSize = list.length;
          mainRoot = r;
        }
      }
      // Build spatial grid of all dry/landing nodes currently in mainRoot
      const mainGrid = new Map<string, number[]>();
      for (const n of activeDryNodes) {
        if (ufFind(n) !== mainRoot) continue;
        const key = `${Math.floor(coords[n][0] / 24)},${Math.floor(coords[n][1] / 24)}`;
        let list = mainGrid.get(key);
        if (!list) {
          list = [];
          mainGrid.set(key, list);
        }
        list.push(n);
      }
      let mergedAny = false;
      for (const [r, list] of subComps) {
        if (r === mainRoot) continue;
        const candsPairs: { u: number; v: number; d: number; sk: number; direct: boolean; isEnd: boolean }[] = [];
        for (const u of list) {
          const gx = Math.floor(coords[u][0] / 24);
          const gy = Math.floor(coords[u][1] / 24);
          for (let dx = -2; dx <= 2; dx += 1) {
            for (let dy = -2; dy <= 2; dy += 1) {
              const cands = mainGrid.get(`${gx + dx},${gy + dy}`);
              if (!cands) continue;
              for (const v of cands) {
                const d = dist(coords[u], coords[v]);
                if (d >= 42) continue;
                const sk = landingBridgeOf.get(v) ?? landingBridgeOf.get(u) ?? -1;
                const direct =
                  !segmentCrossesUnsupportedWater(coords[u], coords[v], -0.10) &&
                  hitLowBridgeSeg(coords[u], coords[v], 0.30, 0.05, sk) === -1;
                const isEnd = bridgeEndNodeSet.has(u) || bridgeEndNodeSet.has(v);
                candsPairs.push({ u, v, d, sk, direct, isEnd });
              }
            }
          }
        }
        candsPairs.sort((a, b) => {
          if (a.direct !== b.direct) return a.direct ? -1 : 1;
          if (a.isEnd !== b.isEnd) return a.isEnd ? 1 : -1;
          return a.d - b.d;
        });
        const lim = Math.min(20, candsPairs.length);
        for (let ci = 0; ci < lim; ci += 1) {
          const cp = candsPairs[ci];
          if (cp.direct) {
            pushPostEdge(cp.u, cp.v, 3.4, 'calle');
            ufUnite(cp.u, cp.v);
            healedComps += 1;
            mergedAny = true;
            break;
          }
          if (tryClearBridgeFreePath(cp.u, cp.v, 3.4, 'calle', cp.sk)) {
            healedComps += 1;
            mergedAny = true;
            break;
          }
        }
      }
      if (!mergedAny) break;
    }
  }
  if (healedPairs > 0 || healedComps > 0) {
    log(`streets bridge-solid connectivity healer: reconnected ${healedPairs} blocked pairs, ${healedComps} split components`);
  }

  // Join every bridge landing to its own bank's street network. The steps above attach a landing to the nearest
  // coordinate, which is often an orphan left by a dropped segment or a fragment cut off by a canal, and nothing
  // checked that the landing reaches its bank: 259 of 482 bridge edges led into a piece of fewer than 60 nodes (the
  // Rialto's far landing reached 3), so walkers took kilometre detours. For each side of each crossing that reaches
  // fewer than JOIN_BANK nodes without the bridge, link the closest pair (node of that piece, node that does reach
  // JOIN_BANK nodes without the bridge) over solid ground only, so the link cannot cross a canal to the other bank or
  // run under a span, clear of every low bridge slab, directly or through one elbow waypoint off any building. A link
  // with no point more than JOIN_BLDG_DEPTH inside a building's footprint is preferred: it may follow a calle whose
  // mapped outlines overlap its middle line, but it does not cut across a block. Taking the closest pair alone, 75
  // links cut through buildings (one ran 42 m inside a single building) until review round 0 of Work Unit 3 found it.
  // With the preference, 36 of the 170 joined sides still cut through a building, because no clear pair lies within
  // JOIN_MAX_D. `test/walk-net.test.ts` pins how far walkable streets run inside buildings, so the builder cannot add
  // more.
  const JOIN_BANK = 60;
  const JOIN_MAX_D = 45;
  const JOIN_BLDG_DEPTH = 1.0;
  {
    const jAdj: number[][] = Array.from({ length: coords.length }, () => []);
    const addAdj = (a: number, b: number): void => {
      while (jAdj.length <= Math.max(a, b)) jAdj.push([]);
      jAdj[a].push(b);
      jAdj[b].push(a);
    };
    for (const e of postEdges) addAdj(e.a, e.b);
    let synced = postEdges.length;
    const sync = (): void => {
      for (; synced < postEdges.length; synced += 1) addAdj(postEdges[synced].a, postEdges[synced].b);
    };
    /** Nodes reachable from `start` without the crossing A-B, up to `cap` of them. */
    const reachSet = (start: number, A: number, B: number, cap: number): Set<number> => {
      const seen = new Set<number>([start]);
      const queue = [start];
      for (let h = 0; h < queue.length && seen.size < cap; h += 1) {
        const u = queue[h];
        for (const v of jAdj[u]) {
          if ((u === A && v === B) || (u === B && v === A) || seen.has(v)) continue;
          seen.add(v);
          queue.push(v);
        }
      }
      return seen;
    };
    // A link leaving the bridge's own abutment (skipBi = that bridge) may start on its deck and step off its foot.
    const clearOfBuildings = (pa: Vec2, pb: Vec2): boolean => {
      const steps = Math.max(2, Math.ceil(dist(pa, pb) / 0.25));
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        if (bldgDepthAt(pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t) > JOIN_BLDG_DEPTH) return false;
      }
      return true;
    };
    const clearLink = (pa: Vec2, pb: Vec2, skipBi: number, avoidBuildings: boolean): boolean =>
      !segmentLeavesLand(pa, pb, skipBi) &&
      hitLowBridgeSeg(pa, pb, 0.30, 0.05, skipBi) === -1 &&
      (!avoidBuildings || clearOfBuildings(pa, pb));
    const JG = 16;
    const joinGrid = new Map<string, number[]>();
    for (let i = 0; i < coords.length; i += 1) {
      if (bridgeEndNodeSet.has(i) || !onSolidGround(coords[i][0], coords[i][1])) continue;
      if (hitLowBridgeAt(coords[i][0], coords[i][1], 0.34, 0.08) !== -1) continue;
      const k = `${Math.floor(coords[i][0] / JG)},${Math.floor(coords[i][1] / JG)}`;
      let list = joinGrid.get(k);
      if (!list) joinGrid.set(k, (list = []));
      list.push(i);
    }
    let joined = 0;
    let viaElbow = 0;
    let throughBuilding = 0;
    const unjoined: string[] = [];
    const R = Math.ceil(JOIN_MAX_D / JG);
    for (let bi = 0; bi < bGeoms.length; bi += 1) {
      const A = bEnd0[bi];
      const B = bEnd1[bi];
      if (A === -1 || B === -1) continue;
      for (const landing of [bLand0[bi], bLand1[bi]]) {
        if (landing === -1) continue;
        sync();
        const piece = reachSet(landing, A, B, JOIN_BANK);
        if (piece.size >= JOIN_BANK) continue;
        const pairs: { u: number; v: number; d: number }[] = [];
        for (const u of piece) {
          if (bridgeEndNodeSet.has(u) && u !== landing && u !== A && u !== B) continue;
          const gx = Math.floor(coords[u][0] / JG);
          const gy = Math.floor(coords[u][1] / JG);
          for (let dx = -R; dx <= R; dx += 1) {
            for (let dy = -R; dy <= R; dy += 1) {
              for (const v of joinGrid.get(`${gx + dx},${gy + dy}`) ?? []) {
                if (piece.has(v) || jAdj[v].length === 0) continue;
                const d = dist(coords[u], coords[v]);
                if (d <= JOIN_MAX_D) pairs.push({ u, v, d });
              }
            }
          }
        }
        pairs.sort((p, q) => p.d - q.d || p.u - q.u || p.v - q.v);
        const bankOk = new Map<number, boolean>();
        let ok = false;
        // A link that cuts through a building is taken only where no pair has a clear one, direct or by an elbow: leaving
        // the landing a dead end would send walkers on the detours this join exists to remove.
        for (const avoidBuildings of [true, false]) {
          for (const pr of pairs) {
            let good = bankOk.get(pr.v);
            if (good === undefined) {
              good = reachSet(pr.v, A, B, JOIN_BANK).size >= JOIN_BANK;
              bankOk.set(pr.v, good);
            }
            if (!good) continue;
            const skipBi = pr.u === A || pr.u === B ? bi : -1;
            const pu = coords[pr.u];
            const pv = coords[pr.v];
            if (clearLink(pu, pv, skipBi, avoidBuildings)) {
              pushPostEdge(pr.u, pr.v, 3.4, 'calle');
              ufUnite(pr.u, pr.v);
              ok = true;
              break;
            }
            if (pr.d < 0.2) continue;
            const nx = -(pv[1] - pu[1]) / pr.d;
            const ny = (pv[0] - pu[0]) / pr.d;
            elbow: for (const frac of [0.5, 0.3, 0.7, 0.15, 0.85]) {
              for (const off of [1.2, -1.2, 2.4, -2.4, 3.8, -3.8, 5.5, -5.5, 7.5, -7.5]) {
                const w: Vec2 = [round1(pu[0] + (pv[0] - pu[0]) * frac + nx * off), round1(pu[1] + (pv[1] - pu[1]) * frac + ny * off)];
                if (!onSolidGround(w[0], w[1]) || inAnyBldgEarly(w[0], w[1]) || hitLowBridgeAt(w[0], w[1], 0.34, 0.08) !== -1) continue;
                if (!clearLink(pu, w, skipBi, avoidBuildings) || !clearLink(w, pv, -1, avoidBuildings)) continue;
                const mid = pushRawNode(w);
                protectedPostNodes.add(mid);
                pushPostEdge(pr.u, mid, 3.4, 'calle');
                pushPostEdge(mid, pr.v, 3.4, 'calle');
                ufUnite(pr.u, mid);
                ufUnite(mid, pr.v);
                viaElbow += 1;
                ok = true;
                break elbow;
              }
            }
            if (ok) break;
          }
          if (ok) {
            if (!avoidBuildings) throughBuilding += 1;
            break;
          }
        }
        if (ok) joined += 1;
        else unjoined.push(`${rawBridges[bi].name ?? `#${bi}`} (side reaches ${piece.size})`);
      }
    }
    log(`streets bridge landings joined to their banks: ${joined} (${viaElbow} via an elbow, ${throughBuilding} through a building for want of a clear link); ${unjoined.length} sides still short of ${JOIN_BANK} nodes`);
  }

  // Compact near-collinear degree-2 ground chains after rerouting so streets.json stays comfortably < 960 KiB
  // while keeping EVERY bridge end, outward landing node, and flank elbow intact (never recreating a bridge chord!).
  const cAdj: number[][] = Array.from({ length: coords.length }, () => []);
  postEdges.forEach((e, idx) => {
    cAdj[e.a].push(idx);
    cAdj[e.b].push(idx);
  });
  const cRemoved = new Uint8Array(postEdges.length);
  const isPostAnchor = (n: number): boolean => {
    if (bridgeEndNodeSet.has(n) || protectedPostNodes.has(n)) return true;
    const inc = cAdj[n];
    if (inc.length !== 2) return true;
    const e0 = postEdges[inc[0]];
    const e1 = postEdges[inc[1]];
    if (e0.kind === 'bridge' || e1.kind === 'bridge') return true;
    const o0 = e0.a === n ? e0.b : e0.a;
    const o1 = e1.a === n ? e1.b : e1.a;
    const v0x = coords[n][0] - coords[o0][0];
    const v0y = coords[n][1] - coords[o0][1];
    const v1x = coords[o1][0] - coords[n][0];
    const v1y = coords[o1][1] - coords[n][1];
    const l0 = Math.hypot(v0x, v0y) || 1;
    const l1 = Math.hypot(v1x, v1y) || 1;
    return (v0x * v1x + v0y * v1y) / (l0 * l1) < 0.62;
  };
  const postAnchor = new Uint8Array(coords.length);
  for (let i = 0; i < coords.length; i += 1) if (isPostAnchor(i)) postAnchor[i] = 1;
  const compactPostEdges: RawEdge[] = [];
  for (let i = 0; i < postEdges.length; i += 1) {
    if (cRemoved[i]) continue;
    const e = postEdges[i];
    if (postAnchor[e.a] && postAnchor[e.b]) {
      compactPostEdges.push(e);
      cRemoved[i] = 1;
      continue;
    }
    if (!postAnchor[e.a] && !postAnchor[e.b]) continue;
    let start = postAnchor[e.a] ? e.a : e.b;
    let cur = postAnchor[e.a] ? e.b : e.a;
    let totalLen = e.length;
    cRemoved[i] = 1;
    let guard = 0;
    while (!postAnchor[cur] && guard < 200) {
      guard += 1;
      const nextIdx = cAdj[cur].find((idx) => !cRemoved[idx]);
      if (nextIdx === undefined) break;
      const ne = postEdges[nextIdx];
      cRemoved[nextIdx] = 1;
      totalLen += ne.length;
      const nextNode = ne.a === cur ? ne.b : ne.a;
      if (
        totalLen > 72 ||
        segmentCrossesUnsupportedWater(coords[start], coords[nextNode], -0.05) ||
        hitLowBridgeSeg(coords[start], coords[nextNode], 0.30, 0.05) !== -1
      ) {
        compactPostEdges.push({ a: start, b: cur, length: totalLen - ne.length, width: e.width, kind: e.kind });
        start = cur;
        totalLen = ne.length;
      }
      cur = nextNode;
    }
    if (start !== cur) compactPostEdges.push({ a: start, b: cur, length: totalLen, width: e.width, kind: e.kind });
  }
  for (let i = 0; i < postEdges.length; i += 1) {
    if (!cRemoved[i]) compactPostEdges.push(postEdges[i]);
  }

  finalEdges.length = 0;
  for (const e of compactPostEdges) finalEdges.push(e);
  log(`streets bridge-solid post-pass: rerouted ${reroutedBridgeEdges} cut edges, dropped ${droppedBridgeEdges} bridge-piercing chords`);

  // Keep connected components of meaningful size (>= 25 nodes), plus San Giorgio Maggiore (>= 8 nodes)
  const compAdj: number[][] = Array.from({ length: coords.length }, () => []);
  for (const e of finalEdges) {
    compAdj[e.a].push(e.b);
    compAdj[e.b].push(e.a);
  }
  const visited = new Int32Array(coords.length).fill(-1);
  const compSizes: number[] = [];
  const compIsSanGiorgio: boolean[] = [];
  for (let i = 0; i < coords.length; i += 1) {
    if (visited[i] !== -1 || compAdj[i].length === 0) continue;
    const cid = compSizes.length;
    const queue = [i];
    visited[i] = cid;
    let head = 0;
    let hasSanGiorgio = false;
    while (head < queue.length) {
      const u = queue[head++];
      const [ux, uy] = coords[u];
      if (ux > 680 && ux < 1180 && uy > -1060 && uy < -720) hasSanGiorgio = true;
      for (const v of compAdj[u]) {
        if (visited[v] === -1) {
          visited[v] = cid;
          queue.push(v);
        }
      }
    }
    compSizes.push(queue.length);
    compIsSanGiorgio.push(hasSanGiorgio);
  }
  const keepComp = new Set<number>();
  compSizes.forEach((sz, cid) => {
    if (sz >= 25 || (compIsSanGiorgio[cid] && sz >= 8)) keepComp.add(cid);
  });

  // Re-index kept nodes compactly
  const bldgBoxes = buildings.map((b) => makePolyBox(b.poly, b.holes ?? []));
  const inAnyBldg = (x: number, y: number): boolean => {
    for (let i = 0; i < bldgBoxes.length; i += 1) {
      if (inPolyBox(x, y, bldgBoxes[i])) return true;
    }
    return false;
  };
  const oldToNew = new Int32Array(coords.length).fill(-1);
  const nodes: number[] = [];
  const keptCoords: Vec2[] = [];
  for (let i = 0; i < coords.length; i += 1) {
    if (!keepComp.has(visited[i])) continue;
    oldToNew[i] = keptCoords.length;
    // Publish and validate exact round1 coordinates, nudging any shoreline-grazing dry node >= 0.03 m
    // strictly inside solid stone (and outside all building footprints!) so Float32 canal-stencil triangles
    // can never clip an endpoint (F41) without pushing narrow-fondamenta doors into façades (F7)!
    let rx = round1(coords[i][0]);
    let ry = round1(coords[i][1]);
    const strictlyDry = (x: number, y: number): boolean =>
      onSolidGround(x, y) &&
      onSolidGround(x + 0.03, y) &&
      onSolidGround(x - 0.03, y) &&
      onSolidGround(x, y + 0.03) &&
      onSolidGround(x, y - 0.03);
    if (!pointOnBridgeDeck(rx, ry, -0.05) && !strictlyDry(rx, ry)) {
      let nudged = false;
      nudgeNode: for (const r of [0.1, 0.2, 0.4, 0.7, 1.1]) {
        for (let a = 0; a < 16; a += 1) {
          const ang = (a / 16) * Math.PI * 2;
          const nx = round1(rx + Math.cos(ang) * r);
          const ny = round1(ry + Math.sin(ang) * r);
          if (strictlyDry(nx, ny) && !inAnyBldg(nx, ny)) {
            rx = nx;
            ry = ny;
            nudged = true;
            break nudgeNode;
          }
        }
      }
      if (!nudged) {
        nudgeFallback: for (const r of [0.1, 0.2, 0.4, 0.7]) {
          for (let a = 0; a < 16; a += 1) {
            const ang = (a / 16) * Math.PI * 2;
            const nx = round1(rx + Math.cos(ang) * r);
            const ny = round1(ry + Math.sin(ang) * r);
            if (strictlyDry(nx, ny)) {
              rx = nx;
              ry = ny;
              break nudgeFallback;
            }
          }
        }
      }
    }
    const elev = elevationAt(rx, ry);
    keptCoords.push([rx, ry]);
    nodes.push(rx, ry, elev);
  }

  const nearRenderedPasserella = (x: number, y: number): boolean => {
    for (const line of passerelleLines) {
      for (let i = 2; i < line.length; i += 2) {
        const res = closestOnSegment([x, y], [line[i - 2], line[i - 1]], [line[i], line[i + 1]]);
        if (res.distance <= 8.5) return true;
      }
    }
    return false;
  };

  const dedupFinal = new Map<string, StreetEdge>();
  for (const e of finalEdges) {
    const na = oldToNew[e.a];
    const nb = oldToNew[e.b];
    if (na === -1 || nb === -1 || na === nb) continue;
    const lo = Math.min(na, nb);
    const hi = Math.max(na, nb);
    const key = `${lo}:${hi}`;
    const pa = keptCoords[lo];
    const pb = keptCoords[hi];
    const mx = (pa[0] + pb[0]) / 2;
    const my = (pa[1] + pb[1]) / 2;
    const elev = Math.min(elevationAt(pa[0], pa[1]), elevationAt(pb[0], pb[1]));
    const passerella = e.kind !== 'bridge' && elev < 0.98 && nearRenderedPasserella(mx, my);
    const edge: StreetEdge = {
      a: lo,
      b: hi,
      length: round1(Math.max(1, e.length)),
      width: round1(e.width),
      kind: e.kind,
      elevation: elev,
      ...(passerella ? { passerella: true } : {}),
    };
    const prev = dedupFinal.get(key);
    if (!prev || edge.length < prev.length) dedupFinal.set(key, edge);
  }
  const rawFinalEdges = [...dedupFinal.values()];
  // Final verification (F41): elbow, or failing that drop, any water-clip edge without mutating frozen bridge geometries!
  const keepEdgeFlags = new Uint8Array(rawFinalEdges.length).fill(1);
  let droppedWaterEdges = 0;
  let elbowedWaterEdges = 0;
  const extraFinalEdges: StreetEdge[] = [];
  for (let ei = 0; ei < rawFinalEdges.length; ei += 1) {
    const e = rawFinalEdges[ei];
    // Never delete a published bridge's own crossing span: its endpoints sit at exact proj = 0..len (R20).
    if (e.kind === 'bridge') continue;
    const pa = keptCoords[e.a];
    const pb = keptCoords[e.b];
    if (!segmentCrossesUnsupportedWater(pa, pb, -0.05)) continue;
    // A clip that can be elbowed is kept even when its ends stay connected some other way: "still connected" may
    // mean back over a bridge and round by another, so dropping it can leave that bridge's landing a dead end
    // (Ponte dell'Abbazia's north landing lost its only link to the campo this way).
    {
      // Reroute a grazing corner via a clear dry-land midpoint without mutating any frozen bridge geometry!
      const sdx = pb[0] - pa[0];
      const sdy = pb[1] - pa[1];
      const slen = Math.hypot(sdx, sdy) || 1;
      const nx = -sdy / slen;
      const ny = sdx / slen;
      let fixed = false;
      for (const frac of [0.25, 0.5, 0.75, 0.12, 0.88]) {
        const bx = pa[0] + sdx * frac;
        const by = pa[1] + sdy * frac;
        for (const off of [0.5, -0.5, 1.0, -1.0, 1.8, -1.8, 2.8, -2.8, 4.0, -4.0]) {
          const cx = round1(bx + nx * off);
          const cy = round1(by + ny * off);
          if (!onSolidGround(cx, cy) || hitLowBridgeAt(cx, cy, 0.34, 0.08) !== -1) continue;
          if (
            !segmentCrossesUnsupportedWater(pa, [cx, cy], -0.05) &&
            !segmentCrossesUnsupportedWater([cx, cy], pb, -0.05) &&
            hitLowBridgeSeg(pa, [cx, cy], 0.30, 0.05) === -1 &&
            hitLowBridgeSeg([cx, cy], pb, 0.30, 0.05) === -1
          ) {
            const midId = keptCoords.length;
            keptCoords.push([cx, cy]);
            const midElev = elevationAt(cx, cy);
            nodes.push(cx, cy, midElev);
            extraFinalEdges.push(
              { a: e.a, b: midId, length: round1(Math.max(1, dist(pa, [cx, cy]))), width: e.width, kind: e.kind, elevation: Math.min(e.elevation, midElev) },
              { a: midId, b: e.b, length: round1(Math.max(1, dist([cx, cy], pb))), width: e.width, kind: e.kind, elevation: Math.min(e.elevation, midElev) },
            );
            keepEdgeFlags[ei] = 0;
            elbowedWaterEdges += 1;
            fixed = true;
            break;
          }
        }
        if (fixed) break;
      }
      if (!fixed) {
        keepEdgeFlags[ei] = 0;
        droppedWaterEdges += 1;
      }
    }
  }
  const edges = [...rawFinalEdges.filter((_, idx) => keepEdgeFlags[idx] === 1), ...extraFinalEdges];
  if (droppedWaterEdges > 0 || elbowedWaterEdges > 0) {
    log(`streets water-support audit: dropped ${droppedWaterEdges} water-clip edges no elbow could clear, elbowed ${elbowedWaterEdges}`);
  }

  const nearestNode = (target: Vec2): number => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < keptCoords.length; i += 1) {
      if (!onSolidGround(keptCoords[i][0], keptCoords[i][1])) continue;
      if (hitLowBridgeAt(keptCoords[i][0], keptCoords[i][1], 0.34, 0.08) !== -1) continue;
      const d = dist(keptCoords[i], target);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  // ---- Human arrival/departure portals ----------------------------------------------------
  const portalDefs: { id: string; name: string; kind: Portal['kind']; pt: Vec2 }[] = [
    { id: 'santa-lucia', name: 'Stazione Venezia Santa Lucia', kind: 'rail', pt: p(45.4410, 12.3210) },
    { id: 'piazzale-roma', name: 'Piazzale Roma Bus & Car Terminal', kind: 'bus', pt: p(45.4381, 12.3182) },
    { id: 'tronchetto', name: 'Tronchetto Garage & Ferry Hub', kind: 'garage', pt: p(45.4401, 12.3078) },
    { id: 'san-zaccaria-ferry', name: 'San Zaccaria Lagoon & Lido Ferries', kind: 'ferry', pt: p(45.4335, 12.3426) },
    { id: 'fondamente-nove-ferry', name: 'Fondamente Nove Airport & Murano Ferries', kind: 'ferry', pt: p(45.4436, 12.3413) },
  ];
  const portals: Portal[] = portalDefs.map((d) => ({
    id: d.id,
    name: d.name,
    kind: d.kind,
    x: round1(d.pt[0]),
    y: round1(d.pt[1]),
    streetNode: nearestNode(d.pt),
    sestiere: sestiereAt(d.pt[0], d.pt[1]),
  }));

  // ---- Railway tracks approaching Santa Lucia over Ponte della Libertà (exclude elevated Tronchetto People Mover monorail) ----
  const rails = [...osm.taggedWays('railway', /^rail$/)]
    .map((w) => simplify(osm.wayPoints(w), 1.2))
    .filter((pts) => pts.length >= 2 && polylineLength(pts) > 25 && pts.some((pt) => inBounds(pt, bounds, 80)))
    .map(flat);

  log(`streets: ${keptCoords.length} nodes, ${edges.length} edges, ${rawBridges.length} bridges, ${rails.length} rail lines, ${portals.length} portals`);

  return { nodes, edges, bridges: rawBridges, portals, rails };
}
