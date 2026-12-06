// Venetian street furniture & civic infrastructure: wrought-iron harbour lanterns (glowing at
// dusk/night), lush multi-cluster Mediterranean pines/cypresses, carved Istrian stone campo
// wellheads (vere da pozzo), detailed floating ACTV imbarcaderi pontoons and animated MOSE gates.

import * as THREE from 'three';
import { pointInFlatRing } from '../../shared/geo.ts';
import type { BuildingData, Canals, Land, Places } from '../../shared/layout.ts';
import { resolvePontoons } from '../../shared/pontoons.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import type { TideSim } from '../../sim/water/tide.ts';
import { MeshBuilder, rgb, tint } from '../builder.ts';
import { istrianStoneTextures, parkGroundTextures } from '../textures.ts';

export interface PropsWorld {
  group: THREE.Group;
  lanternGlowMat: THREE.MeshBasicMaterial;
  pierGlowMat: THREE.MeshBasicMaterial;
  moseGates: THREE.Mesh;
  pontoons: THREE.Mesh;
  treesMesh: THREE.Mesh;
  lanternsMesh: THREE.Mesh;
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
): PropsWorld {
  const group = new THREE.Group();
  group.name = 'venice-props';

  // ---- Venetian wrought-iron harbour & campo lanterns -------------------------------------
  const poleBuilder = new MeshBuilder();
  const globeBuilder = new MeshBuilder();
  const iron = rgb(0x262f33);
  const warmGlobe = rgb(0xffd88c);
  for (let i = 0; i < places.lamps.length; i += 2) {
    const x = places.lamps[i];
    const y = places.lamps[i + 1];
    const z = elevationAt(x, y);
    poleBuilder.cylinder(x, y, z, z + 3.7, 0.11, 0.07, 5, iron, iron);
    poleBuilder.box(x, y, z + 3.6, z + 3.8, 0.55, 0.55, 0, iron, iron);
    globeBuilder.box(x, y, z + 3.8, z + 4.35, 0.42, 0.42, 0, warmGlobe, warmGlobe);
  }
  // Fast bbox prefilter for buildings used by campo wellheads & Giardinetti Reali trees (R22)
  const bBoxes = (buildings ?? []).map((b) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < b.poly.length; k += 2) {
      const bx = b.poly[k], by = b.poly[k + 1];
      if (bx < x0) x0 = bx;
      if (bx > x1) x1 = bx;
      if (by < y0) y0 = by;
      if (by > y1) y1 = by;
    }
    return { x0, y0, x1, y1, poly: b.poly };
  });
  const inAnyBuilding = (px: number, py: number): boolean => {
    for (let i = 0; i < bBoxes.length; i += 1) {
      const bb = bBoxes[i];
      if (px >= bb.x0 && px <= bb.x1 && py >= bb.y0 && py <= bb.y1 && pointInFlatRing(px, py, bb.poly)) return true;
    }
    return false;
  };
  // Carved Istrian stone Venetian wellheads (vere da pozzo) in major campi!
  const istrianWell = rgb(0xe4ddd0);
  const bronzeLid = rgb(0x4f6152);
  for (const c of places.campi) {
    if (c.id === 'piazza-san-marco') continue;
    const wx = c.x;
    const wy = c.y;
    if (inAnyBuilding(wx, wy)) continue;
    const wz = elevationAt(wx, wy);
    poleBuilder.cylinder(wx, wy, wz, wz + 0.32, 1.95, 1.85, 8, tint(istrianWell, 0.92), istrianWell);
    poleBuilder.cylinder(wx, wy, wz + 0.32, wz + 0.62, 1.48, 1.42, 8, istrianWell, istrianWell);
    poleBuilder.cylinder(wx, wy, wz + 0.62, wz + 1.52, 0.72, 0.84, 8, tint(istrianWell, 0.96), istrianWell);
    poleBuilder.cylinder(wx, wy, wz + 1.52, wz + 1.66, 0.78, 0.68, 8, bronzeLid, bronzeLid);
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

  const lanternGlowMat = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.25 });
  const globesMesh = new THREE.Mesh(globeBuilder.build(), lanternGlowMat);
  globesMesh.renderOrder = 7;
  globesMesh.name = 'venice-lantern-globes';
  group.add(globesMesh);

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
    lanternsMesh: polesMesh,
    update(tide, nightStrength): void {
      pontoons.position.y = tide.lagoonLevelM;
      moseGates.position.y = -2.4 + tide.moseElevation * 3.5;
      lanternGlowMat.opacity = 0.18 + nightStrength * 0.82;
      pierGlowMat.opacity = 0.15 + nightStrength * 0.85;
    },
  };
}
