// Camera presets framing historic Venice's most iconic views.

import { project } from '../shared/geo.ts';
import type { CameraView } from '../render/camera.ts';

export interface CameraPreset {
  id: string;
  key: string;
  label: string;
  view: CameraView;
}

const p = (lat: number, lon: number): [number, number] => project(lat, lon);

const [smX, smY] = p(45.4342, 12.3390);
const [riX, riY] = p(45.4380, 12.3358);
const [saX, saY] = p(45.4310, 12.3352);
const [acX, acY] = p(45.4317, 12.3289);
const [slX, slY] = p(45.4404, 12.3210);
const [mkX, mkY] = p(45.4390, 12.3352);
const [giX, giY] = p(45.4285, 12.3350);
const [arX, arY] = p(45.4346, 12.3498);
const [ovX, ovY] = p(45.4358, 12.3340);

export const PRESETS: readonly CameraPreset[] = [
  { id: 'overview', key: '1', label: 'Overview', view: { x: ovX, y: ovY, h: 12, distance: 2350, tilt: 36, bearing: 18 } },
  { id: 'san-marco', key: '2', label: 'San Marco', view: { x: smX, y: smY, h: 14, distance: 340, tilt: 28, bearing: 325 } },
  { id: 'rialto', key: '3', label: 'Rialto', view: { x: riX, y: riY, h: 8, distance: 230, tilt: 30, bearing: 28 } },
  { id: 'salute', key: '4', label: 'Salute & Bacino', view: { x: saX, y: saY, h: 12, distance: 420, tilt: 24, bearing: 35 } },
  { id: 'accademia', key: '5', label: 'Accademia', view: { x: acX, y: acY, h: 8, distance: 280, tilt: 32, bearing: 55 } },
  { id: 'santa-lucia', key: '6', label: 'Santa Lucia', view: { x: slX, y: slY, h: 8, distance: 460, tilt: 34, bearing: 115 } },
  { id: 'market', key: '7', label: 'Rialto Market', view: { x: mkX, y: mkY, h: 6, distance: 195, tilt: 34, bearing: 290 } },
  { id: 'giudecca', key: '8', label: 'Giudecca', view: { x: giX, y: giY, h: 10, distance: 680, tilt: 26, bearing: 12 } },
  { id: 'arsenale', key: '9', label: 'Arsenale', view: { x: arX, y: arY, h: 8, distance: 480, tilt: 34, bearing: 340 } },
];

export function presetById(id: string | null | undefined): CameraPreset {
  return PRESETS.find((pr) => pr.id === id) ?? PRESETS[1]; // Open on San Marco & Bacino panoramic view!
}
