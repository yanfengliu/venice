// A person's lasting traits: their own walking pace, their size, which side of a street they keep to, and a seed for
// their small choices (where in a campo they stand, which way they face). All of it follows from one number drawn
// from the simulation's seeded source when the person arrives, so a crowd is varied and the same seed gives the same
// crowd.

import { clamp } from '../behaviour/geometry.ts';
import { CONFIG } from '../config.ts';
import type { PersonRole } from './people.ts';

export interface Traits {
  /** Own walking pace on open paving, m/s. */
  paceMs: number;
  /** Body size relative to the model's. */
  stature: number;
  /** Side of the street kept to, -1 (left) to 1 (right). */
  laneSide: number;
}

/** A well-mixed hash of two integers, in [0, 1). */
export function hash01(a: number, b: number): number {
  return hashInt(a, b) / 4294967296;
}

/** A well-mixed hash of two integers, as an unsigned 32-bit integer. */
export function hashInt(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}

/** Close to a standard normal draw (the sum of three uniforms, scaled to unit spread; never beyond ±3). */
function normalish(seed: number, salt: number): number {
  return (hash01(seed, salt) + hash01(seed, salt + 1) + hash01(seed, salt + 2) - 1.5) * 2;
}

/** The middle of each kind of walker's pace (m/s): residents walk briskly, visitors stroll, porters push a cart. */
export function walkMiddleMs(role: PersonRole): number {
  if (role === 'porter') return CONFIG.people.walkSpeedPorterMs;
  if (role === 'resident' || role === 'worker') return CONFIG.people.walkSpeedResidentMs;
  return CONFIG.people.walkSpeedTouristMs;
}

export function traitsFor(role: PersonRole, seed: number): Traits {
  const cfg = CONFIG.people;
  const spread = role === 'porter' ? cfg.paceSpread.porter : role === 'resident' || role === 'worker' ? cfg.paceSpread.resident : cfg.paceSpread.visitor;
  const pace = clamp(1 + spread * normalish(seed, 11), cfg.paceClamp.min, cfg.paceClamp.max);
  const stature = clamp(1 + cfg.statureSpread * normalish(seed, 23), cfg.statureRange.min, cfg.statureRange.max);
  return { paceMs: walkMiddleMs(role) * pace, stature, laneSide: hash01(seed, 37) * 2 - 1 };
}
