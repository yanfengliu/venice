// Sun position over Venice (45.4375° N, 12.3325° E) on a golden autumn equinox/October day in CEST.

import { ORIGIN_LAT } from './geo.ts';

const DEG = Math.PI / 180;
/** Late September / early October: golden Adriatic light and classic spring-tide season. */
const DAY_OF_YEAR = 272;
/** CEST (+2h) minus longitude solar offset (12.33° E = +49.3 min) plus equation of time. */
const CLOCK_MINUS_SOLAR_S = 70.7 * 60;

export interface SunPosition {
  /** Radians above the horizon; negative at night. */
  elevation: number;
  /** Radians clockwise from north. */
  azimuth: number;
  /** Unit vector towards the sun: east, north, up. */
  dir: [number, number, number];
}

export function sunAt(secondsOfDay: number): SunPosition {
  const declination = 23.44 * DEG * Math.sin((2 * Math.PI * (284 + DAY_OF_YEAR)) / 365);
  const solarHours = (secondsOfDay - CLOCK_MINUS_SOLAR_S) / 3600;
  const hourAngle = 15 * DEG * (solarHours - 12);
  const lat = ORIGIN_LAT * DEG;
  const sinEl = Math.sin(lat) * Math.sin(declination) + Math.cos(lat) * Math.cos(declination) * Math.cos(hourAngle);
  const elevation = Math.asin(Math.max(-1, Math.min(1, sinEl)));
  const azimuth = Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle) * Math.sin(lat) - Math.tan(declination) * Math.cos(lat)) + Math.PI;
  const cosEl = Math.cos(elevation);
  return { elevation, azimuth, dir: [Math.sin(azimuth) * cosEl, Math.cos(azimuth) * cosEl, Math.sin(elevation)] };
}

/** 0 in full night, 1 in full day, smooth through civil twilight. */
export function daylight(secondsOfDay: number): number {
  const el = sunAt(secondsOfDay).elevation / DEG;
  const t = Math.max(0, Math.min(1, (el + 6) / 12));
  return t * t * (3 - 2 * t);
}

/** Warm golden-hour factor peaking near sunset and sunrise. */
export function goldenHour(secondsOfDay: number): number {
  const el = sunAt(secondsOfDay).elevation / DEG;
  if (el < -4 || el > 20) return 0;
  const peak = 5;
  const spread = el < peak ? 9 : 15;
  const x = (el - peak) / spread;
  return Math.max(0, 1 - x * x);
}

export function formatClock(secondsOfDay: number, withSeconds = false): string {
  const s = ((Math.floor(secondsOfDay) % 86400) + 86400) % 86400;
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  return withSeconds ? `${hh}:${mm}:${String(s % 60).padStart(2, '0')}` : `${hh}:${mm}`;
}
