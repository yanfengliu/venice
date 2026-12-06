// Living Venetian Lagoon water shader: non-periodic domain-warped 6-octave FBM ripples advected
// by real tidal currents and Adriatic wind, distance anti-aliased capillary micro-waves, turquoise-
// emerald lagoon turbidity & depth optics, dual-lobe GGX sun sparkle, FBM-broken Kelvin V-wakes,
// and organic golden nocturnal reflections.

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
  ): void;
}

const VERT = /* glsl */ `
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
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
  uniform vec4 uWakes[${MAX_WAKES}];
  uniform vec2 uWakeDirs[${MAX_WAKES}];
  uniform vec4 uWakeBounds;
  uniform vec4 uClusterBounds[4];
  uniform vec2 uClusterRange[4];

  varying vec3 vWorldPos;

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

  // Orthonormal golden-angle-like rotations so successive octaves never align or tile
  const mat2 R1 = mat2( 0.8000, -0.6000,  0.6000,  0.8000);
  const mat2 R2 = mat2(-0.3420, -0.9397,  0.9397, -0.3420);
  const mat2 R3 = mat2( 0.5446,  0.8387, -0.8387,  0.5446);
  const mat2 R4 = mat2(-0.8829,  0.4695, -0.4695, -0.8829);
  const mat2 R5 = mat2( 0.2419, -0.9703,  0.9703,  0.2419);

  // Domain-warped 6-octave Venetian lagoon wave height & analytical world-space gradient (6 noise taps total)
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

    // Distance-adaptive high-frequency capillary octaves: full 6-octave crispness up close,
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
        float a6 = (0.065 * w6) / (1.0 + camDist * f6 * 0.0085);
        grad += (transpose(R5) * n6.yz) * (f6 * a6);
        foamBase = mix(foamBase, n6.x, 0.35 * w6);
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
    // Physical water Schlick Fresnel (F0 = 0.02, smooth grazing reflectivity)
    float fresnel = 0.025 + 0.94 * pow(1.0 - ndv, 4.6);

    // Authentic Venetian Lagoon optical palette:
    // Sheltered emerald-olive-teal canals with organic silt scatter -> deeper Adriatic turquoise-blue outside
    float distCenter = clamp(length(mapPos) / 2500.0, 0.0, 1.0);
    vec3 canalDeep = vec3(0.042, 0.145, 0.148);
    vec3 canalSilt = vec3(0.072, 0.215, 0.195);
    vec3 canalCol = mix(canalDeep, canalSilt, clamp(siltVal * 0.85 + chopVal * 0.22, 0.0, 1.0));
    vec3 lagoonDeep = vec3(0.036, 0.155, 0.225);
    vec3 lagoonShoal = vec3(0.068, 0.245, 0.275);
    vec3 lagoonCol = mix(lagoonDeep, lagoonShoal, clamp(siltVal * 0.75 + 0.12, 0.0, 1.0));
    vec3 dayBase = mix(canalCol, lagoonCol, smoothstep(0.15, 0.92, distCenter));
    // Subtle sunlit subsurface scattering through wave crests
    float crestSSS = smoothstep(0.45, 0.88, chopVal) * uDay * (1.0 - uHaze * 0.6);
    dayBase += vec3(0.018, 0.062, 0.058) * crestSSS;
    vec3 nightBase = mix(vec3(0.016, 0.036, 0.064), vec3(0.024, 0.052, 0.088), clamp(siltVal * 0.7 + chopVal * 0.3, 0.0, 1.0));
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
    vec3 nightSky = mix(vec3(0.075, 0.115, 0.185), vec3(0.026, 0.044, 0.086), pow(reflElev, 0.55));
    vec3 skyRefl = mix(nightSky, daySky, uDay);
    skyRefl = mix(skyRefl, goldenSky, uGolden * 0.78);

    // Subtle warm terracotta/ochre ambient city bounce inside historic canals (gives canals true enclosed depth!)
    float cityProximity = exp(-distCenter * 2.1);
    vec3 palazzoBounce = mix(vec3(0.32, 0.24, 0.18), vec3(0.54, 0.34, 0.18), uGolden) * uDay;
    skyRefl = mix(skyRefl, palazzoBounce, cityProximity * (1.0 - reflElev) * 0.28);

    // Organic moonlight glint + warm Venetian lantern & palazzo reflections rippling across FBM wave slopes at night
    float nightFactor = clamp(1.0 - uDay * 1.1, 0.0, 1.0);
    float nightGlow = exp(-distCenter * 1.35) * nightFactor;
    float rippleSlope = smoothstep(0.035, 0.22, length(N.xz));
    vec3 Lmoon = normalize(vec3(-0.55, 0.72, 0.42));
    vec3 Hmoon = normalize(Lmoon + V);
    float moonSpec = (pow(max(dot(N, Hmoon), 0.0), 140.0) * 0.48 + pow(max(dot(N, Hmoon), 0.0), 18.0) * 0.06) * nightFactor * (1.0 - uHaze * 0.6);
    float lanternBand = smoothstep(0.42, 0.86, foamNoise) * (0.35 + 0.65 * rippleSlope);
    vec3 lanternTint =
      vec3(1.0, 0.64, 0.28) * nightGlow * (0.04 + 0.16 * lanternBand) * (0.35 + fresnel) +
      vec3(0.68, 0.82, 1.0) * moonSpec;

    // Dual-lobe GGX-like sun specular: crisp dancing micro-sparkles + soft broad solar sheen (NEVER a grid!)
    vec3 L = normalize(vec3(uSunDir.x, max(0.03, uSunDir.z), -uSunDir.y));
    vec3 H = normalize(L + V);
    float ndh = max(dot(N, H), 0.0);
    float sunVis = smoothstep(-0.02, 0.15, uSunDir.z) * (1.0 - uHaze * 0.72);
    float tightPow = mix(420.0, 160.0, clamp(uWaveHeight * 2.4, 0.0, 0.85));
    float sparkle = pow(ndh, tightPow) * 1.45;
    float broadSheen = pow(ndh, 24.0) * 0.14;
    vec3 sunTint = mix(vec3(1.0, 0.96, 0.86), vec3(1.0, 0.64, 0.28), uGolden);
    vec3 specular = sunTint * (sparkle + broadSheen) * sunVis;

    vec3 color = mix(baseCol, skyRefl, clamp(fresnel * 0.88, 0.0, 0.90)) + specular + lanternTint;

    // White aerated foam crests from wakes and brisk Bora chop
    float windChop = smoothstep(0.16, 0.34, uWaveHeight) * smoothstep(0.62, 0.92, chopVal) * smoothstep(0.45, 0.82, foamNoise) * 0.42;
    vec3 foamCol = mix(vec3(0.28, 0.34, 0.40), vec3(0.93, 0.96, 0.96), uDay);
    foamCol = mix(foamCol, vec3(0.98, 0.82, 0.64), uGolden * 0.45);
    color = mix(color, foamCol, clamp(foam + windChop, 0.0, 0.86));

    // Exponential scene fog matching Stage FogExp2
    float fogFactor = 1.0 - exp(-pow(camDist * uFogDensity, 2.0));
    color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(color, 0.98);
  }
`;

export function createWaterLayer(): WaterLayer {
  const wakesData: THREE.Vector4[] = Array.from({ length: MAX_WAKES }, () => new THREE.Vector4(0, 0, 1, 0));
  const wakeDirsData: THREE.Vector2[] = Array.from({ length: MAX_WAKES }, () => new THREE.Vector2(1, 0));
  const clusterBounds: THREE.Vector4[] = Array.from({ length: 4 }, () => new THREE.Vector4(1, 1, -1, -1));
  const clusterRange: THREE.Vector2[] = Array.from({ length: 4 }, () => new THREE.Vector2(0, 0));
  const buckets: WakeEmitter[][] = [[], [], [], []];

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

  return {
    mesh,
    update(seconds, tide, sunDir, day, golden, haze, fogColor, fogDensity, wakes): void {
      mesh.position.y = tide.lagoonLevelM;
      mesh.updateMatrixWorld();
      material.uniforms.uTime.value = seconds;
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
  };
}
