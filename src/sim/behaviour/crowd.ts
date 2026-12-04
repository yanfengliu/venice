// Pure Greenshields / Fruin pedestrian density-speed curve for narrow alleys and stepped bridges.

import { clamp } from './geometry.ts';

/**
 * Returns walking speed multiplier in [0.22, 1.0] as a function of local crowd density (people / m^2).
 */
export function crowdSpeedFactor(densityPerM2: number, slowDensity: number, jamDensity: number): number {
  if (densityPerM2 <= slowDensity) return 1.0;
  const span = Math.max(0.1, jamDensity - slowDensity);
  const t = clamp((densityPerM2 - slowDensity) / span, 0, 1);
  return 1.0 - 0.78 * t * t;
}
