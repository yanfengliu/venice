// Domes.
//
// The generator gave a dome to every church over 500 m2: 81 of them, in a city that has about twenty. From the
// air Venice is tiled roofs and bell towers with a dome here and there, and a dome on every parish church made
// the model read as generated. The map marks its cupolas itself (building parts with roof:shape=dome), so a
// church is domed where the map says a cupola stands, drawn there and that wide; a few well-known domes that
// nobody has mapped as a part yet are named in the generator. The class held here: no dome without a mapped
// cupola or a place on that short list, and every mapped cupola drawn on its own building where it stands.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildBuildings } from '../src/render/static/buildings.ts';
import { pointInFlatRing } from '../src/shared/geo.ts';
import type { BuildingData } from '../src/shared/layout.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { loadDiskLayout } from './helpers/layout.ts';
import { asEmitted } from './helpers/emitted.ts';

/** Churches the map marks a cupola on. A refreshed extract that adds one is a reason to look at it, then add it here. */
const MAPPED = [
  'Basilica di San Pietro di Castello',
  'Chiesa dei Santi Geremia e Lucia',
  'Chiesa di San Giorgio dei Greci',
  'Chiesa di San Rocco',
  'Chiesa di San Simeon Piccolo',
  'Chiesa di Santa Maria Formosa',
  'Chiesa di Santa Maria della Consolazione',
  'La Maddalena',
  'San Michele in Isola',
  'Santa Maria del Rosario',
];
/** Domed churches the generator names because the map has no part for their dome yet. */
const NAMED = ['Chiesa di San Salvador', 'Chiesa di San Zaccaria', 'Chiesa di Santa Maria Assunta', 'Chiesa di Santa Maria dei Miracoli', 'Le Zitelle'];
/** Large churches under plain tiled roofs, each of which the old rule domed. */
const TILED = ['Chiesa di Santo Stefano', 'Chiesa di San Polo', "Madonna dell'Orto", 'Chiesa di San Sebastian', 'San Nicola da Tolentino', 'Santa Maria del Giglio o Zobenigo'];

const clearance = (x: number, y: number, ring: readonly number[]): number => {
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

const centroid = (poly: readonly number[]): [number, number] => {
  let x = 0;
  let y = 0;
  for (let i = 0; i < poly.length; i += 2) {
    x += poly[i];
    y += poly[i + 1];
  }
  return [x / (poly.length / 2), y / (poly.length / 2)];
};

/** Map positions [x, y, height above the wall top] of everything a building draws in lead. */
function leadVertices(b: BuildingData): [number, number, number][] {
  const world = buildBuildings([b]);
  const mesh = world.group.getObjectByName('venice-domes') as THREE.Mesh | undefined;
  const pos = mesh ? asEmitted(mesh.geometry).getAttribute('position') : undefined;
  const [cx, cy] = centroid(b.poly);
  const wallTop = elevationAt(cx, cy) + b.h;
  const out: [number, number, number][] = [];
  for (let i = 0; pos && i < pos.count; i += 1) out.push([pos.getX(i), -pos.getZ(i), pos.getY(i) - wallTop]);
  return out;
}

describe('domes', async () => {
  const layout = await loadDiskLayout();
  const domed = layout.buildings.filter((b) => b.roof === 'dome');
  const byName = (name: string): BuildingData[] => layout.buildings.filter((b) => b.name === name);

  it('stand only on the churches the map marks a cupola on, and on a short list by name', () => {
    expect(domed.every((b) => b.kind === 'church')).toBe(true);
    const ordinary = domed.filter((b) => !b.landmark);
    expect(ordinary.filter((b) => b.domes).map((b) => b.name).sort()).toEqual([...MAPPED].sort());
    expect(ordinary.filter((b) => !b.domes).map((b) => b.name).sort()).toEqual([...NAMED].sort());
    // Nothing but a domed church carries a list of cupolas
    expect(layout.buildings.filter((b) => b.domes && b.roof !== 'dome')).toEqual([]);
    // The landmark churches are drawn by hand and keep the roof their anchor gives them
    expect(new Set(domed.filter((b) => b.landmark).map((b) => b.landmark))).toEqual(
      new Set(['basilica-san-marco', 'salute', 'san-giorgio', 'redentore', 'san-giovanni-paolo']),
    );
    for (const name of TILED) {
      const found = byName(name);
      expect(found.length, name).toBeGreaterThan(0);
      expect(found.map((b) => b.roof), name).toEqual(found.map(() => 'pitched'));
    }
    // The city's churches are tiled halls, a few of them domed: not the other way round
    const churches = layout.buildings.filter((b) => b.kind === 'church');
    expect(churches.length).toBeGreaterThan(100);
    expect(domed.length).toBeLessThan(churches.length * 0.2);
  });

  it('are mapped clear inside their own building, one cupola per dome', () => {
    for (const b of domed.filter((d) => d.domes)) {
      const list = b.domes ?? [];
      expect(list.length % 3, b.name).toBe(0);
      expect(list.length, b.name).toBeGreaterThanOrEqual(3);
      for (let k = 0; k < list.length; k += 3) {
        const [x, y, r] = [list[k], list[k + 1], list[k + 2]];
        expect(pointInFlatRing(x, y, b.poly), b.name).toBe(true);
        for (const hole of b.holes ?? []) expect(pointInFlatRing(x, y, hole), b.name).toBe(false);
        // No wider than its clearance from the nearest wall (to a decimetre: the data is rounded), and a real
        // dome, not a lantern
        const clear = Math.min(clearance(x, y, b.poly), ...(b.holes ?? []).map((h) => clearance(x, y, h)));
        expect(r, b.name).toBeLessThanOrEqual(clear + 0.15);
        expect(r, b.name).toBeGreaterThanOrEqual(2.45);
        expect(r, b.name).toBeLessThan(14);
        // A dome mapped as a drum and a shell is one dome, not two domes through each other
        for (let m = k + 3; m < list.length; m += 3) {
          expect(Math.hypot(x - list[m], y - list[m + 1]), b.name).toBeGreaterThanOrEqual(Math.max(r, list[m + 2]) - 0.15);
        }
      }
    }
  });

  it('are drawn where the map puts them and as wide, with nothing in lead anywhere else on the church', () => {
    for (const b of domed.filter((d) => d.domes)) {
      const list = b.domes ?? [];
      const lead = leadVertices(b);
      expect(lead.length, b.name).toBeGreaterThan(50);
      const seen = new Array<number>(list.length / 3).fill(0);
      const widest = new Array<number>(list.length / 3).fill(0);
      const highest = new Array<number>(list.length / 3).fill(-Infinity);
      const lowest = new Array<number>(list.length / 3).fill(Infinity);
      // The shell between a third and four fifths of the way out from the axis: on a dome it stands high
      const shoulder: number[][] = Array.from({ length: list.length / 3 }, () => []);
      for (const [x, y, z] of lead) {
        let owner = -1;
        for (let k = 0; k < list.length; k += 3) {
          if (Math.hypot(x - list[k], y - list[k + 1]) <= list[k + 2] + 0.02) owner = k / 3;
        }
        // Every lead vertex belongs to a mapped cupola and sits above the walls
        expect(owner, `${b.name}: lead at ${x.toFixed(1)}, ${y.toFixed(1)}`).toBeGreaterThanOrEqual(0);
        expect(z, b.name).toBeGreaterThan(0);
        seen[owner] += 1;
        const out = Math.hypot(x - list[owner * 3], y - list[owner * 3 + 1]);
        widest[owner] = Math.max(widest[owner], out);
        highest[owner] = Math.max(highest[owner], z);
        lowest[owner] = Math.min(lowest[owner], z);
        if (out > list[owner * 3 + 2] * 0.35 && out < list[owner * 3 + 2] * 0.8) shoulder[owner].push(z);
      }
      for (let k = 0; k < seen.length; k += 1) {
        const r = list[k * 3 + 2];
        expect(seen[k], b.name).toBeGreaterThan(50);
        // As wide as mapped, and a dome: it rises above its drum by about its own radius
        expect(widest[k], b.name).toBeGreaterThan(r * 0.97);
        expect(highest[k], b.name).toBeGreaterThan(1.5 + r);
        expect(highest[k], b.name).toBeLessThan(8 + r * 1.7);
        // Round, not a lid with a lantern floating over it: the shell is already more than half a radius up
        // well inside its rim
        expect(shoulder[k].length, b.name).toBeGreaterThan(20);
        expect(Math.min(...shoulder[k]) - lowest[k], b.name).toBeGreaterThan(r * 0.55);
      }
    }
  });

  it('are one dome over the middle where the map has no part, and none on a tiled church', () => {
    for (const name of NAMED) {
      for (const b of byName(name)) {
        const lead = leadVertices(b);
        expect(lead.length, name).toBeGreaterThan(50);
        // One dome: everything in lead is within one radius of one axis, which stands inside the church
        const xs = lead.map(([x]) => x);
        const ys = lead.map(([, y]) => y);
        const ax = (Math.min(...xs) + Math.max(...xs)) / 2;
        const ay = (Math.min(...ys) + Math.max(...ys)) / 2;
        const reach = Math.max(...lead.map(([x, y]) => Math.hypot(x - ax, y - ay)));
        expect(reach, name).toBeGreaterThanOrEqual(2);
        expect(reach, name).toBeLessThanOrEqual(9.01);
        expect(pointInFlatRing(ax, ay, b.poly), name).toBe(true);
        expect(reach, name).toBeLessThanOrEqual(clearance(ax, ay, b.poly) + 0.01);
        // Not in a cloister, and not hanging over one
        for (const hole of b.holes ?? []) {
          expect(pointInFlatRing(ax, ay, hole), name).toBe(false);
          expect(reach, name).toBeLessThanOrEqual(clearance(ax, ay, hole) + 0.01);
        }
        expect(Math.min(...lead.map(([, , z]) => z)), name).toBeGreaterThan(0);
      }
    }
    for (const name of TILED) {
      for (const b of byName(name)) expect(leadVertices(b), name).toEqual([]);
    }
  });
});
