// Living Venetian Lagoon water shader: animated multi-octave ripples advected by real tidal
// currents and Adriatic wind, turquoise-emerald lagoon absorption, Schlick Fresnel sky/sun
// reflections, warm night lantern shimmer, dynamic boat wake trails, and live tide elevation.

import * as THREE from 'three';
import type { TideSim } from '../../sim/water/tide.ts';

export const MAX_WAKES = 48;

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

  varying vec3 vWorldPos;

  // Compact multi-directional Gerstner-like wave height gradient (fast on GPU)
  vec3 waveNormal(vec2 p, float t, vec2 cur, vec2 wind, float amp) {
    vec2 adv = p - cur * t * 1.8;
    float w1 = sin(dot(adv, vec2(0.27, 0.19)) + t * 1.45 + dot(wind, vec2(0.08)));
    float w2 = sin(dot(adv, vec2(-0.21, 0.31)) + t * 1.85);
    float w3 = sin(dot(adv, vec2(0.62, -0.44)) + t * 2.60);
    float w4 = sin(dot(adv, vec2(-0.85, -0.58)) + t * 3.15);
    float w5 = sin(dot(p, vec2(1.75, 1.12)) - t * 3.8);

    float dx =
      cos(dot(adv, vec2(0.27, 0.19)) + t * 1.45) * 0.27 * 0.28 +
      cos(dot(adv, vec2(-0.21, 0.31)) + t * 1.85) * -0.21 * 0.24 +
      cos(dot(adv, vec2(0.62, -0.44)) + t * 2.60) * 0.62 * 0.11 +
      cos(dot(adv, vec2(-0.85, -0.58)) + t * 3.15) * -0.85 * 0.08 +
      cos(dot(p, vec2(1.75, 1.12)) - t * 3.8) * 1.75 * 0.04;

    float dz =
      cos(dot(adv, vec2(0.27, 0.19)) + t * 1.45) * 0.19 * 0.28 +
      cos(dot(adv, vec2(-0.21, 0.31)) + t * 1.85) * 0.31 * 0.24 +
      cos(dot(adv, vec2(0.62, -0.44)) + t * 2.60) * -0.44 * 0.11 +
      cos(dot(adv, vec2(-0.85, -0.58)) + t * 3.15) * -0.58 * 0.08 +
      cos(dot(p, vec2(1.75, 1.12)) - t * 3.8) * 1.12 * 0.04;

    float scale = 0.24 + amp * 1.45 + 0.02 * (w1 + w2 + w3 + w4 + w5);
    return normalize(vec3(-dx * scale, 1.0, -dz * scale));
  }

  void main() {
    // Map world xz (note map y = -world.z)
    vec2 mapPos = vec2(vWorldPos.x, -vWorldPos.z);
    vec3 N = waveNormal(mapPos, uTime, uCurrent, uWind, uWaveHeight);

    // Dynamic directional Kelvin V-wakes (diverging ~19.5° V-arms + turbulent stern wash).
    // Exact per-frame active-wake AABB skips empty Adriatic pixels while NEVER clipping any active wake (F45).
    float foam = 0.0;
    if (mapPos.x >= uWakeBounds.x && mapPos.x <= uWakeBounds.z && mapPos.y >= uWakeBounds.y && mapPos.y <= uWakeBounds.w) {
      for (int i = 0; i < ${MAX_WAKES}; i += 1) {
        vec4 wk = uWakes[i];
        if (wk.w <= 0.001) continue;
        vec2 d = mapPos - wk.xy;
        float trailLen = wk.z * 3.4;
        if (dot(d, d) > trailLen * trailLen) continue;
        vec2 fwd = uWakeDirs[i];
        vec2 side = vec2(fwd.y, -fwd.x);
        float along = -dot(d, fwd); // positive astern behind vessel
        if (along < -2.0 || along > trailLen) continue;
        float across = abs(dot(d, side));
        float decay = exp(-max(0.0, along) / max(5.0, wk.z * 1.45)) * smoothstep(-2.0, 2.0, along);
        // Diverging Kelvin V-arms at half-angle arctan(0.355) ~= 19.5 deg
        float armOffset = 1.2 + max(0.0, along) * 0.355;
        float armBand = exp(-pow((across - armOffset) / max(1.3, 1.0 + along * 0.055), 2.0));
        // Turbulent propeller stern wash directly astern
        float sternWash = exp(-pow(across / max(1.4, wk.z * 0.16), 2.0)) * exp(-max(0.0, along) / max(4.0, wk.z * 0.9));
        float pattern = (armBand * 0.85 + sternWash * 0.65) * decay * wk.w;
        foam += pattern * 0.56;
        if (pattern > 0.01) {
          float wave = sin(along * 1.15 - across * 1.8 - uTime * 5.2) * pattern;
          vec2 outDir = side * sign(dot(d, side));
          N = normalize(N + vec3(outDir.x * wave * 0.42, 0.0, -outDir.y * wave * 0.42));
        }
      }
    }

    vec3 V = normalize(cameraPosition - vWorldPos);
    float ndv = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = 0.04 + 0.92 * pow(1.0 - ndv, 4.2);

    // Venetian lagoon base color: iconic Adriatic emerald-turquoise by day, deep teal-indigo at night
    float distCenter = length(mapPos) / 2600.0;
    vec3 canalGreen = vec3(0.065, 0.22, 0.22);
    vec3 lagoonTeal = vec3(0.085, 0.29, 0.32);
    vec3 dayBase = mix(canalGreen, lagoonTeal, clamp(distCenter, 0.0, 1.0));
    vec3 nightBase = vec3(0.014, 0.032, 0.052);
    vec3 baseCol = mix(nightBase, dayBase, smoothstep(0.0, 1.0, uDay));

    // Sky reflection color matching Canaletto day, golden dusk, hazy caigo and starry night
    vec3 daySky = mix(vec3(0.46, 0.68, 0.85), vec3(0.76, 0.82, 0.86), uHaze * 0.75);
    vec3 goldenSky = vec3(0.95, 0.58, 0.32);
    vec3 nightSky = vec3(0.035, 0.055, 0.095);
    vec3 skyRefl = mix(nightSky, daySky, uDay);
    skyRefl = mix(skyRefl, goldenSky, uGolden * 0.68);

    // Organic warm nocturnal lantern reflections shimmering off the real wave normal (no regular grid)
    float cityGlow = exp(-distCenter * 1.45) * (1.0 - uDay * 0.92);
    float glintA = pow(clamp(dot(N, normalize(vec3(0.18, 0.96, -0.22))), 0.0, 1.0), 26.0);
    float glintB = pow(clamp(dot(N, normalize(vec3(-0.22, 0.95, 0.16))), 0.0, 1.0), 26.0);
    vec3 lanternTint = vec3(1.0, 0.66, 0.28) * cityGlow * (0.03 + 0.16 * (glintA + glintB)) * (0.35 + fresnel);

    // Sun specular glint across ripples
    vec3 L = normalize(vec3(uSunDir.x, max(0.03, uSunDir.z), -uSunDir.y));
    vec3 H = normalize(L + V);
    float specPow = mix(90.0, 220.0, 1.0 - clamp(uWaveHeight * 2.5, 0.0, 0.8));
    float spec = pow(max(dot(N, H), 0.0), specPow) * smoothstep(-0.02, 0.14, uSunDir.z) * (1.0 - uHaze * 0.7);
    vec3 sunTint = mix(vec3(1.0, 0.96, 0.86), vec3(1.0, 0.66, 0.32), uGolden);
    vec3 specular = sunTint * spec * 1.55;

    vec3 color = mix(baseCol, skyRefl, clamp(fresnel * 0.82, 0.0, 0.88)) + specular + lanternTint;

    // White foam crests from wakes and Bora chop
    float windChop = smoothstep(0.18, 0.34, uWaveHeight) * smoothstep(0.65, 0.95, 1.0 - N.y) * 0.35;
    vec3 foamCol = mix(vec3(0.32, 0.38, 0.44), vec3(0.92, 0.95, 0.96), uDay);
    color = mix(color, foamCol, clamp(foam + windChop, 0.0, 0.82));

    // Exponential scene fog matching Stage FogExp2
    float camDist = length(cameraPosition - vWorldPos);
    float fogFactor = 1.0 - exp(-pow(camDist * uFogDensity, 2.0));
    color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(color, 0.96);
  }
`;

export function createWaterLayer(): WaterLayer {
  const wakesData: THREE.Vector4[] = Array.from({ length: MAX_WAKES }, () => new THREE.Vector4(0, 0, 1, 0));
  const wakeDirsData: THREE.Vector2[] = Array.from({ length: MAX_WAKES }, () => new THREE.Vector2(1, 0));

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
      for (let i = 0; i < count; i += 1) {
        const w = wakes![i];
        wakesData[i].set(w.x, w.y, w.radius, w.intensity);
        wakeDirsData[i].set(w.dx, w.dy);
        if (w.intensity > 0.001) {
          const pad = w.radius * 3.5 + 2.0;
          if (w.x - pad < minX) minX = w.x - pad;
          if (w.y - pad < minY) minY = w.y - pad;
          if (w.x + pad > maxX) maxX = w.x + pad;
          if (w.y + pad > maxY) maxY = w.y + pad;
        }
      }
      if (minX <= maxX) material.uniforms.uWakeBounds.value.set(minX, minY, maxX, maxY);
      else material.uniforms.uWakeBounds.value.set(1, 1, -1, -1);
      for (let i = count; i < MAX_WAKES; i += 1) {
        wakesData[i].set(0, 0, 1, 0);
        wakeDirsData[i].set(1, 0);
      }
    },
  };
}
