// Tide, Acqua Alta, MOSE barrier and dynamic bridge clearance tests.

import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/sim/config.ts';
import { TideSim } from '../src/sim/water/tide.ts';
import { loadDiskLayout } from './helpers/layout.ts';

/**
 * High (H) and low (L) waters of the astronomical tide at Punta della Salute from 25 September to 28 October 2023, as
 * printed on the monthly graphs of Comune di Venezia CPSM, ISPRA and CNR-ISMAR, "Previsioni delle altezze di marea
 * per il bacino San Marco ... Valori astronomici 2023": [simulation day (0 = 29 September 2023), local time (CEST),
 * height in cm above ZMPS]. Those tables add a mean level of 0.33 m (OFFICIAL_A0_M); the graphs round times to 5
 * minutes and heights to 1 cm. The moon's phases are the graphs' own: full on days 0 and 29, new on day 15, quarters
 * on days 7 and 23.
 */
const OFFICIAL_A0_M = 0.33;
const OFFICIAL_2023: readonly (readonly [number, string, number, 'H' | 'L'])[] = [
  [-4, '03:00', -7, 'L'], [-4, '10:00', 62, 'H'], [-4, '15:40', 24, 'L'], [-4, '21:00', 57, 'H'],
  [-3, '03:40', -13, 'L'], [-3, '10:20', 70, 'H'], [-3, '16:15', 14, 'L'], [-3, '21:50', 64, 'H'],
  [-2, '04:10', -17, 'L'], [-2, '10:45', 77, 'H'], [-2, '16:45', 4, 'L'], [-2, '22:30', 68, 'H'],
  [-1, '04:45', -18, 'L'], [-1, '11:10', 82, 'H'], [-1, '17:15', -3, 'L'], [-1, '23:05', 71, 'H'],
  [0, '05:15', -17, 'L'], [0, '11:35', 84, 'H'], [0, '17:50', -9, 'L'], [0, '23:40', 70, 'H'],
  [1, '05:40', -13, 'L'], [1, '12:00', 85, 'H'], [1, '18:20', -11, 'L'],
  [2, '00:15', 67, 'H'], [2, '06:10', -7, 'L'], [2, '12:25', 83, 'H'], [2, '18:50', -11, 'L'],
  [3, '00:50', 61, 'H'], [3, '06:30', 1, 'L'], [3, '12:50', 79, 'H'], [3, '19:25', -9, 'L'],
  [4, '01:30', 53, 'H'], [4, '06:55', 11, 'L'], [4, '13:10', 74, 'H'], [4, '20:00', -4, 'L'],
  [5, '02:10', 45, 'H'], [5, '07:05', 20, 'L'], [5, '13:25', 68, 'H'], [5, '20:40', 2, 'L'],
  [6, '03:10', 36, 'H'], [6, '07:00', 29, 'L'], [6, '13:40', 60, 'H'], [6, '21:45', 8, 'L'],
  [7, '13:25', 53, 'H'],
  [8, '00:05', 11, 'L'], [8, '10:55', 51, 'H'],
  [9, '02:00', 7, 'L'], [9, '10:05', 56, 'H'], [9, '16:15', 34, 'L'], [9, '19:50', 40, 'H'],
  [10, '02:50', 2, 'L'], [10, '10:05', 61, 'H'], [10, '16:05', 27, 'L'], [10, '20:55', 45, 'H'],
  [11, '03:20', -2, 'L'], [11, '10:15', 65, 'H'], [11, '16:15', 18, 'L'], [11, '21:35', 51, 'H'],
  [12, '03:45', -4, 'L'], [12, '10:25', 70, 'H'], [12, '16:35', 10, 'L'], [12, '22:05', 56, 'H'],
  [13, '04:10', -5, 'L'], [13, '10:40', 74, 'H'], [13, '16:50', 2, 'L'], [13, '22:35', 59, 'H'],
  [14, '04:35', -5, 'L'], [14, '10:55', 77, 'H'], [14, '17:15', -4, 'L'], [14, '23:05', 61, 'H'],
  [15, '04:55', -3, 'L'], [15, '11:15', 80, 'H'], [15, '17:40', -10, 'L'], [15, '23:35', 61, 'H'],
  [16, '05:20', -1, 'L'], [16, '11:35', 82, 'H'], [16, '18:05', -13, 'L'],
  [17, '00:10', 60, 'H'], [17, '05:40', 3, 'L'], [17, '11:55', 83, 'H'], [17, '18:35', -15, 'L'],
  [18, '00:40', 57, 'H'], [18, '06:05', 8, 'L'], [18, '12:20', 81, 'H'], [18, '19:10', -14, 'L'],
  [19, '01:20', 52, 'H'], [19, '06:30', 15, 'L'], [19, '12:45', 77, 'H'], [19, '19:45', -10, 'L'],
  [20, '02:10', 46, 'H'], [20, '06:55', 23, 'L'], [20, '13:10', 71, 'H'], [20, '20:35', -5, 'L'],
  [21, '03:20', 41, 'H'], [21, '07:25', 31, 'L'], [21, '13:45', 62, 'H'], [21, '21:40', 1, 'L'],
  [22, '14:25', 52, 'H'], [22, '23:25', 4, 'L'],
  [23, '08:10', 50, 'H'], [23, '13:45', 40, 'L'], [23, '17:10', 42, 'H'],
  [24, '01:05', 2, 'L'], [24, '08:40', 59, 'H'], [24, '14:45', 28, 'L'], [24, '19:35', 45, 'H'],
  [25, '02:10', -2, 'L'], [25, '09:05', 67, 'H'], [25, '15:20', 16, 'L'], [25, '20:45', 51, 'H'],
  [26, '02:55', -5, 'L'], [26, '09:35', 75, 'H'], [26, '15:55', 4, 'L'], [26, '21:35', 57, 'H'],
  [27, '03:35', -6, 'L'], [27, '10:00', 80, 'H'], [27, '16:25', -5, 'L'], [27, '22:15', 61, 'H'],
  [28, '04:10', -5, 'L'], [28, '10:30', 84, 'H'], [28, '16:55', -12, 'L'], [28, '22:55', 63, 'H'],
  [29, '04:40', -3, 'L'], [29, '10:55', 85, 'H'], [29, '17:30', -17, 'L'], [29, '23:35', 63, 'H'],
];
/** Syzygies (spring tides follow) and quarter moons (neap tides) in simulation days, from the same graphs. */
const SYZYGY_DAYS = [0.5, 15.8, 29.9];
const QUARTER_DAYS = [7.7, 23.2];
const LUNAR_MONTH_S = 29.53 * 86_400;

/** Daily highest and lowest lagoon level and the passerelle and MOSE record of `days` simulated days, minute by minute. */
function runDays(days: number, weather: 'clear' | 'acqua-alta', mose: 'auto' | 'lowered') {
  const tide = new TideSim(0, weather, mose);
  const high: number[] = [];
  const low: number[] = [];
  let passerelleMinutes = 0;
  let moseMinutes = 0;
  for (let d = 0; d < days; d += 1) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let t = d * 86_400 + 60; t <= (d + 1) * 86_400; t += 60) {
      tide.step(t, 60);
      hi = Math.max(hi, tide.lagoonLevelM);
      lo = Math.min(lo, tide.lagoonLevelM);
      if (tide.passerelleDeployed) passerelleMinutes += 1;
      if (tide.moseElevation > 0) moseMinutes += 1;
    }
    high.push(hi);
    low.push(lo);
  }
  return { high, low, passerelleMinutes, moseMinutes, moseCostEur: tide.moseCostEur };
}

describe('Venice astronomical tide against the official predictions', async () => {
  const layout = await loadDiskLayout();
  // The lowest pavement anyone walks on: Piazza San Marco, +0.82 m above ZMPS.
  let lowestStreetM = Infinity;
  for (let i = 2; i < layout.streets.nodes.length; i += 3) lowestStreetM = Math.min(lowestStreetM, layout.streets.nodes[i]);

  it('gives every high and low water of 25 September to 28 October 2023 to within 1.5 cm and 6 minutes', () => {
    const tide = new TideSim(0, 'clear', 'auto');
    expect(OFFICIAL_2023.length).toBe(126);
    const misses: string[] = [];
    for (const [day, hhmm, cm, kind] of OFFICIAL_2023) {
      const t0 = day * 86_400 + Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3)) * 60;
      // The model's own high or low water nearest the printed one, on the tables' datum.
      let bestT = t0;
      let bestH = kind === 'H' ? -Infinity : Infinity;
      for (let t = t0 - 3600; t <= t0 + 3600; t += 60) {
        const h = tide.astronomicalHeight(t) - CONFIG.tide.meanLevelM + OFFICIAL_A0_M;
        if (kind === 'H' ? h > bestH : h < bestH) {
          bestH = h;
          bestT = t;
        }
      }
      const dCm = bestH * 100 - cm;
      const dMin = (bestT - t0) / 60;
      if (Math.abs(dCm) > 1.5 || Math.abs(dMin) > 6) misses.push(`day ${day} ${hhmm} ${kind} ${cm} cm: model ${(bestH * 100).toFixed(1)} cm at ${dMin} min`);
    }
    expect(misses).toEqual([]);
  });

  it('brings spring tides of +0.70 to +0.80 m after full and new moon and lower neap tides at the quarters, over a lunar month of clear weather', () => {
    const days = Math.ceil(LUNAR_MONTH_S / 86_400);
    const { high, low } = runDays(days, 'clear', 'auto');
    const springHigh = Math.max(...high);
    const neapHigh = Math.min(...high);
    expect(springHigh).toBeGreaterThanOrEqual(0.7);
    expect(springHigh).toBeLessThanOrEqual(0.8);
    expect(springHigh - neapHigh).toBeGreaterThan(0.25);
    // The daily range swings with the moon: largest one to two days after a syzygy, smallest at a quarter.
    const range = high.map((h, d) => h - low[d]);
    expect(Math.max(...range)).toBeGreaterThan(2 * Math.min(...range));
    const near = (d: number, marks: readonly number[], before: number, after: number): boolean =>
      marks.some((m) => d + 0.5 >= m - before && d + 0.5 <= m + after);
    let springs = 0;
    let neaps = 0;
    for (let d = 1; d < days - 1; d += 1) {
      if (high[d] >= high[d - 1] && high[d] >= high[d + 1]) {
        springs += 1;
        expect(near(d, SYZYGY_DAYS, 1, 3), `spring high water on day ${d}`).toBe(true);
      }
      if (high[d] <= high[d - 1] && high[d] <= high[d + 1]) {
        neaps += 1;
        expect(near(d, QUARTER_DAYS, 1.5, 1.5), `neap high water on day ${d}`).toBe(true);
      }
    }
    expect(springs).toBe(2);
    expect(neaps).toBe(2);
  });

  it('keeps every clear-weather high water of a year below the lowest street, so the passerelle and MOSE stay idle', () => {
    expect(lowestStreetM).toBeCloseTo(0.82, 6);
    const { high, passerelleMinutes, moseMinutes, moseCostEur } = runDays(366, 'clear', 'auto');
    expect(Math.max(...high)).toBeLessThan(lowestStreetM);
    expect(passerelleMinutes).toBe(0);
    expect(moseMinutes).toBe(0);
    expect(moseCostEur).toBe(0);
  });

  it('floods the Piazza on every day of the lunar month when an Acqua Alta surge meets lowered barriers', () => {
    const { high, passerelleMinutes } = runDays(Math.ceil(LUNAR_MONTH_S / 86_400), 'acqua-alta', 'lowered');
    // The surge builds over the first hours, so from day 1 every day's high water stands over the Piazza.
    for (let d = 1; d < high.length; d += 1) expect(high[d], `day ${d}`).toBeGreaterThan(lowestStreetM + 0.15);
    expect(passerelleMinutes).toBeGreaterThan(0);
  });
});

describe('Venice tide, MOSE and Acqua Alta physics', () => {
  it('exhibits semi-diurnal harmonic rise and fall over 24 hours with tidal currents', () => {
    const tide = new TideSim(0, 'clear', 'auto');
    let minH = Infinity;
    let maxH = -Infinity;
    let maxFlood = 0;
    let maxEbb = 0;
    for (let t = 1; t <= 86400; t += 60) {
      tide.step(t, 60);
      minH = Math.min(minH, tide.lagoonLevelM);
      maxH = Math.max(maxH, tide.lagoonLevelM);
      maxFlood = Math.max(maxFlood, tide.currentSpeedMs);
      maxEbb = Math.min(maxEbb, tide.currentSpeedMs);
    }
    expect(maxH - minH).toBeGreaterThan(0.55);
    expect(maxFlood).toBeGreaterThan(0.15);
    expect(maxEbb).toBeLessThan(-0.15);
  });

  it('floods Piazza San Marco and deploys passerelle during Acqua Alta when MOSE is lowered', () => {
    const tide = new TideSim(0, 'acqua-alta', 'lowered');
    let peak = 0;
    let deployed = false;
    for (let t = 1; t <= 86400; t += 60) {
      tide.step(t, 60);
      peak = Math.max(peak, tide.lagoonLevelM);
      if (tide.passerelleDeployed) deployed = true;
    }
    expect(peak).toBeGreaterThan(1.2);
    expect(tide.floodDepthAt(0.82)).toBeGreaterThanOrEqual(0);
    expect(peak - 0.82).toBeGreaterThan(0.35);
    expect(deployed).toBe(true);
  });

  it('MOSE barriers automatically cap internal lagoon height and incur operating costs', () => {
    const lowered = new TideSim(0, 'acqua-alta', 'lowered');
    const auto = new TideSim(0, 'acqua-alta', 'auto');
    for (let t = 1; t <= 86400; t += 60) {
      lowered.step(t, 60);
      auto.step(t, 60);
    }
    expect(lowered.peakLagoonLevelM).toBeGreaterThan(1.25);
    expect(auto.peakLagoonLevelM).toBeLessThan(lowered.peakLagoonLevelM - 0.25);
    expect(auto.peakLagoonLevelM).toBeLessThanOrEqual(CONFIG.tide.moseCapM + 0.14);
    expect(auto.moseCostEur).toBeGreaterThan(0);
  });

  it('reduces bridge air-draft clearance as tide rises', () => {
    const low = new TideSim(0, 'bora', 'lowered');
    const high = new TideSim(0, 'acqua-alta', 'lowered');
    for (let t = 1; t <= 9.5 * 3600; t += 60) {
      low.step(t, 60);
      high.step(t, 60);
    }
    const lowClear = low.availableClearance(2.7);
    const highClear = high.availableClearance(2.7);
    expect(highClear).toBeLessThan(lowClear - 0.4);
    expect(high.availableClearance(99)).toBe(99);
  });

  it('freezes lagoon exchange and tidal current when MOSE barriers are manually raised even on a non-flood Bora day (F16)', () => {
    const lowered = new TideSim(0, 'bora', 'lowered');
    const raised = new TideSim(0, 'bora', 'raised');
    let maxDiff = 0;
    let raisedMaxCurrent = 0;
    let loweredMaxCurrent = 0;
    const startRaisedLevel = raised.lagoonLevelM;
    let maxRaisedDrift = 0;

    for (let t = 1; t <= 12 * 3600; t += 60) {
      lowered.step(t, 60);
      raised.step(t, 60);
      maxDiff = Math.max(maxDiff, Math.abs(lowered.lagoonLevelM - raised.lagoonLevelM));
      if (t > 2400) {
        // After the 22-minute barrier raise completes, lagoon stays sealed and inlet current vanishes
        raisedMaxCurrent = Math.max(raisedMaxCurrent, Math.abs(raised.currentSpeedMs));
      }
      loweredMaxCurrent = Math.max(loweredMaxCurrent, Math.abs(lowered.currentSpeedMs));
      maxRaisedDrift = Math.max(maxRaisedDrift, Math.abs(raised.lagoonLevelM - startRaisedLevel));
    }

    expect(raised.moseElevation).toBeCloseTo(1, 3);
    expect(maxDiff).toBeGreaterThan(0.25);
    expect(maxRaisedDrift).toBeLessThan(0.15);
    expect(loweredMaxCurrent).toBeGreaterThan(0.2);
    expect(raisedMaxCurrent).toBeLessThan(0.02);
  });
});
