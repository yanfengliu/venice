// The sun's shadow: two cascades in one atlas, fitted to the part of the city the camera can see.
//
// three.js fits a SunLight's cascades between the view camera's near plane and a fixed shadow
// distance. A map camera orbits high above its subject, so that spends the first cascade on empty
// air and stops the second one short of the far districts. Here the cascades start at the first
// depth where the view can hold anything as low as the tallest tower and end where the view's
// upper edge meets the lagoon, so both maps are spent on what is on screen at every zoom.

import * as THREE from 'three';
import { SunLightShadow } from 'three/addons/lights/SunLightShadow.js';

/** Nothing in the city stands higher (Campanile di San Marco, 98.6 m, plus a margin). */
export const SHADOW_SCENE_TOP_M = 104;
/** Nothing that takes a shadow lies lower (the lagoon at its lowest tide, plus a margin). */
export const SHADOW_SCENE_FLOOR_M = -2;
/** Shadows are never drawn farther from the camera than this. */
export const SHADOW_MAX_DISTANCE_M = 8000;
/**
 * When the horizon is in view, shadows reach this many times the distance to the ground the camera
 * looks at. Reaching farther spreads the same texels over more ground and blurs the shadows at the focus.
 */
export const SHADOW_REACH_PER_FOCUS = 4;
export const SHADOW_MIN_REACH_M = 700;
/**
 * The fitted range moves in steps of this ratio. While the camera eases to rest its height and
 * tilt keep changing by tiny amounts; a range that followed them exactly would rescale the shadow
 * texel grid every frame and make every shadow edge crawl.
 */
const RANGE_STEP = 2 ** (1 / 6);
const LOG_RANGE_STEP = Math.log(RANGE_STEP);

/** Receiver offset along its normal, in texels of the fine cascade: hides the staircase on sunlit slopes. */
const NORMAL_BIAS_TEXELS = 0.75;
/** Depth offset in texels of the coarse cascade, for the few two-sided casters that shade themselves. */
const DEPTH_BIAS_TEXELS = 0.6;

export interface ShadowRange {
  /** View depth of the nearest thing that can take or cast a visible shadow, metres. */
  near: number;
  /** View depth beyond which no shadow is drawn, metres. */
  far: number;
}

/**
 * The span of view depth in which `camera` can see anything between the lagoon and the tallest
 * tower. `camera.matrixWorld` must be current.
 */
export function visibleShadowRange(camera: THREE.PerspectiveCamera, out: ShadowRange = { near: 0, far: 0 }): ShadowRange {
  const e = camera.matrixWorld.elements;
  const tanY = Math.tan((camera.fov * Math.PI) / 360) / camera.zoom;
  const tanX = tanY * camera.aspect;
  const eyeY = e[13];
  // Height gained per metre of view depth along the view axis, and along the lowest and highest
  // rays of the view pyramid (its corners, whatever the camera's roll)
  const axis = -e[9];
  const spread = Math.abs(e[1]) * tanX + Math.abs(e[5]) * tanY;
  const lowest = axis - spread;
  const highest = axis + spread;

  let near = camera.near;
  if (eyeY > SHADOW_SCENE_TOP_M && lowest < 0) {
    near = Math.max(near, ((eyeY - SHADOW_SCENE_TOP_M) / -lowest) * 0.98);
  }
  const drop = eyeY - SHADOW_SCENE_FLOOR_M;
  const focus = axis < 0 && drop > 0 ? drop / -axis : Infinity;
  const reach = Math.min(SHADOW_MAX_DISTANCE_M, Math.max(SHADOW_MIN_REACH_M, focus * SHADOW_REACH_PER_FOCUS));
  let far = highest < 0 && drop > 0 ? (drop / -highest) * 1.02 : Infinity;
  far = Math.min(far, reach);

  near = Math.max(camera.near, Math.exp(Math.floor(Math.log(near) / LOG_RANGE_STEP) * LOG_RANGE_STEP));
  far = Math.exp(Math.ceil(Math.log(far) / LOG_RANGE_STEP - 1e-9) * LOG_RANGE_STEP);
  out.near = near;
  out.far = Math.max(far, near * RANGE_STEP);
  return out;
}

/** SunLight shadow whose cascades cover `view`'s visible ground instead of its whole near-to-far range. */
export class GroundFitSunShadow extends SunLightShadow {
  /** The depth range the cascades cover after the latest fit. */
  readonly range: ShadowRange = { near: 0, far: 0 };
  /** Ground size of one shadow texel in each cascade after the latest fit, metres. */
  readonly texelM: [number, number] = [0, 0];
  private readonly view: THREE.PerspectiveCamera;
  private readonly fit = new THREE.PerspectiveCamera();

  /** `view` is the camera the player looks through; the cascades follow it whichever pass asks for shadows. */
  constructor(view: THREE.PerspectiveCamera) {
    super();
    this.view = view;
  }

  override updateMatrices(light: THREE.Light): void {
    const view = this.view;
    view.updateMatrixWorld();
    const range = visibleShadowRange(view, this.range);

    // The library fits its cascades to the camera it is handed, from that camera's near plane to
    // the shadow camera's far plane. Hand it the player's view cut down to the visible range.
    const fit = this.fit;
    fit.fov = view.fov;
    fit.zoom = view.zoom;
    fit.aspect = view.aspect;
    fit.near = range.near;
    fit.far = range.far;
    fit.updateProjectionMatrix();
    fit.matrixWorld.copy(view.matrixWorld);
    this.camera.far = range.far;
    super.updateMatrices(light, fit);

    const tile = this.mapSize.x - 2 * (Math.ceil(this.radius) + 1);
    for (let i = 0; i < 2; i += 1) {
      const cascade = this.getCamera(i);
      this.texelM[i] = (cascade.right - cascade.left) / tile;
    }
    // Both offsets follow the texel size so shadows stay attached at every zoom
    const coarse = this.getCamera(1);
    this.normalBias = this.texelM[0] * NORMAL_BIAS_TEXELS;
    this.bias = -(this.texelM[1] * DEPTH_BIAS_TEXELS) / (coarse.far - coarse.near);
  }
}
