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

export function specFor(kind: VesselClass): VesselSpec {
  return CONFIG.marine.classes[kind];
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
  // Calibrated across the real fleet range (650 kg gondola ~1.85x vs 34,000 kg vaporetto ~0.48x).
  const localWave = input.waveHeightM * (edge.kind === 'rio' ? 0.22 : edge.kind === 'grand' ? 0.55 : 1.0);
  const massDamp = clamp(Math.pow(4000 / Math.max(400, spec.massKg), 0.34), 0.42, 1.85);
  const phase = input.timeS * (1.8 + 0.35 * (input.vesselId % 5)) + input.vesselId * 1.73;
  const heaveM = Math.sin(phase) * localWave * 0.42 * massDamp;
  const rollRad = Math.cos(phase * 0.87 + 0.5) * localWave * 0.16 * massDamp;
  const pitchRad = Math.sin(phase * 1.15) * localWave * 0.06 * massDamp + (waterSpeedMs / Math.max(1, spec.maxSpeedMs)) * 0.025;

  return { waterSpeedMs, groundSpeedMs, wakeEnergy, speeding, heaveM, pitchRad, rollRad };
}
