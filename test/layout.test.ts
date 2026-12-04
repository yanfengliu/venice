// Layout verification: real Venice islands, canal cutouts, connected canal network, ACTV piers,
// footbridges, iconic landmarks, businesses and OpenStreetMap ODbL provenance.

import { describe, expect, it } from 'vitest';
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
