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
  /** Number of completed 1 Hz strategic/economic/tide steps. */
  steps = 0;
  /** Number of completed 10 Hz physical movement sub-steps (`dtMove = 0.1 s`). */
  moveSteps = 0;
  /** Current sub-step index `0 .. CONFIG.moveSubsteps - 1` within the active 1-second strategic window. */
  substepIndex = 0;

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

  /** Advance one 10 Hz physical movement sub-step (`dtMove = 0.1 s`); runs 1 Hz tide/marine/people/economy strategy on second boundaries. */
  stepMove(computeAttitude = true): void {
    const sub = this.substepIndex;
    if (sub === 0) {
      const secEndTime = this.startTime + (this.steps + 1) * CONFIG.dt;
      const secEndSod = ((secEndTime % CONFIG.daySeconds) + CONFIG.daySeconds) % CONFIG.daySeconds;
      this.tide.step(secEndTime, CONFIG.dt);
      this.marine.beginSecond(secEndTime, secEndSod, CONFIG.dt, this.tide);
      this.people.beginSecond(secEndSod, CONFIG.dt, this.tide);
      this.marine.prepareSubsteps();
    }
    this.moveSteps += 1;
    this.time = this.startTime + this.moveSteps * CONFIG.dtMove;
    const sod = this.secondsOfDay;
    this.marine.stepMove(sub, this.time, CONFIG.dtMove, this.tide, computeAttitude);
    this.people.stepMove(sod, CONFIG.dtMove, this.tide);
    if (sub + 1 >= CONFIG.moveSubsteps) {
      this.substepIndex = 0;
      this.steps += 1;
      this.economy.step(sod, CONFIG.dt, this.marine, this.tide.moseCostEur);
    } else {
      this.substepIndex = sub + 1;
    }
  }

  /** Advance to the next full 1 Hz strategic boundary (bit-identical to 10x stepMove() from a clean second boundary). */
  step(): void {
    if (this.substepIndex === 0) {
      const secEndTime = this.startTime + (this.steps + 1) * CONFIG.dt;
      const secEndSod = ((secEndTime % CONFIG.daySeconds) + CONFIG.daySeconds) % CONFIG.daySeconds;
      this.tide.step(secEndTime, CONFIG.dt);
      this.marine.beginSecond(secEndTime, secEndSod, CONFIG.dt, this.tide);
      this.people.beginSecond(secEndSod, CONFIG.dt, this.tide);
      this.moveSteps += CONFIG.moveSubsteps;
      this.time = this.startTime + this.moveSteps * CONFIG.dtMove;
      const sod = this.secondsOfDay;
      this.people.stepFullSecond(sod, CONFIG.dtMove, CONFIG.moveSubsteps, this.tide);
      this.steps += 1;
      this.economy.step(sod, CONFIG.dt, this.marine, this.tide.moseCostEur);
      return;
    }
    const remaining = CONFIG.moveSubsteps - this.substepIndex;
    for (let k = 0; k < remaining; k += 1) this.stepMove(k === remaining - 1);
  }

  run(seconds: number): void {
    const count = Math.round(seconds / CONFIG.dt);
    for (let i = 0; i < count; i += 1) this.step();
  }

  runMove(seconds: number): void {
    const count = Math.round(seconds / CONFIG.dtMove);
    for (let i = 0; i < count; i += 1) this.stepMove();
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
      Math.imul(this.steps, 73856093) ^
      Math.imul(this.moveSteps, 19349663)
    ) >>> 0;
  }
}
