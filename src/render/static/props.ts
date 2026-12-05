// Venetian street furniture & civic infrastructure: wrought-iron harbour lanterns (glowing at
// dusk/night), Mediterranean trees/cypresses, ACTV floating imbarcaderi pontoons and animated
// MOSE floodgate barriers at the lagoon channel.

import * as THREE from 'three';
import type { BuildingData, Canals, Land, Places } from '../../shared/layout.ts';
import { resolvePontoons } from '../../shared/pontoons.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import type { TideSim } from '../../sim/water/tide.ts';
import { MeshBuilder, rgb } from '../builder.ts';

export interface PropsWorld {
  group: THREE.Group;
  lanternGlowMat: THREE.MeshBasicMaterial;
  pierGlowMat: THREE.MeshBasicMaterial;
  moseGates: THREE.Mesh;
  pontoons: THREE.Mesh;
  update(tide: TideSim, nightStrength: number): void;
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
  const iron = rgb(0x283135);
  const warmGlobe = rgb(0xffd78a);
  for (let i = 0; i < places.lamps.length; i += 2) {
    const x = places.lamps[i];
    const y = places.lamps[i + 1];
    const z = elevationAt(x, y);
    poleBuilder.cylinder(x, y, z, z + 3.7, 0.11, 0.07, 5, iron, iron);
    poleBuilder.box(x, y, z + 3.6, z + 3.8, 0.55, 0.55, 0, iron, iron);
    globeBuilder.box(x, y, z + 3.8, z + 4.35, 0.42, 0.42, 0, warmGlobe, warmGlobe);
  }
  const polesMesh = new THREE.Mesh(poleBuilder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  polesMesh.renderOrder = 6;
  polesMesh.name = 'venice-lantern-posts';
  group.add(polesMesh);

  const lanternGlowMat = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.25 });
  const globesMesh = new THREE.Mesh(globeBuilder.build(), lanternGlowMat);
  globesMesh.renderOrder = 7;
  globesMesh.name = 'venice-lantern-globes';
  group.add(globesMesh);

  // ---- Mediterranean trees & pencil cypresses in Venice's parks & gardens -----------------
  const treeBuilder = new MeshBuilder();
  const trunk = rgb(0x634b39);
  const foliageA = rgb(0x476a3c);
  const foliageB = rgb(0x5a7e44);
  const cypress = rgb(0x365231);
  for (let i = 0; i < places.trees.length; i += 2) {
    const x = places.trees[i];
    const y = places.trees[i + 1];
    const z = elevationAt(x, y);
    const kind = (i / 2) % 3;
    if (kind === 0) {
      // Venetian garden pencil cypress
      treeBuilder.cylinder(x, y, z, z + 1.8, 0.22, 0.16, 5, trunk, trunk);
      treeBuilder.cylinder(x, y, z + 1.5, z + 9.2, 1.3, 0.12, 6, cypress, cypress);
    } else {
      // Umbrella pine / Mediterranean park tree
      const h = kind === 1 ? 6.5 : 5.2;
      const r = kind === 1 ? 3.2 : 2.5;
      treeBuilder.cylinder(x, y, z, z + h * 0.55, 0.26, 0.18, 5, trunk, trunk);
      treeBuilder.dome(x, y, z + h * 0.48, r, r * 0.9, 7, 3, kind === 1 ? foliageA : foliageB);
    }
  }
  const treesMesh = new THREE.Mesh(treeBuilder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  treesMesh.castShadow = true;
  treesMesh.receiveShadow = true;
  treesMesh.renderOrder = 6;
  treesMesh.name = 'venice-trees';
  group.add(treesMesh);

  // ---- Floating ACTV Vaporetto Imbarcaderi pontoons (rise & fall with live tide!) ---------
  // Shared single-source-of-truth poses aligned parallel to each quay and clear of all travel lanes & berths (F0).
  const pontoonBuilder = new MeshBuilder();
  const pierGlowBuilder = new MeshBuilder();
  const hullDark = rgb(0x2d3c44);
  const actvWhite = rgb(0xf0ece3);
  const actvYellow = rgb(0xe9b63a);
  const pontoonPoses = resolvePontoons(canals, land, buildings);
  for (const pt of pontoonPoses) {
    // Pontoon deck + iconic white shelter + yellow ACTV header band strictly inside (pt.lengthM x pt.widthM)
    pontoonBuilder.box(pt.x, pt.y, -0.35, 0.45, pt.lengthM, pt.widthM, pt.heading, hullDark, rgb(0xb8b2a6));
    pontoonBuilder.box(pt.x, pt.y, 0.45, 2.95, pt.lengthM * 0.82, pt.widthM * 0.72, pt.heading, actvWhite, actvWhite);
    pontoonBuilder.box(pt.x, pt.y, 2.7, 3.25, pt.lengthM * 0.85, pt.widthM * 0.78, pt.heading, actvYellow, actvWhite);
    pierGlowBuilder.box(pt.x, pt.y, 2.2, 2.65, pt.lengthM * 0.76, pt.widthM * 0.75, pt.heading, rgb(0xfff1c4), rgb(0xfff1c4));
  }
  const pontoons = new THREE.Mesh(pontoonBuilder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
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
  // Placed across the San Nicolò / Bacino eastern inlet edge so operators can watch them rise
  const startX = 2150;
  const startY = -1380;
  for (let i = 0; i < 16; i += 1) {
    const gx = startX + i * 24;
    const gy = startY + i * 16;
    moseBuilder.box(gx, gy, -2.6, 2.2, 19.5, 3.6, 0.58, moseYellow, moseStripe);
  }
  const moseGates = new THREE.Mesh(moseBuilder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  moseGates.renderOrder = 6;
  moseGates.name = 'mose-flood-barriers';
  group.add(moseGates);

  return {
    group,
    lanternGlowMat,
    pierGlowMat,
    moseGates,
    pontoons,
    update(tide, nightStrength): void {
      // Pontoons float with real lagoon tide height!
      pontoons.position.y = tide.lagoonLevelM;
      // MOSE gates rise from submerged (-2.4 m) to proud above storm surge (+1.1 m)
      moseGates.position.y = -2.4 + tide.moseElevation * 3.5;
      // Lanterns & ACTV shelters warm up at dusk and shine warmly at night
      lanternGlowMat.opacity = 0.18 + nightStrength * 0.82;
      pierGlowMat.opacity = 0.15 + nightStrength * 0.85;
    },
  };
}
