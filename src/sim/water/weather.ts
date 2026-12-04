// Venetian weather presets: Adriatic wind (Scirocco, Bora), lagoon fog (caigo), rain and Acqua Alta surge.

import { CONFIG } from '../config.ts';

export type WeatherPresetId = 'clear' | 'bora' | 'scirocco' | 'caigo' | 'acqua-alta';

export interface WeatherState {
  id: WeatherPresetId;
  label: string;
  /** Wind speed in m/s. */
  windSpeedMs: number;
  /** Direction wind blows FROM, radians clockwise from north (SE Scirocco = 140°, NE Bora = 45°). */
  windFromRad: number;
  /** Visibility in km (15 = clear, 0.7 = dense lagoon caigo). */
  visibilityKm: number;
  /** Cloud cover 0..1. */
  clouds: number;
  /** Precipitation intensity 0..1. */
  rain: number;
  /** Meteorological tide surge target in metres. */
  surgeTargetM: number;
  /** Outdoor pedestrian & gondola appeal multiplier 0.25..1.0. */
  outdoorAppeal: number;
}

const DEG = Math.PI / 180;

export const WEATHER_PRESETS: readonly WeatherState[] = [
  {
    id: 'clear',
    label: 'Venetian Sun',
    windSpeedMs: 3.2,
    windFromRad: 150 * DEG,
    visibilityKm: 16,
    clouds: 0.14,
    rain: 0,
    surgeTargetM: 0,
    outdoorAppeal: 1.0,
  },
  {
    id: 'bora',
    label: 'Bora Wind',
    windSpeedMs: 14.5,
    windFromRad: 48 * DEG,
    visibilityKm: 14,
    clouds: 0.35,
    rain: 0.05,
    surgeTargetM: CONFIG.tide.boraSurgeM,
    outdoorAppeal: 0.72,
  },
  {
    id: 'scirocco',
    label: 'Scirocco Storm',
    windSpeedMs: 13.0,
    windFromRad: 142 * DEG,
    visibilityKm: 4.5,
    clouds: 0.88,
    rain: 0.82,
    surgeTargetM: CONFIG.tide.sciroccoSurgeM,
    outdoorAppeal: 0.42,
  },
  {
    id: 'caigo',
    label: 'Lagoon Caigo (Fog)',
    windSpeedMs: 1.8,
    windFromRad: 110 * DEG,
    visibilityKm: 0.75,
    clouds: 0.65,
    rain: 0,
    surgeTargetM: 0.08,
    outdoorAppeal: 0.68,
  },
  {
    id: 'acqua-alta',
    label: 'Acqua Alta Surge',
    windSpeedMs: 15.5,
    windFromRad: 145 * DEG,
    visibilityKm: 3.5,
    clouds: 0.92,
    rain: 0.65,
    surgeTargetM: CONFIG.tide.acquaAltaSurgeM,
    outdoorAppeal: 0.35,
  },
];

export function weatherById(id: string | null | undefined): WeatherState {
  return WEATHER_PRESETS.find((w) => w.id === id) ?? WEATHER_PRESETS[0];
}
