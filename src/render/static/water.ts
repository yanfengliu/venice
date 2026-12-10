// Venetian lagoon water. One tileable wave tile sampled at five unrelated scales and headings
// gives the ripple normals; a screen-space wake map, drawn from one small footprint per boat,
// gives the Kelvin arms, propeller wash and wake waves; a planar mirror pass gives the reflections
// of sky, palazzi, bridges and boats; and the sun's cascade shadows fall on the water as they do
// on the city. The water body is lit like any other surface, so canals in shade read darker than
// the open sunlit lagoon and the whole lagoon dims by itself at dusk.
//
// An earlier version computed seven octaves of procedural noise and looped over every wake for
// every water pixel. That one shader took about half of the frame on a Retina display.

import * as THREE from 'three';
import type { TideSim } from '../../sim/water/tide.ts';
import { compileAhead, withoutObjects } from '../compile.ts';

export const MAX_WAKES = 84;

export interface WakeEmitter {
  x: number;
  y: number;
  /** Unit forward heading in map coords (+x east, +y north). */
  dx: number;
  dy: number;
  /** Wake trail length/spread scale in metres. */
  radius: number;
  /** Normalized intensity 0..1 from vessel wake energy. */
  intensity: number;
}

/** A wake is drawn from this far ahead of its emitter... */
export const WAKE_LEAD_M = 2.2;
/** ...to this many radii astern. */
export const WAKE_TRAIL_PER_RADIUS = 3.6;

// Kelvin arm geometry, shared by the wake shader and by the footprint that must enclose it.
const ARM_OFFSET_M = 1.15;
const ARM_SLOPE = 0.355; // tan of the 19.5 degree Kelvin half-angle
const ARM_WOBBLE_M = 0.4;
const ARM_WOBBLE_SLOPE = 0.04;
const ARM_WIDTH_M = 1.05;
const ARM_WIDTH_SLOPE = 0.05;
const FOOTPRINT_HALF_WIDTH_M = 3.7;
const FOOTPRINT_HALF_WIDTH_SLOPE = 0.485;

/** Outer edge of a wake's visible foam `along` metres astern: arm centre, its widest wobble and 2.2 arm widths. */
export function wakeArmReach(along: number): number {
  const a = Math.max(0, along);
  const width = Math.max(ARM_WIDTH_M, ARM_WIDTH_M - 0.2 + ARM_WIDTH_SLOPE * a);
  return ARM_OFFSET_M + ARM_SLOPE * a + 0.5 * (ARM_WOBBLE_M + ARM_WOBBLE_SLOPE * a) + 2.2 * width;
}

/** Half-width of the footprint drawn for a wake `along` metres astern. */
export function wakeFootprintHalfWidth(along: number): number {
  return FOOTPRINT_HALF_WIDTH_M + FOOTPRINT_HALF_WIDTH_SLOPE * Math.max(0, along);
}

export interface WaterLayer {
  mesh: THREE.Mesh;
  /** One instanced footprint per active wake, drawn into the screen-space wake map. */
  wakeMesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  update(
    seconds: number,
    tide: TideSim,
    day: number,
    golden: number,
    haze: number,
    fogColor: THREE.Color,
    fogDensity: number,
    wakes?: readonly WakeEmitter[],
  ): void;
  renderReflection(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    hiddenObjects?: readonly THREE.Object3D[],
    stationaryStride?: number,
  ): { calls: number; triangles: number };
  /** Draw this frame's wakes into the wake map the water samples. Call before the main scene render. */
  renderWakes(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): { calls: number; triangles: number };
  /**
   * Starts compiling the programs of the water's own passes, the wake map's and those `scene` is mirrored
   * with, and resolves when they are ready. Draws nothing. `hiddenObjects` is what renderReflection will be
   * told to hide: the mirror never draws it, so nothing is compiled for it.
   */
  compileAsync(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    hiddenObjects?: readonly THREE.Object3D[],
  ): Promise<void>;
  resize(width: number, height: number): void;
  dispose(): void;
}

const f = (n: number): string => n.toFixed(5);

/**
 * Five samples of the wave tile. `tile` is its size on the water in metres, `angle` its heading,
 * `slope` its share of the surface slope, and the rest says how it drifts with wind and current.
 * The two 13 m layers run against each other so the ripples shimmer instead of sliding.
 */
const WAVE_LAYERS = [
  { tile: 131.0, angle: 0.31, slope: 0.05, driftAngle: 0.0, drift: 0.35, current: 0.75 },
  { tile: 47.0, angle: 1.92, slope: 0.08, driftAngle: 0.44, drift: 0.5, current: 0.6 },
  { tile: 13.0, angle: 3.77, slope: 0.2, driftAngle: -0.35, drift: 0.55, current: 0.5 },
  { tile: 13.9, angle: 5.19, slope: 0.2, driftAngle: 2.8, drift: 0.3, current: 0.5 },
  { tile: 4.7, angle: 0.94, slope: 0.17, driftAngle: 0.6, drift: 0.8, current: 0.4 },
] as const;

const WAVE_TILE = 256;
let waveTileData: Uint8Array<ArrayBuffer> | null = null;

/**
 * The wave tile: slope in red and green, height in blue, an unrelated break-up noise in alpha.
 * It is a sum of plane waves with whole wave numbers, so it repeats without a seam; some of the
 * waves are ridged so that crests are sharper than troughs.
 */
function waveTile(): Uint8Array<ArrayBuffer> {
  if (waveTileData) return waveTileData;
  const n = WAVE_TILE;
  const height = new Float32Array(n * n);
  const breakup = new Float32Array(n * n);
  let seed = 0x2f6e2b1;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const sx = new Float32Array(n);
  const cx = new Float32Array(n);
  const sy = new Float32Array(n);
  const cy = new Float32Array(n);
  const tau = Math.PI * 2;
  const addWaves = (field: Float32Array, count: number, kMin: number, kMax: number, falloff: number, ridgedShare: number): void => {
    for (let w = 0; w < count; w += 1) {
      const mag = kMin + (kMax - kMin) * rand();
      const heading = rand() * tau;
      let i = Math.round(Math.cos(heading) * mag);
      const j = Math.round(Math.sin(heading) * mag);
      if (i === 0 && j === 0) i = 1;
      const amp = Math.pow(Math.hypot(i, j), -falloff);
      const phase = rand() * tau;
      const ridged = rand() < ridgedShare;
      for (let x = 0; x < n; x += 1) {
        const a = (tau * i * x) / n + phase;
        sx[x] = Math.sin(a);
        cx[x] = Math.cos(a);
      }
      for (let y = 0; y < n; y += 1) {
        const b = (tau * j * y) / n;
        sy[y] = Math.sin(b);
        cy[y] = Math.cos(b);
      }
      for (let y = 0; y < n; y += 1) {
        const sb = sy[y];
        const cb = cy[y];
        const row = y * n;
        if (ridged) {
          for (let x = 0; x < n; x += 1) {
            const v = sx[x] * cb + cx[x] * sb;
            field[row + x] += amp * (1 - 2 * (v < 0 ? -v : v));
          }
        } else {
          for (let x = 0; x < n; x += 1) field[row + x] += amp * (sx[x] * cb + cx[x] * sb);
        }
      }
    }
  };
  addWaves(height, 34, 2, 15, 1.1, 0.45);
  addWaves(breakup, 14, 3, 13, 0.8, 0);

  const range = (field: Float32Array): [number, number] => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < field.length; k += 1) {
      if (field[k] < lo) lo = field[k];
      if (field[k] > hi) hi = field[k];
    }
    return [lo, hi];
  };
  const [hLo, hHi] = range(height);
  const [bLo, bHi] = range(breakup);
  const gx = new Float32Array(n * n);
  const gy = new Float32Array(n * n);
  let sumSq = 0;
  for (let y = 0; y < n; y += 1) {
    const up = ((y + 1) % n) * n;
    const down = ((y + n - 1) % n) * n;
    for (let x = 0; x < n; x += 1) {
      const k = y * n + x;
      gx[k] = height[y * n + ((x + 1) % n)] - height[y * n + ((x + n - 1) % n)];
      gy[k] = height[up + x] - height[down + x];
      sumSq += gx[k] * gx[k] + gy[k] * gy[k];
    }
  }
  // Three standard deviations of slope fill the byte range; the few steeper texels clamp.
  const slopeScale = 1 / (3 * Math.sqrt(sumSq / (2 * n * n)));
  const data = new Uint8Array(n * n * 4);
  const byte = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));
  for (let k = 0; k < n * n; k += 1) {
    data[k * 4] = byte(gx[k] * slopeScale * 0.5 + 0.5);
    data[k * 4 + 1] = byte(gy[k] * slopeScale * 0.5 + 0.5);
    data[k * 4 + 2] = byte((height[k] - hLo) / (hHi - hLo));
    data[k * 4 + 3] = byte((breakup[k] - bLo) / (bHi - bLo));
  }
  waveTileData = data;
  return data;
}

const waveLayerGlsl = WAVE_LAYERS.map((l, i) => {
  const c = Math.cos(l.angle);
  const s = Math.sin(l.angle);
  const rot = `mat2(${f(c)}, ${f(s)}, ${f(-s)}, ${f(c)})`;
  const scroll = `uScroll[${i >> 1}].${i % 2 === 0 ? 'xy' : 'zw'}`;
  // A slope read from a rotated tile turns back by the transpose, which is what `vector * matrix` does.
  return `
    vec4 w${i} = texture2D(uWaveTex, ${rot} * p * ${f(1 / l.tile)} + ${scroll});
    grad += ((w${i}.rg - 0.5) * ${rot}) * ${f(l.slope * 2)};`;
}).join('');

const WATER_VERT = /* glsl */ `
  #include <common>
  #include <shadowmap_pars_vertex>
  uniform mat4 uTextureMatrix;
  varying vec3 vWorldPos;
  varying vec4 vMirrorCoord;
  varying vec4 vClipPos;
  void main() {
    vec3 transformedNormal = normalMatrix * normal;
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vec4 mvPosition = viewMatrix * worldPosition;
    vWorldPos = worldPosition.xyz;
    vMirrorCoord = uTextureMatrix * worldPosition;
    gl_Position = projectionMatrix * mvPosition;
    vClipPos = gl_Position;
    #include <shadowmap_vertex>
  }
`;

const WATER_FRAG = /* glsl */ `
  precision highp float;
  #include <common>
  #include <bsdfs>
  #include <lights_pars_begin>
  #include <shadowmap_pars_fragment>
  #include <shadowmask_pars_fragment>

  uniform vec4 uScroll[3];
  uniform float uWaveHeight;
  uniform float uDay;
  uniform float uHaze;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform sampler2D uWaveTex;
  uniform sampler2D uWakeMap;
  uniform sampler2D uReflectionMap;
  uniform float uHasReflection;

  varying vec3 vWorldPos;
  varying vec4 vMirrorCoord;
  varying vec4 vClipPos;

  void main() {
    // Map coordinates: x east, y north (map y = -world z)
    vec2 p = vec2(vWorldPos.x, -vWorldPos.z);
    vec3 toCam = cameraPosition - vWorldPos;
    float camDist = length(toCam);
    vec3 V = toCam / max(camDist, 0.001);

    // Ripple slope from the wave tile; mip-mapping fades each layer out as it shrinks below a pixel.
    // The broad layers never shrink that far, and from high above they would show as a weave
    // that no lagoon has, so the whole slope eases off with distance.
    float far = smoothstep(90.0, 900.0, camDist);
    vec2 grad = vec2(0.0);
    ${waveLayerGlsl}
    float slopeScale = (0.72 + uWaveHeight * 2.45) * mix(1.0, 0.45, far);

    // Wakes: foam in red, the push each wake wave gives the normal in green and blue
    vec4 wake = texture2D(uWakeMap, vClipPos.xy / vClipPos.w * 0.5 + 0.5);
    vec3 N = normalize(vec3(-grad.x * slopeScale + wake.g, 1.0, grad.y * slopeScale + wake.b));

    float chop = w2.b * 0.35 + w3.b * 0.3 + w4.b * 0.35;
    float foamNoise = w3.a;
    // Silt drifts through the lagoon in plumes a kilometre or two across
    float silt = 0.5 + 0.2 * sin(dot(p, vec2(0.0031, 0.0017)) + 1.3) + 0.17 * sin(dot(p, vec2(-0.0013, 0.0041)) + 4.1) + 0.13 * sin(dot(p, vec2(0.0057, -0.0029)) + 2.2);
    silt = clamp(silt + (w2.a - 0.5) * 0.14 * (1.0 - far), 0.0, 1.0);

    // The sun (or moon) and sky exactly as the stage lights the city with them
    vec3 sunColor = vec3(0.0);
    vec3 L = vec3(0.0, 1.0, 0.0);
    #if NUM_SUN_LIGHTS > 0
      sunColor = sunLights[0].color;
      L = transformDirectionByInverseViewMatrix(sunLights[0].direction, viewMatrix);
    #elif NUM_DIR_LIGHTS > 0
      sunColor = directionalLights[0].color;
      L = transformDirectionByInverseViewMatrix(directionalLights[0].direction, viewMatrix);
    #endif
    vec3 skyColor = vec3(0.45, 0.6, 0.8) * uDay;
    #if NUM_HEMI_LIGHTS > 0
      skyColor = hemisphereLights[0].skyColor;
    #endif
    float lit = getShadowMask();
    vec3 irradiance = sunColor * (max(L.y, 0.0) * lit) + skyColor;

    // Turbid lagoon water scatters jade green: darker and greener in the sheltered canals,
    // paler and bluer over the open shoals, brighter through thin wave crests
    float open = smoothstep(0.15, 0.92, clamp(length(p) / 2500.0, 0.0, 1.0));
    vec3 canal = mix(vec3(0.024, 0.070, 0.050), vec3(0.040, 0.100, 0.070), silt);
    vec3 lagoon = mix(vec3(0.030, 0.108, 0.094), vec3(0.056, 0.150, 0.124), silt);
    vec3 albedo = mix(canal, lagoon, open) * (1.0 + 0.35 * smoothstep(0.55, 0.9, chop) * (1.0 - far));
    vec3 body = albedo * irradiance * RECIPROCAL_PI;

    float ndv = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = 0.03 + 0.97 * pow(1.0 - ndv, 5.0);

    // Mirror pass: the real sky, palazzi, bridges, boats and night lanterns, bent by the ripples.
    // Its alpha is 1 on architecture and 0 on sky.
    vec3 R = reflect(-V, N);
    vec3 refl = skyColor * mix(0.6, 0.35, clamp(R.y, 0.0, 1.0));
    float arch = 0.0;
    float solid = 0.0;
    float nightFactor = clamp(1.0 - uDay * 1.1, 0.0, 1.0);
    if (uHasReflection > 0.5 && vMirrorCoord.w > 0.001) {
      vec2 reflUv = vMirrorCoord.xy / vMirrorCoord.w;
      float edgeFade =
        smoothstep(0.0, 0.035, reflUv.x) * (1.0 - smoothstep(0.965, 1.0, reflUv.x)) *
        smoothstep(0.0, 0.035, reflUv.y) * (1.0 - smoothstep(0.965, 1.0, reflUv.y));
      float distScale = clamp(12.0 / max(camDist, 16.0), 0.015, 0.082);
      float chopFactor = 0.72 + uWaveHeight * 2.2;
      vec2 perturb = vec2(N.x * 0.52, N.z * 1.08) * distScale * chopFactor * edgeFade;
      vec2 sampleUv = clamp(reflUv + perturb, vec2(0.002), vec2(0.998));
      // Three taps stretch the reflection down the screen the way ripples smear it
      float blurY = (0.0020 + uWaveHeight * 0.0058) * edgeFade;
      vec4 tap0 = texture2D(uReflectionMap, sampleUv);
      vec4 tap1 = texture2D(uReflectionMap, clamp(sampleUv + vec2(0.0, blurY), vec2(0.002), vec2(0.998)));
      vec4 tap2 = texture2D(uReflectionMap, clamp(sampleUv - vec2(0.0, blurY), vec2(0.002), vec2(0.998)));
      vec4 mirror = tap0 * 0.5 + (tap1 + tap2) * 0.25;
      arch = smoothstep(0.08, 0.62, mirror.a) * edgeFade;
      // Along the outline of a reflection a sample is part wall and part sky, and by day the sky is far
      // brighter than a shaded wall. Counted as wall, such a sample showed the sky undimmed and with a wall's
      // stronger reflection, which drew a bright blue line around every reflected building. By day only a
      // sample that is nearly all wall counts as wall; at night, when the sky is dark, thin lanterns and masts
      // still do.
      solid = mix(smoothstep(0.72, 0.98, mirror.a) * edgeFade, arch, smoothstep(0.55, 1.0, nightFactor));
      // The stage draws its sky about three times brighter than the fill light it gives the city.
      // Seen steeply, the mirrored sky is brought down to that fill so shaded canals stay green
      // and not sky blue; toward grazing angles it rises to the drawn sky so far water meets the horizon.
      float skyMatch = mix(mix(0.4, 1.0, smoothstep(0.08, 0.55, fresnel)), 1.0, solid);
      // The sun's own disc would mirror as blocky blobs at this resolution; the glitter below draws it instead.
      // The ripples stop bending the mirror toward the screen edges (edgeFade), so no sample leaves it.
      refl = min(mirror.rgb, vec3(6.0)) * skyMatch;
    }
    // Calm canal water shows bright facades a little more readily than Fresnel alone would
    float reflectance = mix(fresnel, clamp(mix(0.05, 0.9, pow(1.0 - ndv, 3.0)), 0.0, 0.9), solid);
    vec3 color = mix(body, refl, reflectance);

    // Lit windows and lanterns shimmer on the night canals
    float reflLum = dot(refl, vec3(0.2126, 0.7152, 0.0722));
    color += refl * (smoothstep(0.18, 0.75, reflLum) * nightFactor * arch * 1.2);

    // Sun and moon glitter. Close by, single ripples flash as they tilt through the mirror angle.
    // Far away those ripples are smaller than a pixel and what is left is their average: a smooth
    // bright path under the light, as wide as the ripples are steep (a Beckmann lobe on flat water).
    vec3 H = normalize(L + V);
    float ndh = max(dot(N, H), 0.0);
    float sparkle = pow(ndh, mix(420.0, 160.0, clamp(uWaveHeight * 2.4, 0.0, 0.85))) * 0.72 * (1.0 - far);
    float hy2 = max(H.y * H.y, 0.0001);
    float rough2 = 0.012 + uWaveHeight * 0.09;
    float lobe = exp(-(1.0 - hy2) / (hy2 * rough2)) / (PI * rough2 * hy2 * hy2);
    float facetFresnel = 0.03 + 0.97 * pow(1.0 - clamp(dot(V, H), 0.0, 1.0), 5.0);
    float path = lobe * facetFresnel * far / (4.0 * max(V.y, 0.1));
    color += sunColor * ((sparkle + path) * lit * (1.0 - uHaze * 0.72) * smoothstep(0.0, 0.08, L.y));

    // White aerated foam from wakes and from brisk Bora chop, lit like the water around it
    float windChop = smoothstep(0.16, 0.34, uWaveHeight) * smoothstep(0.62, 0.92, chop) * smoothstep(0.45, 0.82, foamNoise) * 0.42;
    float foam = clamp(wake.r + windChop, 0.0, 0.86);
    color = mix(color, vec3(0.80, 0.84, 0.84) * irradiance * RECIPROCAL_PI, foam);

    // Same exponential-squared haze as the scene fog
    float fogFactor = 1.0 - exp(-pow(camDist * uFogDensity, 2.0));
    color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));
    gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
  }
`;

const WAKE_VERT = /* glsl */ `
  attribute vec4 aWake; // map x, map y, radius, intensity
  attribute vec2 aDir; // unit heading, map coords
  uniform float uWaterY;
  varying vec2 vLocal;
  varying vec3 vWake;
  varying vec2 vSide;
  varying vec2 vMapPos;
  void main() {
    float trailLen = aWake.z * ${f(WAKE_TRAIL_PER_RADIUS)};
    float along = mix(-${f(WAKE_LEAD_M)}, trailLen, position.x);
    float across = position.y * (${f(FOOTPRINT_HALF_WIDTH_M)} + ${f(FOOTPRINT_HALF_WIDTH_SLOPE)} * max(along, 0.0));
    vec2 side = vec2(aDir.y, -aDir.x);
    vec2 mapPos = aWake.xy - aDir * along + side * across;
    vLocal = vec2(along, across);
    vWake = vec3(aWake.z, aWake.w, trailLen);
    vSide = side;
    vMapPos = mapPos;
    gl_Position = projectionMatrix * viewMatrix * vec4(mapPos.x, uWaterY, -mapPos.y, 1.0);
  }
`;

const WAKE_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uWaveTex;
  uniform float uTime;
  varying vec2 vLocal;
  varying vec3 vWake;
  varying vec2 vSide;
  varying vec2 vMapPos;
  void main() {
    float along = vLocal.x; // metres astern of the emitter
    float across = abs(vLocal.y);
    float radius = vWake.x;
    float trailLen = vWake.z;
    float foamNoise = texture2D(uWaveTex, vMapPos * 0.11 + vec2(uTime * 0.021, -uTime * 0.017)).a;
    float decay = exp(-max(0.0, along) / max(5.5, radius * 1.55)) * smoothstep(-${f(WAKE_LEAD_M)}, ${f(WAKE_LEAD_M)}, along);
    decay *= 1.0 - smoothstep(trailLen * 0.82, trailLen, along);
    // Diverging Kelvin arms at the 19.5 degree half-angle, wandering a little with the chop
    float armWobble = (foamNoise - 0.5) * (${f(ARM_WOBBLE_M)} + along * ${f(ARM_WOBBLE_SLOPE)});
    float armOffset = ${f(ARM_OFFSET_M)} + max(0.0, along) * ${f(ARM_SLOPE)} + armWobble;
    float dArm = (across - armOffset) / max(${f(ARM_WIDTH_M)}, ${f(ARM_WIDTH_M - 0.2)} + along * ${f(ARM_WIDTH_SLOPE)});
    float armBand = exp(-dArm * dArm);
    // Frothy propeller wash straight astern, broken into lace
    float dWash = across / max(1.3, radius * 0.15);
    float sternWash = exp(-dWash * dWash) * exp(-max(0.0, along) / max(4.2, radius * 0.95));
    float lacyBreak = smoothstep(0.22, 0.78, foamNoise * 0.78 + decay * 0.45);
    float pattern = (armBand * 0.82 + sternWash * 0.74) * decay * vWake.y;
    float foam = pattern * (0.38 + 0.52 * lacyBreak);
    float wave = sin(along * 1.15 - across * 1.75 - uTime * 5.0 + foamNoise * 1.8) * pattern;
    vec2 outward = vSide * sign(vLocal.y);
    gl_FragColor = vec4(foam, outward.x * wave * 0.44, -outward.y * wave * 0.44, pattern);
  }
`;

export function createWaterLayer(): WaterLayer {
  const waveTex = new THREE.DataTexture(waveTile(), WAVE_TILE, WAVE_TILE, THREE.RGBAFormat, THREE.UnsignedByteType);
  waveTex.wrapS = THREE.RepeatWrapping;
  waveTex.wrapT = THREE.RepeatWrapping;
  waveTex.minFilter = THREE.LinearMipmapLinearFilter;
  waveTex.magFilter = THREE.LinearFilter;
  waveTex.generateMipmaps = true;
  waveTex.anisotropy = 8;
  waveTex.colorSpace = THREE.NoColorSpace;
  waveTex.needsUpdate = true;

  // Half-resolution linear HDR planar reflection target (flat ground/stencil slabs hidden in reflection pass)
  let rtWidth = 640;
  let rtHeight = 360;
  const reflectionRT = new THREE.WebGLRenderTarget(rtWidth, rtHeight, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
  });

  // Screen-space wake map: additive, signed, so it needs a float target
  let wakeWidth = 640;
  let wakeHeight = 360;
  const wakeRT = new THREE.WebGLRenderTarget(wakeWidth, wakeHeight, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  let wakeMapEmpty = false;

  const textureMatrix = new THREE.Matrix4();
  const mirrorCamera = new THREE.PerspectiveCamera();
  const camWorldPos = new THREE.Vector3();
  const rotMat = new THREE.Matrix4();
  const lookAtPos = new THREE.Vector3();
  const camUp = new THREE.Vector3();
  const mirrorTarget = new THREE.Vector3();
  // Cuts what is under the water out of its mirror (see renderReflection); set to the waterline before each use
  const waterline = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const waterlinePlanes = [waterline];
  const prevClearColor = new THREE.Color();
  const drawingSize = new THREE.Vector2();
  const savedVis: boolean[] = [];
  const scroll: THREE.Vector4[] = [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()];
  const scrollUv = new Float64Array(WAVE_LAYERS.length * 2);
  let lastSeconds = Number.NaN;
  let reflFrameCount = 0;
  let lastReflKey = '';
  let lastWaterY = Number.NaN;
  let lastDay = Number.NaN;
  let lastGolden = Number.NaN;
  let lastHaze = Number.NaN;
  let curGolden = 0;

  const sharedTime = { value: 0 };
  const material = new THREE.ShaderMaterial({
    vertexShader: WATER_VERT,
    fragmentShader: WATER_FRAG,
    transparent: false,
    depthWrite: true,
    polygonOffset: false,
    lights: true,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.lights),
      uTime: sharedTime,
      uScroll: { value: scroll },
      uWaveHeight: { value: 0.08 },
      uDay: { value: 1 },
      uHaze: { value: 0 },
      uFogColor: { value: new THREE.Color(0xb8cde0) },
      uFogDensity: { value: 0.00005 },
      uWaveTex: { value: waveTex },
      uWakeMap: { value: wakeRT.texture },
      uReflectionMap: { value: reflectionRT.texture },
      uTextureMatrix: { value: textureMatrix },
      uHasReflection: { value: 0 },
    },
  });

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(36_000, 36_000, 1, 1), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.35;
  mesh.renderOrder = 5;
  mesh.receiveShadow = true;
  mesh.name = 'venice-lagoon-water';

  // One footprint per wake: x runs 0..1 from the lead to the end of the trail, y runs -1..1 across it
  const wakeGeometry = new THREE.InstancedBufferGeometry();
  wakeGeometry.setAttribute('position', new THREE.Float32BufferAttribute([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0], 3));
  wakeGeometry.setIndex([0, 1, 2, 0, 2, 3]);
  const wakeAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_WAKES * 4), 4);
  const wakeDirAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_WAKES * 2), 2);
  wakeAttr.setUsage(THREE.DynamicDrawUsage);
  wakeDirAttr.setUsage(THREE.DynamicDrawUsage);
  wakeGeometry.setAttribute('aWake', wakeAttr);
  wakeGeometry.setAttribute('aDir', wakeDirAttr);
  wakeGeometry.instanceCount = 0;
  const wakeMaterial = new THREE.ShaderMaterial({
    vertexShader: WAKE_VERT,
    fragmentShader: WAKE_FRAG,
    side: THREE.DoubleSide,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    uniforms: {
      uWaveTex: { value: waveTex },
      uTime: sharedTime,
      uWaterY: { value: 0.35 },
    },
  });
  const wakeMesh = new THREE.Mesh(wakeGeometry, wakeMaterial);
  // Never culled and never bounded: every active wake is drawn wherever it is on the lagoon
  wakeMesh.frustumCulled = false;
  wakeMesh.name = 'venice-wake-footprints';
  const wakeScene = new THREE.Scene();
  wakeScene.add(wakeMesh);

  const syncTargetSize = (w: number, h: number): void => {
    const nextW = Math.max(256, Math.min(640, Math.round(w * 0.36)));
    const nextH = Math.max(144, Math.min(360, Math.round(h * 0.36)));
    if (nextW !== rtWidth || nextH !== rtHeight) {
      rtWidth = nextW;
      rtHeight = nextH;
      reflectionRT.setSize(rtWidth, rtHeight);
      lastReflKey = '';
    }
    const scale = Math.min(0.5, 1600 / Math.max(1, w));
    const nextWakeW = Math.max(256, Math.round(w * scale));
    const nextWakeH = Math.max(144, Math.round(h * scale));
    if (nextWakeW !== wakeWidth || nextWakeH !== wakeHeight) {
      wakeWidth = nextWakeW;
      wakeHeight = nextWakeH;
      wakeRT.setSize(wakeWidth, wakeHeight);
      wakeMapEmpty = false;
    }
  };

  return {
    mesh,
    wakeMesh,
    resize(width, height): void {
      syncTargetSize(width, height);
    },
    compileAsync(renderer, scene, camera, hiddenObjects = []): Promise<void> {
      const prevRT = renderer.getRenderTarget();
      const prevClipping = renderer.clippingPlanes;
      return compileAhead(renderer, () => {
        try {
          renderer.setRenderTarget(wakeRT);
          renderer.compile(wakeScene, camera);
          // The mirror draws the scene with the waterline plane, which gives its materials programs of their
          // own, and without the water and what renderReflection is told to hide, which it does not draw
          renderer.setRenderTarget(reflectionRT);
          renderer.clippingPlanes = waterlinePlanes;
          withoutObjects([mesh, ...hiddenObjects], () => renderer.compile(scene, camera));
        } finally {
          renderer.clippingPlanes = prevClipping;
          renderer.setRenderTarget(prevRT);
        }
      });
    },
    renderWakes(renderer, camera): { calls: number; triangles: number } {
      renderer.getDrawingBufferSize(drawingSize);
      if (drawingSize.x > 0 && drawingSize.y > 0) syncTargetSize(drawingSize.x, drawingSize.y);
      const count = wakeGeometry.instanceCount;
      if (count === 0 && wakeMapEmpty) return { calls: 0, triangles: 0 };

      const prevRT = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      renderer.getClearColor(prevClearColor);
      const prevClearAlpha = renderer.getClearAlpha();
      // A render with no shadow lights would still clear the pending shadow refresh; keep it for the main pass
      const shadowDue = renderer.shadowMap.needsUpdate;

      renderer.autoClear = true;
      renderer.setRenderTarget(wakeRT);
      renderer.setClearColor(0x000000, 0);
      renderer.render(wakeScene, camera);
      const calls = renderer.info.render.calls;
      const triangles = renderer.info.render.triangles;

      renderer.shadowMap.needsUpdate = shadowDue;
      renderer.setRenderTarget(prevRT);
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.autoClear = prevAutoClear;
      wakeMapEmpty = count === 0;
      return { calls, triangles };
    },
    renderReflection(renderer, scene, camera, hiddenObjects = [], stationaryStride = 2): { calls: number; triangles: number } {
      renderer.getDrawingBufferSize(drawingSize);
      if (drawingSize.x > 0 && drawingSize.y > 0) {
        syncTargetSize(drawingSize.x, drawingSize.y);
      }

      const waterY = mesh.position.y;
      camera.updateMatrixWorld();
      camWorldPos.setFromMatrixPosition(camera.matrixWorld);
      if (camWorldPos.y <= waterY + 0.05) {
        material.uniforms.uHasReflection.value = 0;
        return { calls: 0, triangles: 0 };
      }

      // Immediate 1:1 refresh whenever camera, tide, or lighting changes; adaptive cadence when stationary
      // (wave normals, wakes, and reflection ripple distortion still animate every frame!)
      const m = camera.matrixWorld.elements;
      const camKey = `${Math.round(m[12] * 20)},${Math.round(m[13] * 20)},${Math.round(m[14] * 20)},${Math.round(m[8] * 2000)},${Math.round(m[9] * 2000)},${Math.round(m[10] * 2000)}`;
      const curDay = material.uniforms.uDay.value as number;
      const curHaze = material.uniforms.uHaze.value as number;
      const dirty =
        camKey !== lastReflKey ||
        !(Math.abs(waterY - lastWaterY) < 0.002) ||
        !(Math.abs(curDay - lastDay) < 0.004) ||
        !(Math.abs(curGolden - lastGolden) < 0.004) ||
        !(Math.abs(curHaze - lastHaze) < 0.004) ||
        material.uniforms.uHasReflection.value === 0;
      reflFrameCount += 1;
      const stride = Math.max(1, stationaryStride);
      if (!dirty && reflFrameCount % stride !== 0) {
        return { calls: 0, triangles: 0 };
      }
      lastReflKey = camKey;
      lastWaterY = waterY;
      lastDay = curDay;
      lastGolden = curGolden;
      lastHaze = curHaze;

      rotMat.extractRotation(camera.matrixWorld);
      lookAtPos.set(0, 0, -1).applyMatrix4(rotMat).add(camWorldPos);
      camUp.set(0, 1, 0).applyMatrix4(rotMat);

      mirrorCamera.position.set(camWorldPos.x, 2 * waterY - camWorldPos.y, camWorldPos.z);
      mirrorTarget.set(lookAtPos.x, 2 * waterY - lookAtPos.y, lookAtPos.z);
      mirrorCamera.up.set(camUp.x, -camUp.y, camUp.z);
      mirrorCamera.fov = camera.fov;
      mirrorCamera.aspect = camera.aspect;
      mirrorCamera.near = camera.near;
      mirrorCamera.far = camera.far;
      mirrorCamera.lookAt(mirrorTarget);
      mirrorCamera.updateMatrixWorld(true);
      mirrorCamera.projectionMatrix.copy(camera.projectionMatrix);

      // Projective UV matrix
      textureMatrix.set(
        0.5, 0.0, 0.0, 0.5,
        0.0, 0.5, 0.0, 0.5,
        0.0, 0.0, 0.5, 0.5,
        0.0, 0.0, 0.0, 1.0,
      );
      textureMatrix.multiply(mirrorCamera.projectionMatrix);
      textureMatrix.multiply(mirrorCamera.matrixWorldInverse);

      // Nothing under the water may show in its mirror: submerged quay walls, piles and hulls stand between
      // the mirror camera, under the water, and what it mirrors. A clipping plane just under the waterline
      // drops them pixel by pixel. An oblique near plane in the projection did the same, but it had the GPU
      // clip every quay wall and pile that crosses the waterline, 2 to 2.4 ms of every frame while the camera
      // moved over the whole city; the plane costs one test per pixel of this small target.
      waterline.constant = -(waterY - 0.04);

      const prevWaterVis = mesh.visible;
      mesh.visible = false;
      savedVis.length = hiddenObjects.length;
      for (let i = 0; i < hiddenObjects.length; i += 1) {
        savedVis[i] = hiddenObjects[i].visible;
        hiddenObjects[i].visible = false;
      }

      const prevRT = renderer.getRenderTarget();
      const prevXr = renderer.xr.enabled;
      const prevAutoClear = renderer.autoClear;
      renderer.getClearColor(prevClearColor);
      const prevClearAlpha = renderer.getClearAlpha();
      // The sun's shadow cascades are fitted to whichever camera renders them. Leave the refresh to
      // the main pass, so they fit the real view and not this mirrored one.
      const shadowDue = renderer.shadowMap.needsUpdate;
      const shadowAuto = renderer.shadowMap.autoUpdate;
      renderer.shadowMap.needsUpdate = false;
      renderer.shadowMap.autoUpdate = false;

      renderer.xr.enabled = false;
      renderer.autoClear = true;
      renderer.setRenderTarget(reflectionRT);
      renderer.setClearColor(0x000000, 0);
      renderer.state.buffers.depth.setMask(true);
      renderer.state.buffers.stencil.setMask(0xff);
      const prevClipping = renderer.clippingPlanes;
      renderer.clippingPlanes = waterlinePlanes;
      renderer.render(scene, mirrorCamera);
      renderer.clippingPlanes = prevClipping;
      const calls = renderer.info.render.calls;
      const triangles = renderer.info.render.triangles;

      renderer.shadowMap.needsUpdate = shadowDue;
      renderer.shadowMap.autoUpdate = shadowAuto;
      renderer.setRenderTarget(prevRT);
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.autoClear = prevAutoClear;
      renderer.xr.enabled = prevXr;

      mesh.visible = prevWaterVis;
      for (let i = 0; i < hiddenObjects.length; i += 1) {
        hiddenObjects[i].visible = savedVis[i];
      }
      material.uniforms.uHasReflection.value = 1;
      return { calls, triangles };
    },
    update(seconds, tide, day, golden, haze, fogColor, fogDensity, wakes): void {
      mesh.position.y = tide.lagoonLevelM;
      mesh.updateMatrixWorld();
      wakeMaterial.uniforms.uWaterY.value = tide.lagoonLevelM;
      sharedTime.value = seconds;
      material.uniforms.uWaveHeight.value = tide.waveHeightM;
      material.uniforms.uDay.value = day;
      material.uniforms.uHaze.value = haze;
      material.uniforms.uFogColor.value.copy(fogColor);
      material.uniforms.uFogDensity.value = fogDensity;
      curGolden = golden;

      // Each wave layer drifts with the tidal current and the wind. The drift is integrated, so a
      // wind shift turns the ripples gradually and a pause freezes them.
      const elapsed = seconds - lastSeconds;
      lastSeconds = seconds;
      const dt = elapsed > 0 && elapsed < 2 ? elapsed : 0;
      if (dt > 0) {
        const [cx, cy] = tide.currentVector();
        const windX = Math.sin(tide.weather.windFromRad) * tide.weather.windSpeedMs;
        const windY = Math.cos(tide.weather.windFromRad) * tide.weather.windSpeedMs;
        const windLen = Math.hypot(windX, windY);
        const wdx = windLen > 0.05 ? windX / windLen : 0.68;
        const wdy = windLen > 0.05 ? windY / windLen : -0.73;
        const gust = 0.6 + Math.min(windLen, 14) * 0.08;
        for (let i = 0; i < WAVE_LAYERS.length; i += 1) {
          const l = WAVE_LAYERS[i];
          const ca = Math.cos(l.driftAngle);
          const sa = Math.sin(l.driftAngle);
          const vx = cx * l.current + (wdx * ca - wdy * sa) * l.drift * gust;
          const vy = cy * l.current + (wdx * sa + wdy * ca) * l.drift * gust;
          const c = Math.cos(l.angle);
          const s = Math.sin(l.angle);
          const u = scrollUv[i * 2] - ((c * vx - s * vy) / l.tile) * dt;
          const v = scrollUv[i * 2 + 1] - ((s * vx + c * vy) / l.tile) * dt;
          scrollUv[i * 2] = u - Math.floor(u);
          scrollUv[i * 2 + 1] = v - Math.floor(v);
        }
        scroll[0].set(scrollUv[0], scrollUv[1], scrollUv[2], scrollUv[3]);
        scroll[1].set(scrollUv[4], scrollUv[5], scrollUv[6], scrollUv[7]);
        scroll[2].set(scrollUv[8], scrollUv[9], 0, 0);
      }

      // Every active wake gets a footprint; nothing is clustered, bounded or dropped by position
      let active = 0;
      if (wakes) {
        for (let i = 0; i < wakes.length && active < MAX_WAKES; i += 1) {
          const w = wakes[i];
          if (w.intensity <= 0.001) continue;
          wakeAttr.setXYZW(active, w.x, w.y, w.radius, w.intensity);
          wakeDirAttr.setXY(active, w.dx, w.dy);
          active += 1;
        }
      }
      wakeGeometry.instanceCount = active;
      wakeAttr.needsUpdate = true;
      wakeDirAttr.needsUpdate = true;
    },
    dispose(): void {
      reflectionRT.dispose();
      wakeRT.dispose();
      waveTex.dispose();
      mesh.geometry.dispose();
      material.dispose();
      wakeGeometry.dispose();
      wakeMaterial.dispose();
    },
  };
}
