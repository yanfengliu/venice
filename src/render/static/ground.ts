// Venice islands, stencilled canal cutouts, mossy Istrian stone embankments, campi/parks,
// piers, Acqua Alta wooden passerelle, oak lagoon bricole and Grand Canal pali da casada.

import * as THREE from 'three';
import type { Canals, Land, SurfaceKind } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, fillFlatPolygon, ribbonPolyline, rgb, tint, wallFlatRing, type RGB } from '../builder.ts';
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
      polygonOffset: true,
      polygonOffsetFactor: -0.25,
      polygonOffsetUnits: -0.5,
    }),
  );
  const coverMesh = new THREE.Mesh(coverBuilder.build(), coverMat);
  coverMesh.renderOrder = 3;
  coverMesh.receiveShadow = true;
  coverMesh.name = 'venice-surfaces';
  group.add(coverMesh);

  // ---- Pass 4: Istrian stone & mossy waterline brick canal embankments --------------------
  // Drawn around EVERY outer island shore AND EVERY internal canal cutout perimeter.
  const wallBuilder = new MeshBuilder();
  const wetAlgae = rgb(0x3a4d3f); // Authentic green-olive Venetian waterline algae band
  const istrianCap = rgb(0xdad2c4); // White Istrian stone fondamenta coping
  for (const island of land.islands) {
    wallFlatRing(wallBuilder, island.poly.outer, -1.8, elevationAt, wetAlgae, istrianCap, false, 0.2);
  }
  for (const cutout of land.canalCutouts) {
    // Flip inward so canal bank walls face into the canal water
    wallFlatRing(wallBuilder, cutout.outer, -1.8, elevationAt, wetAlgae, istrianCap, true, 0.2);
    if (cutout.holes) {
      for (const hole of cutout.holes) {
        wallFlatRing(wallBuilder, hole, -1.8, elevationAt, wetAlgae, istrianCap, false, 0.2);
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
