// Venice islands, stencilled canal cutouts, mossy Istrian stone embankments, campi/parks,
// piers, Acqua Alta wooden passerelle, oak lagoon bricole and Grand Canal pali da casada.

import * as THREE from 'three';
import { pointInFlatRing } from '../../shared/geo.ts';
import type { Canals, Land, SurfaceKind } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, fillFlatPolygon, ribbonPolyline, rgb, tint, type RGB } from '../builder.ts';
import { pavingTexture } from '../textures.ts';

const SURFACE_COLOR: Record<SurfaceKind, RGB> = {
  campo: rgb(0xcfc6b6), // Warm Venetian masegni & Istrian stone piazza paving
  park: rgb(0x5d7e4b),
  garden: rgb(0x698a52),
  wood: rgb(0x4a693e),
  grass: rgb(0x719156),
  marina: rgb(0x8e877b),
  rail: rgb(0x6d6964),
  road: rgb(0x7c7a76),
  industrial: rgb(0x9a9184),
};

export interface GroundWorld {
  group: THREE.Group;
  passerelleMesh: THREE.Mesh;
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

export function buildGround(land: Land, canals: Canals): GroundWorld {
  const group = new THREE.Group();
  group.name = 'venice-ground';

  // ---- Pass 1: Stencil cutout mask for all 192 OSM canal water polygons -------------------
  // Writes stencil = 1 everywhere a canal/rio/darsena cuts through an island so the real
  // GLSL lagoon water plane shows cleanly inside every Venetian canal with zero z-fighting.
  const maskBuilder = new MeshBuilder();
  const maskColor = rgb(0xffffff);
  for (const cutout of land.canalCutouts) {
    fillFlatPolygon(maskBuilder, cutout.outer, cutout.holes, () => 1.5, maskColor, 0.01);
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
  // Because Piazza San Marco sits at ~0.82 m ZMPS while Castello/Santa Lucia sit at 1.25–1.40 m,
  // raising the real GLSL water mesh during Acqua Alta physically floods San Marco first!
  const slabBuilder = new MeshBuilder();
  const basePaving = rgb(0xbcb3a4);
  for (const island of land.islands) {
    fillFlatPolygon(slabBuilder, island.poly.outer, island.poly.holes, elevationAt, basePaving, 0.08, 120);
  }
  const pavingMap = pavingTexture();
  const slabMat = outsideCanals(
    new THREE.MeshLambertMaterial({
      vertexColors: true,
      map: pavingMap,
    }),
  );
  const slabMesh = new THREE.Mesh(slabBuilder.build(), slabMat);
  slabMesh.renderOrder = 2;
  slabMesh.receiveShadow = true;
  slabMesh.name = 'venice-islands';
  group.add(slabMesh);

  // ---- Pass 3: Campi, parks, gardens and rail yards (also respecting canal stencil) -------
  const coverBuilder = new MeshBuilder();
  for (const surf of land.surfaces) {
    const col = SURFACE_COLOR[surf.kind];
    const lift = surf.kind === 'campo' ? 0.012 : 0.05;
    fillFlatPolygon(coverBuilder, surf.poly.outer, surf.poly.holes, (x, y) => elevationAt(x, y) + lift, col, 0.07, surf.kind === 'campo' ? 28 : 120);
  }
  const coverMat = outsideCanals(
    new THREE.MeshLambertMaterial({
      vertexColors: true,
      map: pavingMap,
    }),
  );
  const coverMesh = new THREE.Mesh(coverBuilder.build(), coverMat);
  coverMesh.renderOrder = 3;
  coverMesh.receiveShadow = true;
  coverMesh.name = 'venice-surfaces';
  group.add(coverMesh);

  // ---- Pass 4: Istrian stone & mossy waterline brick canal embankments --------------------
  // Emitted strictly along true solid-land-to-water shorelines (clipped against stencilled canal
  // cutouts and inset 0.05 m onto the stone quay side so zero ghost walls ever protrude into
  // navigable canals or intersect floating hulls, F0).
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
    uvScale = 0.2,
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
      // Right-hand outward normal of (ax0 -> bx0) points toward water on CCW island / flipped cutout rings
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
        builder.quad(lx0, ly0, zBottom, lx1, ly1, zBottom, lx1, ly1, tb, lx0, ly0, ta, bottomColor, 0, 0, subLen * uvScale, (ta - zBottom) * uvScale, topColor);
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
  const wetAlgae = rgb(0x3a4d3f); // Authentic green-olive Venetian waterline algae band
  const istrianCap = rgb(0xdad2c4); // White Istrian stone fondamenta coping
  for (const island of land.islands) {
    wallShoreRing(wallBuilder, island.poly.outer, -1.8, wetAlgae, istrianCap, false, 0.2);
  }
  for (const cutout of land.canalCutouts) {
    // Flip inward so canal bank walls face into the canal water
    wallShoreRing(wallBuilder, cutout.outer, -1.8, wetAlgae, istrianCap, true, 0.2);
    if (cutout.holes) {
      for (const hole of cutout.holes) {
        wallShoreRing(wallBuilder, hole, -1.8, wetAlgae, istrianCap, false, 0.2);
      }
    }
  }
  // Wooden/stone piers along outer lagoon shores
  const pierTimber = rgb(0x8c7b65);
  for (const line of land.piers) {
    ribbonPolyline(wallBuilder, line, 2.2, () => 1.35, pierTimber, 0.25);
  }
  const wallMesh = new THREE.Mesh(
    wallBuilder.build(),
    new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }),
  );
  wallMesh.renderOrder = 4;
  wallMesh.receiveShadow = true;
  wallMesh.name = 'venice-embankments';
  group.add(wallMesh);

  // ---- Pass 5: Acqua Alta raised wooden passerelle walkways -------------------------------
  // Automatically toggled visible whenever tide >= 0.85 m ZMPS.
  const passBuilder = new MeshBuilder();
  const plankCol = rgb(0xdcb072);
  const legCol = rgb(0x6d747a);
  const DECK_H = 1.48;
  for (const line of land.passerelle) {
    ribbonPolyline(passBuilder, line, 1.85, () => DECK_H, plankCol, 0.4);
    for (let i = 0; i < line.length; i += 2) {
      const x = line[i];
      const y = line[i + 1];
      passBuilder.box(x, y, 0.72, DECK_H, 0.16, 1.75, 0, legCol, legCol);
    }
  }
  const passerelleMesh = new THREE.Mesh(passBuilder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  passerelleMesh.renderOrder = 6;
  passerelleMesh.visible = false;
  passerelleMesh.name = 'acqua-alta-passerelle';
  group.add(passerelleMesh);

  // ---- Pass 6: Iconic Venetian oak Bricole (3-pile channel markers) & Pali da Casada ------
  const poleBuilder = new MeshBuilder();
  const oakCol = rgb(0x685440);
  const oakWet = rgb(0x3a3b30);
  for (let i = 0; i < canals.bricole.length; i += 2) {
    const x = canals.bricole[i];
    const y = canals.bricole[i + 1];
    // Iconic triad of oak pilings bound at top
    for (let k = 0; k < 3; k += 1) {
      const a = (k * Math.PI * 2) / 3;
      poleBuilder.cylinder(x + Math.cos(a) * 0.35, y + Math.sin(a) * 0.35, -0.5, 3.6, 0.22, 0.16, 6, oakCol, oakWet);
    }
  }
  const poleColors = [rgb(0x284e78), rgb(0xa8362e), rgb(0xc9963a), rgb(0x2b6254), rgb(0xd8cfc0)];
  for (let i = 0; i < canals.mooringPoles.length; i += 2) {
    const x = canals.mooringPoles[i];
    const y = canals.mooringPoles[i + 1];
    const col = poleColors[(i / 2) % poleColors.length];
    poleBuilder.cylinder(x, y, -0.4, 2.75, 0.15, 0.13, 6, col, tint(col, 1.15));
  }
  const polesMesh = new THREE.Mesh(poleBuilder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  polesMesh.renderOrder = 6;
  polesMesh.name = 'venice-bricole-and-poles';
  group.add(polesMesh);

  return { group, passerelleMesh };
}
