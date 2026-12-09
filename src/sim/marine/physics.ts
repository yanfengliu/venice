// Venetian vessel hydrodynamics, tidal current advection, buoyancy heave/roll and moto ondoso wake physics.

import { clamp } from '../behaviour/geometry.ts';
import type { CanalEdge } from '../../shared/layout.ts';
import { CONFIG } from '../config.ts';

export type VesselClass = 'vaporetto' | 'gondola' | 'traghetto' | 'waterTaxi' | 'cargoBarge' | 'wasteBarge' | 'emergency';

export interface VesselSpec {
  readonly lengthM: number;
  readonly beamM: number;
  readonly airDraftM: number;
  readonly massKg: number;
  readonly maxSpeedMs: number;
  readonly accelMs2: number;
  readonly wakeFactor: number;
}

/** The seven fields every class has, copied in one fixed order. */
function uniformSpec(c: VesselSpec): VesselSpec {
  return {
    lengthM: c.lengthM,
    beamM: c.beamM,
    airDraftM: c.airDraftM,
    massKg: c.massKg,
    maxSpeedMs: c.maxSpeedMs,
    accelMs2: c.accelMs2,
    wakeFactor: c.wakeFactor,
  };
}

/**
 * The class records of `CONFIG.marine.classes` carry different extra fields (capacity, fares, crates, bins), so
 * each has its own object layout, and code that reads `spec.lengthM` for every class is recompiled each time a new
 * class comes by and ends up on the slow path. These copies hold the same numbers in one layout.
 */
const SPEC_BY_KIND: Record<VesselClass, VesselSpec> = {
  vaporetto: uniformSpec(CONFIG.marine.classes.vaporetto),
  gondola: uniformSpec(CONFIG.marine.classes.gondola),
  traghetto: uniformSpec(CONFIG.marine.classes.traghetto),
  waterTaxi: uniformSpec(CONFIG.marine.classes.waterTaxi),
  cargoBarge: uniformSpec(CONFIG.marine.classes.cargoBarge),
  wasteBarge: uniformSpec(CONFIG.marine.classes.wasteBarge),
  emergency: uniformSpec(CONFIG.marine.classes.emergency),
};

export function specFor(kind: VesselClass): VesselSpec {
  return SPEC_BY_KIND[kind];
}

export interface HydroStepInput {
  kind: VesselClass;
  waterSpeedMs: number;
  targetSpeedMs: number;
  headingRad: number;
  currentVec: readonly [number, number];
  edge: CanalEdge;
  waveHeightM: number;
  timeS: number;
  vesselId: number;
  dt: number;
}

export interface HydroStepOutput {
  waterSpeedMs: number;
  groundSpeedMs: number;
  /** Instantaneous wake energy unit generated this second (moto ondoso). */
  wakeEnergy: number;
  /** True if vessel exceeded the municipal canal speed limit. */
  speeding: boolean;
  /** Buoyancy heave offset above lagoonLevelM (metres). */
  heaveM: number;
  /** Pitch angle (radians, bow up positive). */
  pitchRad: number;
  /** Roll angle (radians, starboard down positive). */
  rollRad: number;
}

const MASS_DAMP: Record<VesselClass, number> = {
  vaporetto: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.vaporetto.massKg), 0.34), 0.42, 1.85),
  gondola: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.gondola.massKg), 0.34), 0.42, 1.85),
  traghetto: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.traghetto.massKg), 0.34), 0.42, 1.85),
  waterTaxi: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.waterTaxi.massKg), 0.34), 0.42, 1.85),
  cargoBarge: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.cargoBarge.massKg), 0.34), 0.42, 1.85),
  wasteBarge: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.wasteBarge.massKg), 0.34), 0.42, 1.85),
  emergency: clamp(Math.pow(4000 / Math.max(400, CONFIG.marine.classes.emergency.massKg), 0.34), 0.42, 1.85),
};

/** Continuous buoyancy heave, pitch & roll from local Adriatic wave chop, canal shelter and vessel mass inertia. */
export function waveAttitude(
  kind: VesselClass,
  edgeKind: CanalEdge['kind'] | 'docked',
  waveHeightM: number,
  timeS: number,
  vesselId: number,
  waterSpeedMs: number,
): { heaveM: number; pitchRad: number; rollRad: number } {
  if (edgeKind === 'docked') {
    const phase = timeS * 1.6 + vesselId * 1.9;
    return {
      heaveM: Math.sin(phase) * waveHeightM * 0.25,
      pitchRad: 0,
      rollRad: Math.cos(phase * 0.9) * waveHeightM * 0.08,
    };
  }
  const spec = specFor(kind);
  const localWave = waveHeightM * (edgeKind === 'rio' ? 0.22 : edgeKind === 'grand' ? 0.55 : 1.0);
  const massDamp = MASS_DAMP[kind];
  const phase = timeS * (1.8 + 0.35 * (vesselId % 5)) + vesselId * 1.73;
  return {
    heaveM: Math.sin(phase) * localWave * 0.42 * massDamp,
    rollRad: Math.cos(phase * 0.87 + 0.5) * localWave * 0.16 * massDamp,
    pitchRad: Math.sin(phase * 1.15) * localWave * 0.06 * massDamp + (waterSpeedMs / Math.max(1, spec.maxSpeedMs)) * 0.025,
  };
}

/**
 * Advance one vessel's longitudinal hydrodynamics, wake energy and buoyancy attitude.
 * - Water-relative speed approaches targetSpeed under finite acceleration and quadratic hull drag.
 * - Tidal current along canal heading adds to ground speed (flood/ebb realistically speeds/slows craft!).
 * - Moto ondoso wake energy scales superlinearly above displacement speed and intensifies in narrow canals.
 */
export function stepHydrodynamics(input: HydroStepInput): HydroStepOutput {
  const spec = specFor(input.kind);
  const { dt, edge } = input;

  // Longitudinal propulsion & hull drag
  const desired = clamp(input.targetSpeedMs, 0, spec.maxSpeedMs);
  const dv = desired - input.waterSpeedMs;
  const maxStep = (dv >= 0 ? spec.accelMs2 : spec.accelMs2 * 1.6) * dt;
  const waterSpeedMs = clamp(input.waterSpeedMs + clamp(dv, -maxStep, maxStep), 0, spec.maxSpeedMs);

  // Project tidal current onto vessel heading (damped inside sheltered narrow rii)
  const shelter = edge.kind === 'rio' ? 0.25 : edge.kind === 'grand' ? 0.65 : 1.0;
  const currentAlong = (input.currentVec[0] * Math.cos(input.headingRad) + input.currentVec[1] * Math.sin(input.headingRad)) * shelter;

  // Never drift backwards when actively underway; docked vessels hold moored at 0
  const groundSpeedMs = desired <= 0.01 ? 0 : Math.max(0.35, waterSpeedMs + currentAlong);

  // Moto ondoso (wake energy): grows quadratically above 0.6 m/s and inversely with canal width
  const excess = Math.max(0, waterSpeedMs - 0.6);
  const widthFactor = 1 / Math.sqrt(Math.max(6, edge.width));
  const wakeEnergy = spec.wakeFactor * excess * excess * widthFactor * dt;

  // Municipal speed violation check (emergency launches exempt)
  const speeding = input.kind !== 'emergency' && groundSpeedMs > edge.speedLimit + 0.35;

  // Buoyancy heave, pitch & roll from local Adriatic wave chop + shelter + true vessel mass inertia
  const { heaveM, pitchRad, rollRad } = waveAttitude(
    input.kind,
    edge.kind,
    input.waveHeightM,
    input.timeS,
    input.vesselId,
    waterSpeedMs,
  );

  return { waterSpeedMs, groundSpeedMs, wakeEnergy, speeding, heaveM, pitchRad, rollRad };
}
