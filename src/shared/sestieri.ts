// Sestiere classification and realistic Venetian ground elevation above ZMPS (Zero Mareografico di Punta della Salute).
// Piazza San Marco (~0.82 m) is Venice's lowest basin and floods first during Acqua Alta.

import { pointInFlatRing, project } from './geo.ts';
import type { SestiereId } from './layout.ts';

export interface SestiereMeta {
  id: SestiereId;
  label: string;
  /** Representative centre in local metres. */
  x: number;
  y: number;
  /** Typical rent multiplier and tourist share. */
  rentFactor: number;
  touristWeight: number;
  colour: number;
}

const p = (lat: number, lon: number): [number, number] => project(lat, lon);

const CENTRES: Record<SestiereId, [number, number]> = {
  'san-marco': p(45.4342, 12.3378),
  'san-polo': p(45.4380, 12.3312),
  'santa-croce': p(45.4394, 12.3228),
  dorsoduro: p(45.4320, 12.3258),
  cannaregio: p(45.4448, 12.3270),
  castello: p(45.4348, 12.3525),
  giudecca: p(45.4262, 12.3260),
  'san-giorgio': p(45.4292, 12.3435),
  tronchetto: p(45.4395, 12.3075),
};

export const SESTIERI: readonly SestiereMeta[] = [
  { id: 'san-marco', label: 'San Marco', x: CENTRES['san-marco'][0], y: CENTRES['san-marco'][1], rentFactor: 1.65, touristWeight: 0.34, colour: 0xd99b43 },
  { id: 'san-polo', label: 'San Polo', x: CENTRES['san-polo'][0], y: CENTRES['san-polo'][1], rentFactor: 1.35, touristWeight: 0.18, colour: 0xc96a4b },
  { id: 'santa-croce', label: 'Santa Croce', x: CENTRES['santa-croce'][0], y: CENTRES['santa-croce'][1], rentFactor: 1.05, touristWeight: 0.08, colour: 0x7e96a8 },
  { id: 'dorsoduro', label: 'Dorsoduro', x: CENTRES['dorsoduro'][0], y: CENTRES['dorsoduro'][1], rentFactor: 1.22, touristWeight: 0.14, colour: 0xd4845a },
  { id: 'cannaregio', label: 'Cannaregio', x: CENTRES['cannaregio'][0], y: CENTRES['cannaregio'][1], rentFactor: 1.08, touristWeight: 0.11, colour: 0xb97b62 },
  { id: 'castello', label: 'Castello', x: CENTRES['castello'][0], y: CENTRES['castello'][1], rentFactor: 0.98, touristWeight: 0.09, colour: 0x8ea371 },
  { id: 'giudecca', label: 'Giudecca', x: CENTRES['giudecca'][0], y: CENTRES['giudecca'][1], rentFactor: 0.90, touristWeight: 0.04, colour: 0x6f9694 },
  { id: 'san-giorgio', label: 'San Giorgio Maggiore', x: CENTRES['san-giorgio'][0], y: CENTRES['san-giorgio'][1], rentFactor: 0.85, touristWeight: 0.02, colour: 0xc9b48d },
  { id: 'tronchetto', label: 'Tronchetto', x: CENTRES['tronchetto'][0], y: CENTRES['tronchetto'][1], rentFactor: 0.75, touristWeight: 0.0, colour: 0x7b8085 },
];

export const SESTIERE_BY_ID: ReadonlyMap<SestiereId, SestiereMeta> = new Map(SESTIERI.map((s) => [s.id, s]));

const RIALTO_XY = p(45.4380, 12.3359);
const ACCADEMIA_XY = p(45.4317, 12.3289);
const SANTA_LUCIA_XY = p(45.4411, 12.3210);
const TRONCHETTO_X = p(45.440, 12.3128)[0];
const GIUDECCA_CUT_Y = p(45.4292, 12.330)[1];
const SAN_GIORGIO_XY = p(45.4292, 12.3435);

/** Classify any local (x, y) metre coordinate into historic Venice's sestieri. */
export function sestiereAt(x: number, y: number): SestiereId {
  if (x < TRONCHETTO_X && y > GIUDECCA_CUT_Y) return 'tronchetto';
  if (Math.hypot(x - SAN_GIORGIO_XY[0], y - SAN_GIORGIO_XY[1]) < 360) return 'san-giorgio';
  // South of the Giudecca Canal
  const giudeccaLineY = GIUDECCA_CUT_Y - 0.14 * (x + 200);
  if (y < giudeccaLineY) return 'giudecca';
  // East of Rio di Palazzo / Campo SS. Giovanni e Paolo -> Castello
  if (x > 690 || (x > 520 && y < -420)) return 'castello';
  // North of the upper Grand Canal -> Cannaregio
  if (y > 390 || (y > 220 && x > -50 && x < 720)) return 'cannaregio';
  // Inside the eastern bend of the Grand Canal -> San Marco
  if (x > 110 && y < 220 && y > -680 && x > 140 - (y + 300) * 0.28) return 'san-marco';
  // South of Rio Nuovo / Grand Canal bend -> Dorsoduro
  if (y < -220) return 'dorsoduro';
  // Northwest of San Polo -> Santa Croce
  if (x < -420) return 'santa-croce';
  return 'san-polo';
}

/** Canonical simplified OSM polygon of Piazza San Marco (way 172349507) + Piazzetta San Marco down to the Molo. */
export const PIAZZA_SAN_MARCO_RING: readonly number[] = [
  521.9, -397.5, 518.6, -389.1, 506.9, -393.2, 502.6, -381.3, 523.5, -372.7,
  522.1, -369.2, 540.4, -361.5, 525.8, -314.1, 557.7, -303.9, 556.3, -299.2,
  561.5, -297.7, 560.9, -295.4, 572.8, -293.6, 574.2, -291.5, 564.9, -268.4,
  558.6, -270.9, 559.4, -272.9, 548.0, -279.7, 548.9, -281.6, 514.4, -301.1,
  513.2, -305.4, 363.1, -397.6, 382.9, -451.9,
];

const PIAZZA_MIN_X = 363.1;
const PIAZZA_MAX_X = 574.2;
const PIAZZA_MIN_Y = -451.9;
const PIAZZA_MAX_Y = -268.4;

// Precomputed Piazza San Marco edge segments [ax, ay, dx, dy, invL2] for division-free distance queries (R22).
const PIAZZA_EDGES = ((): Float64Array => {
  const r = PIAZZA_SAN_MARCO_RING;
  const n = r.length / 2;
  const out = new Float64Array(n * 5);
  for (let idx = 0; idx < n; idx += 1) {
    const i = idx * 2;
    const j = i + 2 < r.length ? i + 2 : 0;
    const ax = r[i];
    const ay = r[i + 1];
    const dx = r[j] - ax;
    const dy = r[j + 1] - ay;
    const l2 = dx * dx + dy * dy;
    out[idx * 5] = ax;
    out[idx * 5 + 1] = ay;
    out[idx * 5 + 2] = dx;
    out[idx * 5 + 3] = dy;
    out[idx * 5 + 4] = l2 > 0 ? 1 / l2 : 0;
  }
  return out;
})();

function distToPiazzaRing(x: number, y: number): number {
  if (x >= PIAZZA_MIN_X && x <= PIAZZA_MAX_X && y >= PIAZZA_MIN_Y && y <= PIAZZA_MAX_Y) {
    if (pointInFlatRing(x, y, PIAZZA_SAN_MARCO_RING)) return 0;
  } else {
    const bx = x < PIAZZA_MIN_X ? PIAZZA_MIN_X - x : x > PIAZZA_MAX_X ? x - PIAZZA_MAX_X : 0;
    const by = y < PIAZZA_MIN_Y ? PIAZZA_MIN_Y - y : y > PIAZZA_MAX_Y ? y - PIAZZA_MAX_Y : 0;
    if (bx * bx + by * by >= 214 * 214) return 215;
  }
  let bestSq = Infinity;
  const e = PIAZZA_EDGES;
  for (let i = 0; i < e.length; i += 5) {
    const ax = e[i];
    const ay = e[i + 1];
    const dx = e[i + 2];
    const dy = e[i + 3];
    const invL2 = e[i + 4];
    let t = invL2 > 0 ? ((x - ax) * dx + (y - ay) * dy) * invL2 : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const px = x - (ax + dx * t);
    const py = y - (ay + dy * t);
    const d2 = px * px + py * py;
    if (d2 < bestSq) bestSq = d2;
  }
  return Math.sqrt(bestSq);
}

/**
 * Ground pavement elevation above ZMPS (metres) at (x, y).
 * Reflects Venice's real topography:
 * - Piazza San Marco & Piazzetta: 0.82 m (floods completely below +0.85 m during Acqua Alta)
 * - Rialto Mercato / Riva del Vin: 0.96–1.08 m
 * - Low Cannaregio / San Polo / Dorsoduro riva: 1.05–1.20 m
 * - Castello, Giudecca, Piazzale Roma, Santa Lucia: 1.25–1.45 m
 */
export function elevationAt(x: number, y: number): number {
  // Piazza San Marco + Piazzetta San Marco flat low basin (+0.82 m ZMPS across the entire mapped OSM Piazza
  // plus a 24 m rim so every triangulated island/campo/marble facet over the exposed square floods below +0.85 m, F14).
  const dPiazza = x > 140 && x < 790 && y > -680 && y < -60 ? distToPiazzaRing(x, y) : Infinity;
  if (dPiazza <= 24) return 0.82;

  let elev = 1.22;
  // Rialto waterfront depression
  const dxR = x - RIALTO_XY[0];
  const dyR = y - RIALTO_XY[1];
  const dR2 = dxR * dxR + dyR * dyR;
  if (dR2 < 180 * 180) {
    const t = 1 - Math.sqrt(dR2) / 180;
    elev -= 0.22 * t * t;
  }
  // Low Campo Accademia / Dorsoduro bend
  const dxA = x - ACCADEMIA_XY[0];
  const dyA = y - ACCADEMIA_XY[1];
  const dA2 = dxA * dxA + dyA * dyA;
  if (dA2 < 150 * 150) {
    const t = 1 - Math.sqrt(dA2) / 150;
    elev -= 0.14 * t * t;
  }
  // Elevated railway/port/Tronchetto/Castello areas
  const dxS = x - SANTA_LUCIA_XY[0];
  const dyS = y - SANTA_LUCIA_XY[1];
  const dS2 = dxS * dxS + dyS * dyS;
  if (dS2 < 420 * 420) {
    const t = 1 - Math.sqrt(dS2) / 420;
    elev += 0.18 * t;
  }
  const s = sestiereAt(x, y);
  if (s === 'castello' || s === 'giudecca' || s === 'tronchetto') elev += 0.12;
  if (s === 'san-giorgio') elev += 0.16;

  // Smooth blend from the +0.82 m Piazza San Marco basin rim outward over 190 m
  if (dPiazza < 214) {
    const u = (dPiazza - 24) / 190;
    const blend = u * u * (3 - 2 * u);
    elev = 0.82 + (elev - 0.82) * blend;
  }
  return Math.round(Math.max(0.80, Math.min(1.55, elev)) * 100) / 100;
}

/**
 * Rendered railway track top surface elevation (metres above ZMPS) for Santa Lucia tracks.
 * Shared verbatim by `src/render/static/bridges.ts`, `tools/osm/canals.ts`, and `src/sim/marine/marine.ts`
 * so viaduct soffits over Canale della Scomenzera and Canale di Santa Chiara match exact marine clearances (F2).
 */
export function railElevationAt(x: number, y: number): number {
  const base = elevationAt(x, y) + 0.16;
  // Flat-topped elevated viaduct plateau (+5.5 m above base => ~6.9 m top / 6.6 m soffit) across Canale della Scomenzera
  if (x > -1620 && x < -1290 && y > 690 && y < 990) {
    const r = Math.min(1, Math.hypot((x + 1455) / 160, (y - 845) / 145));
    const lift = r <= 0.72 ? 1 : Math.max(0, 1 - ((r - 0.72) / 0.28) ** 2);
    return base + lift * 5.5;
  }
  // Flat-topped elevated viaduct plateau across Canale di Santa Chiara / Canal Grande west entrance
  if (x > -1360 && x < -1140 && y > 370 && y < 580) {
    const r = Math.min(1, Math.hypot((x + 1255) / 105, (y - 475) / 100));
    const lift = r <= 0.72 ? 1 : Math.max(0, 1 - ((r - 0.72) / 0.28) ** 2);
    return base + lift * 5.5;
  }
  return base;
}

/** Subdivide a flat `[x0, y0, x1, y1, ...]` polyline so no segment exceeds `maxSegLen` metres.
 *  Shared by `bridges.ts`, `tools/osm/canals.ts` and `marine.ts` so piecewise-linear rendered rail
 *  viaduct decks and published marine bridge clearances agree to the millimetre (F2). */
export function subdividePolyline(pts: readonly number[], maxSegLen = 4): number[] {
  if (pts.length < 4) return [...pts];
  const out: number[] = [pts[0], pts[1]];
  for (let i = 2; i < pts.length; i += 2) {
    const ax = pts[i - 2];
    const ay = pts[i - 1];
    const bx = pts[i];
    const by = pts[i + 1];
    const len = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(len / maxSegLen));
    for (let k = 1; k <= n; k += 1) {
      const t = k / n;
      out.push(ax + (bx - ax) * t, ay + (by - ay) * t);
    }
  }
  return out;
}
