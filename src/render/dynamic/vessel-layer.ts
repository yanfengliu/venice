// GPU-instanced 3D Venetian Vessel Layer: draws ACTV vaporetti, gondolas, traghetti, water taxis,
// cargo barges, Veritas refuse boats and emergency launches with physical tide elevation, heave,
// pitch, roll, night cabin glow and live wake emitters fed into the GLSL lagoon water shader.

import * as THREE from 'three';
import type { Vessel } from '../../sim/marine/marine.ts';
import type { VesselClass } from '../../sim/marine/physics.ts';
import { flatModelMaterial, glowingModelMaterial, type Models } from '../models/library.ts';
import { MAX_WAKES, type WakeEmitter } from '../static/water.ts';

const CLASS_TO_MODEL: Record<VesselClass, { id: string; max: number; glowHex: number }> = {
  vaporetto: { id: 'venice-vaporetto', max: 32, glowHex: 0xffc870 },
  gondola: { id: 'venice-gondola', max: 40, glowHex: 0x000000 },
  traghetto: { id: 'venice-traghetto', max: 12, glowHex: 0x000000 },
  waterTaxi: { id: 'venice-water-taxi', max: 24, glowHex: 0xffd284 },
  cargoBarge: { id: 'venice-cargo-barge', max: 20, glowHex: 0xffce7c },
  wasteBarge: { id: 'venice-waste-barge', max: 10, glowHex: 0xffce7c },
  emergency: { id: 'venice-emergency', max: 8, glowHex: 0x4db5ff },
};

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const euler = new THREE.Euler(0, 0, 0, 'YXZ');
const quat = new THREE.Quaternion();
const scale = new THREE.Vector3(1, 1, 1);
const frustum = new THREE.Frustum();
const projScreen = new THREE.Matrix4();
const wakeSphere = new THREE.Sphere();
const wakeCenter = new THREE.Vector3();

export class VesselLayer {
  readonly group = new THREE.Group();
  private readonly meshes = new Map<VesselClass, THREE.InstancedMesh>();
  private readonly glowMats: { kind: VesselClass; mat: THREE.MeshStandardMaterial }[] = [];
  readonly wakes: WakeEmitter[] = [];

  constructor(models: Models) {
    this.group.name = 'venice-vessels';
    for (const [kind, spec] of Object.entries(CLASS_TO_MODEL) as [VesselClass, (typeof CLASS_TO_MODEL)[VesselClass]][]) {
      const model = models.get(spec.id);
      if (!model) continue;
      // Lacquered Venetian mahogany taxis & gloss black gondolas catch gleaming lagoon sky reflections
      const gloss = kind === 'waterTaxi' || kind === 'gondola' ? 0.28 : kind === 'vaporetto' || kind === 'emergency' ? 0.42 : 0.62;
      const metal = kind === 'waterTaxi' || kind === 'gondola' ? 0.16 : 0.10;
      const mat =
        model.info.glowSlots && model.info.glowSlots.length > 0
          ? glowingModelMaterial(model.info.glowSlots, spec.glowHex, gloss, metal)
          : flatModelMaterial(gloss, metal);
      if (model.info.glowSlots?.length && mat instanceof THREE.MeshStandardMaterial) {
        this.glowMats.push({ kind, mat });
      }

      const mesh = new THREE.InstancedMesh(model.geometry, mat, spec.max);
      mesh.name = `vessels-${kind}`;
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.vesselIds = [] as number[];
      this.meshes.set(kind, mesh);
      this.group.add(mesh);
    }
  }

  renderedCount(): number {
    let total = 0;
    for (const mesh of this.meshes.values()) total += mesh.count;
    return total;
  }

  update(
    vessels: readonly Vessel[],
    lagoonLevelM: number,
    nightStrength: number,
    animSeconds: number,
    camX = 0,
    camY = 0,
    camera?: THREE.Camera,
  ): readonly WakeEmitter[] {
    const counts = new Map<VesselClass, number>();
    for (const k of this.meshes.keys()) counts.set(k, 0);

    // Night cabin window glow + flashing emergency beacon
    for (const item of this.glowMats) {
      if (item.kind === 'emergency') {
        item.mat.emissiveIntensity = 0.55 + 0.65 * Math.abs(Math.sin(animSeconds * 7.5));
      } else {
        item.mat.emissiveIntensity = 0.08 + nightStrength * 1.15;
      }
    }

    let hasFrustum = false;
    if (camera) {
      camera.updateMatrixWorld();
      projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projScreen);
      hasFrustum = true;
    }

    const candidates: { tier: number; score: number; emitter: WakeEmitter }[] = [];

    for (const v of vessels) {
      const mesh = this.meshes.get(v.kind);
      if (!mesh) continue;
      const idx = counts.get(v.kind) ?? 0;
      if (idx >= mesh.instanceMatrix.count) continue;

      // Map (x east, y north) heading h (0 = east, CCW) -> Three (+x east, -z north, model +z forward)
      // When h=0 (+x east), rotate Y by +PI/2 so +z points to +x.
      // When h=PI/2 (+y north = -z), rotate Y by +PI so +z points to -z.
      euler.set(-v.pitchRad, v.heading + Math.PI / 2, v.rollRad);
      quat.setFromEuler(euler);
      pos.set(v.x, lagoonLevelM + v.heaveM, -v.y);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(idx, mat4);
      (mesh.userData.vesselIds as number[])[idx] = v.id;
      counts.set(v.kind, idx + 1);

      // Collect directional Kelvin V-wake candidates with exact 3-tier frustum priority (F24):
      // Tier 0: wake origin strictly inside camera frustum (100% of visible wake origins always beat off-screen wakes!)
      // Tier 1: tight actual shader wake trail intersects frustum (center at 0.5*trailLen astern, radius <= 0.55*trailLen)
      // Tier 2: completely outside frustum
      if (v.groundSpeedMs > 0.8) {
        const dx = Math.cos(v.heading);
        const dy = Math.sin(v.heading);
        const back = v.kind === 'vaporetto' ? 10 : v.kind === 'cargoBarge' || v.kind === 'wasteBarge' ? 6.5 : 4.2;
        const radius = v.kind === 'vaporetto' ? 14 : v.kind === 'waterTaxi' ? 11 : 9;
        const intensity = Math.min(1, v.wakeIntensity * 0.9 + (v.groundSpeedMs / 5.5) * 0.45);
        const camDist = Math.hypot(v.x - camX, v.y - camY);
        const wx = v.x - dx * back;
        const wy = v.y - dy * back;
        let tier = 0;
        if (hasFrustum) {
          const originVisible = frustum.containsPoint(wakeCenter.set(wx, lagoonLevelM, -wy));
          if (originVisible) {
            tier = 0;
          } else {
            // Exact tight sphere covering shader trail: along in [-2, trailLen = 3.4*radius], max half-width = 1.2 + 0.355*trailLen
            const trailLen = radius * 3.4;
            const halfSpan = trailLen * 0.5;
            const tightR = Math.hypot(halfSpan, 1.2 + trailLen * 0.355);
            const trailVisible = frustum.intersectsSphere(
              wakeSphere.set(wakeCenter.set(wx - dx * halfSpan, lagoonLevelM, -(wy - dy * halfSpan)), tightR),
            );
            tier = trailVisible ? 1 : 2;
          }
        }
        candidates.push({
          tier,
          score: intensity / (1 + camDist / 320),
          emitter: {
            x: wx,
            y: wy,
            dx,
            dy,
            radius,
            intensity,
          },
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      return b.score - a.score;
    });
    this.wakes.length = 0;
    const limit = Math.min(MAX_WAKES, candidates.length);
    for (let i = 0; i < limit; i += 1) this.wakes.push(candidates[i].emitter);

    for (const [kind, mesh] of this.meshes.entries()) {
      const count = counts.get(kind) ?? 0;
      mesh.count = count;
      (mesh.userData.vesselIds as number[]).length = count;
      mesh.instanceMatrix.needsUpdate = true;
      // Keep InstancedMesh raycast boundingSphere fresh as craft move across the lagoon (F22)
      if (count > 0) mesh.computeBoundingSphere();
      else mesh.boundingSphere = null;
    }

    return this.wakes;
  }
}
