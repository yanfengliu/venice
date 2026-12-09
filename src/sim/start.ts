// How the app starts the simulation at a clock time. The studies under tools/studies/ and the tests start it the
// same way, so what they measure at a moment is what the viewer sees at that moment.

import type { Layout } from '../shared/layout.ts';
import { CONFIG } from './config.ts';
import { Sim, type SimOptions } from './sim.ts';

/** How long the simulation runs before the viewer sees it, so the city is already busy (s). */
export const WARM_UP_S = 12 * 60;

export interface StartOptions extends Omit<SimOptions, 'startTime'> {
  /** The clock time the viewer first sees, in seconds after midnight. */
  clockS: number;
}

/** A simulation that starts WARM_UP_S before `clockS` (the day before, if that is before midnight), not yet warmed up. */
export function coldSimAt(layout: Layout, { clockS, ...options }: StartOptions): Sim {
  const startTime = clockS >= WARM_UP_S ? clockS - WARM_UP_S : clockS - WARM_UP_S + CONFIG.daySeconds;
  return new Sim(layout, { ...options, startTime });
}

/**
 * The last second of warm-up, in 10 Hz sub-steps. `beforeLastSubstep` runs just before the final one: the app
 * records its layers' previous pose there, so the first frame opens mid-stride.
 */
export function settleSim(sim: Sim, beforeLastSubstep?: () => void): Sim {
  for (let k = 0; k < CONFIG.moveSubsteps - 1; k += 1) sim.stepMove(false);
  beforeLastSubstep?.();
  sim.stepMove();
  return sim;
}

/** The simulation as the viewer first sees it at `clockS`: built, warmed up for WARM_UP_S and settled. */
export function simAt(layout: Layout, options: StartOptions): Sim {
  const sim = coldSimAt(layout, options);
  sim.warmUp(WARM_UP_S - 1);
  return settleSim(sim);
}
