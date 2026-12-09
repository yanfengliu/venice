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

/** The head of the cascade loop in three.js's `shadowmap_pars_fragment` chunk (`getSunShadow`). */
const CASCADE_LOOP_HEAD = 'for ( int i = SUN_LIGHT_CASCADES - 1; i >= 0; i -- ) {';
/** Opens the chunk once its cascade loop is unrolled, so the change is made only once. */
const UNROLLED_MARK = '// venice: sun shadow cascades unrolled (src/render/sun-shadow.ts)\n';

/**
 * `chunk` with the sun shadow's cascade loop written out as one block per cascade, in the loop's own
 * order, each with its own constant `i` and the loop's body word for word, so every fragment computes
 * exactly what the loop computed.
 *
 * On the owner's GPU (Apple M5 through ANGLE's Metal backend) the loop was not unrolled, and a loop that
 * samples the shadow map is slow there: at peak load over San Marco it took half of every frame's GPU
 * time (25 to 28 ms at 1.5 pixels per CSS pixel on a 5K window, 13 ms written out). Throws if the chunk
 * no longer has the loop as expected, so a change in three.js cannot quietly bring the cost back.
 */
export function unrollSunShadowCascades(chunk: string): string {
  const count = /#define SUN_LIGHT_CASCADES (\d+)/.exec(chunk);
  const at = chunk.indexOf(CASCADE_LOOP_HEAD);
  if (!count || at < 0 || chunk.indexOf(CASCADE_LOOP_HEAD, at + 1) >= 0) {
    throw new Error('sun shadow chunk: expected one cascade loop and its SUN_LIGHT_CASCADES');
  }
  const open = at + CASCADE_LOOP_HEAD.length - 1;
  let depth = 0;
  let close = -1;
  for (let k = open; k < chunk.length && close < 0; k += 1) {
    if (chunk[k] === '{') depth += 1;
    else if (chunk[k] === '}') {
      depth -= 1;
      if (depth === 0) close = k;
    }
  }
  const body = close > open ? chunk.slice(open + 1, close) : '';
  // Written out, a body that jumped out of the loop or changed `i` would no longer mean what it meant
  if (!body.includes('[ cascadeOffset + i ]') || /\b(break|continue|return)\b|\bi\s*(\+\+|--|[-+*/]?=[^=])/.test(body)) {
    throw new Error('sun shadow chunk: the cascade loop body is not one that can be written out');
  }
  const blocks: string[] = [];
  for (let i = Number(count[1]) - 1; i >= 0; i -= 1) blocks.push(`{ const int i = ${i};${body}}`);
  return chunk.slice(0, at) + blocks.join('\n') + chunk.slice(close + 1);
}

/** Writes the sun shadow's cascade loop out in three.js's shader chunks (once; later calls do nothing). */
export function unrollSunShadowChunk(): void {
  const chunk = THREE.ShaderChunk.shadowmap_pars_fragment;
  if (chunk.startsWith(UNROLLED_MARK)) return;
  THREE.ShaderChunk.shadowmap_pars_fragment = UNROLLED_MARK + unrollSunShadowCascades(chunk);
}

/** SunLight shadow whose cascades cover `view`'s visible ground instead of its whole near-to-far range. */
export class GroundFitSunShadow extends SunLightShadow {
  /** The depth range the cascades cover after the latest fit. */
  readonly range: ShadowRange = { near: 0, far: 0 };
  /** Ground size of one shadow texel in each cascade after the latest fit, metres. */
  readonly texelM: [number, number] = [0, 0];
  private readonly view: THREE.PerspectiveCamera;
  private readonly fit = new THREE.PerspectiveCamera();

  /**
   * `view` is the camera the player looks through; the cascades follow it whichever pass asks for shadows.
   * Every program compiled after this takes the shadow with the cascade loop written out.
   */
  constructor(view: THREE.PerspectiveCamera) {
    super();
    this.view = view;
    unrollSunShadowChunk();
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
