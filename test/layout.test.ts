// Layout verification: real Venice islands, canal cutouts, connected canal network, ACTV piers,
// footbridges, iconic landmarks, businesses and OpenStreetMap ODbL provenance.

import { describe, expect, it } from 'vitest';
import { alongFlatPolyline, bridgeArchOffset, closestOnSegment, dist, pointInFlatRing } from '../src/shared/geo.ts';
import { resolvePontoons, starboardOffsetForCanal } from '../src/shared/pontoons.ts';
import { elevationAt, railElevationAt, subdividePolyline } from '../src/shared/sestieri.ts';
import { WalkNet } from '../src/sim/city/walk-net.ts';
import { CONFIG } from '../src/sim/config.ts';
import { MeshBuilder, ribbonPolyline, rgb } from '../src/render/builder.ts';
import { loadDiskLayout, loadProvenance } from './helpers/layout.ts';
import { asEmitted } from './helpers/emitted.ts';

describe('Venice OSM layout', async () => {
  const layout = await loadDiskLayout();
  const provenance = loadProvenance();

  it('records valid OpenStreetMap ODbL provenance', () => {
    expect(provenance.license).toContain('ODbL');
    expect(provenance.attribution).toContain('OpenStreetMap');
    expect(Object.keys(provenance.themes)).toEqual(expect.arrayContaining(['water', 'streets', 'buildings', 'places']));
  });

  it('contains historic Venice islands, canal cutouts and Acqua Alta passerelle', () => {
    expect(layout.land.islands.length).toBeGreaterThanOrEqual(8);
    expect(layout.land.canalCutouts.length).toBeGreaterThanOrEqual(80);
    expect(layout.land.passerelle.length).toBeGreaterThanOrEqual(4);
  });

  it('has a single connected navigable canal network with real ACTV piers, stazi and wharves', () => {
    const { nodes, edges, piers, stazi, wharves } = layout.canals;
    expect(nodes.length).toBeGreaterThanOrEqual(80);
    expect(edges.length).toBeGreaterThanOrEqual(100);
    expect(piers.length).toBeGreaterThanOrEqual(20);
    expect(stazi.length).toBeGreaterThanOrEqual(8);
    expect(wharves.length).toBeGreaterThanOrEqual(8);

    // Every canal node is mutually reachable
    const adj: number[][] = Array.from({ length: nodes.length }, () => []);
    for (const e of edges) {
      adj[e.a].push(e.b);
      adj[e.b].push(e.a);
    }
    const seen = new Uint8Array(nodes.length);
    const q = [0];
    seen[0] = 1;
    for (let h = 0; h < q.length; h += 1) {
      for (const v of adj[q[h]]) {
        if (!seen[v]) {
          seen[v] = 1;
          q.push(v);
        }
      }
    }
    expect(q.length).toBe(nodes.length);

    // Bridge clearances distinguish open channels from bridged canals
    expect(edges.some((e) => e.clearance < 4.5)).toBe(true);
    expect(edges.some((e) => e.clearance > 50)).toBe(true);
  });

  it('contains Venice pedestrian streets, >=200 bridges and all four iconic Grand Canal bridges', () => {
    const { nodes, edges, bridges, portals } = layout.streets;
    expect(nodes.length / 3).toBeGreaterThanOrEqual(1000);
    expect(edges.length).toBeGreaterThanOrEqual(1200);
    expect(bridges.length).toBeGreaterThanOrEqual(200);
    expect(portals.length).toBeGreaterThanOrEqual(4);
    for (const style of ['rialto', 'accademia', 'scalzi', 'costituzione'] as const) {
      expect(bridges.filter((b) => b.style === style).length).toBe(1);
    }

    // Santa Lucia, Piazzale Roma, San Zaccaria and Fondamente Nove all lie on one contiguous walking component
    const n = nodes.length / 3;
    const adj: number[][] = Array.from({ length: n }, () => []);
    for (const e of edges) {
      adj[e.a].push(e.b);
      adj[e.b].push(e.a);
    }
    const comp = new Int32Array(n).fill(-1);
    const start = portals.find((p) => p.id === 'santa-lucia')!.streetNode;
    const q = [start];
    comp[start] = 0;
    for (let h = 0; h < q.length; h += 1) {
      for (const v of adj[q[h]]) {
        if (comp[v] === -1) {
          comp[v] = 0;
          q.push(v);
        }
      }
    }
    for (const id of ['piazzale-roma', 'san-zaccaria-ferry', 'fondamente-nove-ferry']) {
      const portal = portals.find((p) => p.id === id)!;
      expect(comp[portal.streetNode]).toBe(0);
    }
  });

  it('contains thousands of Venetian buildings and key landmarks', () => {
    expect(layout.buildings.length).toBeGreaterThanOrEqual(4000);
    const landmarks = new Set(layout.buildings.map((b) => b.landmark).filter(Boolean));
    expect(landmarks.has('campanile-san-marco')).toBe(true);
    expect(landmarks.has('basilica-san-marco')).toBe(true);
    expect(landmarks.has('palazzo-ducale')).toBe(true);
    expect(landmarks.has('salute')).toBe(true);
  });

  it('contains Venetian businesses across all major economic sectors and campi', () => {
    const { businesses, campi } = layout.places;
    expect(businesses.length).toBeGreaterThanOrEqual(150);
    expect(campi.length).toBeGreaterThanOrEqual(10);
    const kinds = new Set(businesses.map((b) => b.kind));
    for (const req of ['hotel', 'restaurant', 'bacaro', 'cafe', 'market', 'artisan', 'grocery', 'museum', 'hospital'] as const) {
      expect(kinds.has(req)).toBe(true);
    }

    // F29: stratified coverage across ALL 7 historic Venetian sestieri (no west-to-east truncation)
    for (const sestiere of ['san-marco', 'san-polo', 'santa-croce', 'dorsoduro', 'cannaregio', 'castello', 'giudecca'] as const) {
      const inSest = businesses.filter((b) => b.sestiere === sestiere);
      expect(inSest.filter((b) => b.kind === 'restaurant').length).toBeGreaterThanOrEqual(3);
      expect(inSest.filter((b) => b.kind === 'cafe' || b.kind === 'bacaro').length).toBeGreaterThanOrEqual(3);
      expect(inSest.filter((b) => b.kind === 'hotel').length).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps every canal centerline and starboard/port travel lane in open water and clear of building footprints at <=1 m sampling (F0, F32)', () => {
    const bboxOf = (ring: readonly number[]) => {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i];
        const y = ring[i + 1];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      return { x0, y0, x1, y1 };
    };
    const inPoly = (
      x: number,
      y: number,
      p: { outer: readonly number[]; holes?: readonly (readonly number[])[]; box: ReturnType<typeof bboxOf> },
    ): boolean => {
      if (x < p.box.x0 || x > p.box.x1 || y < p.box.y0 || y > p.box.y1) return false;
      if (!pointInFlatRing(x, y, p.outer)) return false;
      if (p.holes) {
        for (const h of p.holes) {
          if (pointInFlatRing(x, y, h)) return false;
        }
      }
      return true;
    };
    const islands = layout.land.islands.map((isl) => ({ ...isl.poly, box: bboxOf(isl.poly.outer) }));
    const cutouts = layout.land.canalCutouts.map((c) => ({ ...c, box: bboxOf(c.outer) }));
    const isOpenWater = (x: number, y: number): boolean => {
      let onIsland = false;
      for (const isl of islands) {
        if (inPoly(x, y, isl)) {
          onIsland = true;
          break;
        }
      }
      if (!onIsland) return true;
      for (const c of cutouts) {
        if (inPoly(x, y, c)) return true;
      }
      return false;
    };

    const bBoxes = layout.buildings.map((b) => ({ poly: b.poly, ...bboxOf(b.poly) }));
    const clearOfBuildings = (x: number, y: number, pad: number): boolean => {
      for (const bb of bBoxes) {
        if (x < bb.x0 - pad || x > bb.x1 + pad || y < bb.y0 - pad || y > bb.y1 + pad) continue;
        if (pointInFlatRing(x, y, bb.poly)) return false;
        for (let i = 0; i < bb.poly.length; i += 2) {
          const j = (i + 2) % bb.poly.length;
          if (closestOnSegment([x, y], [bb.poly[i], bb.poly[i + 1]], [bb.poly[j], bb.poly[j + 1]]).distance < pad) {
            return false;
          }
        }
      }
      return true;
    };

    let dryHits = 0;
    let buildingHits = 0;
    let narrowSpines = 0;
    for (const e of layout.canals.edges) {
      if ((e.kind === 'grand' || e.kind === 'giudecca' || (e.kind === 'main' && !/Approach$/.test(e.name ?? ''))) && e.width < 18.5) {
        narrowSpines += 1;
      }
      const off = starboardOffsetForCanal(e.kind, e.width, CONFIG.marine.laneOffsetFraction);
      const halfBeam = e.kind === 'rio' ? 0.7 : 1.7;
      const steps = Math.max(4, Math.ceil(e.length / 1.0));
      for (let s = 0; s <= steps; s += 1) {
        const distS = (s / steps) * e.length;
        const sample = alongFlatPolyline(e.pts, distS);
        const pB = alongFlatPolyline(e.pts, Math.max(0, distS - 10));
        const pF = alongFlatPolyline(e.pts, Math.min(e.length, distS + 10));
        const h = Math.hypot(pF.x - pB.x, pF.y - pB.y) > 0.01 ? Math.atan2(pF.y - pB.y, pF.x - pB.x) : sample.heading;
        const sx = Math.sin(h);
        const sy = -Math.cos(h);
        const pts: [number, number][] =
          off > 0
            ? [
                [sample.x, sample.y],
                [sample.x + sx * off, sample.y + sy * off],
                [sample.x - sx * off, sample.y - sy * off],
              ]
            : [[sample.x, sample.y]];
        for (const [px, py] of pts) {
          if (!isOpenWater(px, py)) dryHits += 1;
          if (!clearOfBuildings(px, py, halfBeam)) buildingHits += 1;
        }
      }
    }
    expect(dryHits).toBe(0);
    expect(buildingHits).toBe(0);
    expect(narrowSpines).toBe(0);

    // F32: every ACTV pier pontoon's ALL 4 corners sit strictly in open water within 18 m of its canalNode,
    // and every pier/wharf/stazio streetNode sits strictly on solid ground immediately behind its resolved quay-flush pontoon!
    const pontoonsByPierId = new Map(resolvePontoons(layout.canals, layout.land, layout.buildings).map((pt) => [pt.pierId, pt]));
    for (const pier of layout.canals.piers) {
      const cn = layout.canals.nodes[pier.canalNode];
      const pt = pontoonsByPierId.get(pier.id)!;
      const psx = layout.streets.nodes[pier.streetNode * 3];
      const psy = layout.streets.nodes[pier.streetNode * 3 + 1];
      expect(dist([pier.x, pier.y], [cn.x, cn.y]), `pier ${pier.id} canalNode distance`).toBeLessThanOrEqual(18);
      expect(dist([pt.x, pt.y], [psx, psy]), `pier ${pier.id} pontoon-to-streetNode handoff distance`).toBeLessThanOrEqual(32);
      expect(isOpenWater(pier.x, pier.y), `pier ${pier.id} open water`).toBe(true);
      for (const dx of [-5.75, 5.75]) {
        for (const dy of [-2.2, 2.2]) {
          expect(isOpenWater(pier.x + dx, pier.y + dy), `pier ${pier.id} pontoon corner wet`).toBe(true);
        }
      }
      expect(isOpenWater(psx, psy), `pier ${pier.id} streetNode on solid land`).toBe(false);
      expect(clearOfBuildings(pier.x, pier.y, 0.5), `pier ${pier.id} clear of buildings`).toBe(true);
    }
    for (const wharf of layout.canals.wharves) {
      const sx = layout.streets.nodes[wharf.streetNode * 3];
      const sy = layout.streets.nodes[wharf.streetNode * 3 + 1];
      expect(dist([wharf.x, wharf.y], [sx, sy]), `wharf ${wharf.id} streetNode distance`).toBeLessThanOrEqual(70);
      expect(isOpenWater(sx, sy), `wharf ${wharf.id} streetNode on solid land`).toBe(false);
    }
    for (const st of layout.canals.stazi) {
      const cn = layout.canals.nodes[st.canalNode];
      const sx = layout.streets.nodes[st.streetNode * 3];
      const sy = layout.streets.nodes[st.streetNode * 3 + 1];
      expect(isOpenWater(st.x, st.y), `stazio ${st.id} marker wet`).toBe(true);
      expect(clearOfBuildings(st.x, st.y, 0.4), `stazio ${st.id} marker clear of buildings`).toBe(true);
      expect(dist([st.x, st.y], [cn.x, cn.y]), `stazio ${st.id} near canalNode`).toBeLessThanOrEqual(15);
      expect(isOpenWater(sx, sy), `stazio ${st.id} streetNode on solid land`).toBe(false);
    }
    // F7: every business site AND assigned door sits strictly on solid ground on the SAME dry bank (never across water!),
    // every door sits strictly OUTSIDE all buildings (accounting for courtyards), Gritti Palace stays in Palazzo Pisani Gritti,
    // and door-to-receiving-façade routes never pierce a different building!
    const bldgAt = (x: number, y: number): number => {
      for (let bi = 0; bi < layout.buildings.length; bi += 1) {
        const b = layout.buildings[bi];
        if (!pointInFlatRing(x, y, b.poly)) continue;
        if (b.holes?.some((h) => pointInFlatRing(x, y, h))) continue;
        return bi;
      }
      return -1;
    };
    const nearestFacade = (x: number, y: number, poly: readonly number[]): { x: number; y: number; d: number } => {
      let bestD = Infinity;
      let bx = x;
      let by = y;
      for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
        const x0 = poly[j], y0 = poly[j + 1], x1 = poly[i], y1 = poly[i + 1];
        const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2)) : 0;
        const px = x0 + dx * t, py = y0 + dy * t;
        const d = Math.hypot(x - px, y - py);
        if (d < bestD) { bestD = d; bx = px; by = py; }
      }
      return { x: bx, y: by, d: bestD };
    };
    for (const biz of layout.places.businesses) {
      expect(isOpenWater(biz.x, biz.y), `business ${biz.id} site on solid land`).toBe(false);
      const bsx = layout.streets.nodes[biz.streetNode * 3];
      const bsy = layout.streets.nodes[biz.streetNode * 3 + 1];
      expect(isOpenWater(bsx, bsy), `business ${biz.id} door on solid land`).toBe(false);
      expect(bldgAt(bsx, bsy), `business ${biz.id} door strictly outside all buildings`).toBe(-1);
      const d = Math.hypot(bsx - biz.x, bsy - biz.y);
      const st = Math.max(8, Math.ceil(d * 3));
      for (let k = 0; k <= st; k += 1) {
        const frac = k / st;
        expect(
          isOpenWater(biz.x + (bsx - biz.x) * frac, biz.y + (bsy - biz.y) * frac),
          `business ${biz.id} same-bank access to door`,
        ).toBe(false);
      }
      const ownB = bldgAt(biz.x, biz.y);
      if (ownB !== -1) {
        const fp = nearestFacade(bsx, bsy, layout.buildings[ownB].poly);
        const fSteps = Math.max(10, Math.ceil(fp.d * 4));
        let otherM = 0;
        for (let k = 0; k <= fSteps; k += 1) {
          const frac = k / fSteps;
          const hitB = bldgAt(bsx + (fp.x - bsx) * frac, bsy + (fp.y - bsy) * frac);
          if (hitB !== -1 && hitB !== ownB) otherM += fp.d / fSteps;
        }
        expect(otherM, `business ${biz.id} door->façade pierces another building`).toBeLessThanOrEqual(0.15);
      }
    }
    const gritti = layout.places.businesses.find((b) => b.id === 'hotel-gritti');
    expect(gritti).toBeDefined();
    const grittiBldg = bldgAt(gritti!.x, gritti!.y);
    expect(grittiBldg).toBeGreaterThanOrEqual(0);
    expect(layout.buildings[grittiBldg].name).toContain('Gritti');
    const grx = layout.streets.nodes[gritti!.streetNode * 3];
    const gry = layout.streets.nodes[gritti!.streetNode * 3 + 1];
    expect(nearestFacade(grx, gry, layout.buildings[grittiBldg].poly).d).toBeLessThan(1.0);
    // F41: every bridge renders (len >= 1 m) and every walking edge stays 100% supported by solid ground or square-ended bridge deck
    // using analytically exact boundary-crossing interval checks (catches even 0.1 mm shoreline slivers!)
    for (const br of layout.streets.bridges) {
      expect(Math.hypot(br.x1 - br.x0, br.y1 - br.y0), `bridge ${br.id} rendered length >= 1 m`).toBeGreaterThanOrEqual(1);
    }
    let unsupportedWalkEdges = 0;
    const onRenderedBridge = (x: number, y: number): boolean => {
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const halfW = br.width * 0.5;
        if (x < Math.min(br.x0, br.x1) - halfW || x > Math.max(br.x0, br.x1) + halfW) continue;
        if (y < Math.min(br.y0, br.y1) - halfW || y > Math.max(br.y0, br.y1) + halfW) continue;
        const proj = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
        if (proj < 0 || proj > len) continue;
        const perp = Math.abs(-(x - br.x0) * dy + (y - br.y0) * dx) / len;
        if (perp <= halfW) return true;
      }
      return false;
    };
    const allShoreRings: { minX: number; maxX: number; minY: number; maxY: number; ring: readonly number[] }[] = [];
    const pushShoreRing = (ring: readonly number[]): void => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < ring.length; i += 2) {
        if (ring[i] < minX) minX = ring[i];
        if (ring[i] > maxX) maxX = ring[i];
        if (ring[i + 1] < minY) minY = ring[i + 1];
        if (ring[i + 1] > maxY) maxY = ring[i + 1];
      }
      allShoreRings.push({ minX, maxX, minY, maxY, ring });
    };
    for (const isl of layout.land.islands) {
      pushShoreRing(isl.poly.outer);
      for (const h of isl.poly.holes ?? []) pushShoreRing(h);
    }
    for (const cut of layout.land.canalCutouts) {
      pushShoreRing(cut.outer);
      for (const h of cut.holes ?? []) pushShoreRing(h);
    }
    for (const e of layout.streets.edges) {
      const ax = layout.streets.nodes[e.a * 3];
      const ay = layout.streets.nodes[e.a * 3 + 1];
      const bx = layout.streets.nodes[e.b * 3];
      const by = layout.streets.nodes[e.b * 3 + 1];
      const sdx = bx - ax;
      const sdy = by - ay;
      const len = Math.hypot(sdx, sdy);
      if ((isOpenWater(ax, ay) && !onRenderedBridge(ax, ay)) || (isOpenWater(bx, by) && !onRenderedBridge(bx, by))) {
        unsupportedWalkEdges += 1;
        continue;
      }
      const ts: number[] = [0, 1];
      const eMinX = Math.min(ax, bx) - 0.1, eMaxX = Math.max(ax, bx) + 0.1;
      const eMinY = Math.min(ay, by) - 0.1, eMaxY = Math.max(ay, by) + 0.1;
      for (const sr of allShoreRings) {
        if (sr.maxX < eMinX || sr.minX > eMaxX || sr.maxY < eMinY || sr.minY > eMaxY) continue;
        const r = sr.ring;
        for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
          const x0 = r[j], y0 = r[j + 1], x1 = r[i], y1 = r[i + 1];
          const rdx = x1 - x0, rdy = y1 - y0;
          const denom = sdx * rdy - sdy * rdx;
          if (Math.abs(denom) <= 1e-12) continue;
          const t = ((x0 - ax) * rdy - (y0 - ay) * rdx) / denom;
          if (t <= 1e-9 || t >= 1 - 1e-9) continue;
          const u = ((x0 - ax) * sdy - (y0 - ay) * sdx) / denom;
          if (u >= -1e-9 && u <= 1 + 1e-9) ts.push(t);
        }
      }
      const steps = Math.max(10, Math.ceil(len * 4));
      for (let s = 1; s < steps; s += 1) ts.push(s / steps);
      ts.sort((u, v) => u - v);
      for (let k = 0; k + 1 < ts.length; k += 1) {
        if ((ts[k + 1] - ts[k]) * len <= 1e-4) continue;
        const tm = (ts[k] + ts[k + 1]) * 0.5;
        const wx = ax + sdx * tm;
        const wy = ay + sdy * tm;
        if (isOpenWater(wx, wy) && !onRenderedBridge(wx, wy)) {
          unsupportedWalkEdges += 1;
          break;
        }
      }
    }
    expect(unsupportedWalkEdges).toBe(0);
    // F41: EVERY walking node AND edge (calle, campo, OR bridge) crossing water over a rendered bridge deck must
    // match rendered bridge deck elevation (never spawning or walking 2.2 m below Ponte Papadopoli or any other span!)
    const walkNet = new WalkNet(layout.streets);
    let belowBridgeDeckNodes = 0;
    let belowBridgeDeckEdges = 0;
    const matchesAnyCoveringBridgeDeck = (x: number, y: number, zVal: number, tol: number): { hasDeck: boolean; matched: boolean } => {
      let hasDeck = false;
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const proj = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
        if (proj < -1e-4 || proj > len + 1e-4) continue;
        const perp = Math.abs(-(x - br.x0) * dy + (y - br.y0) * dx) / len;
        if (perp > br.width * 0.5 + 1e-4) continue;
        hasDeck = true;
        const u = Math.max(0, Math.min(1, proj / len));
        const z = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5) + 0.25 + bridgeArchOffset(u, br.arch);
        if (Math.abs(zVal - z) <= tol) return { hasDeck: true, matched: true };
      }
      return { hasDeck, matched: false };
    };
    for (let ni = 0; ni < walkNet.nodeCount; ni += 1) {
      // Ground-level fondamenta/calle underpasses must NOT snap up onto +4.9 m overhead bridge decks (Round 11);
      // every bridge-connected node over open water beneath a rendered bridge deck must sit on a covering bridge deck!
      const hasBridgeInc = walkNet.adj[ni].some((a) => a.edge.kind === 'bridge' || walkNet.edgeBridgeIdx[a.edgeIdx] !== -1);
      if (!hasBridgeInc) continue;
      const nx = walkNet.x(ni);
      const ny = walkNet.y(ni);
      if (!isOpenWater(nx, ny)) continue;
      const chk = matchesAnyCoveringBridgeDeck(nx, ny, walkNet.elev(ni), 0.15);
      if (chk.hasDeck && !chk.matched) belowBridgeDeckNodes += 1;
    }
    expect(belowBridgeDeckNodes).toBe(0);
    for (let ei = 0; ei < layout.streets.edges.length; ei += 1) {
      const e = layout.streets.edges[ei];
      if (e.kind !== 'bridge') continue;
      const ax = walkNet.x(e.a);
      const ay = walkNet.y(e.a);
      const bx = walkNet.x(e.b);
      const by = walkNet.y(e.b);
      const steps = Math.max(8, Math.ceil(e.length * 4));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const wx = ax + (bx - ax) * t;
        const wy = ay + (by - ay) * t;
        if (!isOpenWater(wx, wy)) continue;
        const ez = walkNet.elevationOnEdge(ei, t, false);
        const chk = matchesAnyCoveringBridgeDeck(wx, wy, ez, 0.15);
        if (chk.hasDeck && !chk.matched) {
          belowBridgeDeckEdges += 1;
          break;
        }
      }
    }
    expect(belowBridgeDeckEdges).toBe(0);
    // R19: zero non-bridge street edges pierce ANY final published bridge slab [dz - deckThick, dz]
    // (catches post-pass ordering bugs where later bridge span extensions overlap calle edges like edge 6396!).
    let nonBridgeSlabPiercings = 0;
    for (let ei = 0; ei < layout.streets.edges.length; ei += 1) {
      const e = layout.streets.edges[ei];
      if (e.kind === 'bridge' || walkNet.edgeBridgeIdx[ei] !== -1) continue;
      const ax = walkNet.x(e.a);
      const ay = walkNet.y(e.a);
      const bx = walkNet.x(e.b);
      const by = walkNet.y(e.b);
      const minX = Math.min(ax, bx) - 1;
      const maxX = Math.max(ax, bx) + 1;
      const minY = Math.min(ay, by) - 1;
      const maxY = Math.max(ay, by) + 1;
      const steps = Math.max(4, Math.ceil(e.length * 4));
      let hit = false;
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const hw = br.width * 0.5;
        if (maxX < Math.min(br.x0, br.x1) - hw || minX > Math.max(br.x0, br.x1) + hw) continue;
        if (maxY < Math.min(br.y0, br.y1) - hw || minY > Math.max(br.y0, br.y1) + hw) continue;
        const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
        const deckThick = br.style === 'rialto' ? 1.05 : 0.44;
        for (let s = 1; s < steps; s += 1) {
          const t = s / steps;
          const wx = ax + (bx - ax) * t;
          const wy = ay + (by - ay) * t;
          const proj = ((wx - br.x0) * dx + (wy - br.y0) * dy) / len;
          if (proj <= 0.04 || proj >= len - 0.04) continue;
          const perp = Math.abs(-(wx - br.x0) * dy + (wy - br.y0) * dx) / len;
          if (perp >= hw - 0.02) continue;
          const dz = baseZ + 0.25 + bridgeArchOffset(proj / len, br.arch);
          const ez = walkNet.elevationOnEdge(ei, t, false);
          if (ez >= dz - deckThick + 0.02 && ez <= dz - 0.02) {
            hit = true;
            break;
          }
        }
        if (hit) break;
      }
      if (hit) nonBridgeSlabPiercings += 1;
    }
    expect(nonBridgeSlabPiercings, 'zero non-bridge street edges pierce any final published bridge slab (R19)').toBe(0);
    // R20: EVERY bridge anchored into the street graph (both abutments within 1.0 m of a street node)
    // retains its intact 1-edge crossing (catches water-audit drops on Ferrovia #136, #333, #348, #437–#440)!
    let anchoredBridges = 0;
    let brokenAnchoredBridges = 0;
    const nCount = layout.streets.nodes.length / 3;
    for (let bi = 0; bi < layout.streets.bridges.length; bi += 1) {
      const br = layout.streets.bridges[bi];
      let n0 = -1;
      let d0 = Infinity;
      let n1 = -1;
      let d1 = Infinity;
      for (let i = 0; i < nCount; i += 1) {
        const nx = layout.streets.nodes[i * 3];
        const ny = layout.streets.nodes[i * 3 + 1];
        const aD = Math.hypot(nx - br.x0, ny - br.y0);
        if (aD < d0) {
          d0 = aD;
          n0 = i;
        }
        const bD = Math.hypot(nx - br.x1, ny - br.y1);
        if (bD < d1) {
          d1 = bD;
          n1 = i;
        }
      }
      if (d0 <= 1.0 && d1 <= 1.0) {
        anchoredBridges += 1;
        const p = walkNet.findPath(n0, n1);
        if (p === null || p.length !== 1) brokenAnchoredBridges += 1;
      }
    }
    expect(anchoredBridges, 'at least 475 bridges remain anchored into the street network (R20)').toBeGreaterThanOrEqual(475);
    expect(brokenAnchoredBridges, '100% of street-anchored bridges keep a direct 1-edge walkable crossing (R20)').toBe(0);

    // F2: Ponte Manin on straight Rio de San Salvador reports true low soffit (< 1.35 m) and Santa Lucia
    // rail-crossed canals publish clearance <= rendered subdivided rail soffit (0 clearance overstatement)
    const maninEdge = layout.canals.edges.find((e) => e.name === 'Rio de San Salvador');
    expect(maninEdge).toBeDefined();
    expect(maninEdge!.clearance).toBeLessThan(1.35);
    const scomenzera = layout.canals.edges.filter((e) => e.name === 'Canale della Scomenzera' && e.clearance < 10);
    expect(scomenzera.length).toBeGreaterThanOrEqual(2);
    const railSegs: { ax: number; ay: number; dx: number; dy: number; len2: number; za: number; zb: number }[] = [];
    for (const rawRail of layout.streets.rails) {
      const sub = subdividePolyline(rawRail, 4);
      for (let k = 0; k < sub.length - 2; k += 2) {
        const ax = sub[k], ay = sub[k + 1], bx = sub[k + 2], by = sub[k + 3];
        const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
        if (len2 > 1e-4) railSegs.push({ ax, ay, dx, dy, len2, za: railElevationAt(ax, ay), zb: railElevationAt(bx, by) });
      }
    }
    for (const e of scomenzera) {
      expect(e.clearance).toBeGreaterThanOrEqual(5.3);
      let minRenderedSoffit = 99;
      for (let s = 0; s <= Math.ceil(e.length); s += 1) {
        const pt = alongFlatPolyline(e.pts, Math.min(e.length, s));
        for (const rs of railSegs) {
          const u = Math.max(0, Math.min(1, ((pt.x - rs.ax) * rs.dx + (pt.y - rs.ay) * rs.dy) / rs.len2));
          if (Math.hypot(pt.x - (rs.ax + rs.dx * u), pt.y - (rs.ay + rs.dy * u)) <= 2.2) {
            minRenderedSoffit = Math.min(minRenderedSoffit, rs.za + (rs.zb - rs.za) * u - 0.3);
          }
        }
      }
      expect(e.clearance).toBeLessThanOrEqual(minRenderedSoffit + 0.02);
    }

    // F0: No raw OSM fixed timber pier encroaches on ACTV pontoons or navigable canal fairways
    let pierEncroach = 0;
    for (const line of layout.land.piers) {
      for (let i = 0; i < line.length; i += 2) {
        const px = line[i];
        const py = line[i + 1];
        if (layout.canals.piers.some((p) => Math.hypot(px - p.x, py - p.y) < 16)) {
          pierEncroach += 1;
          break;
        }
      }
    }
    expect(pierEncroach).toBe(0);
  });

  it('assigns every stock-using business a freight wharf on its exact walkable island component (F7)', () => {
    const n = layout.streets.nodes.length / 3;
    const adj: number[][] = Array.from({ length: n }, () => []);
    for (const e of layout.streets.edges) {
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
    const wharfById = new Map(layout.canals.wharves.map((w) => [w.id, w]));
    const bBoxes = layout.buildings.map((bl, idx) => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < bl.poly.length; i += 2) {
        if (bl.poly[i] < minX) minX = bl.poly[i];
        if (bl.poly[i] > maxX) maxX = bl.poly[i];
        if (bl.poly[i + 1] < minY) minY = bl.poly[i + 1];
        if (bl.poly[i + 1] > maxY) maxY = bl.poly[i + 1];
      }
      return { idx, minX, maxX, minY, maxY, poly: bl.poly };
    });
    const bldgAt = (x: number, y: number): number => {
      for (const bb of bBoxes) {
        if (x < bb.minX || x > bb.maxX || y < bb.minY || y > bb.maxY) continue;
        if (pointInFlatRing(x, y, bb.poly)) return bb.idx;
      }
      return -1;
    };
    let unreachable = 0;
    let doorsInsideBldg = 0;
    let doorsPiercingOtherBldg = 0;
    for (const b of layout.places.businesses) {
      // F7: every business door stays on its OWN island within 65 m, strictly OUTSIDE all buildings,
      // with building-free access to its receiving building façade
      const bsx = layout.streets.nodes[b.streetNode * 3];
      const bsy = layout.streets.nodes[b.streetNode * 3 + 1];
      expect(dist([b.x, b.y], [bsx, bsy]), `${b.id} door proximity`).toBeLessThanOrEqual(65);
      if (bldgAt(bsx, bsy) !== -1) doorsInsideBldg += 1;
      let ownB = bldgAt(b.x, b.y);
      if (ownB === -1) {
        let bestD = 4;
        for (const bb of bBoxes) {
          if (b.x < bb.minX - 4 || b.x > bb.maxX + 4 || b.y < bb.minY - 4 || b.y > bb.maxY + 4) continue;
          for (let i = 0, j = bb.poly.length - 2; i < bb.poly.length; j = i, i += 2) {
            const dSeg = closestOnSegment([b.x, b.y], [bb.poly[j], bb.poly[j + 1]], [bb.poly[i], bb.poly[i + 1]]).distance;
            if (dSeg < bestD) { bestD = dSeg; ownB = bb.idx; }
          }
        }
      }
      let tx = b.x;
      let ty = b.y;
      if (ownB !== -1) {
        let bestD = Infinity;
        const poly = bBoxes[ownB].poly;
        for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
          const hit = closestOnSegment([bsx, bsy], [poly[j], poly[j + 1]], [poly[i], poly[i + 1]]);
          if (hit.distance < bestD) { bestD = hit.distance; tx = hit.point[0]; ty = hit.point[1]; }
        }
      }
      const segL = Math.hypot(tx - bsx, ty - bsy);
      const steps = Math.max(10, Math.ceil(segL * 5));
      let otherM = 0;
      for (let k = 0; k <= steps; k += 1) {
        const bi = bldgAt(bsx + (tx - bsx) * (k / steps), bsy + (ty - bsy) * (k / steps));
        if (bi !== -1 && bi !== ownB) otherM += segL / steps;
      }
      if (otherM > 0.25) doorsPiercingOtherBldg += 1;
      if (b.kind === 'museum' || b.kind === 'hospital') continue;
      const w = wharfById.get(b.wharfId);
      if (!w || comp[b.streetNode] !== comp[w.streetNode]) unreachable += 1;
    }
    expect(doorsInsideBldg).toBe(0);
    expect(doorsPiercingOtherBldg).toBe(0);
    expect(unreachable).toBe(0);
    // R19: Santa Lucia portal stays walk-connected to EVERY Centro Storico ACTV pier (including Guglie!) & business
    const santaLucia = layout.streets.portals.find((p) => p.id === 'santa-lucia');
    expect(santaLucia).toBeDefined();
    const csComp = comp[santaLucia!.streetNode];
    const guglie = layout.canals.piers.find((p) => p.id === 'guglie');
    expect(guglie).toBeDefined();
    expect(comp[guglie!.streetNode], 'Santa Lucia reaches Guglie ACTV pier on foot (R19)').toBe(csComp);
    const walkNetConn = new WalkNet(layout.streets);
    expect(walkNetConn.findPath(santaLucia!.streetNode, guglie!.streetNode), 'WalkNet finds route Santa Lucia -> Guglie (R19)').not.toBeNull();
    const islandOnly = new Set(['giudecca', 'san-giorgio', 'tronchetto']);
    const unreachableCsPiers = layout.canals.piers.filter((p) => !islandOnly.has(p.sestiere) && comp[p.streetNode] !== csComp);
    expect(unreachableCsPiers.map((p) => p.id), 'all Centro Storico ACTV piers reachable from Santa Lucia (R19)').toEqual([]);
    const unreachableCsBiz = layout.places.businesses.filter((b) => !islandOnly.has(b.sestiere) && comp[b.streetNode] !== csComp);
    expect(unreachableCsBiz.length, 'all Centro Storico businesses reachable from Santa Lucia (R19)').toBe(0);
    // F7: Rialto Pescheria & Erberia stay anchored to real OSM Loggia della Pescaria & Erbaria square with close dry doors
    const pesch = layout.places.businesses.find((b) => b.id === 'rialto-pescheria')!;
    const erb = layout.places.businesses.find((b) => b.id === 'rialto-erberia')!;
    expect(dist([pesch.x, pesch.y], [113.3, 264.1])).toBeLessThan(12);
    expect(dist([pesch.x, pesch.y], [layout.streets.nodes[pesch.streetNode * 3], layout.streets.nodes[pesch.streetNode * 3 + 1]])).toBeLessThan(12);
    expect(dist([erb.x, erb.y], [242.2, 154.1])).toBeLessThan(12);
    expect(dist([erb.x, erb.y], [layout.streets.nodes[erb.streetNode * 3], layout.streets.nodes[erb.streetNode * 3 + 1]])).toBeLessThan(12);
  });

  it('aligns every passerella-tagged street edge with a rendered land.passerelle corridor (F20)', () => {
    const passEdges = layout.streets.edges.filter((e) => e.passerella);
    expect(passEdges.length).toBeGreaterThanOrEqual(12);
    const { nodes } = layout.streets;
    for (const e of passEdges) {
      const mx = (nodes[e.a * 3] + nodes[e.b * 3]) * 0.5;
      const my = (nodes[e.a * 3 + 1] + nodes[e.b * 3 + 1]) * 0.5;
      let best = Infinity;
      for (const route of layout.land.passerelle) {
        for (let i = 2; i < route.length; i += 2) {
          const d = closestOnSegment([mx, my], [route[i - 2], route[i - 1]], [route[i], route[i + 1]]).distance;
          if (d < best) best = d;
        }
      }
      expect(best).toBeLessThanOrEqual(9.0);
    }
  });

  it('builds ribbonPolyline geometry with upward (+Y) face normals for passerelle, piers and rail tracks', () => {
    const b = new MeshBuilder();
    ribbonPolyline(b, [0, 0, 12, 0, 12, 8], 2.0, () => 1.5, rgb(0xffffff));
    const geom = b.build();
    const nor = asEmitted(geom).getAttribute('normal');
    expect(nor.count).toBeGreaterThanOrEqual(12);
    for (let i = 0; i < nor.count; i += 1) {
      expect(nor.getY(i)).toBeGreaterThan(0.99);
    }
    geom.dispose();
  });
});
