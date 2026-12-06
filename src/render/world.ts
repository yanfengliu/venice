// Complete static + water Venetian world builder.

import * as THREE from 'three';
import type { Layout } from '../shared/layout.ts';
import type { TideSim } from '../sim/water/tide.ts';
import { buildBridgesAndRails } from './static/bridges.ts';
import { buildBuildings } from './static/buildings.ts';
import { buildGround } from './static/ground.ts';
import { buildProps } from './static/props.ts';
import { createWaterLayer, type WakeEmitter } from './static/water.ts';

export interface StaticWorld {
  group: THREE.Group;
  /** Solid Venetian architecture and bridge meshes used for occlusion-aware canvas picking. */
  occluders: THREE.Object3D[];
  update(
    seconds: number,
    tide: TideSim,
    sunDir: readonly [number, number, number],
    day: number,
    golden: number,
    haze: number,
    fogColor: THREE.Color,
    fogDensity: number,
    wakes?: readonly WakeEmitter[],
  ): void;
}

export function buildStaticWorld(layout: Layout): StaticWorld {
  const group = new THREE.Group();
  group.name = 'venice-world';

  const ground = buildGround(layout.land, layout.canals, layout.buildings, layout.streets);
  const buildings = buildBuildings(layout.buildings);
  const bridges = buildBridgesAndRails(layout.streets);
  const props = buildProps(layout.canals, layout.places, layout.land, layout.buildings, layout.streets);
  const water = createWaterLayer();

  group.add(ground.group, buildings.group, bridges, props.group, water.mesh);

  return {
    group,
    occluders: [...ground.opaqueOccluders, buildings.group, bridges, props.pontoons, props.treesMesh, props.lanternsMesh, props.moseGates, water.mesh],
    update(seconds, tide, sunDir, day, golden, haze, fogColor, fogDensity, wakes): void {
      const nightStrength = Math.max(0, Math.min(1, 1 - day * 1.15 + golden * 0.35));
      // Warm Venetian palazzo window lights & gentle Palazzo Ducale floodlight fade in at night
      buildings.wallMaterial.emissiveIntensity = nightStrength * 0.92;
      if (buildings.ducaleMaterial) buildings.ducaleMaterial.emissiveIntensity = nightStrength * 0.085;
      ground.passerelleMesh.visible = tide.passerelleDeployed;
      props.update(tide, nightStrength);
      water.update(seconds, tide, sunDir, day, golden, haze, fogColor, fogDensity, wakes);
    },
  };
}
