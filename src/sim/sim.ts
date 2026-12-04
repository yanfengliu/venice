// Venice master deterministic simulation clock and subsystem orchestrator.
// Zero Three.js or DOM imports: runs identically in browser and under Vitest.

import type { Layout } from '../shared/layout.ts';
import { CONFIG } from './config.ts';
import { MarineSim, type HeadwayMode, type MarineCallbacks, type SpeedEnforcement } from './marine/marine.ts';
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

export interface LogEntry {
  timeS: number;
  text: string;
}

export class Sim {
  readonly layout: Layout;
  readonly seed: number;
  readonly startTime: number;
  readonly rng: Rng;
  readonly tide: TideSim;
  readonly marine: MarineSim;
  readonly eventLog: LogEntry[] = [];

  time: number;
  steps = 0;

  constructor(layout: Layout, options: SimOptions) {
    this.layout = layout;
    this.seed = options.seed;
    this.startTime = options.startTime;
    this.time = options.startTime;
    this.rng = new Rng(options.seed);
    this.tide = new TideSim(options.startTime, options.weather ?? 'clear', options.moseMode ?? 'auto');

    const marineCb: MarineCallbacks = {
      onLog: (text) => this.log(text),
    };
    this.marine = new MarineSim(layout.canals, this.rng.fork('marine'), this.tide.lagoonLevelM, marineCb);
  }

  get secondsOfDay(): number {
    return ((this.time % CONFIG.daySeconds) + CONFIG.daySeconds) % CONFIG.daySeconds;
  }

  log(text: string): void {
    this.eventLog.push({ timeS: this.secondsOfDay, text });
    if (this.eventLog.length > 60) this.eventLog.shift();
  }

  // ---- Viewer / operator commands ---------------------------------------------------------

  setWeather(id: WeatherPresetId, instant = false): void {
    this.tide.setWeather(id, instant);
    this.log(`Weather set to ${this.tide.weather.label}`);
  }

  setMoseMode(mode: MoseMode, instant = false): void {
    this.tide.setMoseMode(mode, instant);
    this.log(`MOSE barriers set to ${mode}`);
  }

  setHeadwayMode(mode: HeadwayMode): void {
    this.marine.setHeadwayMode(mode);
  }

  setSpeedEnforcement(mode: SpeedEnforcement): void {
    this.marine.setSpeedEnforcement(mode);
  }

  setRegattaClosure(closed: boolean): void {
    this.marine.setRegattaClosure(closed);
  }

  step(): void {
    const dt = CONFIG.dt;
    this.time += dt;
    this.steps += 1;
    this.tide.step(this.time, dt);
    this.marine.step(this.time, this.secondsOfDay, dt, this.tide);
  }

  run(seconds: number): void {
    const count = Math.round(seconds / CONFIG.dt);
    for (let i = 0; i < count; i += 1) this.step();
  }

  /** Run warm-up steps before first render so boats are underway across every canal. */
  warmUp(seconds: number): void {
    this.run(seconds);
  }

  checksum(): number {
    return (this.tide.checksum() ^ this.marine.checksum() ^ this.rng.checksum() ^ Math.imul(this.steps, 2654435761)) >>> 0;
  }
}
