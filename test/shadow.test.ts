// The sun's shadow cascades must cover whatever the camera can see, at every zoom and tilt the
// player can reach. Checked by brute force over view rays, with no GPU: the cascade the shader
// would pick for a point has to contain that point.

import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { SunLight } from 'three/addons/lights/SunLight.js';
import { describe, expect, it } from 'vitest';
import { PRESETS } from '../src/app/presets.ts';
import { CAMERA_LIMITS, placeCamera, type CameraView } from '../src/render/camera.ts';
import {
  GroundFitSunShadow,
  SHADOW_MAX_DISTANCE_M,
  SHADOW_MIN_REACH_M,
  SHADOW_REACH_PER_FOCUS,
  SHADOW_SCENE_FLOOR_M,
  SHADOW_SCENE_TOP_M,
  unrollSunShadowCascades,
  unrollSunShadowChunk,
  visibleShadowRange,
} from '../src/render/sun-shadow.ts';

/** The sun shadow chunk as the renderer has it before any shadow is made (the bundle strips its comments). */
const BUILT_CHUNK = THREE.ShaderChunk.shadowmap_pars_fragment;

const CASCADE_SIZE = 2048;
const ASPECTS = [2560 / 1440, 1470 / 956, 1280 / 720, 1.0, 21 / 9];
/** Sun and moon directions (east, up, -north), from a grazing dawn sun to a high summer noon. */
const LIGHTS: [number, number, number][] = [
  [0.4, 0.6, -0.5],
  [-0.9, 0.11, 0.2],
  [0.2, 0.96, 0.1],
  [0.7, 0.3, 0.65],
  [-0.55, 0.74, 0.39],
];

interface Rig {
  camera: THREE.PerspectiveCamera;
  sun: SunLight;
  shadow: GroundFitSunShadow;
}

function rig(view: CameraView, aspect: number, light: [number, number, number]): Rig {
  const camera = new THREE.PerspectiveCamera(42, aspect, 3.0, 20_000);
  placeCamera(camera, { h: 0, ...view });
  camera.updateMatrixWorld();
  const sun = new SunLight(0xffffff, 1);
  sun.position.set(light[0], light[1], light[2]).normalize();
  sun.updateMatrixWorld();
  const shadow = new GroundFitSunShadow(camera);
  shadow.mapSize.set(CASCADE_SIZE, CASCADE_SIZE);
  shadow.radius = 1.25;
  sun.shadow = shadow;
  shadow.updateMatrices(sun);
  return { camera, sun, shadow };
}

/** Every reachable kind of view: the presets, then a sweep over the camera's whole zoom and tilt range. */
function views(): { name: string; view: CameraView }[] {
  const out = PRESETS.map((p) => ({ name: p.id, view: p.view }));
  const { minDistance, maxDistance, minTilt, maxTilt } = CAMERA_LIMITS;
  const spots: [number, number, number][] = [
    [250, -150, 4],
    [-2400, 1650, 0],
    [2800, -1900, 30],
  ];
  let n = 0;
  const distances: number[] = [];
  for (let d: number = minDistance; d < maxDistance; d *= 1.71) distances.push(d);
  distances.push(maxDistance);
  for (const distance of distances) {
    for (const tilt of [minTilt, 20, 33, 47, 62, 75, maxTilt]) {
      const [x, y, h] = spots[n % spots.length];
      const bearing = (n * 67) % 360;
      n += 1;
      out.push({ name: `d${Math.round(distance)} t${tilt} b${bearing}`, view: { x, y, h, distance, tilt, bearing } });
    }
  }
  return out;
}

const origin = new THREE.Vector3();
const dir = new THREE.Vector3();
const point = new THREE.Vector3();
const coord = new THREE.Vector4();

/**
 * Walk a grid of view rays (corners included) and call `visit` with each point where a ray meets
 * the horizontal plane at `height`, and that point's view depth.
 */
function eachVisiblePoint(camera: THREE.PerspectiveCamera, height: number, visit: (p: THREE.Vector3, depth: number) => void): void {
  origin.setFromMatrixPosition(camera.matrixWorld);
  const forward = new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld);
  const steps = 16;
  for (let iy = 0; iy <= steps; iy += 1) {
    for (let ix = 0; ix <= steps; ix += 1) {
      dir.set((ix / steps) * 2 - 1, (iy / steps) * 2 - 1, 0.5).unproject(camera).sub(origin).normalize();
      if (Math.abs(dir.y) < 1e-9) continue;
      const t = (height - origin.y) / dir.y;
      if (!(t > 0)) continue;
      point.copy(origin).addScaledVector(dir, t);
      visit(point, t * dir.dot(forward));
    }
  }
}

describe("the sun's fitted shadow cascades", () => {
  it('start no farther than the nearest thing the camera can see, and reach the visible ground', () => {
    for (const { name, view } of views()) {
      for (const aspect of ASPECTS) {
        const { camera, shadow } = rig(view, aspect, LIGHTS[0]);
        const { near, far } = shadow.range;
        expect(near, `${name}: shadows start in front of the camera`).toBeGreaterThanOrEqual(camera.near);
        expect(far, `${name}: the range is not empty`).toBeGreaterThan(near);
        expect(far, `${name}: shadows stop at the shadow distance`).toBeLessThanOrEqual(SHADOW_MAX_DISTANCE_M * 1.13);

        // Nothing as low as the tallest tower is nearer than the first cascade's start
        let nearest = Infinity;
        eachVisiblePoint(camera, SHADOW_SCENE_TOP_M, (_p, depth) => {
          if (origin.y > SHADOW_SCENE_TOP_M) nearest = Math.min(nearest, depth);
        });
        // (nothing nearer than the camera's own near plane is drawn at all)
        nearest = origin.y <= SHADOW_SCENE_TOP_M ? camera.near : Math.max(nearest, camera.near);
        expect(near, `${name} @${aspect.toFixed(2)}: the first cascade starts before the nearest tower top`).toBeLessThanOrEqual(nearest + 1e-6);

        // The ground on screen is inside the range, out to a fixed multiple of the distance to the
        // ground the camera looks at, or to the shadow distance
        let farthestGround = 0;
        let anySky = false;
        eachVisiblePoint(camera, SHADOW_SCENE_FLOOR_M, (_p, depth) => {
          farthestGround = Math.max(farthestGround, depth);
        });
        origin.setFromMatrixPosition(camera.matrixWorld);
        for (const [x, y] of [[-1, 1], [1, 1], [0, 1]] as const) {
          dir.set(x, y, 0.5).unproject(camera).sub(origin);
          if (dir.y >= 0) anySky = true;
        }
        const forward = new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld);
        const focus = (origin.y - SHADOW_SCENE_FLOOR_M) / -forward.y;
        const promised = Math.min(SHADOW_MAX_DISTANCE_M, Math.max(SHADOW_MIN_REACH_M, focus * SHADOW_REACH_PER_FOCUS), anySky ? Infinity : farthestGround);
        expect(far, `${name} @${aspect.toFixed(2)}: shadows reach the visible ground`).toBeGreaterThanOrEqual(promised - 1e-6);
      }
    }
  });

  it('put every visible point inside the cascade the shader picks for it, whatever the sun angle', () => {
    let checked = 0;
    const outside: string[] = [];
    for (const { name, view } of views()) {
      for (const light of LIGHTS) {
        const aspect = ASPECTS[checked % ASPECTS.length];
        const { camera, shadow } = rig(view, aspect, light);
        const inset = (Math.ceil(shadow.radius) + 1) / CASCADE_SIZE;
        // (begin, end, fade start) view depths, exactly as the renderer hands them to the shader
        const cascades = (shadow as unknown as { _cascadeData: THREE.Vector4[] })._cascadeData;
        expect(cascades.length).toBe(2);
        expect(cascades[1].y, `${name}: the last cascade ends at the fitted far distance`).toBeCloseTo(shadow.range.far, 6);
        expect(cascades[1].x, `${name}: the cascades overlap where they blend`).toBeLessThan(cascades[0].y);

        for (const height of [SHADOW_SCENE_FLOOR_M, 0, 18, SHADOW_SCENE_TOP_M]) {
          eachVisiblePoint(camera, height, (p, depth) => {
            for (let i = 1; i >= 0; i -= 1) {
              if (!(depth >= cascades[i].x && depth < cascades[i].y)) continue;
              // The receiver is looked up a normal offset above itself
              for (const lift of [0, shadow.normalBias]) {
                coord.set(p.x, p.y + lift, p.z, 1).applyMatrix4(shadow.getMatrix(i));
                const inTile =
                  coord.x >= (i + inset) / 2 - 1e-6 &&
                  coord.x <= (i + 1 - inset) / 2 + 1e-6 &&
                  coord.y >= inset - 1e-6 &&
                  coord.y <= 1 - inset + 1e-6 &&
                  coord.z >= 0 &&
                  coord.z <= 1;
                if (!inTile && outside.length < 8) {
                  outside.push(`${name} sun(${light.join(',')}) h=${height} depth=${depth.toFixed(1)} cascade ${i} -> atlas (${coord.x.toFixed(4)}, ${coord.y.toFixed(4)}, ${coord.z.toFixed(4)})`);
                }
                checked += 1;
              }
            }
          });
        }
      }
    }
    expect(outside, 'visible points that fall outside the cascade the shader picks for them').toEqual([]);
    expect(checked, 'the sweep exercised both cascades many times').toBeGreaterThan(50_000);
  });

  it('keep shadows sharp at every preset and cover the whole overview', () => {
    for (const preset of PRESETS) {
      const { camera, shadow } = rig(preset.view, 2560 / 1440, LIGHTS[0]);
      const [fine, coarse] = shadow.texelM;
      // About three screen pixels at the focus on a 1440-pixel-high view
      expect(fine, `${preset.id}: fine cascade texel`).toBeLessThanOrEqual(preset.view.distance * 0.0016);
      expect(coarse, `${preset.id}: coarse cascade texel`).toBeGreaterThanOrEqual(fine);
      expect(coarse, `${preset.id}: coarse cascade texel`).toBeLessThanOrEqual(preset.view.distance * 0.0045);
      // Offsets follow the texel size, so contact shadows stay attached at every zoom
      expect(shadow.normalBias, `${preset.id}: normal offset`).toBeLessThanOrEqual(fine);
      const depthRange = shadow.getCamera(1).far - shadow.getCamera(1).near;
      expect(-shadow.bias * depthRange, `${preset.id}: depth offset in metres`).toBeLessThanOrEqual(coarse);
      expect(camera.far).toBe(20_000);
    }
    // The first defect this guards: from the overview nothing in the city had a shadow
    const overview = rig(PRESETS[0].view, 2560 / 1440, LIGHTS[0]);
    let farthestGround = 0;
    eachVisiblePoint(overview.camera, 0, (_p, depth) => {
      farthestGround = Math.max(farthestGround, depth);
    });
    expect(farthestGround).toBeGreaterThan(1850);
    expect(overview.shadow.range.far, 'every piece of ground in the overview is inside the shadow range').toBeGreaterThanOrEqual(farthestGround);
  });

  it('hold the fitted range still while the camera eases to rest', () => {
    const base = PRESETS[1].view;
    const camera = new THREE.PerspectiveCamera(42, 2560 / 1440, 3.0, 20_000);
    const seen = new Set<string>();
    // The last tenth of a glide: distance and tilt creep by fractions of a percent
    for (let i = 0; i < 200; i += 1) {
      const k = 1 + 0.004 * Math.exp(-i / 30);
      placeCamera(camera, { h: 0, ...base, distance: base.distance * k, tilt: base.tilt * (2 - k) });
      camera.updateMatrixWorld();
      const r = visibleShadowRange(camera);
      seen.add(`${r.near.toFixed(6)}/${r.far.toFixed(6)}`);
    }
    expect(seen.size, 'the range moves in a few steps, not every frame').toBeLessThanOrEqual(3);
    // Panning and orbiting leave it alone entirely
    const fixed = new Set<string>();
    for (let i = 0; i < 60; i += 1) {
      placeCamera(camera, { h: 0, ...base, x: base.x + i * 7.3, y: base.y - i * 3.1, bearing: (base.bearing + i * 6) % 360 });
      camera.updateMatrixWorld();
      const r = visibleShadowRange(camera);
      fixed.add(`${r.near.toFixed(6)}/${r.far.toFixed(6)}`);
    }
    expect(fixed.size, 'pan and orbit do not change the range').toBe(1);
  });
});

/** The sun shadow chunk as three.js ships it, read from the package itself. */
function shippedShadowChunk(): string {
  const file = readFileSync(new URL('../node_modules/three/src/renderers/shaders/ShaderChunk/shadowmap_pars_fragment.glsl.js', import.meta.url), 'utf8');
  return file.slice(file.indexOf('`') + 1, file.lastIndexOf('`'));
}

describe("the sun shadow's lookup in the shaders", () => {
  // The cascade loop is the one thing changed. It is matched here by its indentation, independently of how
  // sun-shadow.ts finds the end of it by counting braces.
  const LOOP = /\t\t\tfor \( int i = SUN_LIGHT_CASCADES - 1; i >= 0; i -- \) \{([\s\S]*?)\n\t\t\t\}\n/;

  it('writes the cascade loop out far cascade first, each block with its own constant index and the body word for word', () => {
    const shipped = shippedShadowChunk();
    const loop = LOOP.exec(shipped);
    expect(loop, 'three.js still ships the cascade loop this is written against').not.toBeNull();
    expect(shipped).toContain('#define SUN_LIGHT_CASCADES 2');
    const body = `${loop![1]}\n\t\t\t`;
    const expected = shipped.replace(LOOP, () => `\t\t\t{ const int i = 1;${body}}\n{ const int i = 0;${body}}\n`);
    expect(unrollSunShadowCascades(shipped)).toBe(expected);
    expect(expected).not.toMatch(/for \( int i = SUN_LIGHT_CASCADES/);
    // Each block still reads its cascade's bounds and matrix through the loop's own index expressions
    expect(expected.match(/sunShadowCascade\[ cascadeOffset \+ i \]/g)).toHaveLength(2);
    expect(expected.match(/sunShadowMatrix\[ cascadeOffset \+ i \]/g)).toHaveLength(2);
  });

  it('is in three.js before any program is built once the sun casts a shadow, and only once', () => {
    expect(BUILT_CHUNK, 'the chunk as the bundle has it, before any shadow was made').toMatch(/for \( int i = SUN_LIGHT_CASCADES - 1; i >= 0; i -- \) \{/);
    const camera = new THREE.PerspectiveCamera(42, 2560 / 1440, 3, 20_000);
    // The renderer builds programs from this chunk; making the shadow is what changes it
    new GroundFitSunShadow(camera);
    const after = THREE.ShaderChunk.shadowmap_pars_fragment;
    const unrolled = unrollSunShadowCascades(BUILT_CHUNK);
    expect(after.endsWith(unrolled)).toBe(true);
    expect(after.slice(0, after.length - unrolled.length), 'one comment line marks the change').toMatch(/^\/\/[^\n]*\n$/);
    expect(after).not.toMatch(/for \( int i = SUN_LIGHT_CASCADES/);
    expect(after.indexOf('{ const int i = 1;')).toBeLessThan(after.indexOf('{ const int i = 0;'));
    new GroundFitSunShadow(camera);
    unrollSunShadowChunk();
    expect(THREE.ShaderChunk.shadowmap_pars_fragment).toBe(after);
  });

  it('refuses a chunk whose loop it cannot write out exactly', () => {
    const shipped = shippedShadowChunk();
    expect(() => unrollSunShadowCascades(shipped.replace('for ( int i = SUN_LIGHT_CASCADES - 1; i >= 0; i -- ) {', 'for ( int i = 0; i < SUN_LIGHT_CASCADES; i ++ ) {'))).toThrow();
    expect(() => unrollSunShadowCascades(shipped.replace('#define SUN_LIGHT_CASCADES 2', ''))).toThrow();
    expect(() => unrollSunShadowCascades(shipped.replace('vec4 cascade = sunShadowCascade', 'if ( viewDepth < 0.0 ) break;\n\t\t\t\tvec4 cascade = sunShadowCascade'))).toThrow();
    expect(() => unrollSunShadowCascades(shipped.replace('vec4 cascade = sunShadowCascade', 'i -= 1;\n\t\t\t\tvec4 cascade = sunShadowCascade'))).toThrow();
  });
});
