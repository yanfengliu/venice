// Shared pure geometry of Venice's Acqua Alta elevated timber passerelle decks, octagonal
// corner landings, and sloped wooden boarding ramps connecting paving to the +1.48 m walkways.
// Shared single source of truth between rendering (ground.ts), crowd grounding (people-layer.ts),
// and geometry tests (geometry.test.ts).

import type { Streets } from './layout.ts';
import { elevationAt } from './sestieri.ts';

export const PASSERELLA_WIDTH_M = 1.85;
export const PASSERELLA_HALF_W = PASSERELLA_WIDTH_M * 0.5;
export const PASSERELLA_DECK_H = 1.48;
export const PASSERELLA_RAMP_LEN = 2.6;

export interface PasserellaRamp {
  /** The street edge the ramp runs down, from its `a` end when `atA` (the passerella end). */
  readonly edge: number;
  readonly atA: boolean;
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly dx: number;
  readonly dy: number;
  readonly len: number;
  /** Fraction of `len` at the top kept flat at `zA = 1.48 m` so the ramp joins the corner disk seamlessly. */
  readonly flatFrac: number;
  readonly zA: number;
  readonly zB: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** Exact elevation along a sloped wooden passerella boarding ramp at normalized distance `u in [0, 1]`. */
export function rampZAtU(r: PasserellaRamp, u: number): number {
  if (u <= r.flatFrac) return r.zA;
  const s = Math.max(0, Math.min(1, (u - r.flatFrac) / Math.max(1e-4, 1 - r.flatFrac)));
  return r.zA + (r.zB - r.zA) * s;
}

export interface PasserellaCorner {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** Derive sloped 1.85 m Venetian wooden boarding ramps wherever a non-passerella street edge
 *  connects into a passerella node on paving below +1.42 m. */
export function buildPasserellaRamps(streets?: Streets): PasserellaRamp[] {
  if (!streets) return [];
  const passNodes = new Set<number>();
  for (const e of streets.edges) {
    if (e.passerella && e.kind !== 'bridge') {
      passNodes.add(e.a);
      passNodes.add(e.b);
    }
  }
  const ramps: PasserellaRamp[] = [];
  const addRamp = (edge: number, pn: number, on: number, bothEnds: boolean): void => {
    const ax = streets.nodes[pn * 3];
    const ay = streets.nodes[pn * 3 + 1];
    const ox = streets.nodes[on * 3];
    const oy = streets.nodes[on * 3 + 1];
    const edgeLen = Math.hypot(ox - ax, oy - ay);
    if (edgeLen < 1.0) return;
    if (elevationAt(ax, ay) >= 1.42) return;
    // Start 0.55 m from the junction with a flat top landing out to 0.98 m (flush with the 0.925 m corner disk,
    // zero diagonal pinch and zero vertical lip!), then slope smoothly over 2.2 m down onto paving!
    const ux = (ox - ax) / edgeLen;
    const uy = (oy - ay) / edgeLen;
    // Keep the flat top landing >= PASSERELLA_HALF_W (0.95 m) so it joins the 0.925 m corner disk with ZERO cliff,
    // then slope gently (~11 deg, 3.2 m run) down to ground paving!
    const flatEndD = bothEnds ? Math.min(0.96, edgeLen * 0.24) : Math.min(0.96, edgeLen * 0.35);
    const maxRun = bothEnds ? Math.max(flatEndD + 0.8, edgeLen * 0.48) : edgeLen;
    const endD = Math.min(flatEndD + 3.2, maxRun);
    const len = endD;
    if (len < 0.8) return;
    const flatFrac = Math.max(0, Math.min(0.42, flatEndD / len));
    const rx0 = ax;
    const ry0 = ay;
    const bx = ax + ux * endD;
    const by = ay + uy * endD;
    const zB = elevationAt(bx, by);
    ramps.push({
      edge,
      atA: streets.edges[edge].a === pn,
      ax: rx0,
      ay: ry0,
      bx,
      by,
      dx: bx - rx0,
      dy: by - ry0,
      len,
      flatFrac,
      zA: PASSERELLA_DECK_H,
      zB,
      minX: Math.min(rx0, bx) - PASSERELLA_HALF_W - 0.5,
      maxX: Math.max(rx0, bx) + PASSERELLA_HALF_W + 0.5,
      minY: Math.min(ry0, by) - PASSERELLA_HALF_W - 0.5,
      maxY: Math.max(ry0, by) + PASSERELLA_HALF_W + 0.5,
    });
  };
  for (let ei = 0; ei < streets.edges.length; ei += 1) {
    const e = streets.edges[ei];
    if (e.passerella || e.kind === 'bridge') continue;
    const aP = passNodes.has(e.a);
    const bP = passNodes.has(e.b);
    if (!aP && !bP) continue;
    const both = aP && bP;
    if (aP) addRamp(ei, e.a, e.b, both);
    if (bP) addRamp(ei, e.b, e.a, both);
  }
  return ramps;
}

/** Collect every passerella vertex (junctions & bends) where a flush 0.925 m timber corner disk
 *  closes V-wedge gaps between non-collinear 1.85 m plank segments. */
export function buildPasserellaCorners(passerelle: readonly (readonly number[])[]): PasserellaCorner[] {
  const seen = new Set<string>();
  const corners: PasserellaCorner[] = [];
  const r = PASSERELLA_HALF_W;
  for (const line of passerelle) {
    for (let i = 0; i < line.length; i += 2) {
      const x = line[i];
      const y = line[i + 1];
      const key = `${Math.round(x * 10)},${Math.round(y * 10)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      corners.push({
        x,
        y,
        r,
        minX: x - r - 0.2,
        maxX: x + r + 0.2,
        minY: y - r - 0.2,
        maxY: y + r + 0.2,
      });
    }
  }
  return corners;
}
