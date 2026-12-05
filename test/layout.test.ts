// Layout verification: real Venice islands, canal cutouts, connected canal network, ACTV piers,
// footbridges, iconic landmarks, businesses and OpenStreetMap ODbL provenance.

import { describe, expect, it } from 'vitest';
import { alongFlatPolyline, closestOnSegment, dist, pointInFlatRing } from '../src/shared/geo.ts';
import { CONFIG } from '../src/sim/config.ts';
import { MeshBuilder, ribbonPolyline, rgb } from '../src/render/builder.ts';
import { loadDiskLayout, loadProvenance } from './helpers/layout.ts';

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
      const off = e.kind === 'rio' || e.width < 18.5 ? 0 : Math.min(8.5, e.width * 0.5 * CONFIG.marine.laneOffsetFraction);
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
    // and every pier/wharf/stazio streetNode sits strictly on solid ground (never over water!)
    for (const pier of layout.canals.piers) {
      const cn = layout.canals.nodes[pier.canalNode];
      const psx = layout.streets.nodes[pier.streetNode * 3];
      const psy = layout.streets.nodes[pier.streetNode * 3 + 1];
      expect(dist([pier.x, pier.y], [cn.x, cn.y]), `pier ${pier.id} canalNode distance`).toBeLessThanOrEqual(18);
      expect(dist([pier.x, pier.y], [psx, psy]), `pier ${pier.id} streetNode handoff distance`).toBeLessThanOrEqual(38);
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
    // F7: every business site AND assigned door sits strictly on solid ground (never over water!)
    for (const biz of layout.places.businesses) {
      expect(isOpenWater(biz.x, biz.y), `business ${biz.id} site on solid land`).toBe(false);
      const bsx = layout.streets.nodes[biz.streetNode * 3];
      const bsy = layout.streets.nodes[biz.streetNode * 3 + 1];
      expect(isOpenWater(bsx, bsy), `business ${biz.id} door on solid land`).toBe(false);
    }
    // F41: every walking edge stays 100% supported by solid ground or a rendered bridge deck
    let unsupportedWalkEdges = 0;
    const onRenderedBridge = (x: number, y: number): boolean => {
      for (const br of layout.streets.bridges) {
        const halfW = br.width * 0.5 + 0.05;
        if (x < Math.min(br.x0, br.x1) - halfW || x > Math.max(br.x0, br.x1) + halfW) continue;
        if (y < Math.min(br.y0, br.y1) - halfW || y > Math.max(br.y0, br.y1) + halfW) continue;
        if (closestOnSegment([x, y], [br.x0, br.y0], [br.x1, br.y1]).distance <= halfW) return true;
      }
      return false;
    };
    for (const e of layout.streets.edges) {
      const ax = layout.streets.nodes[e.a * 3];
      const ay = layout.streets.nodes[e.a * 3 + 1];
      const bx = layout.streets.nodes[e.b * 3];
      const by = layout.streets.nodes[e.b * 3 + 1];
      const steps = Math.max(8, Math.ceil(e.length));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const wx = ax + (bx - ax) * t;
        const wy = ay + (by - ay) * t;
        if (isOpenWater(wx, wy) && !onRenderedBridge(wx, wy)) {
          unsupportedWalkEdges += 1;
          break;
        }
      }
    }
    expect(unsupportedWalkEdges).toBe(0);
    // F2: No navigable edge under low Ponte San Tomà reports inflated clearance >= 1.35 m (gondola airDraft+tide),
    // and real low-soffit arched rio bridges accurately report < 1.35 m clearance
    const ponteSanToma = layout.streets.bridges.find((b) => b.name && /San Tom/i.test(b.name));
    if (ponteSanToma) {
      const bx = (ponteSanToma.x0 + ponteSanToma.x1) * 0.5;
      const by = (ponteSanToma.y0 + ponteSanToma.y1) * 0.5;
      for (const e of layout.canals.edges) {
        const mid = alongFlatPolyline(e.pts, e.length * 0.5);
        if (Math.hypot(mid.x - bx, mid.y - by) < 25) {
          expect(e.clearance, `edge ${e.id} under Ponte San Tomà`).toBeLessThan(1.35);
        }
      }
    }
    expect(layout.canals.edges.some((e) => e.clearance < 1.35)).toBe(true);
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
    let unreachable = 0;
    for (const b of layout.places.businesses) {
      // F7: every business door stays on its OWN island within 65 m of its real coordinates (never moved across water)
      const bsx = layout.streets.nodes[b.streetNode * 3];
      const bsy = layout.streets.nodes[b.streetNode * 3 + 1];
      expect(dist([b.x, b.y], [bsx, bsy]), `${b.id} door proximity`).toBeLessThanOrEqual(65);
      if (b.kind === 'museum' || b.kind === 'hospital') continue;
      const w = wharfById.get(b.wharfId);
      if (!w || comp[b.streetNode] !== comp[w.streetNode]) unreachable += 1;
    }
    expect(unreachable).toBe(0);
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
    const nor = geom.getAttribute('normal');
    expect(nor.count).toBeGreaterThanOrEqual(12);
    for (let i = 0; i < nor.count; i += 1) {
      expect(nor.getY(i)).toBeGreaterThan(0.99);
    }
    geom.dispose();
  });
});
