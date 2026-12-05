// Venice master deterministic simulation clock uniting Lagoon Tide/MOSE physics, Marine Traffic
// & Hydrodynamics, Pedestrian Human Behavior, Last-Mile Handcart Logistics and Municipal Economy.
// Zero Three.js or DOM imports: runs identically in the browser and under Vitest.

import type { Layout } from '../shared/layout.ts';
import { CONFIG } from './config.ts';
import { EconomySim } from './economy/economy.ts';
import { MarineSim, type HeadwayMode, type MarineCallbacks, type SpeedEnforcement } from './marine/marine.ts';
import { PeopleSim } from './people/people.ts';
import { Rng } from './rng.ts';
import { TideSim, type MoseMode } from './water/tide.ts';
import type { WeatherPresetId } from './water/weather.ts';

export interface SimOptions {
  seed: number;
  /** Seconds after midnight (0..86400). */
  startTime: number;
  weather?: WeatherPresetId;
  moseMode?: MoseMode;
  accessFeeEur?: number;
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
  readonly economy: EconomySim;
  readonly marine: MarineSim;
  readonly people: PeopleSim;
  readonly eventLog: LogEntry[] = [];
  eventLogSeq = 0;

  time: number;
  steps = 0;

  constructor(layout: Layout, options: SimOptions) {
    this.layout = layout;
    this.seed = options.seed;
    this.startTime = options.startTime;
    this.time = options.startTime;
    this.rng = new Rng(options.seed);
    this.tide = new TideSim(options.startTime, options.weather ?? 'clear', options.moseMode ?? 'auto');
    this.economy = new EconomySim(layout.places.businesses, layout.canals);
    if (options.accessFeeEur !== undefined) this.economy.setAccessFee(options.accessFeeEur);

    let peopleRef: PeopleSim | null = null;
    const marineCb: MarineCallbacks = {
      onVaporettoDock: (vessel, pierId) => peopleRef?.onVaporettoDocked(vessel, pierId),
      onCargoLoaded: (_vessel, _originWharfId, orders) => this.economy.onBargeLoadedAtOrigin(orders),
      onCargoDelivered: (_vessel, destWharfId, orders) => this.economy.onBargeDeliveredToWharf(destWharfId, orders),
      onWasteCollected: (_vessel, _wharfId, bins) => this.economy.recordWasteHauled(bins),
      onTaxiPickup: (vessel, personId) => peopleRef?.onTaxiPickup(vessel, personId),
      onTaxiDropoff: (vessel, personId, nodeId, fare, completed) =>
        peopleRef?.onTaxiDropoff(vessel, personId, nodeId, fare, completed),
      onGondolaDropoff: (vessel, personId, nodeId, fare, completed) =>
        peopleRef?.onGondolaDropoff(vessel, personId, nodeId, fare, completed),
      onSpeedFine: (_vessel, fine) => this.economy.recordSpeedFine(fine),
      onWakeErosion: (cost) => this.economy.recordWakeErosion(cost),
      onLog: (text) => this.log(text),
    };

    this.marine = new MarineSim(
      layout.canals,
      this.rng.fork('marine'),
      this.tide.lagoonLevelM,
      marineCb,
      layout.land,
      layout.buildings,
      layout.streets,
    );
    this.people = new PeopleSim(layout, this.rng.fork('people'), this.economy, this.marine, this.secondsOfDay);
    peopleRef = this.people;
  }

  get secondsOfDay(): number {
    return ((this.time % CONFIG.daySeconds) + CONFIG.daySeconds) % CONFIG.daySeconds;
  }

  log(text: string): void {
    this.eventLog.push({ timeS: this.secondsOfDay, text });
    if (this.eventLog.length > 60) this.eventLog.shift();
    this.eventLogSeq += 1;
  }

  // ---- Viewer / operator commands ---------------------------------------------------------

  setWeather(id: WeatherPresetId, instant = false): void {
    this.tide.setWeather(id, instant);
    this.log(`Weather changed to ${this.tide.weather.label}`);
  }

  setMoseMode(mode: MoseMode, instant = false): void {
    this.tide.setMoseMode(mode, instant);
    this.log(`MOSE floodgates set to ${mode}`);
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

  setAccessFee(eur: number): void {
    this.economy.setAccessFee(eur);
    this.log(`Contributo di Accesso set to €${this.economy.accessFeeEur}`);
  }

  step(): void {
    const dt = CONFIG.dt;
    this.time += dt;
    this.steps += 1;
    const sod = this.secondsOfDay;
    this.tide.step(this.time, dt);
    this.marine.step(this.time, sod, dt, this.tide);
    this.people.step(sod, dt, this.tide);
    this.economy.step(sod, dt, this.marine, this.tide.moseCostEur);
  }

  run(seconds: number): void {
    const count = Math.round(seconds / CONFIG.dt);
    for (let i = 0; i < count; i += 1) this.step();
  }

  warmUp(seconds: number): void {
    this.run(seconds);
  }

  checksum(): number {
    return (
      Math.imul(this.tide.checksum(), 2654435761) ^
      Math.imul(this.marine.checksum(), 1597334677) ^
      Math.imul(this.people.checksum(), 2246822519) ^
      Math.imul(this.economy.checksum(), 3266489917) ^
      Math.imul(this.rng.checksum(), 668265263) ^
      Math.imul(this.steps, 73856093)
    ) >>> 0;
  }
}
