// Living Venetian Lagoon water shader: half-resolution planar canal reflections mirroring real
// palazzi, landmarks, bridges, lanterns and boats onto the tide plane with oblique near-plane
// clipping, non-periodic domain-warped 7-octave FBM capillary ripples advected by real tidal
// currents and Adriatic wind, turquoise-emerald lagoon turbidity & depth optics, dual-lobe GGX
// sun sparkle, FBM-broken Kelvin V-wakes, and shimmering nocturnal window/lantern reflections.

import * as THREE from 'three';
import type { TideSim } from '../../sim/water/tide.ts';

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

export interface WaterLayer {
  mesh: THREE.Mesh;
  setLinearOutput(enabled: boolean): void;
  update(
    seconds: number,
    tide: TideSim,
    sunDir: readonly [number, number, number],
    day: number,
    golden: number,
    haze: number,
    fogColor: THREE.Color,
    fogDensity: number,
    wakes?: readonly WakeEmitter[],
    exposure?: number,
  ): void;
  renderReflection(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    hiddenObjects?: readonly THREE.Object3D[],
    stationaryStride?: number,
  ): { calls: number; triangles: number };
  resize(width: number, height: number): void;
  dispose(): void;
}

const VERT = /* glsl */ `
  uniform mat4 uTextureMatrix;
  varying vec3 vWorldPos;
  varying vec4 vMirrorCoord;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vMirrorCoord = uTextureMatrix * wp;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FRAG = /* glsl */ `
  precision highp float;

  uniform float uTime;
  uniform vec2 uCurrent;
  uniform vec2 uWind;
  uniform float uWaveHeight;
  uniform vec3 uSunDir;
  uniform float uDay;
  uniform float uGolden;
  uniform float uHaze;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform sampler2D uReflectionMap;
  uniform float uHasReflection;
  uniform float uExposure;
  uniform float uLinearOutput;
  uniform vec4 uWakes[${MAX_WAKES}];
  uniform vec2 uWakeDirs[${MAX_WAKES}];
  uniform vec4 uWakeBounds;
  uniform vec4 uClusterBounds[4];
  uniform vec2 uClusterRange[4];

  varying vec3 vWorldPos;
  varying vec4 vMirrorCoord;

  // Fast scalar non-periodic Dave Hoskins hash — zero grid periodicity across tens of kilometres
  float hash21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  // Smooth quintic 2D value noise returning vec3(height, d/dx, d/dy)
  vec3 noise2D(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

    float a = hash21(i + vec2(0.0, 0.0));
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));

    float k1 = b - a;
    float k2 = c - a;
    float k3 = a - b - c + d;
    float val = a + k1 * u.x + k2 * u.y + k3 * u.x * u.y;
    vec2 grad = du * vec2(k1 + k3 * u.y, k2 + k3 * u.x);
    return vec3(val, grad);
  }

  // Exact Three.js ACES Filmic tone mapping + sRGB conversion for linear HalfFloat reflection RT
  vec3 acesFilmic(vec3 x) {
    const mat3 m1 = mat3(
      0.59719, 0.07600, 0.02840,
      0.35458, 0.90834, 0.13383,
      0.04823, 0.01566, 0.83777
    );
    const mat3 m2 = mat3(
      1.60475, -0.10208, -0.00327,
      -0.53108, 1.10813, -0.07276,
      -0.07367, -0.00605, 1.07602
    );
    vec3 v = m1 * max(x, vec3(0.0));
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return clamp(m2 * (a / b), 0.0, 1.0);
  }

  vec3 linearToSrgb(vec3 c) {
    vec3 s = max(c, vec3(0.0));
    return mix(s * 12.92, 1.055 * pow(s, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), s));
  }

  vec3 srgbToLinear(vec3 c) {
    return pow(max(c, vec3(0.0)), vec3(2.2));
  }

  // Orthonormal golden-angle-like rotations so successive octaves never align or tile
  const mat2 R1 = mat2( 0.8000, -0.6000,  0.6000,  0.8000);
  const mat2 R2 = mat2(-0.3420, -0.9397,  0.9397, -0.3420);
  const mat2 R3 = mat2( 0.5446,  0.8387, -0.8387,  0.5446);
  const mat2 R4 = mat2(-0.8829,  0.4695, -0.4695, -0.8829);
  const mat2 R5 = mat2( 0.2419, -0.9703,  0.9703,  0.2419);
  const mat2 R6 = mat2(-0.6820, -0.7314,  0.7314, -0.6820);

  // Domain-warped 7-octave Venetian lagoon wave height & analytical world-space gradient
  void waterField(vec2 p, float t, vec2 cur, vec2 wind, float amp, float camDist, out vec3 normalOut, out float chopVal, out float siltVal, out float foamNoiseOut) {
    float windLen = length(wind);
    vec2 wDir = windLen > 0.05 ? wind / windLen : vec2(0.68, -0.73);
    vec2 driftA = cur * 0.75 + wDir * (0.28 + windLen * 0.05);
    vec2 driftB = -cur * 0.35 + vec2(-wDir.y, wDir.x) * (0.22 + windLen * 0.03);

    vec2 grad = vec2(0.0);
    float hSum = 0.0;

    // Octave 1: broad ~42 m lagoon swell (also drives organic lagoon silt turbidity without extra taps)
    float f1 = 0.024;
    vec2 p1 = p * f1 - driftA * t * 0.085;
    vec3 n1 = noise2D(p1);
    float a1 = 0.28 / (1.0 + camDist * f1 * 0.0012);
    grad += n1.yz * (f1 * a1);
    hSum += n1.x * 0.30;

    // Domain warp from octave 1 breaks any residual straight wave fronts
    vec2 warp = (n1.yz - 0.15) * 2.1;

    // Octave 2: ~16 m cross-swell advected obliquely
    float f2 = 0.062;
    vec2 p2 = (R1 * (p + warp * 1.4)) * f2 + driftB * t * 0.14;
    vec3 n2 = noise2D(p2);
    float a2 = 0.24 / (1.0 + camDist * f2 * 0.0018);
    grad += (transpose(R1) * n2.yz) * (f2 * a2);
    hSum += n2.x * 0.25;
    siltVal = n1.x * 0.65 + n2.x * 0.35;

    // Octave 3: ~6.5 m energetic canal chop
    float f3 = 0.155;
    vec2 p3 = (R2 * (p - warp * 1.1)) * f3 - driftA * t * 0.32 + vec2(t * 0.24, -t * 0.17);
    vec3 n3 = noise2D(p3);
    float a3 = 0.22 / (1.0 + camDist * f3 * 0.0026);
    grad += (transpose(R2) * n3.yz) * (f3 * a3);
    hSum += n3.x * 0.20;

    // Octave 4: ~2.6 m wind ripples
    float f4 = 0.385;
    vec2 p4 = (R3 * (p + n2.yz * 1.8)) * f4 + driftB * t * 0.58 + vec2(-t * 0.42, t * 0.31);
    vec3 n4 = noise2D(p4);
    float a4 = 0.17 / (1.0 + camDist * f4 * 0.0038);
    grad += (transpose(R3) * n4.yz) * (f4 * a4);
    hSum += n4.x * 0.13;

    // Distance-adaptive high-frequency capillary octaves: crisp micro-ripples up close,
    // cleanly faded & skipped at mid/far lagoon distances where they are sub-pixel (zero seams!)
    float foamBase = n4.x;
    if (camDist < 900.0) {
      float f5 = 0.96;
      vec2 p5 = (R4 * p) * f5 - driftA * t * 1.15 + vec2(t * 0.78, t * 0.54);
      vec3 n5 = noise2D(p5);
      float w5 = 1.0 - smoothstep(620.0, 900.0, camDist);
      float a5 = (0.11 * w5) / (1.0 + camDist * f5 * 0.0055);
      grad += (transpose(R4) * n5.yz) * (f5 * a5);
      hSum += n5.x * (0.08 * w5);
      foamBase = mix(foamBase, n5.x, 0.65 * w5);

      if (camDist < 320.0) {
        float f6 = 2.35;
        vec2 p6 = (R5 * p) * f6 + driftB * t * 1.85 + vec2(-t * 1.12, -t * 0.89);
        vec3 n6 = noise2D(p6);
        float w6 = 1.0 - smoothstep(210.0, 320.0, camDist);
        float a6 = (0.068 * w6) / (1.0 + camDist * f6 * 0.0085);
        grad += (transpose(R5) * n6.yz) * (f6 * a6);
        foamBase = mix(foamBase, n6.x, 0.35 * w6);

        if (camDist < 140.0) {
          // Octave 7: ~1.1 m close-up Venetian canal capillary wavelet sheen
          float f7 = 5.40;
          vec2 p7 = (R6 * p) * f7 - driftA * t * 2.55 + vec2(t * 1.45, -t * 1.28);
          vec3 n7 = noise2D(p7);
          float w7 = 1.0 - smoothstep(85.0, 140.0, camDist);
          float a7 = (0.036 * w7) / (1.0 + camDist * f7 * 0.012);
          grad += (transpose(R6) * n7.yz) * (f7 * a7);
        }
      }
    }

    float slopeScale = (0.72 + amp * 2.45);
    // Map (x east, y north) gradient -> Three world (x, up, -y) normal
    normalOut = normalize(vec3(-grad.x * slopeScale, 1.0, grad.y * slopeScale));
    chopVal = hSum;
    foamNoiseOut = foamBase;
  }

  void main() {
    // Map world xz (note map y = -world.z)
    vec2 mapPos = vec2(vWorldPos.x, -vWorldPos.z);
    float camDist = length(cameraPosition - vWorldPos);

    vec3 N;
    float chopVal;
    float siltVal;
    float foamNoise;
    waterField(mapPos, uTime, uCurrent, uWind, uWaveHeight, camDist, N, chopVal, siltVal, foamNoise);

    // Dynamic directional Kelvin V-wakes accelerated by 4 tight spatial cluster AABBs:
    // skips empty Adriatic pixels AND distant city quadrants while NEVER clipping any active wake (F45).
    float foam = 0.0;
    if (mapPos.x >= uWakeBounds.x && mapPos.x <= uWakeBounds.z && mapPos.y >= uWakeBounds.y && mapPos.y <= uWakeBounds.w) {
      for (int c = 0; c < 4; c += 1) {
        vec4 cb = uClusterBounds[c];
        if (mapPos.x < cb.x || mapPos.x > cb.z || mapPos.y < cb.y || mapPos.y > cb.w) continue;
        int startIdx = int(uClusterRange[c].x + 0.5);
        int endIdx = int(uClusterRange[c].y + 0.5);
        for (int i = 0; i < ${MAX_WAKES}; i += 1) {
          if (i < startIdx) continue;
          if (i >= endIdx) break;
          vec4 wk = uWakes[i];
          if (wk.w <= 0.001) continue;
          vec2 d = mapPos - wk.xy;
          float trailLen = wk.z * 3.6;
          if (dot(d, d) > trailLen * trailLen) continue;
          vec2 fwd = uWakeDirs[i];
          vec2 side = vec2(fwd.y, -fwd.x);
          float along = -dot(d, fwd); // positive astern behind vessel
          if (along < -2.2 || along > trailLen) continue;
          float across = abs(dot(d, side));
          float decay = exp(-max(0.0, along) / max(5.5, wk.z * 1.55)) * smoothstep(-2.2, 2.2, along);
          // Diverging Kelvin V-arms at half-angle arctan(0.355) ~= 19.5 deg, perturbed organically
          float armWobble = (foamNoise - 0.5) * (0.4 + along * 0.04);
          float armOffset = 1.15 + max(0.0, along) * 0.355 + armWobble;
          float dArm = (across - armOffset) / max(1.05, 0.85 + along * 0.05);
          float armBand = exp(-dArm * dArm);
          // Turbulent frothy propeller wash astern broken into lacy bubbles
          float dWash = across / max(1.3, wk.z * 0.15);
          float sternWash = exp(-dWash * dWash) * exp(-max(0.0, along) / max(4.2, wk.z * 0.95));
          float lacyBreak = smoothstep(0.22, 0.78, foamNoise * 0.78 + decay * 0.45);
          float pattern = (armBand * 0.82 + sternWash * 0.74) * decay * wk.w;
          foam += pattern * (0.38 + 0.52 * lacyBreak);
          if (pattern > 0.01) {
            float wave = sin(along * 1.15 - across * 1.75 - uTime * 5.0 + foamNoise * 1.8) * pattern;
            vec2 outDir = side * sign(dot(d, side));
            N = normalize(N + vec3(outDir.x * wave * 0.44, 0.0, -outDir.y * wave * 0.44));
          }
        }
      }
    }

    vec3 V = normalize(cameraPosition - vWorldPos);
    float ndv = clamp(dot(N, V), 0.0, 1.0);
    // Physical water Schlick Fresnel (F0 = 0.025, smooth grazing sky reflectivity)
    float fresnel = 0.028 + 0.92 * pow(1.0 - ndv, 4.3);

    // Authentic Venetian Lagoon optical palette:
    // Sheltered emerald-olive-teal canals with organic silt scatter -> deeper Adriatic turquoise-blue outside
    float distCenter = clamp(length(mapPos) / 2500.0, 0.0, 1.0);
    vec3 canalDeep = vec3(0.036, 0.132, 0.138);
    vec3 canalSilt = vec3(0.068, 0.205, 0.186);
    vec3 canalCol = mix(canalDeep, canalSilt, clamp(siltVal * 0.85 + chopVal * 0.22, 0.0, 1.0));
    vec3 lagoonDeep = vec3(0.032, 0.145, 0.218);
    vec3 lagoonShoal = vec3(0.064, 0.238, 0.268);
    vec3 lagoonCol = mix(lagoonDeep, lagoonShoal, clamp(siltVal * 0.75 + 0.12, 0.0, 1.0));
    vec3 dayBase = mix(canalCol, lagoonCol, smoothstep(0.15, 0.92, distCenter));
    // Subtle sunlit subsurface scattering through wave crests
    float crestSSS = smoothstep(0.45, 0.88, chopVal) * uDay * (1.0 - uHaze * 0.6);
    dayBase += vec3(0.018, 0.062, 0.058) * crestSSS;
    vec3 nightBase = mix(vec3(0.013, 0.030, 0.056), vec3(0.022, 0.048, 0.082), clamp(siltVal * 0.7 + chopVal * 0.3, 0.0, 1.0));
    vec3 baseCol = mix(nightBase, dayBase, smoothstep(0.0, 1.0, uDay));

    // Sky reflection gradient using reflected ray elevation (zenith blue -> hazy horizon -> warm gold dusk)
    vec3 R = reflect(-V, N);
    float reflElev = clamp(R.y, 0.0, 1.0);
    vec3 dayZenith = vec3(0.24, 0.48, 0.76);
    vec3 dayHorizon = mix(vec3(0.68, 0.79, 0.87), vec3(0.78, 0.82, 0.85), uHaze * 0.8);
    vec3 daySky = mix(dayHorizon, dayZenith, pow(reflElev, 0.55));
    vec3 goldenZenith = vec3(0.42, 0.45, 0.62);
    vec3 goldenHorizon = vec3(0.98, 0.62, 0.34);
    vec3 goldenSky = mix(goldenHorizon, goldenZenith, pow(reflElev, 0.48));
    vec3 nightSky = mix(vec3(0.068, 0.105, 0.175), vec3(0.022, 0.040, 0.078), pow(reflElev, 0.55));
    vec3 skyRefl = mix(nightSky, daySky, uDay);
    skyRefl = mix(skyRefl, goldenSky, uGolden * 0.78);

    // Subtle warm terracotta/ochre ambient city bounce fallback when reflection pass is unavailable (headless tests)
    float cityProximity = exp(-distCenter * 2.1);
    vec3 palazzoBounce = mix(vec3(0.32, 0.24, 0.18), vec3(0.54, 0.34, 0.18), uGolden) * uDay;
    skyRefl = mix(skyRefl, palazzoBounce, cityProximity * (1.0 - reflElev) * (0.28 - 0.18 * uHasReflection));

    // Real half-resolution planar reflection of Venice architecture, bridges, domes, boats & night lanterns
    float nightFactor = clamp(1.0 - uDay * 1.1, 0.0, 1.0);
    float rippleSlope = smoothstep(0.035, 0.22, length(N.xz));
    vec3 reflScene = skyRefl;
    float reflMask = 0.0;
    vec3 nightReflShimmer = vec3(0.0);
    if (uHasReflection > 0.5 && vMirrorCoord.w > 0.001) {
      vec2 reflUv = vMirrorCoord.xy / vMirrorCoord.w;
      float edgeFade =
        smoothstep(0.0, 0.035, reflUv.x) * (1.0 - smoothstep(0.965, 1.0, reflUv.x)) *
        smoothstep(0.0, 0.035, reflUv.y) * (1.0 - smoothstep(0.965, 1.0, reflUv.y));
      // Anisotropic vertical-biased canal wave distortion matching real Venetian lagoon water ripples
      float distScale = clamp(12.0 / max(camDist, 16.0), 0.015, 0.082);
      float chopFactor = 0.72 + uWaveHeight * 2.2;
      vec2 perturb = vec2(N.x * 0.52, N.z * 1.08) * distScale * chopFactor * edgeFade;
      vec2 sampleUv = clamp(reflUv + perturb, vec2(0.002), vec2(0.998));
      // 3-tap vertical ripple softener eliminates half-res aliasing on reflected palazzo windows
      float blurY = (0.0020 + uWaveHeight * 0.0058) * edgeFade;
      vec4 tap0 = texture2D(uReflectionMap, sampleUv);
      vec4 tap1 = texture2D(uReflectionMap, clamp(sampleUv + vec2(0.0, blurY), vec2(0.002), vec2(0.998)));
      vec4 tap2 = texture2D(uReflectionMap, clamp(sampleUv - vec2(0.0, blurY), vec2(0.002), vec2(0.998)));
      vec4 reflTex = tap0 * 0.50 + (tap1 + tap2) * 0.25;
      reflMask = smoothstep(0.08, 0.62, reflTex.a) * edgeFade;
      // Un-premultiply linear HDR radiance to eliminate dark silhouette halos on sky/building edges
      vec3 reflLinear = reflTex.rgb / max(reflTex.a, 0.08);
      if (uLinearOutput > 0.5) {
        // Stay in true linear HDR so final AgX composite + nocturnal bloom apply identically to land & water reflections!
        reflScene = mix(reflLinear, reflLinear * vec3(0.76, 0.90, 0.86), 0.24 * uDay);
        float reflLum = dot(reflLinear, vec3(0.2126, 0.7152, 0.0722));
        nightReflShimmer =
          reflLinear * smoothstep(0.18, 0.75, reflLum) * nightFactor * (0.62 + 0.38 * rippleSlope) * reflMask * 1.18;
      } else {
        vec3 reflSrgb = linearToSrgb(acesFilmic(reflLinear * uExposure));
        reflScene = mix(reflSrgb, reflSrgb * vec3(0.84, 0.93, 0.90), 0.26 * uDay);
        float reflLum = dot(reflSrgb, vec3(0.299, 0.587, 0.114));
        nightReflShimmer =
          reflSrgb * smoothstep(0.20, 0.68, reflLum) * nightFactor * (0.62 + 0.38 * rippleSlope) * reflMask * 1.22;
      }
    }

    // Blend sky + real planar architecture reflections with calm-canal Fresnel response:
    // preserves deep emerald canals looking steeply down while clearly mirroring palazzi, bridges & boats at Canaletto angles
    float calmFactor = 1.0 - clamp(uWaveHeight * 1.05, 0.0, 0.34);
    float archFresnel = clamp(mix(0.24, 0.88, pow(1.0 - ndv, 1.85)) * calmFactor, 0.20, 0.88);
    float envBlend = mix(clamp(fresnel * 0.86, 0.0, 0.88), archFresnel, reflMask);

    // Organic moonlight glint + subtle nocturnal ambient canal warmth (real reflected lanterns dominate when enabled)
    float nightGlow = exp(-distCenter * 1.35) * nightFactor;
    vec3 Lmoon = normalize(vec3(-0.55, 0.72, 0.42));
    vec3 Hmoon = normalize(Lmoon + V);
    float moonSpec = (pow(max(dot(N, Hmoon), 0.0), 140.0) * 0.48 + pow(max(dot(N, Hmoon), 0.0), 18.0) * 0.06) * nightFactor * (1.0 - uHaze * 0.6);
    float lanternBand = smoothstep(0.42, 0.86, foamNoise) * (0.35 + 0.65 * rippleSlope);
    float fallbackGlow = 1.0 - 0.72 * uHasReflection;

    // Dual-lobe GGX-like sun specular: crisp dancing micro-sparkles + soft broad solar sheen (NEVER a grid!)
    vec3 L = normalize(vec3(uSunDir.x, max(0.03, uSunDir.z), -uSunDir.y));
    vec3 H = normalize(L + V);
    float ndh = max(dot(N, H), 0.0);
    float sunVis = smoothstep(-0.02, 0.15, uSunDir.z) * (1.0 - uHaze * 0.72);
    float tightPow = mix(420.0, 160.0, clamp(uWaveHeight * 2.4, 0.0, 0.85));
    float sparkle = pow(ndh, tightPow) * 1.45;
    float broadSheen = pow(ndh, 24.0) * 0.14;
    vec3 sunTint = mix(vec3(1.0, 0.96, 0.86), vec3(1.0, 0.64, 0.28), uGolden);

    // White aerated foam crests from wakes and brisk Bora chop
    float windChop = smoothstep(0.16, 0.34, uWaveHeight) * smoothstep(0.62, 0.92, chopVal) * smoothstep(0.45, 0.82, foamNoise) * 0.42;
    vec3 foamCol = mix(vec3(0.28, 0.34, 0.40), vec3(0.93, 0.96, 0.96), uDay);
    foamCol = mix(foamCol, vec3(0.98, 0.82, 0.64), uGolden * 0.45);
    float foamAmt = clamp(foam + windChop, 0.0, 0.86);

    vec3 color;
    if (uLinearOutput > 0.5) {
      // Keep deep midnight-sapphire lagoon water at night (linear space needs gentle night lift & zero heavy orange fallback!)
      vec3 nightBaseLin = mix(vec3(0.0022, 0.0065, 0.0155), vec3(0.0042, 0.0110, 0.0240), clamp(siltVal * 0.7 + chopVal * 0.3, 0.0, 1.0));
      vec3 baseLin = mix(nightBaseLin, srgbToLinear(dayBase), smoothstep(0.0, 1.0, uDay));
      vec3 skyLin = srgbToLinear(skyRefl);
      vec3 envReflLin = mix(skyLin, reflScene, reflMask);
      vec3 specLin = srgbToLinear(sunTint) * (sparkle * 1.85 + broadSheen * 0.95) * sunVis;
      vec3 lantLin =
        srgbToLinear(vec3(1.0, 0.64, 0.28)) * nightGlow * (0.003 + 0.010 * lanternBand) * (0.35 + fresnel) * fallbackGlow +
        nightReflShimmer * 1.15 +
        srgbToLinear(vec3(0.68, 0.82, 1.0)) * moonSpec * 1.15;
      color = mix(baseLin, envReflLin, envBlend) + specLin + lantLin;
      color = mix(color, srgbToLinear(foamCol), foamAmt);
      // Exponential scene fog matching Stage FogExp2 directly in linear space
      float fogFactor = 1.0 - exp(-pow(camDist * uFogDensity, 2.0));
      color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));
      gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
    } else {
      vec3 envRefl = mix(skyRefl, reflScene, reflMask);
      vec3 specular = sunTint * (sparkle + broadSheen) * sunVis;
      vec3 lanternTint =
        vec3(1.0, 0.64, 0.28) * nightGlow * (0.04 + 0.16 * lanternBand) * (0.35 + fresnel) * fallbackGlow +
        nightReflShimmer +
        vec3(0.68, 0.82, 1.0) * moonSpec;
      color = mix(baseCol, envRefl, envBlend) + specular + lanternTint;
      color = mix(color, foamCol, foamAmt);
      float fogFactor = 1.0 - exp(-pow(camDist * uFogDensity, 2.0));
      color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));
      gl_FragColor = vec4(color, 0.98);
    }
  }
`;

export function createWaterLayer(): WaterLayer {
  const wakesData: THREE.Vector4[] = Array.from({ length: MAX_WAKES }, () => new THREE.Vector4(0, 0, 1, 0));
  const wakeDirsData: THREE.Vector2[] = Array.from({ length: MAX_WAKES }, () => new THREE.Vector2(1, 0));
  const clusterBounds: THREE.Vector4[] = Array.from({ length: 4 }, () => new THREE.Vector4(1, 1, -1, -1));
  const clusterRange: THREE.Vector2[] = Array.from({ length: 4 }, () => new THREE.Vector2(0, 0));
  const buckets: WakeEmitter[][] = [[], [], [], []];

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

  const textureMatrix = new THREE.Matrix4();
  const mirrorCamera = new THREE.PerspectiveCamera();
  const camWorldPos = new THREE.Vector3();
  const rotMat = new THREE.Matrix4();
  const lookAtPos = new THREE.Vector3();
  const camUp = new THREE.Vector3();
  const mirrorTarget = new THREE.Vector3();
  const planeNormal = new THREE.Vector3(0, 1, 0);
  const planePoint = new THREE.Vector3();
  const mirrorPlane = new THREE.Plane();
  const clipPlane = new THREE.Vector4();
  const clipQ = new THREE.Vector4();
  const prevClearColor = new THREE.Color();
  const drawingSize = new THREE.Vector2();
  const savedVis: boolean[] = [];
  let reflFrameCount = 0;
  let lastReflKey = '';
  let lastWaterY = Number.NaN;
  let lastDay = Number.NaN;
  let lastGolden = Number.NaN;
  let lastHaze = Number.NaN;

  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: false,
    depthWrite: true,
    polygonOffset: false,
    uniforms: {
      uTime: { value: 0 },
      uCurrent: { value: new THREE.Vector2(0, 0) },
      uWind: { value: new THREE.Vector2(0, 0) },
      uWaveHeight: { value: 0.08 },
      uSunDir: { value: new THREE.Vector3(0.4, 0.5, 0.6) },
      uDay: { value: 1 },
      uGolden: { value: 0 },
      uHaze: { value: 0 },
      uFogColor: { value: new THREE.Color(0xb8cde0) },
      uFogDensity: { value: 0.00005 },
      uReflectionMap: { value: reflectionRT.texture },
      uTextureMatrix: { value: textureMatrix },
      uHasReflection: { value: 0 },
      uExposure: { value: 0.84 },
      uLinearOutput: { value: 0 },
      uWakes: { value: wakesData },
      uWakeDirs: { value: wakeDirsData },
      uWakeBounds: { value: new THREE.Vector4(1, 1, -1, -1) },
      uClusterBounds: { value: clusterBounds },
      uClusterRange: { value: clusterRange },
    },
  });

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(36_000, 36_000, 1, 1), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.35;
  mesh.renderOrder = 5;
  mesh.name = 'venice-lagoon-water';

  const syncTargetSize = (w: number, h: number): void => {
    const nextW = Math.max(256, Math.min(640, Math.round(w * 0.36)));
    const nextH = Math.max(144, Math.min(360, Math.round(h * 0.36)));
    if (nextW !== rtWidth || nextH !== rtHeight) {
      rtWidth = nextW;
      rtHeight = nextH;
      reflectionRT.setSize(rtWidth, rtHeight);
      lastReflKey = '';
    }
  };

  return {
    mesh,
    setLinearOutput(enabled): void {
      material.uniforms.uLinearOutput.value = enabled ? 1 : 0;
    },
    resize(width, height): void {
      syncTargetSize(width, height);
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

      // Immediate 1:1 refresh whenever camera, tide, or lighting changes; adaptive 30 Hz cadence when stationary
      // (wave normals, wakes, and reflection ripple distortion still animate every frame at 60 FPS!)
      const m = camera.matrixWorld.elements;
      const camKey = `${Math.round(m[12] * 20)},${Math.round(m[13] * 20)},${Math.round(m[14] * 20)},${Math.round(m[8] * 2000)},${Math.round(m[9] * 2000)},${Math.round(m[10] * 2000)}`;
      const curDay = material.uniforms.uDay.value as number;
      const curGolden = material.uniforms.uGolden.value as number;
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

      // Projective UV matrix (before oblique near-plane clip modification)
      textureMatrix.set(
        0.5, 0.0, 0.0, 0.5,
        0.0, 0.5, 0.0, 0.5,
        0.0, 0.0, 0.5, 0.5,
        0.0, 0.0, 0.0, 1.0,
      );
      textureMatrix.multiply(mirrorCamera.projectionMatrix);
      textureMatrix.multiply(mirrorCamera.matrixWorldInverse);

      // Oblique near-plane clipping at y = waterY - 0.04 (Lengyel): prevents submerged quays & hulls bleeding into reflections
      mirrorPlane.setFromNormalAndCoplanarPoint(planeNormal, planePoint.set(0, waterY - 0.04, 0));
      mirrorPlane.applyMatrix4(mirrorCamera.matrixWorldInverse);
      clipPlane.set(mirrorPlane.normal.x, mirrorPlane.normal.y, mirrorPlane.normal.z, mirrorPlane.constant);

      const pm = mirrorCamera.projectionMatrix.elements;
      clipQ.x = (Math.sign(clipPlane.x) + pm[8]) / pm[0];
      clipQ.y = (Math.sign(clipPlane.y) + pm[9]) / pm[5];
      clipQ.z = -1.0;
      clipQ.w = (1.0 + pm[10]) / pm[14];
      const denom = clipPlane.dot(clipQ);
      if (Math.abs(denom) > 1e-6) {
        clipPlane.multiplyScalar(2.0 / denom);
        pm[2] = clipPlane.x;
        pm[6] = clipPlane.y;
        pm[10] = clipPlane.z + 1.0;
        pm[14] = clipPlane.w;
      }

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

      renderer.xr.enabled = false;
      renderer.autoClear = true;
      renderer.setRenderTarget(reflectionRT);
      renderer.setClearColor(0x000000, 0);
      renderer.state.buffers.depth.setMask(true);
      renderer.state.buffers.stencil.setMask(0xff);
      renderer.render(scene, mirrorCamera);
      const calls = renderer.info.render.calls;
      const triangles = renderer.info.render.triangles;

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
    update(seconds, tide, sunDir, day, golden, haze, fogColor, fogDensity, wakes, exposure): void {
      mesh.position.y = tide.lagoonLevelM;
      mesh.updateMatrixWorld();
      material.uniforms.uTime.value = seconds;
      if (exposure !== undefined) material.uniforms.uExposure.value = exposure;
      const [cx, cy] = tide.currentVector();
      material.uniforms.uCurrent.value.set(cx, cy);
      material.uniforms.uWind.value.set(
        Math.sin(tide.weather.windFromRad) * tide.weather.windSpeedMs,
        Math.cos(tide.weather.windFromRad) * tide.weather.windSpeedMs,
      );
      material.uniforms.uWaveHeight.value = tide.waveHeightM;
      material.uniforms.uSunDir.value.set(sunDir[0], sunDir[1], sunDir[2]);
      material.uniforms.uDay.value = day;
      material.uniforms.uGolden.value = golden;
      material.uniforms.uHaze.value = haze;
      material.uniforms.uFogColor.value.copy(fogColor);
      material.uniforms.uFogDensity.value = fogDensity;

      const count = wakes ? Math.min(MAX_WAKES, wakes.length) : 0;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let sumX = 0;
      let sumY = 0;
      let activeN = 0;
      for (let i = 0; i < count; i += 1) {
        const w = wakes![i];
        if (w.intensity <= 0.001) continue;
        sumX += w.x;
        sumY += w.y;
        activeN += 1;
        const pad = w.radius * 3.7 + 2.5;
        if (w.x - pad < minX) minX = w.x - pad;
        if (w.y - pad < minY) minY = w.y - pad;
        if (w.x + pad > maxX) maxX = w.x + pad;
        if (w.y + pad > maxY) maxY = w.y + pad;
      }

      if (activeN > 0) {
        material.uniforms.uWakeBounds.value.set(minX, minY, maxX, maxY);
        const midX = sumX / activeN;
        const midY = sumY / activeN;
        buckets[0].length = 0;
        buckets[1].length = 0;
        buckets[2].length = 0;
        buckets[3].length = 0;
        for (let i = 0; i < count; i += 1) {
          const w = wakes![i];
          if (w.intensity <= 0.001) continue;
          const q = (w.x >= midX ? 1 : 0) + (w.y >= midY ? 2 : 0);
          buckets[q].push(w);
        }
        let cursor = 0;
        for (let c = 0; c < 4; c += 1) {
          const list = buckets[c];
          const start = cursor;
          let cMinX = Infinity;
          let cMinY = Infinity;
          let cMaxX = -Infinity;
          let cMaxY = -Infinity;
          for (let j = 0; j < list.length; j += 1) {
            const w = list[j];
            wakesData[cursor].set(w.x, w.y, w.radius, w.intensity);
            wakeDirsData[cursor].set(w.dx, w.dy);
            const pad = w.radius * 3.7 + 2.5;
            if (w.x - pad < cMinX) cMinX = w.x - pad;
            if (w.y - pad < cMinY) cMinY = w.y - pad;
            if (w.x + pad > cMaxX) cMaxX = w.x + pad;
            if (w.y + pad > cMaxY) cMaxY = w.y + pad;
            cursor += 1;
          }
          clusterRange[c].set(start, cursor);
          if (list.length > 0) clusterBounds[c].set(cMinX, cMinY, cMaxX, cMaxY);
          else clusterBounds[c].set(1, 1, -1, -1);
        }
        for (let i = cursor; i < MAX_WAKES; i += 1) {
          wakesData[i].set(0, 0, 1, 0);
          wakeDirsData[i].set(1, 0);
        }
      } else {
        material.uniforms.uWakeBounds.value.set(1, 1, -1, -1);
        for (let c = 0; c < 4; c += 1) {
          clusterBounds[c].set(1, 1, -1, -1);
          clusterRange[c].set(0, 0);
        }
        for (let i = 0; i < MAX_WAKES; i += 1) {
          wakesData[i].set(0, 0, 1, 0);
          wakeDirsData[i].set(1, 0);
        }
      }
    },
    dispose(): void {
      reflectionRT.dispose();
      mesh.geometry.dispose();
      material.dispose();
    },
  };
}
