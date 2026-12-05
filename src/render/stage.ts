// Stage: WebGL2 Metal-accelerated renderer, Canaletto sky shader, sun & golden-hour lighting,
// starry Venetian night sky, lagoon caigo fog, rain particles and shadow map management.

import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { daylight, goldenHour, sunAt } from '../shared/sun.ts';
import type { WeatherState } from '../sim/water/weather.ts';

const DEG = Math.PI / 180;
const tmpNightZenith = new THREE.Vector3();
const tmpCaigoAdd = new THREE.Vector3();
const tmpWarmSun = new THREE.Color();
const tmpGoldSun = new THREE.Color(0xff9b54);
const tmpSkyDay = new THREE.Color();
const tmpSkyGold = new THREE.Color(0xf6b984);
const tmpSkyNight = new THREE.Color(0x1f304d);
const tmpGndDay = new THREE.Color(0x6b5c4d);
const tmpGndNight = new THREE.Color(0x2b211a);
const tmpFogClear = new THREE.Color();
const tmpFogGold = new THREE.Color(0xdfa577);
const tmpFogCaigo = new THREE.Color(0xd2dce2);
const tmpFogNight = new THREE.Color(0x0c1624);

export function hazeFor(weather: WeatherState): number {
  const vis = THREE.MathUtils.clamp((15 - weather.visibilityKm) / 14.3, 0, 1);
  const cloud = weather.clouds * 0.45;
  return Math.max(vis, cloud);
}

export interface StageOptions {
  canvas: HTMLCanvasElement;
  preserveDrawingBuffer?: boolean;
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly sun = new THREE.DirectionalLight(0xfff4df, 2.8);
  readonly hemisphere = new THREE.HemisphereLight(0xc2daff, 0x5c5142, 0.95);
  readonly sky = new Sky();
  readonly fog = new THREE.FogExp2(0xbfd3e4, 0.000045);

  day = 1;
  golden = 0;
  haze = 0;
  sunDir: [number, number, number] = [0.4, 0.5, 0.6];

  private readonly stars: THREE.Points;
  private readonly rainPoints: THREE.Points;
  private readonly rainMat: THREE.PointsMaterial;
  private readonly listeners: (() => void)[] = [];
  private shadowFrame = 0;
  private lastShadowX = Number.NaN;
  private lastShadowY = Number.NaN;
  private lastShadowSpan = Number.NaN;
  private lastShadowSun = Number.NaN;

  constructor(options: StageOptions) {
    this.renderer = new THREE.WebGLRenderer({
      canvas: options.canvas,
      antialias: true,
      stencil: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.72;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;

    this.camera = new THREE.PerspectiveCamera(42, 1, 3.0, 20_000);
    this.scene.fog = this.fog;

    this.sky.scale.setScalar(30_000);
    this.sky.material.fog = false;
    this.sky.frustumCulled = false;
    this.sky.material.uniforms.skyGain = { value: 1 };
    this.sky.material.uniforms.skyAdd = { value: new THREE.Vector3() };
    this.sky.material.fragmentShader = this.sky.material.fragmentShader
      .replace('void main() {', 'uniform float skyGain;\nuniform vec3 skyAdd;\nvoid main() {')
      .replace('gl_FragColor = vec4( texColor, 1.0 );', 'gl_FragColor = vec4( texColor * skyGain + skyAdd, 1.0 );');
    this.sky.material.needsUpdate = true;
    this.scene.add(this.sky);

    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0003;
    this.sun.shadow.normalBias = 0.5;
    this.sun.shadow.camera.near = 50;
    this.sun.shadow.camera.far = 6000;
    this.scene.add(this.sun, this.sun.target, this.hemisphere);

    this.stars = makeStars();
    this.scene.add(this.stars);

    const { points, material } = makeRain();
    this.rainPoints = points;
    this.rainMat = material;
    this.scene.add(this.rainPoints);

    this.resize();
    const onResize = (): void => this.resize();
    window.addEventListener('resize', onResize);
    this.listeners.push(() => window.removeEventListener('resize', onResize));
  }

  get gpuName(): string {
    const gl = this.renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    return dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
  }

  resize(): void {
    const canvas = this.renderer.domElement;
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
  }

  /** Update sun, Canaletto sky, fog, night stars, rain and shadow frustum centred on camera focus. */
  updateAtmosphere(secondsOfDay: number, weather: WeatherState, focusX: number, focusY: number, distance: number, dt: number): void {
    const pos = sunAt(secondsOfDay);
    this.sunDir = pos.dir;
    this.day = daylight(secondsOfDay);
    this.golden = goldenHour(secondsOfDay);
    const targetHaze = hazeFor(weather);
    this.haze += (targetHaze - this.haze) * Math.min(1, dt > 0 ? dt * 2.5 : 1);

    // Three.js world vector toward sun: (east, up, -north)
    const sx = pos.dir[0];
    const sy = Math.max(0.02, pos.dir[2]);
    const sz = -pos.dir[1];

    // Sky shader uniforms
    const u = this.sky.material.uniforms;
    u.turbidity.value = 3.2 + this.haze * 9.0 + this.golden * 3.5;
    u.rayleigh.value = 1.6 + this.golden * 1.4 - this.haze * 0.7;
    u.mieCoefficient.value = 0.004 + this.haze * 0.02 + this.golden * 0.006;
    u.mieDirectionalG.value = 0.82;
    u.sunPosition.value.set(sx, Math.max(-0.08, pos.dir[2]), sz).multiplyScalar(1000);
    u.skyGain.value = THREE.MathUtils.lerp(0.14, 0.78, this.day) * (1 - this.haze * 0.25);
    tmpNightZenith.set(0.015, 0.028, 0.062).multiplyScalar(1 - this.day);
    tmpCaigoAdd.set(0.45, 0.49, 0.52).multiplyScalar(this.haze * this.day * 0.42);
    u.skyAdd.value.copy(tmpNightZenith).add(tmpCaigoAdd);

    // Directional sun / moon light — refresh shadow map when camera/sun moves or every 3rd frame (20 Hz dynamic boat shadows)
    const sunSpan = THREE.MathUtils.clamp(distance * 1.15, 280, 2200);
    const spanChanged = !(Math.abs(sunSpan - this.lastShadowSpan) < 2.0);
    if (spanChanged) {
      this.sun.shadow.camera.left = -sunSpan;
      this.sun.shadow.camera.right = sunSpan;
      this.sun.shadow.camera.top = sunSpan;
      this.sun.shadow.camera.bottom = -sunSpan;
      this.sun.shadow.camera.updateProjectionMatrix();
      this.lastShadowSpan = sunSpan;
    }

    if (pos.elevation > -4 * DEG) {
      this.sun.position.set(focusX + sx * 1800, sy * 1800, -focusY + sz * 1800);
      this.sun.target.position.set(focusX, 0, -focusY);
      tmpWarmSun.setHex(0xfff5e4).lerp(tmpGoldSun, this.golden * 0.85);
      this.sun.color.copy(tmpWarmSun);
      this.sun.intensity = THREE.MathUtils.lerp(0.25, 3.1, this.day) * (1 - weather.clouds * 0.58);
    } else {
      // Soft moonlight across Venice rooftops at night
      this.sun.position.set(focusX - 900, 1200, -focusY + 700);
      this.sun.target.position.set(focusX, 0, -focusY);
      this.sun.color.setHex(0x88a8dc);
      this.sun.intensity = 0.48;
    }

    this.shadowFrame += 1;
    const sunKey = sx * 3 + sy * 5 + sz * 7;
    if (
      spanChanged ||
      !(Math.abs(focusX - this.lastShadowX) < 1.5 && Math.abs(focusY - this.lastShadowY) < 1.5) ||
      !(Math.abs(sunKey - this.lastShadowSun) < 0.004) ||
      this.shadowFrame % 3 === 0
    ) {
      this.renderer.shadowMap.needsUpdate = true;
      this.lastShadowX = focusX;
      this.lastShadowY = focusY;
      this.lastShadowSun = sunKey;
    }

    // Hemisphere ambient fill (warm terracotta ground bounce + Adriatic sky)
    tmpSkyDay.setHex(0xbcd8f6).lerp(tmpSkyGold, this.golden * 0.55);
    this.hemisphere.color.copy(tmpSkyNight).lerp(tmpSkyDay, this.day);
    this.hemisphere.groundColor.copy(tmpGndNight).lerp(tmpGndDay, this.day);
    this.hemisphere.intensity = THREE.MathUtils.lerp(0.45, 1.15, this.day);

    // Exposure gently opens at dusk/night so lit Venetian palazzi and lanterns gleam warmly
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(1.42, 0.72, this.day);

    // Fog blends seamlessly with water & distant lagoon (thickens poetically in caigo!)
    tmpFogClear.setHex(0xc4d8e8).lerp(tmpFogGold, this.golden * 0.65);
    tmpFogClear.lerp(tmpFogCaigo, this.haze);
    this.fog.color.copy(tmpFogNight).lerp(tmpFogClear, this.day);
    this.fog.density = 0.000042 + Math.pow(this.haze, 2.2) * 0.00145;

    // Stars fade in cleanly at night
    const starMat = this.stars.material as THREE.PointsMaterial;
    starMat.opacity = THREE.MathUtils.clamp((1 - this.day) * (1 - weather.clouds * 0.85), 0, 0.9);
    this.stars.visible = starMat.opacity > 0.02;

    // Rain streaks during Scirocco / Acqua Alta
    this.rainPoints.visible = weather.rain > 0.08;
    if (this.rainPoints.visible) {
      this.rainMat.opacity = weather.rain * 0.45;
      this.rainPoints.position.set(focusX, 0, -focusY);
      const attr = this.rainPoints.geometry.getAttribute('position') as THREE.BufferAttribute;
      const fall = dt * 65;
      for (let i = 0; i < attr.count; i += 1) {
        let y = attr.getY(i) - fall;
        if (y < 0) y += 160;
        attr.setY(i, y);
      }
      attr.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const off of this.listeners) off();
    this.renderer.dispose();
  }
}

function makeStars(): THREE.Points {
  const count = 900;
  const pos = new Float32Array(count * 3);
  let s = 90125;
  const rand = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < count; i += 1) {
    const theta = rand() * Math.PI * 2;
    const phi = Math.acos(0.12 + rand() * 0.88);
    const r = 18_000;
    pos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    pos[i * 3 + 1] = r * Math.cos(phi);
    pos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ color: 0xeef5ff, size: 22, transparent: true, opacity: 0, fog: false, depthWrite: false });
  const pts = new THREE.Points(geom, mat);
  pts.frustumCulled = false;
  return pts;
}

function makeRain(): { points: THREE.Points; material: THREE.PointsMaterial } {
  const count = 1200;
  const pos = new Float32Array(count * 3);
  let s = 55119;
  const rand = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < count; i += 1) {
    pos[i * 3] = (rand() - 0.5) * 320;
    pos[i * 3 + 1] = rand() * 160;
    pos[i * 3 + 2] = (rand() - 0.5) * 320;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const material = new THREE.PointsMaterial({ color: 0xcbdbe8, size: 1.4, transparent: true, opacity: 0.35, depthWrite: false });
  const points = new THREE.Points(geom, material);
  points.frustumCulled = false;
  points.visible = false;
  return { points, material };
}
