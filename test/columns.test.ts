// The two granite columns on the Molo, San Marco's and San Todaro's.
//
// The map records them as buildings (building=column) whose outline is the stepped base, and the city drew
// each as a stubby stone shed six metres tall with a flat top: two drums standing in the most looked-at view
// of Venice. They are landmarks now, drawn as columns. The class held here: a monumental column in the data is
// a slender shaft on its steps with a figure on top, every part of it inside the mapped base.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildBuildings } from '../src/render/static/buildings.ts';
import { pointInFlatRing } from '../src/shared/geo.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { loadDiskLayout } from './helpers/layout.ts';

describe('monumental columns', async () => {
  const layout = await loadDiskLayout();
  const columns = layout.buildings.filter((b) => b.landmark === 'colonna');

  it('are the two columns of the Molo, known by name', () => {
    expect(columns.map((b) => b.name).sort()).toEqual(['Colonna di San Marco', 'Colonna di San Teodoro']);
    const campanile = layout.buildings.find((b) => b.landmark === 'campanile-san-marco');
    expect(campanile).toBeDefined();
    const centre = (poly: readonly number[]): [number, number] => {
      let x = 0;
      let y = 0;
      for (let i = 0; i < poly.length; i += 2) {
        x += poly[i];
        y += poly[i + 1];
      }
      return [x / (poly.length / 2), y / (poly.length / 2)];
    };
    const [tx, ty] = centre(campanile?.poly ?? []);
    for (const b of columns) {
      const [cx, cy] = centre(b.poly);
      // On the Piazzetta's waterfront: south-east of the campanile, within a short walk of it
      expect(Math.hypot(cx - tx, cy - ty)).toBeLessThan(170);
      expect(cy).toBeLessThan(ty - 60);
      expect(b.h).toBeGreaterThan(12);
      expect(b.h).toBeLessThan(17);
      expect(b.roof).toBe('flat');
    }
    // Nothing else in the city is mistaken for one
    expect(layout.buildings.filter((b) => /colonna di san/i.test(b.name ?? '') && b.landmark !== 'colonna')).toEqual([]);
  });

  it('are drawn as a slender shaft on steps with a figure on top, inside the mapped base', () => {
    const tops: number[] = [];
    for (const b of columns) {
      const world = buildBuildings([b]);
      const meshes: THREE.Mesh[] = [];
      world.group.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh && m.geometry.getAttribute('position')?.count > 0) meshes.push(m);
      });
      // One material only: the carved stone of the landmarks. No plastered wall, window or tiled roof.
      expect(meshes.map((m) => m.name)).toEqual(['venice-landmarks-and-stone']);
      const pos = meshes[0].geometry.getAttribute('position');
      let cx = 0;
      let cy = 0;
      for (let i = 0; i < b.poly.length; i += 2) {
        cx += b.poly[i];
        cy += b.poly[i + 1];
      }
      cx /= b.poly.length / 2;
      cy /= b.poly.length / 2;
      const base = elevationAt(cx, cy);
      let top = -Infinity;
      let widestAtBase = 0;
      let widestFigure = 0;
      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.getX(i);
        const y = -pos.getZ(i);
        const z = pos.getY(i) - base;
        // Inside the mapped base, or on its outline (single precision in the buffer)
        const r = Math.hypot(x - cx, y - cy);
        const inward = 1 - 0.002 / Math.max(r, 0.002);
        expect(pointInFlatRing(cx + (x - cx) * inward, cy + (y - cy) * inward, b.poly), `vertex ${i} at (${x}, ${y}, ${z.toFixed(2)}) outside the base`).toBe(true);
        top = Math.max(top, z);
        if (z < 0.3) widestAtBase = Math.max(widestAtBase, r);
        if (z > b.h + 0.01) widestFigure = Math.max(widestFigure, r);
      }
      // What stands at half height: every triangle that crosses it belongs to the shaft
      const index = meshes[0].geometry.getIndex();
      const corner = (t: number, k: number): number => (index ? index.getX(t * 3 + k) : t * 3 + k);
      const triangles = (index ? index.count : pos.count) / 3;
      const half = base + b.h / 2;
      let widestShaft = 0;
      let shaftTriangles = 0;
      for (let t = 0; t < triangles; t += 1) {
        const ys = [pos.getY(corner(t, 0)), pos.getY(corner(t, 1)), pos.getY(corner(t, 2))];
        if (Math.min(...ys) >= half || Math.max(...ys) <= half) continue;
        shaftTriangles += 1;
        for (let k = 0; k < 3; k += 1) {
          const v = corner(t, k);
          widestShaft = Math.max(widestShaft, Math.hypot(pos.getX(v) - cx, -pos.getZ(v) - cy));
        }
      }
      // Steps the width of the mapped base, a shaft a fraction of that, and a figure standing on the capital
      expect(widestAtBase).toBeGreaterThan(2.4);
      expect(shaftTriangles).toBeGreaterThan(20);
      expect(widestShaft).toBeLessThan(0.75);
      expect(widestShaft).toBeGreaterThan(0.4);
      expect(top).toBeGreaterThan(b.h + 1.2);
      expect(top).toBeLessThan(b.h + 3.2);
      expect(widestFigure).toBeGreaterThan(0.3);
      expect(widestFigure).toBeLessThan(1.5);
      tops.push(top);
      world.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    }
    // The lion and the saint are two different figures
    expect(tops.length).toBe(2);
    expect(Math.abs(tops[0] - tops[1])).toBeGreaterThan(0.3);
  });
});
