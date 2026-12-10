// Every bridge of the walking network joins the street network on both banks, so walkers cross Venice by its real
// bridges. Owner-reported defect (2026-12-09): 259 of 482 bridge edges led into a piece of fewer than 60 nodes once
// the bridge was taken away (the Rialto's far landing reached 3 nodes), so walks took absurd detours (Erberia ->
// Campo San Bartolomeo 5,682 m, Piazzetta -> San Zaccaria 1,684 m, Santa Lucia -> Rialto 3,545 m).
import { beforeAll, describe, expect, it } from 'vitest';
import type { Layout } from '../src/shared/layout.ts';
import { WalkNet } from '../src/sim/city/walk-net.ts';
import { loadDiskLayout } from './helpers/layout.ts';
import { deepInBuildings } from './helpers/walk-buildings.ts';

/** How far walkable streets run deep inside drawn buildings (`test/helpers/walk-buildings.ts`: more than 1.5 m inside
 *  the deepest footprint containing the point, sampled every 0.25 m), pinned on the generated data. `main` before Work
 *  Unit 3 already had 17,104 m on 1,412 edges, mostly simplified street lines across blocks (recorded in
 *  docs/work/3_venice-life-realism/plan.md). The bridge-landing join in `tools/osm/streets.ts` added links cut through
 *  buildings: 17,951 m on 1,476 edges until review round 0 of Work Unit 3 found it. With the join preferring clear
 *  links, it is 17,616 m on 1,452 edges. (Round 1 found the measure taking the first footprint containing a point
 *  instead of the deepest; corrected, it counts 3.5 m more on the same data, hence the pin of 17,617 m rather than the
 *  17,613 m first pinned.) A change that makes walkers cross more of the buildings fails here. When a fix lowers these
 *  numbers, lower the pins with it; never raise them without a recorded reason. */
const DEEP_IN_BUILDINGS_MAX_M = 17_617;
const DEEP_IN_BUILDINGS_MAX_EDGES = 1_452;

/** A side of a crossing "joins its bank" when, without the bridge, it still reaches at least this many nodes. Chosen
 *  from the data: with the fix, every joined side reaches at least 93 nodes while the dead ends left reach at most
 *  34; before it, the Rialto's far landing reached 3, Ponte della Paglia's 4 and Ponte degli Scalzi's 7. */
const LARGE = 60;

/** Crossings that may still be dead ends, keyed `name @ x,y` (rendered bridge midpoint, metres), grouped by reason.
 *  Measured with the fix in place: none is one of the crossings named in the defect report. The test fails when a
 *  listed crossing is joined or disappears, so the list cannot go stale. */
const DEAD_END_REASONS: [string, string[]][] = [
  [
    'its bank street is a simplified segment over 120 m that tools/osm/streets.ts drops (segLen > 120); the dropped segment passes within 20 m of the landing',
    [
      "Ponte Longo @ -537,-871",
      "Ponte de Sant'Elena @ 2409,-1205",
      "Ponte de l'Avogaria @ -830,-574",
      "Ponte della Scuola Navale @ 2434,-1362",
      "Ponte Santa Maria Maggiore @ -1185,-291",
      "Ponte San Girolamo @ -498,949",
      "Ponte Santa Eufemia @ -707,-1157",
      "Ponte de la Palada @ -451,-1399",
      "Ponte Brazzo @ -74,894",
      "Ponte dei Guardiani @ -1066,-334",
      "Ponte Picolo @ -440,-1247",
      "Ponte del Forno @ -205,935",
      "Ponte dei Trasti @ -231,953",
      "Ponte Lustraferi @ -195,846",
      "Ponte del Batelo @ -705,922",
      "Ponte Vendramin @ 15,611",
      "Ponte Priuli @ -1001,-1197",
      "Ponte della Cavana dell'Ospedale ai Mendicanti @ 720,319",
      "unnamed @ 2397,-1107",
      "unnamed @ -146,819",
      "unnamed @ -145,1002",
      "unnamed @ -939,-230",
      "unnamed @ 22,-928",
      "unnamed @ -1026,602",
      "unnamed @ -720,-1200",
      "unnamed @ 79,-1478",
      "unnamed @ 75,569",
      "unnamed @ -945,-617",
      "unnamed @ -787,954",
    ],
  ],
  [
    'no street on its own bank within 45 m in the network; the nearest streets are across the canal',
    [
      "Ponte Valeria Solesin @ -1203,771",
      "Ponte del Campo Santa Maria Maggiore @ -1270,-267",
      "Ponte Trevisan @ -634,-757",
      "Ponte de la Scoazzera @ -551,-803",
      "Ponte de San Trovaso @ -462,-726",
      "Ponte de Borgo @ -640,-745",
      "unnamed @ 1949,-279",
      "unnamed @ -1567,-1190",
      "unnamed @ -1747,-1276",
      "unnamed @ 1361,149",
      "unnamed @ -596,881",
      "unnamed @ 1922,-286",
      "unnamed @ 304,-601",
      "unnamed @ 2604,-1075",
      "unnamed @ -1435,-1224",
    ],
  ],
  [
    'the span ends over water short of the bank in the land data, so no link from its foot stays on land',
    [
      "Ferrovia @ -820,384",
      "unnamed @ -1313,470",
      "unnamed @ -427,-451",
      "unnamed @ -1095,-1088",
      "unnamed @ 647,610",
      "unnamed @ 653,605",
      "unnamed @ 636,619",
      "unnamed @ 631,624",
    ],
  ],
  [
    'an OpenStreetMap bridge fragment with no rendered span; its far node is a stub, and the join step handles rendered spans only',
    [
      "unnamed @ 1344,-557",
      "unnamed @ -293,-1543",
      "unnamed @ -293,-1544",
    ],
  ],
  [
    'no direct or one-elbow link within 45 m reaches a street of its bank while staying on land and clear of bridge slabs',
    [
      "Ponte dei Meloni @ -64,-1",
      "unnamed @ 31,-436",
    ],
  ],
  [
    'no street at all within 45 m of this landing',
    [
      "unnamed @ -1740,-1308",
      "unnamed @ -1399,26",
    ],
  ],
  [
    'cycle path on Ponte della Libertà: no pedestrian street within 45 m of this end',
    [
      "Ciclabile per Venezia @ -1360,525",
    ],
  ],
];
const DEAD_END_EXCEPTIONS = new Map<string, string>(DEAD_END_REASONS.flatMap(([why, keys]) => keys.map((k): [string, string] => [k, why])));

/** Bridges named in the defect report, plus the Riva degli Schiavoni crossings; each must join both banks. */
const NAMED_BRIDGES = [
  'Ponte di Rialto',
  'Ponte degli Scalzi',
  "Ponte dell'Accademia",
  'Ponte della Costituzione',
  'Ponte delle Guglie',
  'Ponte della Paglia',
  'Ponte dei Tre Archi',
  'Ponte dei Tre Ponti',
  'Ponte dei Bareteri',
  'Ponte de Quintavale',
  'Ponte del Vin',
  'Ponte de la Pietà',
  'Ponte del Sepolcro',
  "Ponte de la Ca' di Dio",
];

/** Classic walks from the audit that found the defect, between the layout's own campo and portal street nodes (or the
 *  street node nearest a point, metres east and north of the Rialto), with the real walk's upper estimate from that
 *  audit. A walk must stay within 1.6 times the straight line or, where the real walk is itself longer than that,
 *  within 5 % of the real walk. */
type WalkEnd = `campo:${string}` | `portal:${string}` | [number, number];
const CLASSIC_WALKS: { name: string; from: WalkEnd; to: WalkEnd; realMaxM: number }[] = [
  // Campo San Bartolomeo's own street node hangs off a 9.8 m spur south of the campo (a separate defect that adds
  // ~190 m to any walk there), so these walks end at the audit's point on the campo's Rialto side.
  { name: 'Piazza San Marco -> Campo San Bartolomeo by the Mercerie', from: 'campo:piazza-san-marco', to: [300, 20], realMaxM: 700 },
  // The San Zaccaria ferry portal's street node likewise hangs off a 62 m riva edge east of Ponte del Vin, so this
  // walk ends on the riva in front of San Zaccaria.
  { name: 'Piazzetta -> Riva degli Schiavoni at San Zaccaria, over Paglia and Vin', from: [560, -440], to: [760, -425], realMaxM: 250 },
  { name: 'Rialto Erberia -> Campo San Bartolomeo over the Rialto', from: [242, 152], to: [300, 20], realMaxM: 200 },
  { name: 'Santa Lucia station -> Campo San Bartolomeo', from: 'portal:santa-lucia', to: [300, 20], realMaxM: 1800 },
  { name: 'Santa Lucia station -> Piazza San Marco', from: 'portal:santa-lucia', to: 'campo:piazza-san-marco', realMaxM: 2600 },
  { name: 'Santa Lucia station -> Campo San Polo over the Scalzi', from: 'portal:santa-lucia', to: 'campo:campo-san-polo', realMaxM: 1400 },
  { name: 'Piazzale Roma -> Campo Santa Margherita', from: 'portal:piazzale-roma', to: 'campo:campo-santa-margherita', realMaxM: 900 },
  { name: 'Campo della Carità (Accademia) -> Piazza San Marco', from: [-320, -700], to: 'campo:piazza-san-marco', realMaxM: 1200 },
];

let layout: Layout;
let net: WalkNet;

beforeAll(async () => {
  layout = await loadDiskLayout();
  net = new WalkNet(layout.streets);
});

/** Number of nodes reachable from `start` without using edge `skipEdge`, counting no further than `cap`. */
function reachWithout(start: number, skipEdge: number, cap: number): number {
  const seen = new Set<number>([start]);
  const queue = [start];
  for (let head = 0; head < queue.length && seen.size < cap; head += 1) {
    for (const a of net.adj[queue[head]]) {
      if (a.edgeIdx === skipEdge || seen.has(a.to)) continue;
      seen.add(a.to);
      queue.push(a.to);
    }
  }
  return seen.size;
}

interface BridgeSide {
  key: string;
  name: string;
  edge: number;
  smaller: number;
}

function bridgeSides(): BridgeSide[] {
  const out: BridgeSide[] = [];
  const { edges, bridges } = layout.streets;
  for (let ei = 0; ei < edges.length; ei += 1) {
    if (edges[ei].kind !== 'bridge') continue;
    const bi = net.edgeBridgeIdx[ei];
    const br = bi === -1 ? null : bridges[bi];
    const name = br?.name ?? 'unnamed';
    const mx = br ? (br.x0 + br.x1) / 2 : (net.x(edges[ei].a) + net.x(edges[ei].b)) / 2;
    const my = br ? (br.y0 + br.y1) / 2 : (net.y(edges[ei].a) + net.y(edges[ei].b)) / 2;
    const smaller = Math.min(reachWithout(edges[ei].a, ei, LARGE), reachWithout(edges[ei].b, ei, LARGE));
    out.push({ key: `${name} @ ${Math.round(mx)},${Math.round(my)}`, name, edge: ei, smaller });
  }
  return out;
}

function nodeAt(p: WalkEnd): number {
  if (typeof p === 'string') {
    const [kind, id] = p.split(':');
    const place = kind === 'campo' ? layout.places.campi.find((c) => c.id === id) : layout.streets.portals.find((q) => q.id === id);
    expect(place, p).toBeDefined();
    return place!.streetNode;
  }
  let best = -1;
  let bestD = Infinity;
  for (let n = 0; n < net.nodeCount; n += 1) {
    const d = Math.hypot(net.x(n) - p[0], net.y(n) - p[1]);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  expect(bestD, `a street node within 25 m of ${p.join(',')}`).toBeLessThan(25);
  return best;
}

describe('walking network bridges', () => {
  it('every bridge edge joins two large parts of the network, except the named dead ends', () => {
    const sides = bridgeSides();
    expect(sides.length, 'bridge edges in the walking network').toBeGreaterThanOrEqual(450);
    const deadEnds = sides.filter((s) => s.smaller < LARGE);
    const unexpected = deadEnds.filter((s) => !DEAD_END_EXCEPTIONS.has(s.key)).map((s) => `${s.key} (reaches ${s.smaller})`);
    expect(unexpected, 'bridges whose landing does not join its bank').toEqual([]);
    const deadKeys = new Set(deadEnds.map((s) => s.key));
    const stale = [...DEAD_END_EXCEPTIONS.keys()].filter((k) => !deadKeys.has(k));
    expect(stale, 'listed exceptions that are no longer dead ends (remove them from the list)').toEqual([]);
  });

  it('the named crossings join both banks', () => {
    const sides = bridgeSides();
    for (const name of NAMED_BRIDGES) {
      const own = sides.filter((s) => s.name === name);
      expect(own.length, `${name} has a bridge edge in the walking network`).toBeGreaterThan(0);
      for (const s of own) expect(s.smaller, `${s.key}: nodes reached from its weaker landing`).toBeGreaterThanOrEqual(LARGE);
    }
  });

  it('classic walks stay close to the straight line', () => {
    const report: string[] = [];
    for (const w of CLASSIC_WALKS) {
      const a = nodeAt(w.from);
      const b = nodeAt(w.to);
      const path = net.findPath(a, b);
      expect(path, `${w.name}: a route exists`).not.toBeNull();
      let len = 0;
      for (const ei of path!) len += layout.streets.edges[ei].length;
      const straight = Math.hypot(net.x(a) - net.x(b), net.y(a) - net.y(b));
      const bound = Math.max(1.6 * straight, 1.05 * w.realMaxM);
      if (len > bound) report.push(`${w.name}: ${len.toFixed(0)} m walked, straight ${straight.toFixed(0)} m, bound ${bound.toFixed(0)} m`);
    }
    expect(report).toEqual([]);
  });

  it('walkable streets run no deeper into buildings than the pinned data does', () => {
    const deep = deepInBuildings(layout);
    // Guards the measure itself: a broken helper that finds nothing inside buildings must not pass as an improvement.
    expect(deep.metres, 'metres of street deep inside buildings (measure sanity)').toBeGreaterThan(10_000);
    expect(deep.metres, 'metres of walkable street more than 1.5 m inside a building').toBeLessThanOrEqual(DEEP_IN_BUILDINGS_MAX_M);
    expect(deep.edges, 'walkable edges with over 2 m deep inside a building').toBeLessThanOrEqual(DEEP_IN_BUILDINGS_MAX_EDGES);
  });
});
