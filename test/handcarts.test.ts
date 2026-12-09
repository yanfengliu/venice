// Handcarts stand on their wheels. The crowd layer seated a cart on an outline of its bed and a grid inside it, points
// that never fall on the wheels, so a bridge deck's end could cut under a wheel between them and the wheel was drawn
// inside the deck's first step (seed 53 at 06:46:40, found 2026-12-09). It now seats a cart on every point of its
// model's lowest 8 cm as well. This follows the morning's porters for ten minutes and checks every such point of every
// cart drawn by a bridge against the decks and paving as the bridges are built (not as the crowd layer models them).

import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { PeopleLayer } from '../src/render/dynamic/people-layer.ts';
import { bridgeArchOffset, pointInFlatRing } from '../src/shared/geo.ts';
import type { BridgeData, Layout } from '../src/shared/layout.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadHarnessAssets } from './helpers/people-harness.ts';

/** A cart's wheels and legs: the points of its model this close to its lowest (m), as the crowd layer seats it. */
const CONTACT_BAND_M = 0.08;
/** Carts drawn this close to a bridge deck (m) are checked point by point. */
const BY_BRIDGE_M = 3;

interface Deck {
  br: BridgeData;
  dx: number;
  dy: number;
  len: number;
  hw: number;
  segs: number;
  baseZ: number;
}

const cellKey = (cx: number, cy: number): number => (cx + 4096) * 8192 + (cy + 4096);

/** The bridge decks as src/render/static/bridges.ts builds them, in 10 m cells padded by BY_BRIDGE_M. */
function deckCells(layout: Layout): Map<number, Deck[]> {
  const cells = new Map<number, Deck[]>();
  for (const br of layout.streets.bridges) {
    const dx = br.x1 - br.x0;
    const dy = br.y1 - br.y0;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const segs = br.style === 'rialto' ? 16 : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione' ? 12 : 6;
    const deck: Deck = { br, dx, dy, len, hw: br.width / 2, segs, baseZ: elevationAt((br.x0 + br.x1) / 2, (br.y0 + br.y1) / 2) };
    const pad = deck.hw + BY_BRIDGE_M;
    for (let cx = Math.floor((Math.min(br.x0, br.x1) - pad) / 10); cx <= Math.floor((Math.max(br.x0, br.x1) + pad) / 10); cx += 1) {
      for (let cy = Math.floor((Math.min(br.y0, br.y1) - pad) / 10); cy <= Math.floor((Math.max(br.y0, br.y1) + pad) / 10); cy += 1) {
        const list = cells.get(cellKey(cx, cy));
        if (list) list.push(deck);
        else cells.set(cellKey(cx, cy), [deck]);
      }
    }
  }
  return cells;
}

/** The highest deck top at `(x, y)` (a 0.25 m abutment step, then the arch in straight pieces), or -Infinity. */
function deckTopAt(cells: Map<number, Deck[]>, x: number, y: number): number {
  let best = -Infinity;
  for (const d of cells.get(cellKey(Math.floor(x / 10), Math.floor(y / 10))) ?? []) {
    const along = ((x - d.br.x0) * d.dx + (y - d.br.y0) * d.dy) / d.len;
    if (along < 0 || along > d.len) continue;
    if (Math.abs(-(x - d.br.x0) * d.dy + (y - d.br.y0) * d.dx) / d.len > d.hw) continue;
    const segF = (along / d.len) * d.segs;
    const i0 = Math.min(d.segs - 1, Math.floor(segF));
    const z0 = d.baseZ + 0.25 + bridgeArchOffset(i0 / d.segs, d.br.arch);
    const z1 = d.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / d.segs, d.br.arch);
    best = Math.max(best, z0 + (z1 - z0) * (segF - i0));
  }
  return best;
}

/** Whether a deck is within BY_BRIDGE_M of `(x, y)`. */
function byBridge(cells: Map<number, Deck[]>, x: number, y: number): boolean {
  for (const d of cells.get(cellKey(Math.floor(x / 10), Math.floor(y / 10))) ?? []) {
    const along = ((x - d.br.x0) * d.dx + (y - d.br.y0) * d.dy) / d.len;
    if (along < -BY_BRIDGE_M || along > d.len + BY_BRIDGE_M) continue;
    if (Math.abs(-(x - d.br.x0) * d.dy + (y - d.br.y0) * d.dx) / d.len <= d.hw + BY_BRIDGE_M) return true;
  }
  return false;
}

/** Whether `(x, y)` is on an island and not in a canal cut out of it. */
function solidAt(layout: Layout): (x: number, y: number) => boolean {
  const boxed = (outer: readonly number[], holes?: readonly (readonly number[])[]) => {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < outer.length; i += 2) {
      x0 = Math.min(x0, outer[i]);
      x1 = Math.max(x1, outer[i]);
      y0 = Math.min(y0, outer[i + 1]);
      y1 = Math.max(y1, outer[i + 1]);
    }
    return { x0, y0, x1, y1, outer, holes };
  };
  const islands = layout.land.islands.map((isl) => boxed(isl.poly.outer, isl.poly.holes));
  const cuts = layout.land.canalCutouts.map((c) => boxed(c.outer, c.holes));
  const inside = (x: number, y: number, r: ReturnType<typeof boxed>): boolean =>
    x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1 && pointInFlatRing(x, y, r.outer) && !(r.holes ?? []).some((h) => pointInFlatRing(x, y, h));
  return (x, y) => islands.some((r) => inside(x, y, r)) && !cuts.some((r) => inside(x, y, r));
}

describe('handcarts on the morning round (seed 53, 06:40 to 06:50), drawn every second', () => {
  let carts = 0;
  let cartsByBridges = 0;
  let overWater = 0;
  let sunk = 0;
  let floating = 0;
  let firstSunk = '';

  beforeAll(async () => {
    const { layout, models } = await loadHarnessAssets();
    const cart = models.get('venice-handcart')!;
    const pos = cart.geometry.getAttribute('position');
    const low: THREE.Vector3[] = [];
    for (let i = 0; i < pos.count; i += 1) {
      if (pos.getY(i) <= cart.info.box[1] + CONTACT_BAND_M) low.push(new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
    }
    const decks = deckCells(layout);
    const solid = solidAt(layout);
    const sim = new Sim(layout, { seed: 53, startTime: 5 * 3600 });
    sim.run(6000);
    const layer = new PeopleLayer(models, layout);
    const cartMesh = layer.group.getObjectByName('venice-handcarts') as THREE.InstancedMesh;
    const m = new THREE.Matrix4();
    const v = new THREE.Vector3();
    for (let s = 0; s < 600; s += 1) {
      layer.capturePrev();
      sim.step();
      layer.update(sim.people.people, s + 1, sim.tide.passerelleDeployed, 1);
      for (let i = 0; i < cartMesh.count; i += 1) {
        cartMesh.getMatrixAt(i, m);
        carts += 1;
        if (!byBridge(decks, m.elements[12], -m.elements[14])) continue;
        cartsByBridges += 1;
        let gap = Infinity;
        for (const lv of low) {
          v.copy(lv).applyMatrix4(m);
          const x = v.x;
          const y = -v.z;
          const deck = deckTopAt(decks, x, y);
          if (deck === -Infinity && !solid(x, y)) {
            overWater += 1;
            break;
          }
          const surf = deck > -Infinity ? deck : elevationAt(x, y);
          if (v.y < surf - 0.01) {
            sunk += 1;
            if (!firstSunk) firstSunk = `cart ${i} at second ${s + 1}: a wheel at ${x.toFixed(2)}, ${y.toFixed(2)} is ${(surf - v.y).toFixed(3)} m into the ${deck > -Infinity ? 'deck' : 'paving'}`;
            break;
          }
          gap = Math.min(gap, v.y - surf);
        }
        if (gap !== Infinity && gap > 0.12) floating += 1;
      }
    }
  }, 300_000);

  it('the porters were out with their carts, some of them by bridges', () => {
    expect(carts, 'carts drawn over the ten minutes').toBeGreaterThan(3000);
    expect(cartsByBridges, `carts drawn within ${BY_BRIDGE_M} m of a bridge deck`).toBeGreaterThan(300);
  });

  it('no wheel or leg of a cart by a bridge is over the water, sunk into a deck or the paving, or all of them in the air', () => {
    expect(overWater, 'carts with a wheel over the water').toBe(0);
    expect(sunk, `carts with a wheel sunk more than 1 cm (first: ${firstSunk})`).toBe(0);
    expect(floating, 'carts with every wheel more than 12 cm up').toBe(0);
  });
});
