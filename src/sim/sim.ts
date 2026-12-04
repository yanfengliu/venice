// Venice master deterministic simulation clock and subsystem orchestrator.
// Zero Three.js or DOM imports: runs identically in browser and under Vitest.

import type { Layout } from '../shared/layout.ts';
import { CONFIG } from './config.ts';
import { Rng } from './rng.ts';
import { TideSim, type MoseMode } from './water/tide.ts';
import type { WeatherPresetId } from './water/weather.ts';

export interface SimOptions {
  seed: number;
  /** Seconds after midnight (0..86400). */
  startTime: number;
  weather?: WeatherPresetId;
  moseMode?: MoseMode;
}

export class Sim {
  readonly layout: Layout;
  readonly seed: number;
  readonly startTime: number;
  readonly rng: Rng;
  readonly tide: TideSim;

  time: number;
  steps = 0;

  constructor(layout: Layout, options: SimOptions) {
    this.layout = layout;
    this.seed = options.seed;
    this.startTime = options.startTime;
    this.time = options.startTime;
    this.rng = new Rng(options.seed);
    this.tide = new TideSim(options.startTime, options.weather ?? 'clear', options.moseMode ?? 'auto');
  }

  get secondsOfDay(): number {
    return ((this.time % CONFIG.daySeconds) + CONFIG.daySeconds) % CONFIG.daySeconds;
  }

  setWeather(id: WeatherPresetId, instant = false): void {
    this.tide.setWeather(id, instant);
  }

  setMoseMode(mode: MoseMode, instant = false): void {
    this.tide.setMoseMode(mode, instant);
  }

  step(): void {
    const dt = CONFIG.dt;
    this.time += dt;
    this.steps += 1;
    this.tide.step(this.time, dt);
  }

  run(seconds: number): void {
    const count = Math.round(seconds / CONFIG.dt);
    for (let i = 0; i < count; i += 1) this.step();
  }

  checksum(): number {
    return (this.tide.checksum() ^ this.rng.checksum() ^ Math.imul(this.steps, 2654435761)) >>> 0;
  }
}
