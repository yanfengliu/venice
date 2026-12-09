// Green ground, checked on the real city.
//
// Part of the owner's report that Venice did not look real: gardens, parks and woods were flat green
// rectangles (the map lists 639 single trees for 44 hectares of green), and the outer islands of the lagoon,
// which carry no building and no street, were drawn as slabs of city paving. These tests hold the fix as a
// class: which islands count as open ground, where trees are added, and that both reach the drawn meshes.
// Every rule is checked here by plain scans over the layout, not by the indexes the module itself uses.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildGround } from '../src/render/static/ground.ts';
import { scatterTreeSites, TREE_EDGE_CLEAR_M, TREE_PATH_CLEAR_M, TREE_SPACING, WILD_TREES, wildIslands } from '../src/render/static/greenery.ts';
import { buildProps } from '../src/render/static/props.ts';
import { pointInFlatRing } from '../src/shared/geo.ts';
import type { BuildingData, IslandData, Land, PolygonData, Streets, Surface, SurfaceKind } from '../src/shared/layout.ts';
import { loadDiskLayout } from './helpers/layout.ts';

function ringArea(ring: readonly number[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) a += ring[j] * ring[i + 1] - ring[i] * ring[j + 1];
  return Math.abs(a) / 2;
}

function inPolygon(x: number, y: number, poly: PolygonData): boolean {
  if (!pointInFlatRing(x, y, poly.outer)) return false;
  for (const hole of poly.holes ?? []) if (pointInFlatRing(x, y, hole)) return false;
  return true;
}

/** Distance from a point to the nearest point of any ring of a polygon (metres). */
function distanceToEdge(x: number, y: number, poly: PolygonData): number {
  let best = Infinity;
  for (const ring of [poly.outer, ...(poly.holes ?? [])]) {
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      best = Math.min(best, distanceToSegment(x, y, ring[j], ring[j + 1], ring[i], ring[i + 1]));
    }
  }
  return best;
}

function distanceToSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
  return Math.hypot(x - (ax + dx * t), y - (ay + dy * t));
}

describe('green ground', async () => {
  const layout = await loadDiskLayout();
  const { land, buildings, streets, places, canals } = layout;
  const wild = wildIslands(land, buildings, streets);
  const blocked = (x: number, y: number): boolean =>
    buildings.some((b) => pointInFlatRing(x, y, b.poly) && !(b.holes ?? []).some((h) => pointInFlatRing(x, y, h))) ||
    land.canalCutouts.some((c) => inPolygon(x, y, c));
  // The trees the app draws: what its props stage placed, with its own blockers (buildings, canals, bridges)
  const props = buildProps(canals, places, land, buildings, streets);
  const sites = props.trees;

  it('takes as open ground exactly the islands with no building and no street', () => {
    const expected = land.islands.filter((island) => {
      const builtOn = buildings.some((b) => {
        for (let i = 0; i < b.poly.length; i += 2) if (pointInFlatRing(b.poly[i], b.poly[i + 1], island.poly.outer)) return true;
        return false;
      });
      if (builtOn) return false;
      for (let i = 0; i < streets.nodes.length; i += 3) {
        if (pointInFlatRing(streets.nodes[i], streets.nodes[i + 1], island.poly.outer)) return false;
      }
      return true;
    });
    expect(wild.map((w) => w.id).sort((a, b) => a - b)).toEqual(expected.map((w) => w.id).sort((a, b) => a - b));
    // The class: several outer islands, a good share of the lagoon's land, were bare paving
    expect(wild.length).toBeGreaterThanOrEqual(4);
    expect(wild.reduce((sum, w) => sum + ringArea(w.poly.outer), 0)).toBeGreaterThan(50 * 10_000);
    // Nothing that anybody in the simulation uses stands on open ground
    for (const island of wild) {
      for (const site of places.businesses) expect(pointInFlatRing(site.x, site.y, island.poly.outer), `business on island ${island.id}`).toBe(false);
      for (const node of canals.nodes) {
        if (node.kind === 'junction') continue;
        // A landing is in the water beside its quay; none lies within reach of open ground
        expect(distanceToEdge(node.x, node.y, island.poly), `${node.kind} beside open island ${island.id}`).toBeGreaterThan(30);
      }
    }
    // The city itself is never open ground
    const city = land.islands.reduce((a, b) => (ringArea(a.poly.outer) > ringArea(b.poly.outer) ? a : b));
    expect(wild).not.toContain(city);

    // The rule on a made-up lagoon of three islands, where the real one cannot tell the two halves apart (every
    // real island with a street has a building too): a street alone keeps an island paved, and so does a building
    const square = (x: number, y: number, size: number): number[] => [x, y, x + size, y, x + size, y + size, x, y + size];
    const island = (id: number, x: number): IslandData => ({ id, sestiere: 'castello', elevation: 1.2, poly: { outer: square(x, 0, 100) } });
    const lagoon: Land = { bounds: [0, 0, 500, 100], islands: [island(0, 0), island(1, 200), island(2, 400)], canalCutouts: [], surfaces: [], piers: [], passerelle: [] };
    const house: BuildingData = { poly: square(20, 20, 10), h: 9, roof: 'pitched', tone: 0, kind: 'house', sestiere: 'castello' };
    const path: Streets = { nodes: [220, 50, 1.2, 280, 50, 1.2], edges: [{ a: 0, b: 1, length: 60, width: 2, kind: 'calle', elevation: 1.2 }], bridges: [], portals: [], rails: [] };
    const none: Streets = { ...path, nodes: [], edges: [] };
    expect(wildIslands(lagoon, [house], path).map((w) => w.id)).toEqual([2]);
    expect(wildIslands(lagoon, [], path).map((w) => w.id)).toEqual([0, 2]);
    expect(wildIslands(lagoon, [house], none).map((w) => w.id)).toEqual([1, 2]);
    expect(wildIslands(lagoon, [], none).map((w) => w.id)).toEqual([0, 1, 2]);
  });

  it('plants trees through gardens, parks and woods, clear of walls, water, paths and each other', () => {
    // The same every time, in the app and straight from the rule
    const again = buildProps(canals, places, land, buildings, streets).trees;
    expect(again).toEqual(sites);
    expect(scatterTreeSites(land, wild, streets, places.trees, blocked)).toEqual(scatterTreeSites(land, wild, streets, places.trees, blocked));
    // The map's own trees are all still there, ahead of the added ones
    expect(sites.standing.slice(0, places.trees.length)).toEqual(places.trees);

    const green = land.surfaces.filter((s) => TREE_SPACING[s.kind]);
    const planted: { x: number; y: number; kind: SurfaceKind }[] = [];
    const problems: string[] = [];
    const note = (what: string): void => {
      if (problems.length < 12) problems.push(what);
    };
    for (let i = 0; i < sites.planted.length; i += 2) {
      const x = sites.planted[i];
      const y = sites.planted[i + 1];
      const home = green.filter((s) => inPolygon(x, y, s.poly));
      if (home.length === 0) {
        note(`tree at (${x.toFixed(1)}, ${y.toFixed(1)}) is on no garden, park or wood`);
        continue;
      }
      planted.push({ x, y, kind: home[0].kind });
      // A crown's width from the edge of its ground: no tree overhangs a wall or the water
      const toEdge = Math.max(...home.map((s) => distanceToEdge(x, y, s.poly)));
      if (toEdge < TREE_EDGE_CLEAR_M * 0.6) note(`tree at (${x.toFixed(1)}, ${y.toFixed(1)}) stands ${toEdge.toFixed(2)} m from the edge of its ground`);
      if (blocked(x, y)) note(`tree at (${x.toFixed(1)}, ${y.toFixed(1)}) stands in a building or a canal`);
    }
    // Nobody walks through a trunk: every tree is clear of every street and path by more than its half width
    const all = [...sites.planted, ...sites.wild];
    for (const e of streets.edges) {
      const ax = streets.nodes[e.a * 3];
      const ay = streets.nodes[e.a * 3 + 1];
      const bx = streets.nodes[e.b * 3];
      const by = streets.nodes[e.b * 3 + 1];
      const reach = e.width / 2 + TREE_PATH_CLEAR_M;
      const minX = Math.min(ax, bx) - reach;
      const maxX = Math.max(ax, bx) + reach;
      const minY = Math.min(ay, by) - reach;
      const maxY = Math.max(ay, by) + reach;
      for (let i = 0; i < all.length; i += 2) {
        const x = all[i];
        const y = all[i + 1];
        if (x < minX || x > maxX || y < minY || y > maxY) continue;
        if (distanceToSegment(x, y, ax, ay, bx, by) < reach - 1e-9) note(`tree at (${x.toFixed(1)}, ${y.toFixed(1)}) stands on or beside a path`);
      }
    }
    // No tree in another's crown, the map's own trees included
    const everyTree = [...sites.standing, ...all];
    const closest = Math.min(...Object.values(TREE_SPACING).map((r) => r.spacing)) / 2;
    const cell = 16;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < everyTree.length; i += 2) {
      const key = `${Math.floor(everyTree[i] / cell)},${Math.floor(everyTree[i + 1] / cell)}`;
      grid.set(key, [...(grid.get(key) ?? []), i]);
    }
    for (let i = sites.standing.length; i < everyTree.length; i += 2) {
      const x = everyTree[i];
      const y = everyTree[i + 1];
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (const j of grid.get(`${Math.floor(x / cell) + ox},${Math.floor(y / cell) + oy}`) ?? []) {
            if (j === i) continue;
            const gap = Math.hypot(everyTree[j] - x, everyTree[j + 1] - y);
            if (gap < closest - 1e-9) note(`trees ${gap.toFixed(2)} m apart at (${x.toFixed(1)}, ${y.toFixed(1)})`);
          }
        }
      }
    }
    expect(problems).toEqual([]);

    // The class: green ground is wooded. Many more trees than the map lists, in every kind of green ground,
    // and nearly every sizeable park and wood has some
    expect(planted.length).toBeGreaterThan(800);
    for (const kind of Object.keys(TREE_SPACING) as SurfaceKind[]) {
      expect(planted.filter((t) => t.kind === kind).length, `trees in ${kind}`).toBeGreaterThan(40);
    }
    const sizeable = green.filter((s) => (s.kind === 'park' || s.kind === 'wood') && ringArea(s.poly.outer) >= 2500);
    const wooded = sizeable.filter((s) => {
      let count = 0;
      for (let i = 0; i < everyTree.length; i += 2) if (inPolygon(everyTree[i], everyTree[i + 1], s.poly)) count += 1;
      return count >= 3;
    });
    expect(sizeable.length).toBeGreaterThan(10);
    expect(wooded.length / sizeable.length).toBeGreaterThanOrEqual(0.85);
  });

  it('keeps trees out of clearings, lakes and yards on a made-up lagoon', () => {
    // The real lagoon has no wood with a clearing and no open island with a yard, so the rules that keep trees
    // out of them are held here, on ground laid out square to the axes (where the clearance is exact)
    const ring = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x1, y0, x1, y1, x0, y1];
    const hole = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x0, y1, x1, y1, x1, y0];
    const wood: Surface = { kind: 'wood', elevation: 1.2, poly: { outer: ring(0, 0, 300, 300), holes: [hole(90, 90, 210, 210)] } };
    const open: IslandData = { id: 7, sestiere: 'castello', elevation: 1.2, poly: { outer: ring(1000, 0, 1600, 400), holes: [hole(1200, 100, 1400, 300)] } };
    const yard: Surface = { kind: 'industrial', elevation: 1.2, poly: { outer: ring(1000, 0, 1200, 400) } };
    const lawn: Surface = { kind: 'grass', elevation: 1.2, poly: { outer: ring(1400, 0, 1600, 400) } };
    const home: IslandData = { id: 3, sestiere: 'castello', elevation: 1.2, poly: { outer: ring(-20, -20, 320, 320) } };
    const lagoon: Land = { bounds: [-20, -20, 1600, 400], islands: [home, open], canalCutouts: [], surfaces: [wood, yard, lawn], piers: [], passerelle: [] };
    const made = scatterTreeSites(lagoon, [open], undefined, [], () => false);

    // The wood is full of trees, and its clearing is empty to a crown's width from its edge. Of the places
    // the wood has room for, the rule's share hold a tree (a few fewer: two that fall too close keep one)
    const c = TREE_EDGE_CLEAR_M;
    const woodRule = TREE_SPACING.wood ?? { spacing: 1, share: 0 };
    const woodPlaces = ((300 - 2 * c) ** 2 - (120 + 2 * c) ** 2) / woodRule.spacing ** 2;
    expect(made.planted.length / 2).toBeGreaterThan(500);
    expect(made.planted.length / 2 / woodPlaces).toBeLessThanOrEqual(woodRule.share * 1.02);
    expect(made.planted.length / 2 / woodPlaces).toBeGreaterThanOrEqual(woodRule.share * 0.85);
    for (let i = 0; i < made.planted.length; i += 2) {
      const x = made.planted[i];
      const y = made.planted[i + 1];
      expect(inPolygon(x, y, wood.poly), `tree at (${x.toFixed(1)}, ${y.toFixed(1)}) is outside the wood or in its clearing`).toBe(true);
      expect(distanceToEdge(x, y, wood.poly)).toBeGreaterThanOrEqual(TREE_EDGE_CLEAR_M - 1e-9);
    }
    // The open island: trees on its bare ground and on its grass, none in the lake, none on the yard
    let onLawn = 0;
    let onBare = 0;
    for (let i = 0; i < made.wild.length; i += 2) {
      const x = made.wild[i];
      const y = made.wild[i + 1];
      expect(inPolygon(x, y, open.poly), `tree at (${x.toFixed(1)}, ${y.toFixed(1)}) is off the island or in its lake`).toBe(true);
      expect(distanceToEdge(x, y, open.poly)).toBeGreaterThanOrEqual(TREE_EDGE_CLEAR_M - 1e-9);
      expect(x, `tree at (${x.toFixed(1)}, ${y.toFixed(1)}) stands on the yard`).toBeGreaterThanOrEqual(1200 + TREE_EDGE_CLEAR_M - 1e-9);
      if (x > 1400) onLawn += 1;
      else onBare += 1;
    }
    expect(onLawn).toBeGreaterThan(25);
    expect(onBare).toBeGreaterThan(8);
    const openPlaces = ((400 - 2 * c) ** 2 - (200 + 2 * c) ** 2) / WILD_TREES.spacing ** 2;
    expect(made.wild.length / 2 / openPlaces).toBeLessThanOrEqual(WILD_TREES.share * 1.1);
    expect(made.wild.length / 2 / openPlaces).toBeGreaterThanOrEqual(WILD_TREES.share * 0.8);
    // A tree already standing keeps the new ones out of its crown, and what stands in the way keeps them out
    const standing = [150, 40, 1500, 200];
    const pond = (x: number, y: number): boolean => x > 20 && x < 70 && y > 220 && y < 280;
    const around = scatterTreeSites(lagoon, [open], undefined, standing, pond);
    for (const [list, spacing] of [
      [around.planted, TREE_SPACING.wood?.spacing ?? 0],
      [around.wild, WILD_TREES.spacing],
    ] as const) {
      for (let i = 0; i < list.length; i += 2) {
        expect(pond(list[i], list[i + 1])).toBe(false);
        for (let k = 0; k < standing.length; k += 2) {
          expect(Math.hypot(list[i] - standing[k], list[i + 1] - standing[k + 1])).toBeGreaterThanOrEqual(spacing / 2 - 1e-9);
        }
      }
    }
    expect(around.planted.length).toBeLessThan(made.planted.length);
  });

  it('scatters clumps of trees over open islands and keeps them off quays and yards', () => {
    expect(sites.wild.length / 2).toBeGreaterThan(250);
    const hard = land.surfaces.filter((s) => !TREE_SPACING[s.kind] && s.kind !== 'grass');
    const perIsland = new Map<number, number>();
    for (let i = 0; i < sites.wild.length; i += 2) {
      const x = sites.wild[i];
      const y = sites.wild[i + 1];
      const home = wild.find((island) => inPolygon(x, y, island.poly));
      expect(home, `tree at (${x.toFixed(1)}, ${y.toFixed(1)}) is on no open island`).toBeDefined();
      if (!home) continue;
      perIsland.set(home.id, (perIsland.get(home.id) ?? 0) + 1);
      expect(distanceToEdge(x, y, home.poly), 'a tree at the water line').toBeGreaterThanOrEqual(TREE_EDGE_CLEAR_M * 0.6);
      expect(hard.some((s) => pointInFlatRing(x, y, s.poly.outer)), `tree at (${x.toFixed(1)}, ${y.toFixed(1)}) on a quay or yard`).toBe(false);
      expect(blocked(x, y)).toBe(false);
    }
    // Thinly: clumps among scrub, not a plantation
    const openArea = wild.reduce((sum, w) => sum + ringArea(w.poly.outer), 0);
    expect(sites.wild.length / 2 / openArea).toBeLessThan(1 / (WILD_TREES.spacing * WILD_TREES.spacing));
    // Every open island big enough to hold a clump has trees
    for (const island of wild) {
      if (ringArea(island.poly.outer) >= 3 * 10_000) expect(perIsland.get(island.id) ?? 0, `trees on island ${island.id}`).toBeGreaterThan(5);
    }
  });

  it('draws open islands as ground and the added trees as trees', () => {
    const ground = buildGround(land, canals, buildings, streets);
    ground.group.updateMatrixWorld(true);
    const parks = ground.group.getObjectByName('venice-parks') as THREE.Mesh;
    const paving = ground.group.getObjectByName('venice-islands') as THREE.Mesh;
    const down = new THREE.Vector3(0, -1, 0);
    const hits = (mesh: THREE.Mesh, x: number, y: number): number => new THREE.Raycaster(new THREE.Vector3(x, 60, -y), down).intersectObject(mesh, false).length;
    // Open ground: every clump of trees stands on the grass mesh and no paving lies under it
    let checked = 0;
    for (let i = 0; i < sites.wild.length; i += 2 * 7) {
      expect(hits(parks, sites.wild[i], sites.wild[i + 1]), 'open ground under a tree').toBeGreaterThan(0);
      expect(hits(paving, sites.wild[i], sites.wild[i + 1]), 'paving under a tree on an open island').toBe(0);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(30);
    // The city stays paved: street corners are on the paving mesh
    let paved = 0;
    for (let n = 0; n < streets.nodes.length / 3; n += 97) {
      const x = streets.nodes[n * 3];
      const y = streets.nodes[n * 3 + 1];
      if (land.canalCutouts.some((c) => inPolygon(x, y, c))) continue;
      if (!land.islands.some((island) => inPolygon(x, y, island.poly))) continue;
      expect(hits(paving, x, y), `paving under the street corner at (${x}, ${y})`).toBeGreaterThan(0);
      paved += 1;
    }
    expect(paved).toBeGreaterThan(60);
    // A caller that passes only the land gets every island paved, as before
    const bare = buildGround(land, canals);
    bare.group.updateMatrixWorld(true);
    const barePaving = bare.group.getObjectByName('venice-islands') as THREE.Mesh;
    expect(hits(barePaving, sites.wild[0], sites.wild[1])).toBeGreaterThan(0);

    // Trees: the mesh holds a tree for every site, at a bounded cost in triangles
    const withTrees = props;
    const mapOnly = buildProps(canals, places);
    expect(mapOnly.trees.planted.length + mapOnly.trees.wild.length).toBe(0);
    const triangles = (mesh: THREE.Mesh): number => (mesh.geometry.getIndex()?.count ?? mesh.geometry.getAttribute('position').count) / 3;
    const added = triangles(withTrees.treesMesh);
    expect(added).toBeLessThan(400_000);
    // Each scattered tree is drawn: a tree is at least a trunk and a crown, well over 30 triangles
    const scattered = (sites.planted.length + sites.wild.length) / 2;
    // A crown stands over a sample of the sites: something of the tree mesh is hit from above there
    withTrees.treesMesh.updateMatrixWorld(true);
    let crowned = 0;
    let sampled = 0;
    for (let i = 0; i < sites.planted.length; i += 2 * 11) {
      sampled += 1;
      if (hits(withTrees.treesMesh, sites.planted[i], sites.planted[i + 1]) > 0) crowned += 1;
    }
    expect(sampled).toBeGreaterThan(40);
    expect(crowned).toBe(sampled);
    // The added trees are in the mesh on top of the map's own
    expect(added - triangles(mapOnly.treesMesh)).toBeGreaterThan(scattered * 30);
    ground.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    bare.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
  });
});
