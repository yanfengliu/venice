// Church walls.
//
// Every church was drawn with the house facade on its walls: four storeys of shuttered casements with flower
// boxes, so the city's churches were apartment blocks with a dome on top. A Venetian church is a hall of bare
// brick with a few tall windows. The class held here: an ordinary church carries no house facade at all; its
// walls are masonry, and its only openings are tall round-headed windows that lie on its own outer walls,
// high up, on every wall long and tall enough to take one.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { MeshBuilder } from '../src/render/builder.ts';
import { buildBuildings, CHURCH_GLASS, CHURCH_WINDOW_OUT_M } from '../src/render/static/buildings.ts';
import { pointInFlatRing } from '../src/shared/geo.ts';
import type { BuildingData } from '../src/shared/layout.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { loadDiskLayout } from './helpers/layout.ts';
import { asEmitted } from './helpers/emitted.ts';

/** The glass colour as a mesh stores it. */
function storedGlass(): [number, number, number] {
  const probe = new MeshBuilder();
  probe.tri(0, 0, 0, 1, 0, 0, 0, 0, 1, CHURCH_GLASS);
  const col = probe.build().getAttribute('color');
  return [col.getX(0), col.getY(0), col.getZ(0)];
}

const centroid = (poly: readonly number[]): [number, number] => {
  let x = 0;
  let y = 0;
  for (let i = 0; i < poly.length; i += 2) {
    x += poly[i];
    y += poly[i + 1];
  }
  return [x / (poly.length / 2), y / (poly.length / 2)];
};

const distanceToOutline = (x: number, y: number, ring: readonly number[]): number => {
  let best = Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const j = (i + 2) % ring.length;
    const ex = ring[j] - ring[i];
    const ey = ring[j + 1] - ring[i + 1];
    const l2 = ex * ex + ey * ey;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ring[i]) * ex + (y - ring[i + 1]) * ey) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (ring[i] + ex * t), y - (ring[i + 1] + ey * t)));
  }
  return best;
};

/** How far the ground height read at a footprint's centroid may differ from the one the renderer stood it on. */
const GROUND_SLACK_M = 0.1;

const vertexCount = (group: THREE.Object3D, name: string): number =>
  (group.getObjectByName(name) as THREE.Mesh | undefined)?.geometry.getAttribute('position')?.count ?? 0;

/** Map positions [x, y, height above the ground] of a building's glass. */
function glassVertices(b: BuildingData, glass: readonly number[]): [number, number, number][] {
  const mesh = buildBuildings([b]).group.getObjectByName('venice-landmarks-and-stone') as THREE.Mesh | undefined;
  const drawn = mesh ? asEmitted(mesh.geometry) : undefined;
  const pos = drawn?.getAttribute('position');
  const col = drawn?.getAttribute('color');
  const [cx, cy] = centroid(b.poly);
  const ground = elevationAt(cx, cy);
  const out: [number, number, number][] = [];
  for (let i = 0; pos && col && i < pos.count; i += 1) {
    if (col.getX(i) === glass[0] && col.getY(i) === glass[1] && col.getZ(i) === glass[2]) {
      out.push([pos.getX(i), -pos.getZ(i), pos.getY(i) - ground]);
    }
  }
  return out;
}

describe('church walls', async () => {
  const layout = await loadDiskLayout();
  const churches = layout.buildings.filter((b) => b.kind === 'church' && !b.landmark);
  const glass = storedGlass();

  it('are bare masonry: no ordinary church carries the house facade', () => {
    expect(churches.length).toBeGreaterThan(100);
    for (const b of churches) {
      const group = buildBuildings([b]).group;
      expect(vertexCount(group, 'venice-facades'), b.name).toBe(0);
      expect(vertexCount(group, 'venice-cornices'), b.name).toBe(0);
      expect(vertexCount(group, 'venice-landmarks-and-stone'), b.name).toBeGreaterThan(0);
    }
    // The facade is still what a house and a palazzo are made of, and they have no church glass
    for (const kind of ['house', 'palazzo'] as const) {
      const sample = layout.buildings.filter((b) => b.kind === kind && !b.landmark).slice(0, 40);
      expect(sample.length).toBe(40);
      for (const b of sample) {
        expect(vertexCount(buildBuildings([b]).group, 'venice-facades'), kind).toBeGreaterThan(0);
        expect(glassVertices(b, glass), kind).toEqual([]);
      }
    }
  });

  it('are brick: red-brown walls, not the cream of a plastered house', () => {
    for (const b of churches) {
      const mesh = buildBuildings([b]).group.getObjectByName('venice-landmarks-and-stone') as THREE.Mesh;
      const drawn = asEmitted(mesh.geometry);
      const pos = drawn.getAttribute('position');
      const col = drawn.getAttribute('color');
      const [cx, cy] = centroid(b.poly);
      // Below the eaves there is only wall and glass; the white stone of a drum and lantern starts above them
      const eaves = elevationAt(cx, cy) + b.h - GROUND_SLACK_M;
      let wall = 0;
      let brick = 0;
      for (let i = 0; i < col.count; i += 1) {
        if (pos.getY(i) >= eaves) continue;
        const [r, g, bl] = [col.getX(i), col.getY(i), col.getZ(i)];
        if (r === glass[0] && g === glass[1] && bl === glass[2]) continue;
        wall += 1;
        // Brick is far redder than it is green or blue; cream stucco and Istrian stone are nearly grey
        if (r > g * 1.3 && r > bl * 1.5) brick += 1;
      }
      expect(wall, b.name).toBeGreaterThan(0);
      expect(brick, b.name).toBe(wall);
    }
  });

  it('have tall windows on every long wall, lying on the wall and high up in it', () => {
    let windowed = 0;
    let blind = 0;
    for (const b of churches) {
      const panes = glassVertices(b, glass);
      let longest = 0;
      for (let i = 0; i < b.poly.length; i += 2) {
        const j = (i + 2) % b.poly.length;
        longest = Math.max(longest, Math.hypot(b.poly[j] - b.poly[i], b.poly[j + 1] - b.poly[i + 1]));
      }
      // A wall of at least 7 m in a church of at least 9 m has room for a window; a low chapel may have none
      if (longest >= 7 && b.h >= 9) expect(panes.length, b.name).toBeGreaterThan(0);
      if (longest < 7) expect(panes.length, b.name).toBe(0);
      if (panes.length === 0) {
        blind += 1;
        continue;
      }
      windowed += 1;
      let low = Infinity;
      let high = -Infinity;
      let outside = 0;
      for (const [x, y, z] of panes) {
        // On the outer wall, just proud of it: never floating off the building or sunk into it
        expect(distanceToOutline(x, y, b.poly), b.name).toBeLessThanOrEqual(CHURCH_WINDOW_OUT_M + 0.005);
        if (!pointInFlatRing(x, y, b.poly)) outside += 1;
        low = Math.min(low, z);
        high = Math.max(high, z);
      }
      // On the outside of the wall, where they can be seen (a window beside an inner corner may run into the
      // next wing of the same church)
      expect(outside, b.name).toBeGreaterThan(panes.length * 0.8);
      // Round-headed, not a flat-topped slot: above the sill and the springing line the glass steps in through
      // at least three more heights to its crown, and only a sliver of it reaches the crown
      const heights = new Set(panes.map(([, , z]) => Math.round(z * 1000)));
      expect(heights.size, b.name).toBeGreaterThanOrEqual(5);
      const atCrown = panes.filter(([, , z]) => high - z < 0.005).length;
      expect(atCrown, b.name).toBeGreaterThan(0);
      expect(atCrown, b.name).toBeLessThan(panes.length * 0.15);
      // Above the heads of the people in the campo, under the eaves, and taller than wide. The ground under a
      // building is taken at one point of it, so heights are held to a hand's breadth
      expect(low, b.name).toBeGreaterThanOrEqual(3.2 - GROUND_SLACK_M);
      expect(low, b.name).toBeGreaterThanOrEqual(b.h * 0.42 - GROUND_SLACK_M);
      expect(high, b.name).toBeLessThanOrEqual(b.h - 1.2 + GROUND_SLACK_M);
      expect(high - low, b.name).toBeGreaterThan(2.1);
    }
    // Nearly every church has them
    expect(windowed).toBeGreaterThan(churches.length * 0.9);
    expect(blind).toBeLessThan(churches.length * 0.1);
  });
});
