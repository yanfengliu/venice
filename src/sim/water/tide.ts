// Harmonic Adriatic tide physics, Scirocco/Bora surge, MOSE flood barriers, tidal currents,
// Acqua Alta flooding and dynamic bridge air-draft clearance.

import { clamp } from '../behaviour/geometry.ts';
import { CONFIG } from '../config.ts';
import { weatherById, type WeatherPresetId, type WeatherState } from './weather.ts';

export type MoseMode = 'auto' | 'raised' | 'lowered';

// Each constituent as amplitude, angular speed (rad per simulated second) and phase at the simulation's midnight
// (rad), so a height is one cosine per constituent. The phase is reduced in degrees first, where the speeds are exact.
const CONSTITUENT_AMP_M = CONFIG.tide.constituents.map((c) => c.ampM);
const CONSTITUENT_RAD_PER_S = CONFIG.tide.constituents.map((c) => (c.speedDegPerH * Math.PI) / (180 * 3600));
const CONSTITUENT_PHASE0_RAD = CONFIG.tide.constituents.map(
  (c) => ((((c.speedDegPerH * CONFIG.tide.epochHours - c.phaseDeg) % 360) + 360) % 360) * (Math.PI / 180),
);

export class TideSim {
  weather: WeatherState;
  moseMode: MoseMode = 'auto';
  /** Current meteorological surge (metres), smoothly approaching weather.surgeTargetM. */
  surgeM: number;
  /** Open Adriatic sea level outside the Lido/Malamocco inlets (metres above ZMPS). */
  seaLevelM = 0;
  /** Lagoon water level inside historic Venice (metres above ZMPS). */
  lagoonLevelM = 0;
  /** Previous lagoon level for finite-difference dh/dt tidal current calculation. */
  private prevLagoonLevelM = 0;
  /** MOSE barrier elevation 0 (lowered on seabed) .. 1 (fully raised). */
  moseElevation = 0;
  /** Signed tidal current along Grand/Giudecca channels (m/s, +flood / -ebb). */
  currentSpeedMs = 0;
  /** Positive lagoon water rise rate dh/dt (m/s, 0 when falling/slack) for bridge transit lookahead (R20). */
  riseRateMPerS = 0;
  /** Significant wind wave height on open lagoon/Giudecca (m). */
  waveHeightM = 0.08;
  /** True when raised timber passerelle are deployed across Piazza San Marco & low riva. */
  passerelleDeployed = false;
  /** Cumulative MOSE operating cost incurred during this run (EUR). */
  moseCostEur = 0;
  /** Peak lagoon level observed during this run (m). */
  peakLagoonLevelM = 0;
  /** Whether tide is rising or falling. */
  trend: 'rising' | 'falling' | 'slack' = 'slack';

  constructor(startTime: number, weatherId: WeatherPresetId = 'clear', moseMode: MoseMode = 'auto') {
    this.weather = weatherById(weatherId);
    this.moseMode = moseMode;
    this.surgeM = this.weather.surgeTargetM;
    this.recompute(startTime, 0, true);
  }

  setWeather(id: WeatherPresetId, instant = false): void {
    this.weather = weatherById(id);
    if (instant) this.surgeM = this.weather.surgeTargetM;
  }

  setMoseMode(mode: MoseMode, instant = false): void {
    this.moseMode = mode;
    if (instant) {
      this.moseElevation = mode === 'raised' ? 1 : mode === 'lowered' ? 0 : this.seaLevelM >= CONFIG.tide.moseAutoThresholdM ? 1 : 0;
    }
  }

  /**
   * Astronomical tide (metres above ZMPS) at Punta della Salute at simulation time `timeS` (seconds from the
   * simulation's midnight): the mean level plus Venice's eight harmonic constituents (CONFIG.tide).
   */
  astronomicalHeight(timeS: number): number {
    let h = CONFIG.tide.meanLevelM;
    for (let i = 0; i < CONSTITUENT_AMP_M.length; i += 1) {
      h += CONSTITUENT_AMP_M[i] * Math.cos(CONSTITUENT_RAD_PER_S[i] * timeS + CONSTITUENT_PHASE0_RAD[i]);
    }
    return h;
  }

  step(timeS: number, dt: number): void {
    this.recompute(timeS, dt, false);
  }

  private recompute(timeS: number, dt: number, init: boolean): void {
    // Smooth meteorological surge response (~25 min time constant)
    if (dt > 0) {
      const alpha = 1 - Math.exp(-dt / 1500);
      this.surgeM += (this.weather.surgeTargetM - this.surgeM) * alpha;
    }

    this.seaLevelM = this.astronomicalHeight(timeS) + this.surgeM;

    // MOSE floodgate decision: real Venice Consorzio protocol forecasts ~90 min ahead and begins
    // inflating gates once lagoon approaches the 0.88 m cap while forecasted peak exceeds 1.10 m.
    const forecastPeak = Math.max(
      this.seaLevelM,
      this.astronomicalHeight(timeS + 1800) + this.surgeM,
      this.astronomicalHeight(timeS + 3600) + this.surgeM,
      this.astronomicalHeight(timeS + 5400) + this.surgeM,
    );
    const wantRaised =
      this.moseMode === 'raised' ||
      (this.moseMode === 'auto' &&
        ((forecastPeak >= CONFIG.tide.moseAutoThresholdM && this.seaLevelM >= CONFIG.tide.moseCapM - 0.14) ||
          (this.moseElevation > 0.2 && this.seaLevelM >= CONFIG.tide.moseCapM + 0.04)));

    if (init) {
      this.moseElevation = wantRaised ? 1 : 0;
    } else if (dt > 0) {
      const rate = dt / CONFIG.tide.moseTransitionS;
      this.moseElevation = clamp(this.moseElevation + (wantRaised ? rate : -rate), 0, 1);
      if (this.moseElevation > 0.1) {
        this.moseCostEur += (CONFIG.tide.moseOperatingCostPerHourEur * dt * this.moseElevation) / 3600;
      }
    }

    // Physical lagoon-sea inlet exchange through Lido, Malamocco and Chioggia inlets:
    // Open inlets exchange lagoon water with the Adriatic (~8 min basin lag).
    // Raising MOSE barriers restricts inlet cross-section proportionally to (1 - moseElevation),
    // arresting both tidal rise/fall and tidal currents when fully closed.
    const openFraction = clamp(1 - this.moseElevation, 0, 1);
    if (init) {
      const cappedSea = Math.min(this.seaLevelM, CONFIG.tide.moseCapM);
      this.lagoonLevelM = this.moseElevation > 0.5 ? cappedSea : this.seaLevelM;
      this.prevLagoonLevelM = this.lagoonLevelM;
    } else {
      this.prevLagoonLevelM = this.lagoonLevelM;
      if (openFraction > 1e-4) {
        const lagAlpha = 1 - Math.exp((-dt * openFraction) / 480);
        // When partially raised in auto mode, never let inflow push lagoon past the MOSE protection cap
        const effectiveSea =
          this.moseElevation > 0.25 && this.seaLevelM > CONFIG.tide.moseCapM
            ? Math.min(this.seaLevelM, CONFIG.tide.moseCapM)
            : this.seaLevelM;
        this.lagoonLevelM += (effectiveSea - this.lagoonLevelM) * lagAlpha;
      }
    }

    // Tidal current speed directly driven by real inlet water exchange rate dh/dt (m/s)
    const dhdt = dt > 0 ? (this.lagoonLevelM - this.prevLagoonLevelM) / dt : 0;
    this.riseRateMPerS = dhdt > 0 ? dhdt : 0;
    // Typical spring max dh/dt is ~7e-5 m/s -> maps to maxCurrentMs (~0.72 m/s)
    this.currentSpeedMs = clamp((dhdt / 7e-5) * CONFIG.tide.maxCurrentMs, -CONFIG.tide.maxCurrentMs, CONFIG.tide.maxCurrentMs);
    this.trend = dhdt > 5e-6 ? 'rising' : dhdt < -5e-6 ? 'falling' : 'slack';

    // Significant wave height from wind speed (damped slightly when MOSE closes inlets)
    const windFactor = clamp(this.weather.windSpeedMs / 15, 0, 1.3);
    this.waveHeightM = (0.04 + 0.24 * windFactor * windFactor) * (1 - 0.2 * this.moseElevation);

    // Deploy raised passerelle walkways when Piazza San Marco approaches flooding
    if (this.lagoonLevelM >= CONFIG.tide.passerelleThresholdM) this.passerelleDeployed = true;
    else if (this.lagoonLevelM <= CONFIG.tide.passerelleThresholdM - 0.08) this.passerelleDeployed = false;

    if (this.lagoonLevelM > this.peakLagoonLevelM) this.peakLagoonLevelM = this.lagoonLevelM;
  }

  /** Standing water depth above pavement at elevation `elevM` (0 if dry). */
  floodDepthAt(elevM: number): number {
    return Math.max(0, this.lagoonLevelM - elevM);
  }

  /** Effective bridge air-draft clearance in metres at current lagoon tide. */
  availableClearance(bridgeClearanceM: number): number {
    if (bridgeClearanceM > 50) return 99;
    return bridgeClearanceM - this.lagoonLevelM;
  }

  /** Current vector (vx, vy) m/s oriented along Venice's SE-NW lagoon tidal axis. */
  currentVector(): [number, number] {
    // Flood enters from SE (Lido/Malamocco) toward NW; ebb reverses
    const ux = -0.68;
    const uy = 0.73;
    return [ux * this.currentSpeedMs, uy * this.currentSpeedMs];
  }

  checksum(): number {
    const a = Math.round(this.lagoonLevelM * 10_000);
    const b = Math.round(this.moseElevation * 10_000);
    const c = Math.round(this.moseCostEur * 100);
    const d = Math.round(this.seaLevelM * 10_000);
    const modeCode = this.moseMode === 'auto' ? 1 : this.moseMode === 'raised' ? 2 : 3;
    let weatherCode = 2166136261;
    for (let i = 0; i < this.weather.id.length; i += 1) {
      weatherCode = Math.imul(weatherCode ^ this.weather.id.charCodeAt(i), 16777619);
    }
    return (
      Math.imul(a, 73856093) ^
      Math.imul(b, 19349663) ^
      Math.imul(c, 83492791) ^
      Math.imul(d, 2654435761) ^
      Math.imul(modeCode * 17 + (this.passerelleDeployed ? 1 : 0), 1597334677) ^
      Math.imul(weatherCode, 2246822519)
    ) >>> 0;
  }
}
