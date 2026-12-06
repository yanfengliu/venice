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

interface PrevVesselPose {
  x: number;
  y: number;
  heading: number;
  heaveM: number;
  pitchRad: number;
  rollRad: number;
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

export class VesselLayer {
  readonly group = new THREE.Group();
  private readonly meshes = new Map<VesselClass, THREE.InstancedMesh>();
  private readonly glowMats: { kind: VesselClass; mat: THREE.MeshStandardMaterial }[] = [];
  private readonly prevById = new Map<number, PrevVesselPose>();
  private readonly renderedById = new Map<number, { x: number; y: number; h: number }>();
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

  /** Capture vessel poses immediately before a 1 Hz sim step so 60 FPS rendering interpolates smoothly. */
  capturePrev(vessels: readonly Vessel[]): void {
    for (let i = 0; i < vessels.length; i += 1) {
      const v = vessels[i];
      const existing = this.prevById.get(v.id);
      if (existing) {
        existing.x = v.x;
        existing.y = v.y;
        existing.heading = v.heading;
        existing.heaveM = v.heaveM;
        existing.pitchRad = v.pitchRad;
        existing.rollRad = v.rollRad;
      } else {
        this.prevById.set(v.id, {
          x: v.x,
          y: v.y,
          heading: v.heading,
          heaveM: v.heaveM,
          pitchRad: v.pitchRad,
          rollRad: v.rollRad,
        });
      }
    }
  }

  resetInterpolation(): void {
    this.prevById.clear();
  }

  renderedPositionOf(id: number): { x: number; y: number; h: number } | null {
    return this.renderedById.get(id) ?? null;
  }

  update(
    vessels: readonly Vessel[],
    lagoonLevelM: number,
    nightStrength: number,
    animSeconds: number,
    camX = 0,
    camY = 0,
    camera?: THREE.Camera,
    alpha = 1,
  ): readonly WakeEmitter[] {
    const t = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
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

      // Smooth 60 FPS sub-tick interpolation between 1 Hz simulation ticks
      let vx = v.x;
      let vy = v.y;
      let vh = v.heading;
      let vHeave = v.heaveM;
      let vPitch = v.pitchRad;
      let vRoll = v.rollRad;
      if (t < 0.9999) {
        const prev = this.prevById.get(v.id);
        if (prev && Math.hypot(v.x - prev.x, v.y - prev.y) <= 18) {
          vx = prev.x + (v.x - prev.x) * t;
          vy = prev.y + (v.y - prev.y) * t;
          vh = lerpAngle(prev.heading, v.heading, t);
          vHeave = prev.heaveM + (v.heaveM - prev.heaveM) * t;
          vPitch = prev.pitchRad + (v.pitchRad - prev.pitchRad) * t;
          vRoll = prev.rollRad + (v.rollRad - prev.rollRad) * t;
        }
      }
      this.renderedById.set(v.id, { x: vx, y: vy, h: lagoonLevelM + 1.5 });

      // Map (x east, y north) heading h (0 = east, CCW) -> Three (+x east, -z north, model +z forward)
      // When h=0 (+x east), rotate Y by +PI/2 so +z points to +x.
      // When h=PI/2 (+y north = -z), rotate Y by +PI so +z points to -z.
      euler.set(-vPitch, vh + Math.PI / 2, vRoll);
      quat.setFromEuler(euler);
      pos.set(vx, lagoonLevelM + vHeave, -vy);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(idx, mat4);
      (mesh.userData.vesselIds as number[])[idx] = v.id;
      counts.set(v.kind, idx + 1);

      // Collect directional Kelvin V-wake candidates with exact 3-tier frustum priority (F24, F45):
      // Trigger on water-relative speed / hydrodynamic wakeIntensity (not just groundSpeedMs, so craft
      // steaming against tidal current with full wakeIntensity = 1.0 always receive their visible wake!).
      if (v.wakeIntensity > 0.02 || v.waterSpeedMs > 0.8 || v.groundSpeedMs > 0.8) {
        const dx = Math.cos(vh);
        const dy = Math.sin(vh);
        const back = v.kind === 'vaporetto' ? 10 : v.kind === 'cargoBarge' || v.kind === 'wasteBarge' ? 6.5 : 4.2;
        const radius = v.kind === 'vaporetto' ? 14 : v.kind === 'waterTaxi' ? 11 : 9;
        const effSpeed = Math.max(v.waterSpeedMs, v.groundSpeedMs);
        const intensity = Math.min(1, v.wakeIntensity * 0.9 + (effSpeed / 5.5) * 0.45);
        const camDist = Math.hypot(vx - camX, vy - camY);
        const wx = vx - dx * back;
        const wy = vy - dy * back;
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
