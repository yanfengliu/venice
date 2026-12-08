// Venetian street furniture & civic infrastructure: wrought-iron harbour lanterns (glowing at
// dusk/night), lush multi-cluster Mediterranean pines/cypresses, carved Istrian stone campo
// wellheads (vere da pozzo), detailed floating ACTV imbarcaderi pontoons and animated MOSE gates.

import * as THREE from 'three';
import { pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData, Canals, Land, Places, Streets } from '../../shared/layout.ts';
import { resolvePontoons } from '../../shared/pontoons.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import type { TideSim } from '../../sim/water/tide.ts';
import { MeshBuilder, rgb, tint } from '../builder.ts';
import { flatModelMaterial, glowingModelMaterial, type Models } from '../models/library.ts';
import { istrianStoneTextures, parkGroundTextures } from '../textures.ts';

export interface PropsWorld {
  group: THREE.Group;
  lanternGlowMat: THREE.MeshBasicMaterial;
  pierGlowMat: THREE.MeshBasicMaterial;
  moseGates: THREE.Mesh;
  pontoons: THREE.Mesh;
  treesMesh: THREE.Mesh;
  lanternsMesh: THREE.Object3D;
  update(tide: TideSim, nightStrength: number): void;
}

function hash1(n: number): number {
  let h = Math.imul(n | 0, 2654435761);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

/** Add an organic multi-lobe Mediterranean tree (stone pine, broad plane tree or slender tiered cypress). */
function addMediterraneanTree(treeBuilder: MeshBuilder, x: number, y: number, z: number, idx: number): void {
  const trunk = rgb(0x5a4230);
  const deepCypress = rgb(0x274525);
  const pineMid = rgb(0x3a6131);
  const oliveSun = rgb(0x527a3c);
  const canopyWarm = rgb(0x638746);
  const r1 = hash1(idx * 13 + 7);
  const r2 = hash1(idx * 29 + 19);
  const scaleVar = 0.85 + r1 * 0.42;
  const kind = idx % 4;

  if (kind === 0) {
    // Tall slender multi-tiered Venetian pencil cypress
    const h = 9.8 * scaleVar;
    treeBuilder.cylinder(x, y, z, z + 1.8 * scaleVar, 0.22, 0.16, 5, trunk, trunk);
    treeBuilder.cylinder(x, y, z + 1.5 * scaleVar, z + h * 0.58, 1.35 * scaleVar, 1.02 * scaleVar, 6, deepCypress, pineMid);
    treeBuilder.cylinder(x, y, z + h * 0.50, z + h, 1.05 * scaleVar, 0.08, 6, pineMid, oliveSun);
  } else if (kind === 1) {
    // Iconic broad Venetian Mediterranean Umbrella Stone Pine (Pinus pinea)
    const trunkH = 5.4 * scaleVar;
    const crownR = 3.6 * scaleVar;
    treeBuilder.cylinder(x, y, z, z + trunkH, 0.28, 0.19, 5, trunk, trunk);
    treeBuilder.dome(x, y, z + trunkH - 0.5, crownR * 0.92, crownR * 0.58, 6, 2, pineMid);
    for (let k = 0; k < 3; k += 1) {
      const a = r2 * Math.PI * 2 + (k * Math.PI * 2) / 3;
      const ox = x + Math.cos(a) * crownR * 0.48;
      const oy = y + Math.sin(a) * crownR * 0.48;
      const cr = crownR * (0.58 + 0.10 * (k % 2));
      const col = k === 0 ? oliveSun : k === 1 ? canopyWarm : pineMid;
      treeBuilder.dome(ox, oy, z + trunkH - 0.55 + (k % 2) * 0.35, cr, cr * 0.64, 5, 2, col);
    }
  } else {
    // Lush irregular Venetian park plane / oleander cluster tree (4 staggered foliage clouds!)
    const trunkH = (kind === 2 ? 3.8 : 3.0) * scaleVar;
    const crownR = (kind === 2 ? 3.2 : 2.6) * scaleVar;
    treeBuilder.cylinder(x, y, z, z + trunkH, 0.26, 0.17, 5, trunk, trunk);
    treeBuilder.dome(x, y, z + trunkH + 0.2, crownR * 0.82, crownR * 0.92, 6, 2, oliveSun);
    for (let k = 0; k < 3; k += 1) {
      const a = r2 * Math.PI * 2 + (k * Math.PI * 2) / 3;
      const ox = x + Math.cos(a) * crownR * 0.46;
      const oy = y + Math.sin(a) * crownR * 0.46;
      const oz = z + trunkH - 0.3 + (k % 2) * 0.55;
      const lr = crownR * (0.62 + 0.12 * ((k + idx) % 2));
      const col = k === 0 ? canopyWarm : k === 1 ? pineMid : deepCypress;
      treeBuilder.dome(ox, oy, oz, lr, lr * 0.82, 5, 2, col);
    }
  }
}

export function buildProps(
  canals: Canals,
  places: Places,
  land?: Land,
  buildings?: readonly BuildingData[],
  streets?: Streets,
  models?: Models,
): PropsWorld {
  const group = new THREE.Group();
  group.name = 'venice-props';

  // Fast bbox prefilters for buildings, islands, canal cutouts, and bridges so ZERO street lamps
  // or wellheads ever stand in open canal water, inside facades, or inside bridge parapets (R17)!
  const makePolyBox = (outer: readonly number[], holes: readonly (readonly number[])[] = []) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < outer.length; k += 2) {
      const bx = outer[k], by = outer[k + 1];
      if (bx < x0) x0 = bx;
      if (bx > x1) x1 = bx;
      if (by < y0) y0 = by;
      if (by > y1) y1 = by;
    }
    return { x0, y0, x1, y1, outer, holes };
  };
  const inPolyBox = (px: number, py: number, bb: { x0: number; y0: number; x1: number; y1: number; outer: readonly number[]; holes: readonly (readonly number[])[] }): boolean => {
    if (px < bb.x0 || px > bb.x1 || py < bb.y0 || py > bb.y1) return false;
    if (!pointInFlatRing(px, py, bb.outer)) return false;
    for (let h = 0; h < bb.holes.length; h += 1) {
      if (pointInFlatRing(px, py, bb.holes[h])) return false;
    }
    return true;
  };
  const bBoxes = (buildings ?? []).map((b) => makePolyBox(b.poly, b.holes ?? []));
  const islBoxes = (land?.islands ?? []).map((isl) => makePolyBox(isl.poly.outer, isl.poly.holes ?? []));
  const cutBoxes = (land?.canalCutouts ?? []).map((cut) => makePolyBox(cut.outer, cut.holes ?? []));
  const brFootprints = (streets?.bridges ?? []).map((br) => {
    const dx = br.x1 - br.x0;
    const dy = br.y1 - br.y0;
    const len = Math.hypot(dx, dy) || 1;
    const pad = 0.85;
    const halfW = br.width * 0.5 + pad;
    return {
      x0: br.x0,
      y0: br.y0,
      dx,
      dy,
      len,
      halfW,
      pad,
      minX: Math.min(br.x0, br.x1) - halfW - pad,
      maxX: Math.max(br.x0, br.x1) + halfW + pad,
      minY: Math.min(br.y0, br.y1) - halfW - pad,
      maxY: Math.max(br.y0, br.y1) + halfW + pad,
    };
  });
  const inAnyBuilding = (px: number, py: number): boolean => {
    for (let i = 0; i < bBoxes.length; i += 1) {
      if (inPolyBox(px, py, bBoxes[i])) return true;
    }
    return false;
  };
  const onDryIslandPt = (px: number, py: number): boolean => {
    if (islBoxes.length === 0) return true;
    let onIsl = false;
    for (let i = 0; i < islBoxes.length; i += 1) {
      if (inPolyBox(px, py, islBoxes[i])) {
        onIsl = true;
        break;
      }
    }
    if (!onIsl) return false;
    for (let i = 0; i < cutBoxes.length; i += 1) {
      if (inPolyBox(px, py, cutBoxes[i])) return false;
    }
    return true;
  };
  const onAnyBridge = (px: number, py: number): boolean => {
    for (let i = 0; i < brFootprints.length; i += 1) {
      const b = brFootprints[i];
      if (px < b.minX || px > b.maxX || py < b.minY || py > b.maxY) continue;
      const proj = ((px - b.x0) * b.dx + (py - b.y0) * b.dy) / b.len;
      if (proj < -b.pad || proj > b.len + b.pad) continue;
      const perp = Math.abs(-(px - b.x0) * b.dy + (py - b.y0) * b.dx) / b.len;
      if (perp <= b.halfW) return true;
    }
    return false;
  };
  const isValidLampSpot = (px: number, py: number): boolean => {
    if (!onDryIslandPt(px, py)) return false;
    if (
      !onDryIslandPt(px + 0.65, py) ||
      !onDryIslandPt(px - 0.65, py) ||
      !onDryIslandPt(px, py + 0.65) ||
      !onDryIslandPt(px, py - 0.65) ||
      !onDryIslandPt(px + 0.45, py + 0.45) ||
      !onDryIslandPt(px + 0.45, py - 0.45) ||
      !onDryIslandPt(px - 0.45, py + 0.45) ||
      !onDryIslandPt(px - 0.45, py - 0.45)
    ) {
      return false;
    }
    // Check center, cardinal edges, AND diagonal corners of the 0.55x0.55 lantern bracket and 0.42x0.42 globe (R17/R18)
    if (
      inAnyBuilding(px, py) ||
      inAnyBuilding(px + 0.40, py) ||
      inAnyBuilding(px - 0.40, py) ||
      inAnyBuilding(px, py + 0.40) ||
      inAnyBuilding(px, py - 0.40) ||
      inAnyBuilding(px + 0.35, py + 0.35) ||
      inAnyBuilding(px + 0.35, py - 0.35) ||
      inAnyBuilding(px - 0.35, py + 0.35) ||
      inAnyBuilding(px - 0.35, py - 0.35)
    ) {
      return false;
    }
    if (
      onAnyBridge(px, py) ||
      onAnyBridge(px + 0.32, py + 0.32) ||
      onAnyBridge(px + 0.32, py - 0.32) ||
      onAnyBridge(px - 0.32, py + 0.32) ||
      onAnyBridge(px - 0.32, py - 0.32)
    ) {
      return false;
    }
    return true;
  };

  // ---- Venetian wrought-iron harbour & campo lanterns + Istrian wellheads -----------------
  const validLampSpots: { x: number; y: number }[] = [];
  for (let i = 0; i < places.lamps.length; i += 2) {
    const x = places.lamps[i];
    const y = places.lamps[i + 1];
    if (isValidLampSpot(x, y)) validLampSpots.push({ x, y });
  }
  const validWellSpots: { x: number; y: number }[] = [];
  for (const c of places.campi) {
    if (c.id === 'piazza-san-marco') continue;
    if (!onDryIslandPt(c.x, c.y) || inAnyBuilding(c.x, c.y) || onAnyBridge(c.x, c.y)) continue;
    if (
      inAnyBuilding(c.x + 1.35, c.y) ||
      inAnyBuilding(c.x - 1.35, c.y) ||
      inAnyBuilding(c.x, c.y + 1.35) ||
      inAnyBuilding(c.x, c.y - 1.35)
    ) {
      continue;
    }
    validWellSpots.push({ x: c.x, y: c.y });
  }

  const lanternGlowMat = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.25 });
  let lanternModelMat: THREE.MeshStandardMaterial | null = null;
  let lanternsMesh: THREE.Object3D;

  const pMat4 = new THREE.Matrix4();
  const pPos = new THREE.Vector3();
  const pQuat = new THREE.Quaternion();
  const pYAxis = new THREE.Vector3(0, 1, 0);
  const pScale = new THREE.Vector3(1, 1, 1);

  const lanternModel = models?.get('venice-street-lantern');
  const wellheadModel = models?.get('venice-wellhead');

  if (lanternModel) {
    lanternModelMat = glowingModelMaterial(lanternModel.info.glowSlots ?? [], 0xffcc6e, 0.48, 0.28);
    const lMesh = new THREE.InstancedMesh(lanternModel.geometry, lanternModelMat, Math.max(1, validLampSpots.length));
    lMesh.name = 'venice-lantern-posts';
    lMesh.castShadow = false;
    lMesh.receiveShadow = true;
    lMesh.renderOrder = 6;
    pScale.set(1, 1, 1);
    for (let i = 0; i < validLampSpots.length; i += 1) {
      const s = validLampSpots[i];
      pQuat.setFromAxisAngle(pYAxis, hash1(i * 17 + 3) * Math.PI * 2);
      pPos.set(s.x, elevationAt(s.x, s.y), -s.y);
      pMat4.compose(pPos, pQuat, pScale);
      lMesh.setMatrixAt(i, pMat4);
    }
    lMesh.count = validLampSpots.length;
    lMesh.instanceMatrix.needsUpdate = true;
    group.add(lMesh);
    lanternsMesh = lMesh;

    if (wellheadModel && validWellSpots.length > 0) {
      const wMesh = new THREE.InstancedMesh(wellheadModel.geometry, flatModelMaterial(0.78, 0.04), validWellSpots.length);
      wMesh.name = 'venice-wellheads';
      wMesh.castShadow = true;
      wMesh.receiveShadow = true;
      wMesh.renderOrder = 6;
      for (let i = 0; i < validWellSpots.length; i += 1) {
        const s = validWellSpots[i];
        pQuat.setFromAxisAngle(pYAxis, hash1(i * 23 + 11) * Math.PI * 2);
        pPos.set(s.x, elevationAt(s.x, s.y), -s.y);
        pMat4.compose(pPos, pQuat, pScale);
        wMesh.setMatrixAt(i, pMat4);
      }
      wMesh.count = validWellSpots.length;
      wMesh.instanceMatrix.needsUpdate = true;
      group.add(wMesh);
    }
  } else {
    const poleBuilder = new MeshBuilder();
    const globeBuilder = new MeshBuilder();
    const iron = rgb(0x262f33);
    const warmGlobe = rgb(0xffd88c);
    for (const s of validLampSpots) {
      const z = elevationAt(s.x, s.y);
      poleBuilder.cylinder(s.x, s.y, z, z + 3.7, 0.11, 0.07, 5, iron, iron);
      poleBuilder.box(s.x, s.y, z + 3.6, z + 3.8, 0.55, 0.55, 0, iron, iron);
      globeBuilder.box(s.x, s.y, z + 3.8, z + 4.35, 0.42, 0.42, 0, warmGlobe, warmGlobe);
    }
    const istrianWell = rgb(0xe4ddd0);
    const bronzeLid = rgb(0x4f6152);
    for (const s of validWellSpots) {
      const wz = elevationAt(s.x, s.y);
      poleBuilder.cylinder(s.x, s.y, wz, wz + 0.32, 1.95, 1.85, 8, tint(istrianWell, 0.92), istrianWell);
      poleBuilder.cylinder(s.x, s.y, wz + 0.32, wz + 0.62, 1.48, 1.42, 8, istrianWell, istrianWell);
      poleBuilder.cylinder(s.x, s.y, wz + 0.62, wz + 1.52, 0.72, 0.84, 8, tint(istrianWell, 0.96), istrianWell);
      poleBuilder.cylinder(s.x, s.y, wz + 1.52, wz + 1.66, 0.78, 0.68, 8, bronzeLid, bronzeLid);
    }
    const stonePbr = istrianStoneTextures();
    const polesMesh = new THREE.Mesh(
      poleBuilder.build(),
      new THREE.MeshLambertMaterial({
        vertexColors: true,
        map: stonePbr.map,
      }),
    );
    polesMesh.renderOrder = 6;
    polesMesh.name = 'venice-lantern-posts';
    group.add(polesMesh);
    lanternsMesh = polesMesh;

    const globesMesh = new THREE.Mesh(globeBuilder.build(), lanternGlowMat);
    globesMesh.renderOrder = 7;
    globesMesh.name = 'venice-lantern-globes';
    group.add(globesMesh);
  }

  // ---- Lush Multi-Cluster Mediterranean Trees & Cypresses ---------------------------------
  const treeBuilder = new MeshBuilder();
  let treeIdx = 0;
  for (let i = 0; i < places.trees.length; i += 2) {
    const x = places.trees[i];
    const y = places.trees[i + 1];
    addMediterraneanTree(treeBuilder, x, y, elevationAt(x, y), treeIdx);
    treeIdx += 1;
  }
  // Enrich Giardinetti Reali (exact park polygon [385..507, -533..-461] beside Piazza San Marco!) with lush shaded canopy
  if (land) {
    const giardinetti = land.surfaces.find(
      (s) => (s.kind === 'park' || s.kind === 'garden') && pointInFlatRing(445, -495, s.poly.outer),
    );
    if (giardinetti) {
      for (let gx = 392; gx <= 502; gx += 12) {
        for (let gy = -526; gy <= -466; gy += 11) {
          const jx = gx + (hash1(treeIdx * 31) - 0.5) * 6;
          const jy = gy + (hash1(treeIdx * 47) - 0.5) * 5;
          if (!pointInFlatRing(jx, jy, giardinetti.poly.outer)) continue;
          if (inAnyBuilding(jx, jy)) continue;
          if (land.canalCutouts.some((c) => pointInFlatRing(jx, jy, c.outer))) continue;
          addMediterraneanTree(treeBuilder, jx, jy, elevationAt(jx, jy), treeIdx);
          treeIdx += 1;
        }
      }
    }
  }
  const parkPbr = parkGroundTextures();
  const treesMesh = new THREE.Mesh(
    treeBuilder.build(),
    new THREE.MeshLambertMaterial({
      vertexColors: true,
      map: parkPbr.map,
    }),
  );
  treesMesh.castShadow = true;
  treesMesh.receiveShadow = true;
  treesMesh.renderOrder = 6;
  treesMesh.name = 'venice-trees';
  group.add(treesMesh);

  // ---- Floating ACTV Vaporetto Imbarcaderi pontoons (rise & fall with live tide!) ---------
  // Shared single-source-of-truth poses aligned parallel to each quay and clear of all travel lanes & berths (F0).
  const pontoonBuilder = new MeshBuilder();
  const pierGlowBuilder = new MeshBuilder();
  const hullDark = rgb(0x28363e);
  const deckTimber = rgb(0xa89f91);
  const actvWhite = rgb(0xf2eee5);
  const actvGlass = rgb(0x22323d);
  const actvYellow = rgb(0xeab434);
  const pontoonPoses = resolvePontoons(canals, land, buildings);
  for (const pt of pontoonPoses) {
    // Pontoon hull + timber boarding deck + white cabin + dark recessed glass window band + iconic yellow ACTV roof fascia
    // All geometry strictly inside (pt.lengthM x pt.widthM) so 0/0 vessel hull collisions (F0)
    pontoonBuilder.box(pt.x, pt.y, -0.35, 0.45, pt.lengthM, pt.widthM, pt.heading, hullDark, deckTimber);
    pontoonBuilder.box(pt.x, pt.y, 0.45, 1.25, pt.lengthM * 0.82, pt.widthM * 0.72, pt.heading, actvWhite, actvWhite);
    pontoonBuilder.box(pt.x, pt.y, 1.25, 2.50, pt.lengthM * 0.79, pt.widthM * 0.70, pt.heading, actvGlass, actvWhite);
    pontoonBuilder.box(pt.x, pt.y, 2.50, 2.95, pt.lengthM * 0.82, pt.widthM * 0.74, pt.heading, actvWhite, actvWhite);
    pontoonBuilder.box(pt.x, pt.y, 2.85, 3.30, pt.lengthM * 0.86, pt.widthM * 0.80, pt.heading, actvYellow, actvWhite);
    pierGlowBuilder.box(pt.x, pt.y, 1.35, 2.45, pt.lengthM * 0.76, pt.widthM * 0.73, pt.heading, rgb(0xfff1c4), rgb(0xfff1c4));
  }
  const pontoons = new THREE.Mesh(
    pontoonBuilder.build(),
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.48,
      metalness: 0.14,
    }),
  );
  pontoons.castShadow = false;
  pontoons.receiveShadow = true;
  pontoons.renderOrder = 6;
  pontoons.name = 'actv-imbarcaderi';
  group.add(pontoons);

  const pierGlowMat = new THREE.MeshBasicMaterial({ color: 0xffe49a, transparent: true, opacity: 0.2 });
  const pierGlowMesh = new THREE.Mesh(pierGlowBuilder.build(), pierGlowMat);
  pierGlowMesh.renderOrder = 7;
  pontoons.add(pierGlowMesh);

  // ---- Authentic Venetian 3d-maker Lagoon Bricole, Quay Bollards, Olive Urns & Benches ----
  if (models) {
    const isClearDrySpot = (px: number, py: number, pad: number): boolean => {
      if (!onDryIslandPt(px, py) || inAnyBuilding(px, py) || onAnyBridge(px, py)) return false;
      const offs: readonly [number, number][] = [
        [pad, 0],
        [-pad, 0],
        [0, pad],
        [0, -pad],
        [pad * 0.72, pad * 0.72],
        [pad * 0.72, -pad * 0.72],
        [-pad * 0.72, pad * 0.72],
        [-pad * 0.72, -pad * 0.72],
      ];
      for (const [ox, oy] of offs) {
        if (!onDryIslandPt(px + ox, py + oy) || inAnyBuilding(px + ox, py + oy) || onAnyBridge(px + ox, py + oy)) {
          return false;
        }
      }
      return true;
    };

    // 1. Lagoon Bricole (3-piling oak channel markers) flanking open Bacino di San Marco & Giudecca Canal margins
    const bricolaModel = models.get('venice-bricola');
    if (bricolaModel && land) {
      const navSegs: { ax: number; ay: number; bx: number; by: number; len2: number; halfW: number }[] = [];
      for (const e of canals.edges) {
        const halfW = Math.max(18, e.width * 0.5 + 8);
        for (let k = 0; k < e.pts.length - 2; k += 2) {
          const ax = e.pts[k];
          const ay = e.pts[k + 1];
          const bx = e.pts[k + 2];
          const by = e.pts[k + 3];
          const len2 = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
          if (len2 < 1) continue;
          navSegs.push({ ax, ay, bx, by, len2, halfW });
        }
      }
      const clearOfNavigation = (px: number, py: number): boolean => {
        if (onDryIslandPt(px, py)) return false;
        for (const [ox, oy] of [[3.5, 0], [-3.5, 0], [0, 3.5], [0, -3.5]]) {
          if (onDryIslandPt(px + ox, py + oy)) return false;
        }
        for (const pt of pontoonPoses) {
          if (Math.hypot(px - pt.x, py - pt.y) < 26) return false;
        }
        for (const st of canals.piers) {
          if (Math.hypot(px - st.x, py - st.y) < 26) return false;
        }
        for (let i = 0; i < navSegs.length; i += 1) {
          const s = navSegs[i];
          const t = Math.max(0, Math.min(1, ((px - s.ax) * (s.bx - s.ax) + (py - s.ay) * (s.by - s.ay)) / s.len2));
          const cx = s.ax + (s.bx - s.ax) * t;
          const cy = s.ay + (s.by - s.ay) * t;
          if (Math.hypot(px - cx, py - cy) < s.halfW) return false;
        }
        return true;
      };
      const bricolaCandidates: readonly [number, number, number][] = [
        // Bacino di San Marco southern & eastern channel markers
        [340, -680, 0.3],
        [450, -700, 0.4],
        [560, -730, 0.5],
        [680, -750, 0.6],
        [810, -740, 0.4],
        [940, -760, 0.3],
        [1080, -790, 0.2],
        [1220, -830, 0.5],
        [240, -760, 0.2],
        [120, -820, 0.4],
        // Canale della Giudecca open shipping margins
        [-220, -840, 0.1],
        [-380, -830, 0.2],
        [-540, -810, 0.3],
        [-700, -790, 0.2],
        [-880, -760, 0.1],
        [-1060, -740, 0.3],
        // Outer lagoon markers east of Arsenale & Sant'Elena + north Fondamente Nove
        [1420, -900, 0.6],
        [1580, -960, 0.4],
        [1740, -1040, 0.5],
        [540, 820, 0.2],
        [720, 760, 0.3],
        [920, 680, 0.4],
        [1100, 560, 0.2],
        [260, 890, 0.1],
      ];
      const bricoleSpots = bricolaCandidates.filter(([bx, by]) => clearOfNavigation(bx, by));
      if (bricoleSpots.length > 0) {
        const bMesh = new THREE.InstancedMesh(bricolaModel.geometry, flatModelMaterial(0.82, 0.04), bricoleSpots.length);
        bMesh.name = 'venice-bricole';
        bMesh.castShadow = true;
        bMesh.receiveShadow = true;
        bMesh.renderOrder = 6;
        pScale.set(1, 1, 1);
        for (let i = 0; i < bricoleSpots.length; i += 1) {
          const [bx, by, rot] = bricoleSpots[i];
          pQuat.setFromAxisAngle(pYAxis, rot);
          pPos.set(bx, 0, -by);
          pMat4.compose(pPos, pQuat, pScale);
          bMesh.setMatrixAt(i, pMat4);
        }
        bMesh.count = bricoleSpots.length;
        bMesh.instanceMatrix.needsUpdate = true;
        group.add(bMesh);
      }
    }

    // 2. Harbour mooring bollards along ACTV stone quays
    const bollardModel = models.get('venice-bollard');
    if (bollardModel) {
      const bollardSpots: { x: number; y: number; rot: number }[] = [];
      for (const pt of pontoonPoses) {
        const nx = -Math.sin(pt.heading);
        const ny = Math.cos(pt.heading);
        const tx = Math.cos(pt.heading);
        const ty = Math.sin(pt.heading);
        for (const side of [1, -1]) {
          for (const dist of [4.2, 6.2]) {
            const bx0 = pt.x + nx * side * dist;
            const by0 = pt.y + ny * side * dist;
            if (!isClearDrySpot(bx0, by0, 0.55)) continue;
            for (const along of [-4.2, 4.2]) {
              const bx = bx0 + tx * along;
              const by = by0 + ty * along;
              if (
                isClearDrySpot(bx, by, 0.55) &&
                !bollardSpots.some((o) => Math.hypot(o.x - bx, o.y - by) < 3.0)
              ) {
                bollardSpots.push({ x: bx, y: by, rot: pt.heading });
              }
            }
            break;
          }
        }
      }
      if (bollardSpots.length > 0) {
        const boMesh = new THREE.InstancedMesh(bollardModel.geometry, flatModelMaterial(0.54, 0.35), bollardSpots.length);
        boMesh.name = 'venice-bollards';
        boMesh.castShadow = false;
        boMesh.receiveShadow = true;
        boMesh.renderOrder = 6;
        pScale.set(1, 1, 1);
        for (let i = 0; i < bollardSpots.length; i += 1) {
          const s = bollardSpots[i];
          pQuat.setFromAxisAngle(pYAxis, s.rot);
          pPos.set(s.x, elevationAt(s.x, s.y), -s.y);
          pMat4.compose(pPos, pQuat, pScale);
          boMesh.setMatrixAt(i, pMat4);
        }
        boMesh.count = bollardSpots.length;
        boMesh.instanceMatrix.needsUpdate = true;
        group.add(boMesh);
      }
    }

    // 3. Istrian stone benches & Mediterranean olive urns in historic campi, teak benches in Giardinetti Reali
    const stoneBenchModel = models.get('venice-bench-stone');
    const teakBenchModel = models.get('venice-bench-teak');
    const urnModel = models.get('venice-olive-urn');
    const stoneBenchSpots: { x: number; y: number; rot: number }[] = [];
    const teakBenchSpots: { x: number; y: number; rot: number }[] = [];
    const urnSpots: { x: number; y: number; rot: number }[] = [];

    for (const c of places.campi) {
      if (c.id === 'piazza-san-marco') continue;
      const rBench = Math.max(5.5, Math.min(11.5, c.radius * 0.32));
      for (let k = 0; k < 3; k += 1) {
        const a = k * ((Math.PI * 2) / 3) + 0.9;
        const bx = c.x + Math.cos(a) * rBench;
        const by = c.y + Math.sin(a) * rBench;
        if (
          stoneBenchModel &&
          isClearDrySpot(bx, by, 1.35) &&
          !validWellSpots.some((w) => Math.hypot(w.x - bx, w.y - by) < 3.4) &&
          !stoneBenchSpots.some((o) => Math.hypot(o.x - bx, o.y - by) < 3.2)
        ) {
          stoneBenchSpots.push({ x: bx, y: by, rot: a + Math.PI * 0.5 });
        }
      }
      if (urnModel) {
        for (let k = 0; k < 2; k += 1) {
          const a = k * Math.PI + 0.4;
          const ux = c.x + Math.cos(a) * (rBench + 2.4);
          const uy = c.y + Math.sin(a) * (rBench + 2.4);
          if (
            isClearDrySpot(ux, uy, 0.85) &&
            !validWellSpots.some((w) => Math.hypot(w.x - ux, w.y - uy) < 3.0) &&
            !stoneBenchSpots.some((o) => Math.hypot(o.x - ux, o.y - uy) < 2.2)
          ) {
            urnSpots.push({ x: ux, y: uy, rot: a });
          }
        }
      }
    }

    if (teakBenchModel && land) {
      const giardinetti = land.surfaces.find(
        (s) => (s.kind === 'park' || s.kind === 'garden') && pointInFlatRing(445, -495, s.poly.outer),
      );
      if (giardinetti) {
        for (let gx = 402; gx <= 496; gx += 18) {
          for (let gy = -520; gy <= -474; gy += 16) {
            if (!pointInFlatRing(gx, gy, giardinetti.poly.outer)) continue;
            if (isClearDrySpot(gx, gy, 1.35)) {
              teakBenchSpots.push({ x: gx, y: gy, rot: 0.45 });
            }
          }
        }
      }
    }

    const addInstancedProp = (
      model: NonNullable<ReturnType<Models['get']>> | undefined,
      name: string,
      spots: readonly { x: number; y: number; rot: number }[],
      roughness: number,
    ): void => {
      if (!model || spots.length === 0) return;
      const mesh = new THREE.InstancedMesh(model.geometry, flatModelMaterial(roughness, 0.04), spots.length);
      mesh.name = name;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      pScale.set(1, 1, 1);
      for (let i = 0; i < spots.length; i += 1) {
        const s = spots[i];
        pQuat.setFromAxisAngle(pYAxis, s.rot);
        pPos.set(s.x, elevationAt(s.x, s.y), -s.y);
        pMat4.compose(pPos, pQuat, pScale);
        mesh.setMatrixAt(i, pMat4);
      }
      mesh.count = spots.length;
      mesh.instanceMatrix.needsUpdate = true;
      group.add(mesh);
    };
    addInstancedProp(stoneBenchModel, 'venice-benches-stone', stoneBenchSpots, 0.78);
    addInstancedProp(teakBenchModel, 'venice-benches-teak', teakBenchSpots, 0.76);
    addInstancedProp(urnModel, 'venice-olive-urns', urnSpots, 0.76);
  }

  // ---- MOSE Lagoon Floodgate Barriers (yellow buoyant steel gates at SE lagoon inlet) -----
  const moseBuilder = new MeshBuilder();
  const moseYellow = rgb(0xeab52d);
  const moseStripe = rgb(0xc88d1a);
  const startX = 2150;
  const startY = -1380;
  for (let i = 0; i < 16; i += 1) {
    const gx = startX + i * 24;
    const gy = startY + i * 16;
    moseBuilder.box(gx, gy, -2.6, 2.2, 19.5, 3.6, 0.58, moseYellow, moseStripe);
  }
  const moseGates = new THREE.Mesh(
    moseBuilder.build(),
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.46,
      metalness: 0.32,
    }),
  );
  moseGates.renderOrder = 6;
  moseGates.name = 'mose-flood-barriers';
  group.add(moseGates);

  return {
    group,
    lanternGlowMat,
    pierGlowMat,
    moseGates,
    pontoons,
    treesMesh,
    lanternsMesh,
    update(tide, nightStrength): void {
      pontoons.position.y = tide.lagoonLevelM;
      moseGates.position.y = -2.4 + tide.moseElevation * 3.5;
      lanternGlowMat.opacity = 0.18 + nightStrength * 0.82;
      lanternGlowMat.color.setHex(0xffd27a).multiplyScalar(1 + nightStrength * 2.1);
      if (lanternModelMat) {
        lanternModelMat.emissiveIntensity = 0.08 + nightStrength * 2.65;
      }
      pierGlowMat.opacity = 0.15 + nightStrength * 0.85;
      pierGlowMat.color.setHex(0xffe49a).multiplyScalar(1 + nightStrength * 1.35);
    },
  };
}
