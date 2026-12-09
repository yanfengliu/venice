// Wakes (moto ondoso): a hull's wake follows its length Froude number, so boats at the canal speed limits leave at
// most a faint ripple, fast boats on open water a white V, and rowed gondolas and traghetti none. The simulation
// reports each wake and the vessel layer draws exactly that.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VesselLayer, WAKE_MIN_INTENSITY } from '../src/render/dynamic/vessel-layer.ts';
import { decodeModel, type Model, type ModelInfo } from '../src/render/models/library.ts';
import { CONFIG } from '../src/sim/config.ts';
import { specFor, wakeEnergyFor, wakeIntensityFor, type VesselClass } from '../src/sim/marine/physics.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout, repoRoot } from './helpers/layout.ts';

const ROWED: readonly VesselClass[] = ['gondola', 'traghetto'];
const DISPLACEMENT: readonly VesselClass[] = ['vaporetto', 'cargoBarge', 'wasteBarge'];
const MOTOR: readonly VesselClass[] = [...DISPLACEMENT, 'waterTaxi', 'emergency'];
/** A wake this strong or weaker is a faint ripple at most; the water draws nothing under WAKE_MIN_INTENSITY. */
const FAINT = 0.1;
/** Speed limits up to 2.4 m/s (8.6 km/h) hold inside the city; the wide channels such as the Giudecca allow 3.1 m/s. */
const CITY_LIMIT_MS = 2.4;

describe('wake strength by hull speed', async () => {
  const layout = await loadDiskLayout();
  const limits = [...new Set(layout.canals.edges.map((e) => `${e.kind}@${e.speedLimit}`))].map((k) => {
    const [kind, limit] = k.split('@');
    return { kind, limit: Number(limit) };
  });

  it('knows every vessel class and the canal speed limits it is checked against', () => {
    expect(Object.keys(CONFIG.marine.classes).sort()).toEqual([...MOTOR, ...ROWED].sort());
    expect(limits.some((l) => l.kind === 'giudecca' && l.limit > CITY_LIMIT_MS)).toBe(true);
    expect(limits.filter((l) => l.limit <= CITY_LIMIT_MS).length).toBeGreaterThanOrEqual(4);
  });

  it('leaves no wake behind rowed craft at any speed', () => {
    for (const kind of ROWED) {
      for (let v = 0; v <= 4; v += 0.05) {
        expect(wakeIntensityFor(kind, v), `${kind} at ${v.toFixed(2)} m/s`).toBe(0);
        expect(wakeEnergyFor(kind, v, 8, 1), `${kind} at ${v.toFixed(2)} m/s`).toBe(0);
      }
    }
  });

  it('leaves at most a faint ripple behind a motor boat at or below a canal speed limit', () => {
    for (const kind of MOTOR) {
      for (const { kind: canal, limit } of limits) {
        const v = Math.min(limit, specFor(kind).maxSpeedMs);
        const strength = wakeIntensityFor(kind, v);
        // Vaporetti and barges at any limit, every motor boat at the city's own limits
        if (DISPLACEMENT.includes(kind) || limit <= CITY_LIMIT_MS) expect(strength, `${kind} at ${v} m/s on a ${canal} canal`).toBeLessThanOrEqual(FAINT);
        // At the city's limits a vaporetto or barge draws next to nothing
        if (DISPLACEMENT.includes(kind) && limit <= CITY_LIMIT_MS) expect(strength, `${kind} at ${v} m/s on a ${canal} canal`).toBeLessThan(2 * WAKE_MIN_INTENSITY);
      }
    }
  });

  it('grows with speed up to a white, breaking wake near hull speed', () => {
    for (const kind of MOTOR) {
      const top = specFor(kind).maxSpeedMs * 1.3;
      let prev = 0;
      let prevEnergy = 0;
      for (let v = 0; v <= top; v += 0.02) {
        const s = wakeIntensityFor(kind, v);
        const e = wakeEnergyFor(kind, v, 30, 1);
        expect(s, `${kind} at ${v.toFixed(2)} m/s`).toBeGreaterThanOrEqual(prev);
        expect(e, `${kind} at ${v.toFixed(2)} m/s`).toBeGreaterThanOrEqual(prevEnergy);
        expect(s).toBeLessThanOrEqual(1);
        prev = s;
        prevEnergy = e;
      }
      // A narrow canal takes the same wake harder than open water
      expect(wakeEnergyFor(kind, 4, 8, 1)).toBeGreaterThan(wakeEnergyFor(kind, 4, 300, 1));
      expect(wakeIntensityFor(kind, 0)).toBe(0);
    }
    // Fast boats on open water: a water taxi at 4.3 m/s (15 km/h) and every launch at full speed throw a white wake
    expect(wakeIntensityFor('waterTaxi', 4.3)).toBeGreaterThan(0.5);
    expect(wakeIntensityFor('waterTaxi', specFor('waterTaxi').maxSpeedMs)).toBe(1);
    expect(wakeIntensityFor('emergency', specFor('emergency').maxSpeedMs)).toBe(1);
    expect(wakeIntensityFor('vaporetto', specFor('vaporetto').maxSpeedMs)).toBeGreaterThan(0.3);
  });
});

describe('wakes in running traffic', async () => {
  const layout = await loadDiskLayout();

  it('reports no wake for rowed craft and no more than a ripple for any boat within a city speed limit', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 10 * 3600, weather: 'clear', moseMode: 'auto' });
    let rowedTicks = 0;
    let rowedWakes = 0;
    let limitTicks = 0;
    let loudAtLimit = 0;
    let whiteSlow = 0;
    let fast = 0;
    for (let s = 0; s < 3600; s += 1) {
      sim.step();
      for (const v of sim.marine.vessels) {
        if (ROWED.includes(v.kind) && v.waterSpeedMs > 0.05) {
          rowedTicks += 1;
          if (v.wakeIntensity !== 0) rowedWakes += 1;
        }
        if (v.wakeIntensity >= 0.3 && v.waterSpeedMs < 3) whiteSlow += 1;
        if (v.waterSpeedMs > 4) fast += 1;
        if (v.state === 'underway' && v.routeIndex < v.route.length) {
          const edge = v.route[v.routeIndex].edge;
          if (edge.speedLimit <= CITY_LIMIT_MS && v.waterSpeedMs > 0.05 && v.waterSpeedMs <= edge.speedLimit + 1e-9) {
            limitTicks += 1;
            if (v.wakeIntensity > FAINT) loudAtLimit += 1;
          }
        }
      }
    }
    expect(rowedTicks).toBeGreaterThan(20_000);
    expect(rowedWakes).toBe(0);
    expect(limitTicks).toBeGreaterThan(50_000);
    expect(loudAtLimit).toBe(0);
    expect(whiteSlow).toBe(0);
    expect(fast).toBeGreaterThan(0);
  });
});

describe('the vessel layer draws the wake the simulation reports', async () => {
  const layout = await loadDiskLayout();
  const index = JSON.parse(readFileSync(join(repoRoot, 'public/models/index.json'), 'utf8')) as { models: ModelInfo[] };
  const models = new Map<string, Model>();
  for (const info of index.models) {
    const buf = readFileSync(join(repoRoot, 'public/models', info.file));
    models.set(info.id, decodeModel(info, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
  }

  it('emits no wake for a gondola or a vaporetto at the Grand Canal limit, a faint one for a barge on the Giudecca and a white one for a fast taxi', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 10 * 3600, weather: 'clear', moseMode: 'auto' });
    const layer = new VesselLayer(models);
    const at = (kind: VesselClass, speed: number, x: number) => {
      const base = sim.marine.vessels.find((v) => v.kind === kind)!;
      return { ...base, state: 'underway' as const, x, y: 0, heading: 0, groundSpeedMs: speed, waterSpeedMs: speed, wakeIntensity: wakeIntensityFor(kind, speed) };
    };
    const cases = [
      { v: at('gondola', 1.4, 0), want: 0 },
      { v: at('traghetto', 1.45, 100), want: 0 },
      { v: at('vaporetto', 1.95, 200), want: 0 },
      { v: at('cargoBarge', 3.1, 300), want: wakeIntensityFor('cargoBarge', 3.1) },
      { v: at('waterTaxi', 4.3, 400), want: 1 },
    ];
    for (const { v, want } of cases) {
      const wakes = layer.update([v], sim.tide.lagoonLevelM, 0, 10);
      if (want <= WAKE_MIN_INTENSITY) {
        expect(wakes.length, `${v.kind} at ${v.waterSpeedMs} m/s`).toBe(0);
      } else {
        expect(wakes.length, `${v.kind} at ${v.waterSpeedMs} m/s`).toBe(1);
        expect(wakes[0].intensity, `${v.kind} at ${v.waterSpeedMs} m/s`).toBeCloseTo(want, 9);
      }
    }
    expect(wakeIntensityFor('cargoBarge', 3.1)).toBeGreaterThan(WAKE_MIN_INTENSITY);
    expect(wakeIntensityFor('cargoBarge', 3.1)).toBeLessThanOrEqual(FAINT);
  });
});
