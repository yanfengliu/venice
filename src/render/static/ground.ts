// Venice islands, stencilled canal cutouts, mossy Istrian stone & brick embankments, masegni
// campi/parks, Piazza San Marco Istrian marble bands, piers, Acqua Alta wooden passerelle,
// oak lagoon bricole and striped Grand Canal pali da casada.

import * as THREE from 'three';
import { pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData, Canals, Land, Streets, SurfaceKind } from '../../shared/layout.ts';
import {
  buildPasserellaCorners,
  buildPasserellaRamps,
  PASSERELLA_DECK_H,
  PASSERELLA_HALF_W,
  PASSERELLA_WIDTH_M,
} from '../../shared/passerelle.ts';
import { elevationAt, PIAZZA_SAN_MARCO_RING } from '../../shared/sestieri.ts';
import { MeshBuilder, fillFlatPolygon, ribbonPolyline, rgb, type RGB } from '../builder.ts';
import {
  embankmentTextures,
  enhanceVeniceMaterial,
  parkGroundTextures,
  pavingTexture,
  timberDeckTextures,
} from '../textures.ts';

const SURFACE_COLOR: Record<SurfaceKind, RGB> = {
  campo: rgb(0xc8bfb0), // Warm Venetian masegni & Istrian stone piazza paving
  park: rgb(0x4f7242),
  garden: rgb(0x5c7e47),
  wood: rgb(0x3f5e36),
  grass: rgb(0x64864b),
  marina: rgb(0x888176),
  rail: rgb(0x68635c),
  road: rgb(0x75726d),
  industrial: rgb(0x928a7e),
};

const GREEN_SURFACES = new Set<SurfaceKind>(['park', 'garden', 'wood', 'grass']);

export interface GroundWorld {
  group: THREE.Group;
  passerelleMesh: THREE.Mesh;
  /** All opaque rendered ground, paving, embankment, passerella and pole meshes (excluding canal-stencil-mask). */
  opaqueOccluders: THREE.Object3D[];
  /** Flat horizontal ground & stencil meshes unseen from below water (hidden during planar reflection pass). */
  reflectionHidden: THREE.Object3D[];
}

/** Configure a material so it skips pixels stencilled as canal water (stencil === 1). */
function outsideCanals<T extends THREE.Material>(mat: T): T {
  mat.stencilWrite = true;
  mat.stencilRef = 0;
  mat.stencilFunc = THREE.EqualStencilFunc;
  mat.stencilFail = THREE.KeepStencilOp;
  mat.stencilZFail = THREE.KeepStencilOp;
  mat.stencilZPass = THREE.KeepStencilOp;
  return mat;
}

export function buildGround(
  land: Land,
  canals: Canals,
  buildings: readonly BuildingData[] = [],
  streets?: Streets,
): GroundWorld {
  const group = new THREE.Group();
  group.name = 'venice-ground';

  // ---- Pass 1: Stencil cutout mask for all 173 OSM canal water polygons -------------------
  // Coplanar with island pavement at elevationAt(x, y) (subdivided every 28 m) so oblique 3D perspective
  // camera rays NEVER project an elevated canal mask over adjacent dry fondamenta banks (F41)!
  const maskBuilder = new MeshBuilder();
  const maskColor = rgb(0xffffff);
  for (const cutout of land.canalCutouts) {
    fillFlatPolygon(maskBuilder, cutout.outer, cutout.holes, elevationAt, maskColor, 0.01, 28);
  }
  const maskMat = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilFail: THREE.ReplaceStencilOp,
    stencilZFail: THREE.ReplaceStencilOp,
    stencilZPass: THREE.ReplaceStencilOp,
  });
  const maskMesh = new THREE.Mesh(maskBuilder.build(), maskMat);
  maskMesh.renderOrder = 1;
  maskMesh.frustumCulled = false;
  maskMesh.name = 'canal-stencil-mask';
  group.add(maskMesh);

  // ---- Pass 2: Island pavement slabs at real Venetian elevationAt(x, y) -------------------
  const slabBuilder = new MeshBuilder();
  const basePaving = rgb(0xb8afa0);
  for (const island of land.islands) {
    fillFlatPolygon(slabBuilder, island.poly.outer, island.poly.holes, elevationAt, basePaving, 0.14, 120);
  }
  const pavingPbr = pavingTexture();
  const slabMat = outsideCanals(
    enhanceVeniceMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        map: pavingPbr.map,
        normalMap: pavingPbr.normalMap,
        normalScale: new THREE.Vector2(0.82, 0.82),
        roughnessMap: pavingPbr.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
        polygonOffset: false,
      }),
      { macroStrength: 0.24, pavingWet: true, hueDrift: 0.05, key: 'ground-slab-pbr' },
    ),
  );
  slabMat.userData.skipEnvMap = true;
  const slabMesh = new THREE.Mesh(slabBuilder.build(true), slabMat);
  slabMesh.renderOrder = 2;
  slabMesh.receiveShadow = true;
  slabMesh.name = 'venice-islands';
  group.add(slabMesh);

  // ---- Pass 3a: Paved Campi, Piazzas, Rail Yards & Piazzale Roma (masegni stone PBR) ------
  const coverBuilder = new MeshBuilder();
  const parkBuilder = new MeshBuilder();
  for (const surf of land.surfaces) {
    const col = SURFACE_COLOR[surf.kind];
    const lift = surf.kind === 'campo' ? 0.012 : 0.045;
    if (GREEN_SURFACES.has(surf.kind)) {
      fillFlatPolygon(parkBuilder, surf.poly.outer, surf.poly.holes, (x, y) => elevationAt(x, y) + lift, col, 0.09, 120);
    } else {
      fillFlatPolygon(
        coverBuilder,
        surf.poly.outer,
        surf.poly.holes,
        (x, y) => elevationAt(x, y) + lift,
        col,
        surf.kind === 'campo' ? 0.14 : 0.11,
        surf.kind === 'campo' ? 28 : 120,
      );
    }
  }
  // Authentic Piazza San Marco geometric white Istrian stone inlay stripes (liste di pietra d'Istria)
  // Aligned with the REAL OSM Piazza San Marco axis (0.5416 rad), clipped strictly to exposed open paving
  // inside PIAZZA_SAN_MARCO_RING outside all buildings & canal cutouts, and sitting flat at +0.835 m (< +0.85 m, F14)!
  const piazzaBldgs = buildings
    .map((b) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < b.poly.length; i += 2) {
        if (b.poly[i] < x0) x0 = b.poly[i];
        if (b.poly[i] > x1) x1 = b.poly[i];
        if (b.poly[i + 1] < y0) y0 = b.poly[i + 1];
        if (b.poly[i + 1] > y1) y1 = b.poly[i + 1];
      }
      return { x0, y0, x1, y1, poly: b.poly, holes: b.holes ?? [] };
    })
    .filter((b) => b.x1 >= 350 && b.x0 <= 590 && b.y1 >= -470 && b.y0 <= -255);
  const piazzaCutouts = land.canalCutouts
    .map((c) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < c.outer.length; i += 2) {
        if (c.outer[i] < x0) x0 = c.outer[i];
        if (c.outer[i] > x1) x1 = c.outer[i];
        if (c.outer[i + 1] < y0) y0 = c.outer[i + 1];
        if (c.outer[i + 1] > y1) y1 = c.outer[i + 1];
      }
      return { x0, y0, x1, y1, outer: c.outer, holes: c.holes ?? [] };
    })
    .filter((c) => c.x1 >= 350 && c.x0 <= 590 && c.y1 >= -470 && c.y0 <= -255);
  const openPiazzaPt = (x: number, y: number): boolean => {
    if (!pointInFlatRing(x, y, PIAZZA_SAN_MARCO_RING)) return false;
    for (let i = 0; i < piazzaCutouts.length; i += 1) {
      const c = piazzaCutouts[i];
      if (x < c.x0 || x > c.x1 || y < c.y0 || y > c.y1) continue;
      if (pointInFlatRing(x, y, c.outer) && !c.holes.some((h) => pointInFlatRing(x, y, h))) return false;
    }
    for (let i = 0; i < piazzaBldgs.length; i += 1) {
      const b = piazzaBldgs[i];
      if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
      if (pointInFlatRing(x, y, b.poly) && !b.holes.some((h) => pointInFlatRing(x, y, h))) return false;
    }
    return true;
  };
  const openPiazzaClear = (x: number, y: number): boolean =>
    openPiazzaPt(x, y) &&
    openPiazzaPt(x + 0.45, y) &&
    openPiazzaPt(x - 0.45, y) &&
    openPiazzaPt(x, y + 0.45) &&
    openPiazzaPt(x, y - 0.45);
  const smX = 442.0;
  const smY = -384.0;
  const smAng = 0.5416; // Exact OSM Piazza San Marco long axis (~31 deg ENE)
  const smC = Math.cos(smAng);
  const smS = Math.sin(smAng);
  const istrianBand = rgb(0xf4efe4);
  const addPiazzaBand = (u0: number, v0: number, u1: number, v1: number, w = 0.85): void => {
    const ax = smX + u0 * smC - v0 * smS;
    const ay = smY + u0 * smS + v0 * smC;
    const bx = smX + u1 * smC - v1 * smS;
    const by = smY + u1 * smS + v1 * smC;
    const segLen = Math.hypot(bx - ax, by - ay);
    if (segLen < 0.5) return;
    const nSteps = Math.max(1, Math.ceil(segLen / 3.0));
    const hw = w * 0.5;
    const nx = (-(by - ay) / segLen) * hw;
    const ny = ((bx - ax) / segLen) * hw;
    for (let k = 0; k < nSteps; k += 1) {
      const t0 = k / nSteps;
      const t1 = (k + 1) / nSteps;
      const x0 = ax + (bx - ax) * t0;
      const y0 = ay + (by - ay) * t0;
      const x1 = ax + (bx - ax) * t1;
      const y1 = ay + (by - ay) * t1;
      const mx = (x0 + x1) * 0.5;
      const my = (y0 + y1) * 0.5;
      if (
        !openPiazzaClear(x0 - nx, y0 - ny) ||
        !openPiazzaClear(x0 + nx, y0 + ny) ||
        !openPiazzaClear(x1 - nx, y1 - ny) ||
        !openPiazzaClear(x1 + nx, y1 + ny) ||
        !openPiazzaClear(mx, my)
      ) {
        continue;
      }
      ribbonPolyline(coverBuilder, [x0, y0, x1, y1], w, (x, y) => elevationAt(x, y) + 0.015, istrianBand, 0.15);
    }
  };
  // Longitudinal white Istrian marble runners + transverse bay frames strictly inside open Piazza San Marco
  for (const vOff of [-22, -11, 0, 11, 22]) {
    addPiazzaBand(-76, vOff, 86, vOff, Math.abs(vOff) === 22 ? 0.98 : 0.76);
  }
  for (let uOff = -72; uOff <= 84; uOff += 12) {
    addPiazzaBand(uOff, -24, uOff, 24, 0.72);
  }

  const coverMat = outsideCanals(
    enhanceVeniceMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        map: pavingPbr.map,
        normalMap: pavingPbr.normalMap,
        normalScale: new THREE.Vector2(0.82, 0.82),
        roughnessMap: pavingPbr.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
        polygonOffset: false,
      }),
      { macroStrength: 0.22, pavingWet: true, hueDrift: 0.04, key: 'ground-campo-pbr' },
    ),
  );
  coverMat.userData.skipEnvMap = true;
  const coverMesh = new THREE.Mesh(coverBuilder.build(true), coverMat);
  coverMesh.renderOrder = 3;
  coverMesh.receiveShadow = true;
  coverMesh.name = 'venice-surfaces';
  group.add(coverMesh);

  // ---- Pass 3b: Lush Mediterranean Parks, Gardens & Wooded Lawns (organic turf PBR) -------
  const parkPbr = parkGroundTextures();
  const parkMat = outsideCanals(
    enhanceVeniceMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        map: parkPbr.map,
        normalMap: parkPbr.normalMap,
        normalScale: new THREE.Vector2(0.65, 0.65),
        roughnessMap: parkPbr.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
        polygonOffset: false,
      }),
      { macroStrength: 0.30, hueDrift: 0.07, key: 'ground-parks-pbr' },
    ),
  );
  parkMat.userData.skipEnvMap = true;
  const parkMesh = new THREE.Mesh(parkBuilder.build(true), parkMat);
  parkMesh.renderOrder = 3;
  parkMesh.receiveShadow = true;
  parkMesh.name = 'venice-parks';
  group.add(parkMesh);

  // ---- Pass 4: Weathered Istrian stone, red brick & mossy algae canal embankments ---------
  const ringBounds = (ring: readonly number[]) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < ring.length; i += 2) {
      const x = ring[i];
      const y = ring[i + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return { minX, maxX, minY, maxY };
  };
  const islandBoxes = land.islands.map((isl) => ({ ...ringBounds(isl.poly.outer), outer: isl.poly.outer, holes: isl.poly.holes ?? [] }));
  const cutoutBoxes = land.canalCutouts.map((c) => ({ ...ringBounds(c.outer), outer: c.outer, holes: c.holes ?? [] }));
  const isSolidLandPt = (x: number, y: number): boolean => {
    let inIsl = false;
    for (let i = 0; i < islandBoxes.length; i += 1) {
      const ib = islandBoxes[i];
      if (x < ib.minX || x > ib.maxX || y < ib.minY || y > ib.maxY) continue;
      if (!pointInFlatRing(x, y, ib.outer)) continue;
      let inHole = false;
      for (let h = 0; h < ib.holes.length; h += 1) {
        if (pointInFlatRing(x, y, ib.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) {
        inIsl = true;
        break;
      }
    }
    if (!inIsl) return false;
    for (let i = 0; i < cutoutBoxes.length; i += 1) {
      const cb = cutoutBoxes[i];
      if (x < cb.minX || x > cb.maxX || y < cb.minY || y > cb.maxY) continue;
      if (!pointInFlatRing(x, y, cb.outer)) continue;
      let inHole = false;
      for (let h = 0; h < cb.holes.length; h += 1) {
        if (pointInFlatRing(x, y, cb.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) return false;
    }
    return true;
  };
  const wallShoreRing = (
    builder: MeshBuilder,
    ring: readonly number[],
    zBottom: number,
    bottomColor: RGB,
    topColor: RGB,
    flip: boolean,
    uvScale = 0.22,
  ): void => {
    const n = ring.length;
    for (let i = 0; i < n; i += 2) {
      const j = (i + 2) % n;
      const ax0 = flip ? ring[j] : ring[i];
      const ay0 = flip ? ring[j + 1] : ring[i + 1];
      const bx0 = flip ? ring[i] : ring[j];
      const by0 = flip ? ring[i + 1] : ring[j + 1];
      const segLen = Math.hypot(bx0 - ax0, by0 - ay0);
      if (segLen < 0.05) continue;
      const nx = (by0 - ay0) / segLen;
      const ny = -(bx0 - ax0) / segLen;
      const steps = Math.max(1, Math.ceil(segLen / 1.5));
      let runStart = -1;
      let runSign = 0;
      const flushRun = (endStep: number): void => {
        if (runStart < 0) return;
        const t0 = runStart / steps;
        const t1 = endStep / steps;
        const lx0 = ax0 + (bx0 - ax0) * t0 + nx * runSign * 0.06;
        const ly0 = ay0 + (by0 - ay0) * t0 + ny * runSign * 0.06;
        const lx1 = ax0 + (bx0 - ax0) * t1 + nx * runSign * 0.06;
        const ly1 = ay0 + (by0 - ay0) * t1 + ny * runSign * 0.06;
        const ta = elevationAt(lx0, ly0);
        const tb = elevationAt(lx1, ly1);
        const subLen = segLen * (t1 - t0);
        // Map V cleanly from 0 (algae waterline) to 1 (Istrian coping top)
        builder.quad(lx0, ly0, zBottom, lx1, ly1, zBottom, lx1, ly1, tb, lx0, ly0, ta, bottomColor, 0, 0, subLen * uvScale, 1.0, topColor);
        runStart = -1;
        runSign = 0;
      };
      for (let s = 0; s < steps; s += 1) {
        const tm = (s + 0.5) / steps;
        const mx = ax0 + (bx0 - ax0) * tm;
        const my = ay0 + (by0 - ay0) * tm;
        const leftLand = isSolidLandPt(mx - nx * 0.28, my - ny * 0.28);
        const rightLand = isSolidLandPt(mx + nx * 0.28, my + ny * 0.28);
        if (leftLand === rightLand) {
          flushRun(s);
          continue;
        }
        const landSign = leftLand ? -1 : 1;
        if (runStart >= 0 && landSign !== runSign) flushRun(s);
        if (runStart < 0) {
          runStart = s;
          runSign = landSign;
        }
      }
      flushRun(steps);
    }
  };
  const wallBuilder = new MeshBuilder();
  const baseTint = rgb(0xc8c8c0);
  const topTint = rgb(0xf2ede4);
  for (const island of land.islands) {
    wallShoreRing(wallBuilder, island.poly.outer, -1.8, baseTint, topTint, false, 0.22);
  }
  for (const cutout of land.canalCutouts) {
    wallShoreRing(wallBuilder, cutout.outer, -1.8, baseTint, topTint, true, 0.22);
    if (cutout.holes) {
      for (const hole of cutout.holes) {
        wallShoreRing(wallBuilder, hole, -1.8, baseTint, topTint, false, 0.22);
      }
    }
  }
  const embPbr = embankmentTextures();
  const embMat = enhanceVeniceMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      map: embPbr.map,
      normalMap: embPbr.normalMap,
      normalScale: new THREE.Vector2(0.95, 0.95),
      roughnessMap: embPbr.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    }),
    { macroStrength: 0.22, groundAo: true, hueDrift: 0.04, key: 'ground-embankment-pbr' },
  );
  embMat.userData.envScale = 0.52;
  const wallMesh = new THREE.Mesh(wallBuilder.build(true), embMat);
  wallMesh.renderOrder = 4;
  wallMesh.receiveShadow = true;
  wallMesh.name = 'venice-embankments';
  group.add(wallMesh);

  // ---- Pass 4b: Real 3D weathered timber marina & boat-club piers on submerged oak pilings (R17) ----
  // Never dump horizontal piers into wallBuilder (vertical embankment algae/brick texture)!
  const pierBuilder = new MeshBuilder();
  const pierDeckCol = rgb(0xc8b498);
  const pierBeamCol = rgb(0x7c674f);
  const pilingCol = rgb(0x63503c);
  const pilingWetCol = rgb(0x2f3529);
  const PIER_W = 2.1;
  const PIER_BOT = 0.84;
  const PIER_TOP = 1.08;
  for (const line of land.piers) {
    if (line.length < 4) continue;
    const nPts = line.length / 2;
    for (let k = 0; k < nPts - 1; k += 1) {
      const ax = line[k * 2];
      const ay = line[k * 2 + 1];
      const bx = line[(k + 1) * 2];
      const by = line[(k + 1) * 2 + 1];
      const segLen = Math.hypot(bx - ax, by - ay);
      if (segLen < 0.4) continue;
      const ux = (bx - ax) / segLen;
      const uy = (by - ay) / segLen;
      const nx = -uy;
      const ny = ux;
      const ang = Math.atan2(uy, ux);
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
      // Solid 3D planked timber deck box (closed top, sides, and ends!)
      pierBuilder.box(mx, my, PIER_BOT, PIER_TOP, segLen, PIER_W, ang, pierBeamCol, pierDeckCol, 0.42);
      // Submerged oak pilings & mooring bollard heads along both sides of the pier
      const pileSpans = Math.max(1, Math.round(segLen / 4.5));
      const pileHalfW = PIER_W * 0.5 - 0.16;
      for (let p = 0; p <= pileSpans; p += 1) {
        if (k > 0 && p === 0) continue; // avoid duplicating shared joint pilings
        const t = p / pileSpans;
        const px = ax + (bx - ax) * t;
        const py = ay + (by - ay) * t;
        for (const side of [-1, 1]) {
          const ox = px + nx * side * pileHalfW;
          const oy = py + ny * side * pileHalfW;
          pierBuilder.cylinder(ox, oy, -1.8, 0.55, 0.16, 0.145, 6, pilingWetCol, pilingWetCol);
          pierBuilder.cylinder(ox, oy, 0.55, 1.38, 0.145, 0.125, 6, pilingCol, pierDeckCol);
        }
      }
    }
    // Solid 12-sided timber junction pads with planar plank UVs (no radial pinwheel!) at every interior bend,
    // self-closing endpoint, and separate-path OSM shared/T-junction endpoint (deduplicated per 0.25 m cell, R17).
  }
  const padKeys = new Set<string>();
  const emitCornerPad = (cx: number, cy: number): void => {
    const key = `${Math.round(cx * 4)},${Math.round(cy * 4)}`;
    if (padKeys.has(key)) return;
    padKeys.add(key);
    const r = PIER_W * 0.52;
    const segs = 12;
    const zTop = PIER_TOP + 0.003;
    const uvS = 0.42;
    for (let s = 0; s < segs; s += 1) {
      const a0 = (s / segs) * Math.PI * 2;
      const a1 = ((s + 1) / segs) * Math.PI * 2;
      const x0 = cx + Math.cos(a0) * r;
      const y0 = cy + Math.sin(a0) * r;
      const x1 = cx + Math.cos(a1) * r;
      const y1 = cy + Math.sin(a1) * r;
      pierBuilder.quad(x0, y0, PIER_BOT, x1, y1, PIER_BOT, x1, y1, zTop, x0, y0, zTop, pierBeamCol, 0, 0, 0.4, 0.2);
      pierBuilder.tri(
        cx,
        cy,
        zTop,
        x0,
        y0,
        zTop,
        x1,
        y1,
        zTop,
        pierDeckCol,
        cx * uvS,
        cy * uvS,
        x0 * uvS,
        y0 * uvS,
        x1 * uvS,
        y1 * uvS,
      );
    }
  };
  const pierTouchDist2 = (PIER_W * 0.75) * (PIER_W * 0.75);
  for (let pi = 0; pi < land.piers.length; pi += 1) {
    const line = land.piers[pi];
    if (line.length < 4) continue;
    const nPts = line.length / 2;
    for (let k = 1; k < nPts - 1; k += 1) {
      emitCornerPad(line[k * 2], line[k * 2 + 1]);
    }
    if (Math.hypot(line[0] - line[(nPts - 1) * 2], line[1] - line[(nPts - 1) * 2 + 1]) < PIER_W) {
      emitCornerPad(line[0], line[1]);
    }
    // Check both endpoints against every other OSM pier polyline (covers all angled shared-endpoint & T-junction joints!)
    const endpoints: [number, number][] = [
      [line[0], line[1]],
      [line[(nPts - 1) * 2], line[(nPts - 1) * 2 + 1]],
    ];
    for (const [ex, ey] of endpoints) {
      let touchesOther = false;
      for (let pj = 0; pj < land.piers.length && !touchesOther; pj += 1) {
        if (pj === pi) continue;
        const other = land.piers[pj];
        for (let k = 0; k < other.length - 2; k += 2) {
          const ax = other[k];
          const ay = other[k + 1];
          const bx = other[k + 2];
          const by = other[k + 3];
          const dx = bx - ax;
          const dy = by - ay;
          const l2 = dx * dx + dy * dy;
          const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((ex - ax) * dx + (ey - ay) * dy) / l2)) : 0;
          const px = ax + dx * t;
          const py = ay + dy * t;
          if ((ex - px) * (ex - px) + (ey - py) * (ey - py) <= pierTouchDist2) {
            touchesOther = true;
            break;
          }
        }
      }
      if (touchesOther) emitCornerPad(ex, ey);
    }
  }
  const timberPbr = timberDeckTextures();
  const pierMat = enhanceVeniceMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: timberPbr.map,
      normalMap: timberPbr.normalMap,
      normalScale: new THREE.Vector2(0.90, 0.90),
      roughnessMap: timberPbr.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    }),
    { macroStrength: 0.16, groundAo: true, hueDrift: 0.03, key: 'ground-timber-piers-pbr' },
  );
  pierMat.userData.envScale = 0.35;
  const piersMesh = new THREE.Mesh(pierBuilder.build(true), pierMat);
  piersMesh.renderOrder = 6;
  piersMesh.receiveShadow = true;
  piersMesh.name = 'venice-timber-piers';
  group.add(piersMesh);

  // ---- Pass 5: Acqua Alta raised wooden passerelle walkways -------------------------------
  const passBuilder = new MeshBuilder();
  const plankCol = rgb(0xd9ac6c);
  const legCol = rgb(0x525a60);
  const DECK_H = PASSERELLA_DECK_H;
  for (const line of land.passerelle) {
    ribbonPolyline(passBuilder, line, PASSERELLA_WIDTH_M, () => DECK_H, plankCol, 0.4);
    for (let i = 0; i < line.length; i += 2) {
      const x = line[i];
      const y = line[i + 1];
      // Place every steel trestle support strictly inside its adjacent 1.85 m timber plank segment
      // (inset 0.10 m from segment end, width 1.66 m <= 1.85 m, length 0.16 m) so zero trestles ever
      // protrude diagonally or at sharp polyline corners onto Piazza paving!
      const hasNext = i + 2 < line.length;
      const hasPrev = i >= 2;
      const nextLen = hasNext ? Math.hypot(line[i + 2] - x, line[i + 3] - y) : 0;
      const prevLen = hasPrev ? Math.hypot(x - line[i - 2], y - line[i - 1]) : 0;
      let sx = x;
      let sy = y;
      let ang = 0;
      if (nextLen >= prevLen && nextLen > 0.20) {
        const ux = (line[i + 2] - x) / nextLen;
        const uy = (line[i + 3] - y) / nextLen;
        const inset = Math.min(0.10, nextLen * 0.25);
        sx = x + ux * inset;
        sy = y + uy * inset;
        ang = Math.atan2(uy, ux);
      } else if (prevLen > 0.20) {
        const ux = (x - line[i - 2]) / prevLen;
        const uy = (y - line[i - 1]) / prevLen;
        const inset = Math.min(0.10, prevLen * 0.25);
        sx = x - ux * inset;
        sy = y - uy * inset;
        ang = Math.atan2(uy, ux);
      } else {
        continue;
      }
      passBuilder.box(sx, sy, 0.72, DECK_H, 0.16, 1.66, ang, legCol, legCol);
    }
  }
  // Flush 16-sided timber corner landing disks at every passerella bend/junction (zero V-wedge gaps!)
  const passCorners = buildPasserellaCorners(land.passerelle);
  for (const c of passCorners) {
    const segs = 16;
    for (let s = 0; s < segs; s += 1) {
      const a0 = (s / segs) * Math.PI * 2;
      const a1 = ((s + 1) / segs) * Math.PI * 2;
      passBuilder.tri(
        c.x,
        c.y,
        DECK_H,
        c.x + Math.cos(a0) * c.r,
        c.y + Math.sin(a0) * c.r,
        DECK_H,
        c.x + Math.cos(a1) * c.r,
        c.y + Math.sin(a1) * c.r,
        DECK_H,
        plankCol,
      );
    }
  }
  // Sloped 1.85 m Venetian wooden access ramps (flat top apron + smooth slope down onto paving!)
  const passRamps = buildPasserellaRamps(streets);
  for (const r of passRamps) {
    const nx = (-r.dy / r.len) * PASSERELLA_HALF_W;
    const ny = (r.dx / r.len) * PASSERELLA_HALF_W;
    const mx = r.ax + r.dx * r.flatFrac;
    const my = r.ay + r.dy * r.flatFrac;
    // Flat top apron bridging seamlessly onto the 0.925 m corner disk (CCW -> +Y upward normal)
    if (r.flatFrac > 0.01) {
      passBuilder.quad(
        r.ax + nx,
        r.ay + ny,
        r.zA,
        r.ax - nx,
        r.ay - ny,
        r.zA,
        mx - nx,
        my - ny,
        r.zA,
        mx + nx,
        my + ny,
        r.zA,
        plankCol,
        0,
        0,
        PASSERELLA_WIDTH_M * 0.4,
        r.len * r.flatFrac * 0.4,
      );
    }
    // Sloped wooden boarding ramp down to Piazza stone (CCW -> +Y upward normal)
    passBuilder.quad(
      mx + nx,
      my + ny,
      r.zA,
      mx - nx,
      my - ny,
      r.zA,
      r.bx - nx,
      r.by - ny,
      r.zB,
      r.bx + nx,
      r.by + ny,
      r.zB,
      plankCol,
      0,
      0,
      PASSERELLA_WIDTH_M * 0.4,
      r.len * (1 - r.flatFrac) * 0.4,
    );
  }
  const passMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: timberPbr.map,
    normalMap: timberPbr.normalMap,
    normalScale: new THREE.Vector2(0.80, 0.80),
    roughnessMap: timberPbr.roughnessMap,
    roughness: 1.0,
    metalness: 0.0,
  });
  passMat.userData.skipEnvMap = true;
  const passerelleMesh = new THREE.Mesh(passBuilder.build(true), passMat);
  passerelleMesh.renderOrder = 6;
  passerelleMesh.visible = false;
  passerelleMesh.name = 'acqua-alta-passerelle';
  group.add(passerelleMesh);

  // ---- Pass 6: Iconic Venetian oak Bricole (3-pile channel markers) & Striped Pali da Casada
  const poleBuilder = new MeshBuilder();
  const oakCol = rgb(0x6c5640);
  const oakWet = rgb(0x363a2e);
  const ironBand = rgb(0x2c3033);
  for (let i = 0; i < canals.bricole.length; i += 2) {
    const x = canals.bricole[i];
    const y = canals.bricole[i + 1];
    // Iconic triad of weathered oak pilings bound near the crown with an iron collar
    for (let k = 0; k < 3; k += 1) {
      const a = (k * Math.PI * 2) / 3;
      poleBuilder.cylinder(x + Math.cos(a) * 0.34, y + Math.sin(a) * 0.34, -0.5, 3.65, 0.22, 0.16, 7, oakCol, oakWet);
    }
    poleBuilder.cylinder(x, y, 2.75, 3.05, 0.56, 0.54, 7, ironBand, ironBand);
  }
  // Striped barber-pole Venetian palazzo mooring posts (pali da casada) with white collars & gilded finials!
  const poleColors = [rgb(0x1f4978), rgb(0xa62e26), rgb(0xc48b2c), rgb(0x215b4b), rgb(0x6e2b45)];
  const ivory = rgb(0xede7d8);
  const finialGold = rgb(0xdfb14c);
  for (let i = 0; i < canals.mooringPoles.length; i += 2) {
    const x = canals.mooringPoles[i];
    const y = canals.mooringPoles[i + 1];
    const col = poleColors[(i / 2) % poleColors.length];
    // Dark mossy base -> alternating heraldic color & ivory stripes -> turned finial cap
    poleBuilder.cylinder(x, y, -0.4, 0.65, 0.16, 0.15, 7, oakWet, oakWet);
    poleBuilder.cylinder(x, y, 0.65, 1.25, 0.15, 0.145, 7, col, col);
    poleBuilder.cylinder(x, y, 1.25, 1.72, 0.145, 0.14, 7, ivory, ivory);
    poleBuilder.cylinder(x, y, 1.72, 2.28, 0.14, 0.135, 7, col, col);
    poleBuilder.cylinder(x, y, 2.28, 2.68, 0.135, 0.13, 7, ivory, ivory);
    poleBuilder.cylinder(x, y, 2.68, 2.98, 0.17, 0.04, 7, finialGold, finialGold);
  }
  const poleMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.06,
  });
  poleMat.userData.skipEnvMap = true;
  const polesMesh = new THREE.Mesh(poleBuilder.build(), poleMat);
  polesMesh.castShadow = false;
  polesMesh.receiveShadow = true;
  polesMesh.renderOrder = 6;
  polesMesh.name = 'venice-bricole-and-poles';
  group.add(polesMesh);

  return {
    group,
    passerelleMesh,
    opaqueOccluders: [slabMesh, coverMesh, parkMesh, wallMesh, piersMesh, passerelleMesh, polesMesh],
    reflectionHidden: [maskMesh, slabMesh, coverMesh, parkMesh],
  };
}
