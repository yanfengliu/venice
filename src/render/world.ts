// Complete static + water Venetian world builder.

import * as THREE from 'three';
import type { Layout } from '../shared/layout.ts';
import type { TideSim } from '../sim/water/tide.ts';
import type { Models } from './models/library.ts';
import { buildBridgesAndRails } from './static/bridges.ts';
import { buildBuildings } from './static/buildings.ts';
import { buildGround } from './static/ground.ts';
import { buildProps } from './static/props.ts';
import { createWaterLayer, type WakeEmitter } from './static/water.ts';

export interface StaticWorld {
  group: THREE.Group;
  /** Solid Venetian architecture and bridge meshes used for occlusion-aware canvas picking. */
  occluders: THREE.Object3D[];
  /** Sub-pixel or horizontal meshes hidden during the planar water reflection pass to keep GPU cost low. */
  reflectionHidden: THREE.Object3D[];
  update(
    seconds: number,
    tide: TideSim,
    day: number,
    golden: number,
    haze: number,
    fogColor: THREE.Color,
    fogDensity: number,
    wakes?: readonly WakeEmitter[],
  ): void;
  renderReflection(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    hiddenObjects?: readonly THREE.Object3D[],
    stationaryStride?: number,
  ): { calls: number; triangles: number };
  /** Draw this frame's boat wakes into the map the water samples. Call before the main scene render. */
  renderWakes(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): { calls: number; triangles: number };
  resize(width: number, height: number): void;
  dispose(): void;
}

export function buildStaticWorld(layout: Layout, models?: Models): StaticWorld {
  const group = new THREE.Group();
  group.name = 'venice-world';

  const ground = buildGround(layout.land, layout.canals, layout.buildings, layout.streets);
  performance.mark('venice:world-ground');
  const buildings = buildBuildings(layout.buildings);
  performance.mark('venice:world-buildings');
  const bridges = buildBridgesAndRails(layout.streets);
  performance.mark('venice:world-bridges');
  const props = buildProps(layout.canals, layout.places, layout.land, layout.buildings, layout.streets, models);
  performance.mark('venice:world-props');
  const water = createWaterLayer();
  performance.mark('venice:world-water');

  group.add(ground.group, buildings.group, bridges, props.group, water.mesh);

  const reflectionHidden: THREE.Object3D[] = [...ground.reflectionHidden, ...buildings.reflectionHidden];
  const bridgeRails = bridges.getObjectByName('venice-bridge-rails');
  if (bridgeRails) reflectionHidden.push(bridgeRails);
  for (const hideName of [
    'venice-lantern-posts',
    'venice-bollards',
    'venice-benches-stone',
    'venice-benches-teak',
    'venice-olive-urns',
    'venice-wellheads',
  ]) {
    const obj = props.group.getObjectByName(hideName);
    if (obj) reflectionHidden.push(obj);
  }

  return {
    group,
    occluders: [...ground.opaqueOccluders, buildings.group, bridges, props.pontoons, props.treesMesh, props.lanternsMesh, props.moseGates, water.mesh],
    reflectionHidden,
    update(seconds, tide, day, golden, haze, fogColor, fogDensity, wakes): void {
      const nightStrength = Math.max(0, Math.min(1, 1 - day * 1.15 + golden * 0.35));
      // Warm Venetian palazzo window lights & gentle Palazzo Ducale floodlight fade in at night
      buildings.wallMaterial.emissiveIntensity = nightStrength * 1.45;
      if (buildings.ducaleMaterial) buildings.ducaleMaterial.emissiveIntensity = nightStrength * 0.11;
      ground.passerelleMesh.visible = tide.passerelleDeployed;
      props.update(tide, nightStrength);
      water.update(seconds, tide, day, golden, haze, fogColor, fogDensity, wakes);
    },
    renderReflection(renderer, scene, camera, hiddenObjects, stationaryStride): { calls: number; triangles: number } {
      return water.renderReflection(renderer, scene, camera, hiddenObjects, stationaryStride);
    },
    renderWakes(renderer, camera): { calls: number; triangles: number } {
      return water.renderWakes(renderer, camera);
    },
    resize(width, height): void {
      water.resize(width, height);
    },
    dispose(): void {
      water.dispose();
    },
  };
}
