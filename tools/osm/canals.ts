// Canals section builder: real navigable Venice canal graph (Grand Canal, Giudecca Canal,
// Cannaregio Canal, Bacino di San Marco, Lagoon channels and internal rii), ACTV vaporetto piers,
// gondola stazi, traghetti, logistics wharves, bricole and Grand Canal mooring poles.

import { closestOnSegment, dist, polylineLength, project, round1, simplify, type Vec2 } from '../../src/shared/geo.ts';
import type { BridgeData, CanalEdge, CanalKind, CanalNode, Canals, Pier, Stazio, Streets, Wharf } from '../../src/shared/layout.ts';
import { sestiereAt } from '../../src/shared/sestieri.ts';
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
  if (lower.includes('giudecca') || lower.includes('bacino') || lower.includes('san marco')) {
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

/** Check if segment (a, b) intersects or passes near a bridge deck. */
function segmentCrossesBridge(ax: number, ay: number, bx: number, by: number, br: BridgeData): boolean {
  const mx = (br.x0 + br.x1) / 2;
  const my = (br.y0 + br.y1) / 2;
  const res = closestOnSegment([mx, my], [ax, ay], [bx, by]);
  const brLen = Math.hypot(br.x1 - br.x0, br.y1 - br.y0);
  return res.distance < Math.max(5.5, brLen * 0.48);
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

export function buildCanals(osm: OsmData, streets: Streets, bounds: [number, number, number, number], log: (line: string) => void): Canals {
  // ---- Collect navigable polylines: OSM waterway=canal + key ACTV ferry routes --------------
  interface RawWaterway {
    pts: Vec2[];
    name?: string;
    isFerry: boolean;
  }
  const waterways: RawWaterway[] = [];

  for (const w of osm.taggedWays('waterway', 'canal')) {
    const pts = simplify(osm.wayPoints(w), 1.8);
    if (pts.length < 2 || polylineLength(pts) < 12) continue;
    if (!pts.some((pt) => inBounds(pt, bounds, 60))) continue;
    waterways.push({ pts, name: w.tags?.name, isFerry: false });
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

  // Also add canonical Grand Canal + Giudecca + Bacino di San Marco spine segments so connectivity is 100% airtight
  const p = (lat: number, lon: number): Vec2 => project(lat, lon);
  const grandCanalSpine: Vec2[] = [
    p(45.4398, 12.3095), // Tronchetto
    p(45.4387, 12.3183), // Piazzale Roma
    p(45.4408, 12.3212), // Ferrovia
    p(45.4413, 12.3229), // Scalzi
    p(45.4411, 12.3257), // Riva di Biasio
    p(45.4426, 12.3289), // San Marcuola
    p(45.4414, 12.3309), // San Stae
    p(45.4404, 12.3338), // Ca' d'Oro
    p(45.4390, 12.3358), // Rialto Mercato
    p(45.4380, 12.3359), // Ponte di Rialto
    p(45.4368, 12.3347), // San Silvestro
    p(45.4357, 12.3315), // Sant'Angelo
    p(45.4356, 12.3279), // San Tomà
    p(45.4335, 12.3269), // Ca' Rezzonico
    p(45.4317, 12.3289), // Ponte dell'Accademia
    p(45.4313, 12.3329), // Giglio
    p(45.4312, 12.3354), // Salute
    p(45.4319, 12.3381), // San Marco Vallaresso
    p(45.4326, 12.3426), // San Zaccaria
    p(45.4325, 12.3489), // Arsenale
    p(45.4292, 12.3555), // Giardini
    p(45.4258, 12.3622), // Sant'Elena
  ];
  const giudeccaSpine: Vec2[] = [
    p(45.4398, 12.3095), // Tronchetto
    p(45.4342, 12.3130), // Santa Marta
    p(45.4307, 12.3183), // San Basilio
    p(45.4291, 12.3254), // Zattere
    p(45.4278, 12.3266), // Giudecca Palanca
    p(45.4272, 12.3324), // Redentore
    p(45.4282, 12.3385), // Zitelle
    p(45.4302, 12.3422), // San Giorgio
    p(45.4326, 12.3426), // San Zaccaria
  ];
  const northLagoonSpine: Vec2[] = [
    p(45.4426, 12.3289), // San Marcuola -> Cannaregio Canal
    p(45.4441, 12.3248), // Guglie
    p(45.4455, 12.3210), // Tre Archi
    p(45.4480, 12.3250), // North Cannaregio Lagoon
    p(45.4470, 12.3345), // Madonna dell'Orto
    p(45.4443, 12.3418), // Fondamente Nove
    p(45.4420, 12.3490), // Ospedale / Celestia
    p(45.4395, 12.3568), // Bacini
    p(45.4335, 12.3635), // San Pietro / East Lagoon
    p(45.4258, 12.3622), // Sant'Elena
  ];
  // Direct link from Tronchetto to North Lagoon (Western Lagoon)
  const westLagoonSpine: Vec2[] = [
    p(45.4398, 12.3095),
    p(45.4452, 12.3145),
    p(45.4455, 12.3210),
  ];

  waterways.push({ pts: grandCanalSpine, name: 'Canal Grande', isFerry: true });
  waterways.push({ pts: giudeccaSpine, name: 'Canale della Giudecca', isFerry: true });
  waterways.push({ pts: northLagoonSpine, name: 'Canale di Cannaregio', isFerry: true });
  waterways.push({ pts: westLagoonSpine, name: 'Canale della Scomenzera', isFerry: true });

  // ---- Snap points into a connected canal graph -------------------------------------------
  const nodes: CanalNode[] = [];
  const SNAP_M = 16;

  const getOrCreateNode = (pt: Vec2, kind: CanalNode['kind'] = 'junction', name?: string): number => {
    for (let i = 0; i < nodes.length; i += 1) {
      if (Math.hypot(nodes[i].x - pt[0], nodes[i].y - pt[1]) <= SNAP_M) {
        if (kind !== 'junction' && nodes[i].kind === 'junction') {
          nodes[i].kind = kind;
          if (name) nodes[i].name = name;
        }
        return i;
      }
    }
    const id = nodes.length;
    nodes.push({ id, x: round1(pt[0]), y: round1(pt[1]), kind, ...(name ? { name } : {}) });
    return id;
  };

  // Pre-seed spine nodes first so rii snap cleanly onto the Grand Canal / Giudecca / Cannaregio nodes
  const edges: CanalEdge[] = [];
  const edgeKeys = new Set<string>();

  const pushCanalEdge = (a: number, b: number, pts: Vec2[], spec: ReturnType<typeof classifyCanal>, name?: string): void => {
    if (a === b) return;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = `${lo}:${hi}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);

    const oriented = a === lo ? pts : [...pts].reverse();
    const len = Math.max(2, polylineLength(oriented));

    // Compute real bridge vertical clearance along this edge!
    let clearance = 99;
    if (spec.kind !== 'lagoon' && spec.kind !== 'giudecca') {
      for (const br of streets.bridges) {
        let hit = false;
        for (let i = 1; i < oriented.length; i += 1) {
          if (segmentCrossesBridge(oriented[i - 1][0], oriented[i - 1][1], oriented[i][0], oriented[i][1], br)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          // Real Venetian bridge clearance above ZMPS: Grand Canal bridges 4.8-6.4 m, main canals 3.7 m, inner rii 2.4-3.2 m
          const brClearance =
            spec.kind === 'grand'
              ? Math.max(4.8, br.arch + 0.4)
              : spec.kind === 'main'
                ? Math.max(3.6, br.arch + 0.6)
                : Math.max(2.45, Math.min(3.4, br.arch + 0.75));
          clearance = Math.min(clearance, brClearance);
        }
      }
    }

    edges.push({
      id: edges.length,
      a: lo,
      b: hi,
      pts: flat(oriented),
      length: round1(len),
      width: spec.width,
      depth: spec.depth,
      clearance: round1(clearance),
      speedLimit: spec.speedLimit,
      kind: spec.kind,
      ...(name ? { name } : {}),
    });
  };

  // Build spine edges first (segment by segment so each pier/junction is a node)
  const addPolylineSegments = (pts: Vec2[], spec: ReturnType<typeof classifyCanal>, name?: string): void => {
    let prev = getOrCreateNode(pts[0]);
    for (let i = 1; i < pts.length; i += 1) {
      const next = getOrCreateNode(pts[i]);
      if (next !== prev) {
        pushCanalEdge(prev, next, [ [nodes[prev].x, nodes[prev].y], [nodes[next].x, nodes[next].y] ], spec, name);
        prev = next;
      }
    }
  };

  addPolylineSegments(grandCanalSpine, { kind: 'grand', width: 46, depth: 5.0, speedLimit: 1.95 }, 'Canal Grande');
  addPolylineSegments(giudeccaSpine, { kind: 'giudecca', width: 150, depth: 11.0, speedLimit: 3.1 }, 'Canale della Giudecca');
  addPolylineSegments(northLagoonSpine, { kind: 'main', width: 24, depth: 3.8, speedLimit: 2.2 }, 'Canale di Cannaregio');
  addPolylineSegments(westLagoonSpine, { kind: 'main', width: 26, depth: 4.0, speedLimit: 2.4 }, 'Canale della Scomenzera');

  // Add real OSM internal rii & canals, splitting at existing nodes / T-junctions
  for (const ww of waterways) {
    if (ww.isFerry) continue; // Spines cover ferry corridors cleanly without overlapping multi-route duplicates
    const spec = classifyCanal(ww.name, false, ww.pts);
    // Walk through vertices and create nodes at endpoints & sharp bends (~60 m intervals)
    let startIdx = getOrCreateNode(ww.pts[0]);
    let segPts: Vec2[] = [[nodes[startIdx].x, nodes[startIdx].y]];
    let accum = 0;
    for (let i = 1; i < ww.pts.length; i += 1) {
      const pt = ww.pts[i];
      accum += dist(ww.pts[i - 1], pt);
      // Check if close to any existing node
      let hitNode = -1;
      for (let n = 0; n < nodes.length; n += 1) {
        if (n !== startIdx && Math.hypot(nodes[n].x - pt[0], nodes[n].y - pt[1]) <= SNAP_M) {
          hitNode = n;
          break;
        }
      }
      if (hitNode !== -1 || i === ww.pts.length - 1 || accum >= 75) {
        const endIdx = hitNode !== -1 ? hitNode : getOrCreateNode(pt);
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

  // Connect any nearby dangling canal endpoints (within 32 m) to ensure inner rii join the main canal network
  const degree = new Int32Array(nodes.length);
  for (const e of edges) {
    degree[e.a] += 1;
    degree[e.b] += 1;
  }
  for (let i = 0; i < nodes.length; i += 1) {
    if (degree[i] > 1) continue;
    let best = -1;
    let bestD = 32;
    for (let j = 0; j < nodes.length; j += 1) {
      if (i === j) continue;
      const d = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
      if (d < bestD && !edgeKeys.has(`${Math.min(i, j)}:${Math.max(i, j)}`)) {
        bestD = d;
        best = j;
      }
    }
    if (best !== -1) {
      pushCanalEdge(
        i,
        best,
        [
          [nodes[i].x, nodes[i].y],
          [nodes[best].x, nodes[best].y],
        ],
        { kind: 'rio', width: 8.5, depth: 2.2, speedLimit: 1.4 },
      );
      degree[i] += 1;
      degree[best] += 1;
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

  const nearestCanalNode = (pt: Vec2, preferWide = false): number => {
    const wideNodes = new Set<number>();
    if (preferWide) {
      for (const e of keptEdges) {
        if (e.kind === 'grand' || e.kind === 'giudecca' || e.kind === 'main' || e.kind === 'lagoon') {
          wideNodes.add(e.a);
          wideNodes.add(e.b);
        }
      }
    }
    let best = 0;
    let bestD = Infinity;
    for (const n of keptNodes) {
      if (preferWide && wideNodes.size && !wideNodes.has(n.id)) continue;
      const d = Math.hypot(n.x - pt[0], n.y - pt[1]);
      if (d < bestD) {
        bestD = d;
        best = n.id;
      }
    }
    return best;
  };

  // ---- ACTV Vaporetto Piers (real Venice imbarcaderi) -------------------------------------
  const pierSpecs: { id: string; name: string; pt: Vec2; lines: string[]; berths: number }[] = [
    { id: 'tronchetto', name: 'Tronchetto', pt: p(45.4398, 12.3095), lines: ['2'], berths: 2 },
    { id: 'piazzale-roma', name: 'Piazzale Roma', pt: p(45.4387, 12.3183), lines: ['1', '2', '4.1', '4.2'], berths: 3 },
    { id: 'ferrovia', name: 'Ferrovia (Santa Lucia)', pt: p(45.4408, 12.3212), lines: ['1', '2', '4.1', '4.2'], berths: 3 },
    { id: 'riva-di-biasio', name: 'Riva di Biasio', pt: p(45.4411, 12.3257), lines: ['1'], berths: 2 },
    { id: 'san-marcuola', name: 'San Marcuola', pt: p(45.4426, 12.3289), lines: ['1', '2'], berths: 2 },
    { id: 'san-stae', name: 'San Stae', pt: p(45.4414, 12.3309), lines: ['1'], berths: 1 },
    { id: 'ca-doro', name: "Ca' d'Oro", pt: p(45.4404, 12.3338), lines: ['1'], berths: 1 },
    { id: 'rialto-mercato', name: 'Rialto Mercato', pt: p(45.4390, 12.3358), lines: ['1'], berths: 2 },
    { id: 'rialto', name: 'Rialto', pt: p(45.4375, 12.3355), lines: ['1', '2'], berths: 3 },
    { id: 'san-silvestro', name: 'San Silvestro', pt: p(45.4368, 12.3347), lines: ['1'], berths: 1 },
    { id: 'sant-angelo', name: "Sant'Angelo", pt: p(45.4357, 12.3315), lines: ['1'], berths: 1 },
    { id: 'san-toma', name: 'San Tomà', pt: p(45.4356, 12.3279), lines: ['1', '2'], berths: 2 },
    { id: 'ca-rezzonico', name: "Ca' Rezzonico", pt: p(45.4335, 12.3269), lines: ['1'], berths: 1 },
    { id: 'accademia', name: 'Accademia', pt: p(45.4317, 12.3289), lines: ['1', '2'], berths: 2 },
    { id: 'giglio', name: 'Santa Maria del Giglio', pt: p(45.4313, 12.3329), lines: ['1'], berths: 1 },
    { id: 'salute', name: 'Salute', pt: p(45.4312, 12.3354), lines: ['1'], berths: 1 },
    { id: 'san-marco-vallaresso', name: 'San Marco Vallaresso', pt: p(45.4319, 12.3381), lines: ['1', '2'], berths: 3 },
    { id: 'san-zaccaria', name: 'San Marco San Zaccaria', pt: p(45.4326, 12.3426), lines: ['1', '2', '4.1', '4.2'], berths: 3 },
    { id: 'arsenale', name: 'Arsenale', pt: p(45.4325, 12.3489), lines: ['1', '4.1', '4.2'], berths: 2 },
    { id: 'giardini', name: 'Giardini', pt: p(45.4292, 12.3555), lines: ['1', '4.1', '4.2'], berths: 2 },
    { id: 'sant-elena', name: "Sant'Elena", pt: p(45.4258, 12.3622), lines: ['1', '4.1', '4.2'], berths: 2 },
    { id: 'san-giorgio', name: 'San Giorgio', pt: p(45.4302, 12.3422), lines: ['2'], berths: 2 },
    { id: 'zitelle', name: 'Zitelle', pt: p(45.4282, 12.3385), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'redentore', name: 'Redentore', pt: p(45.4272, 12.3324), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'palanca', name: 'Giudecca Palanca', pt: p(45.4278, 12.3266), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'zattere', name: 'Zattere', pt: p(45.4291, 12.3254), lines: ['2', '4.1', '4.2'], berths: 2 },
    { id: 'san-basilio', name: 'San Basilio', pt: p(45.4307, 12.3183), lines: ['2'], berths: 2 },
    { id: 'guglie', name: 'Guglie', pt: p(45.4441, 12.3248), lines: ['4.1', '4.2'], berths: 2 },
    { id: 'fondamente-nove', name: 'Fondamente Nove', pt: p(45.4443, 12.3418), lines: ['4.1', '4.2'], berths: 3 },
  ];

  const piers: Pier[] = pierSpecs.map((s) => {
    const canalNode = nearestCanalNode(s.pt, true);
    const cn = keptNodes[canalNode];
    cn.kind = 'pier';
    cn.name = s.name;
    return {
      id: s.id,
      name: s.name,
      x: round1(s.pt[0]),
      y: round1(s.pt[1]),
      canalNode,
      streetNode: nearestStreetNode(streets, s.pt[0], s.pt[1]),
      sestiere: sestiereAt(s.pt[0], s.pt[1]),
      lines: s.lines,
      berths: s.berths,
    };
  });

  // ---- Gondola Stazi & Traghetti Crossings ------------------------------------------------
  const staziSpecs: { id: string; name: string; pt: Vec2; kind: 'gondola' | 'traghetto'; pairPt?: Vec2; capacity: number }[] = [
    { id: 'stazio-molo', name: 'Stazio San Marco Molo', pt: p(45.4326, 12.3395), kind: 'gondola', capacity: 8 },
    { id: 'stazio-bacino-orseolo', name: 'Stazio Bacino Orseolo', pt: p(45.4352, 12.3372), kind: 'gondola', capacity: 6 },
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
    const canalNode = nearestCanalNode(s.pt, false);
    const pairCanalNode = s.pairPt ? nearestCanalNode(s.pairPt, true) : undefined;
    return {
      id: s.id,
      name: s.name,
      x: round1(s.pt[0]),
      y: round1(s.pt[1]),
      canalNode,
      streetNode: nearestStreetNode(streets, s.pt[0], s.pt[1]),
      kind: s.kind,
      ...(pairCanalNode !== undefined ? { pairCanalNode } : {}),
      sestiere: sestiereAt(s.pt[0], s.pt[1]),
      capacity: s.capacity,
    };
  });

  // ---- Logistics Wharves (Rive di Carico) & Mainland/Market Hubs --------------------------
  const wharfSpecs: { id: string; name: string; pt: Vec2; kind: Wharf['kind']; berths: number }[] = [
    { id: 'wharf-tronchetto', name: 'Tronchetto Freight Hub', pt: p(45.4398, 12.3095), kind: 'hub', berths: 6 },
    { id: 'wharf-santa-marta', name: 'Santa Marta Logistics Dock', pt: p(45.4342, 12.3130), kind: 'hub', berths: 4 },
    { id: 'wharf-rialto-mercato', name: 'Rialto Mercato Wholesale Riva', pt: p(45.4390, 12.3358), kind: 'market', berths: 4 },
    { id: 'wharf-san-marco', name: 'Riva San Marco / San Zaccaria', pt: p(45.4328, 12.3422), kind: 'wharf', berths: 3 },
    { id: 'wharf-dorsoduro', name: 'Zattere / San Basilio Wharf', pt: p(45.4293, 12.3248), kind: 'wharf', berths: 3 },
    { id: 'wharf-cannaregio', name: 'Riva Guglie & Fondamente Nove', pt: p(45.4442, 12.3254), kind: 'wharf', berths: 3 },
    { id: 'wharf-fondamente-nove', name: 'Fondamente Nove Supply Wharf', pt: p(45.4442, 12.3414), kind: 'wharf', berths: 3 },
    { id: 'wharf-castello', name: 'Arsenale / Via Garibaldi Wharf', pt: p(45.4326, 12.3492), kind: 'wharf', berths: 2 },
    { id: 'wharf-giudecca', name: 'Giudecca Palanca Wharf', pt: p(45.4278, 12.3266), kind: 'wharf', berths: 2 },
    { id: 'wharf-veritas-san-polo', name: 'Veritas Refuse Wharf (San Polo)', pt: p(45.4368, 12.3347), kind: 'waste', berths: 2 },
    { id: 'wharf-veritas-castello', name: 'Veritas Refuse Wharf (Castello)', pt: p(45.4344, 12.3468), kind: 'waste', berths: 2 },
  ];

  const wharves: Wharf[] = wharfSpecs.map((w) => {
    const canalNode = nearestCanalNode(w.pt, true);
    return {
      id: w.id,
      name: w.name,
      x: round1(w.pt[0]),
      y: round1(w.pt[1]),
      canalNode,
      streetNode: nearestStreetNode(streets, w.pt[0], w.pt[1]),
      kind: w.kind,
      sestiere: sestiereAt(w.pt[0], w.pt[1]),
      berths: w.berths,
    };
  });

  // ---- Iconic Venetian Bricole (oak lagoon channel markers) & Pali da Casada --------------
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
      bricole.push(round1(cx + nx * 62), round1(cy + ny * 62), round1(cx - nx * 62), round1(cy - ny * 62));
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
      bricole.push(round1(cx + nx * 36), round1(cy + ny * 36));
    }
  }

  // Painted mooring poles along both edges of the Grand Canal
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
      mooringPoles.push(round1(cx + nx * 19), round1(cy + ny * 19), round1(cx - nx * 19), round1(cy - ny * 19));
    }
  }

  log(
    `canals: ${keptNodes.length} nodes, ${keptEdges.length} edges (${keptEdges.filter((e) => e.clearance < 90).length} bridged), ${piers.length} ACTV piers, ${stazi.length} stazi, ${wharves.length} wharves`,
  );

  return { nodes: keptNodes, edges: keptEdges, piers, stazi, wharves, bricole, mooringPoles };
}
