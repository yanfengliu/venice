// Tide, Acqua Alta, MOSE barrier and dynamic bridge clearance tests.

import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/sim/config.ts';
import { TideSim } from '../src/sim/water/tide.ts';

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
