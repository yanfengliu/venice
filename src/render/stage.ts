// Stage: WebGL2 Metal-accelerated renderer, 3-cascade directional CSM shadows, stencil-safe
// depth-buffer SSAO + nocturnal bloom + FXAA + AgX tone mapping pipeline, procedural Venetian
// Sky PMREM IBL, Canaletto sky shader, sun + terracotta bounce fill lighting, golden-hour
// atmosphere, starry night sky, lagoon caigo fog and rain particles.

import * as THREE from 'three';
import { CSM } from 'three/addons/csm/CSM.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { daylight, goldenHour, sunAt } from '../shared/sun.ts';
import type { WeatherState } from '../sim/water/weather.ts';
import { PostPipeline } from './post.ts';

const DEG = Math.PI / 180;
const tmpNightZenith = new THREE.Vector3();
const tmpCaigoAdd = new THREE.Vector3();
const tmpWarmSun = new THREE.Color();
const tmpGoldSun = new THREE.Color(0xff964a);
const tmpMoonCol = new THREE.Color(0x88a8dc);
const tmpSkyDay = new THREE.Color();
const tmpSkyGold = new THREE.Color(0xf6b680);
const tmpSkyNight = new THREE.Color(0x1f3250);
const tmpGndDay = new THREE.Color(0x7c6652);
const tmpGndNight = new THREE.Color(0x2d2219);
const tmpFogClear = new THREE.Color();
const tmpFogGold = new THREE.Color(0xe3a878);
const tmpFogCaigo = new THREE.Color(0xd2dde4);
const tmpFogNight = new THREE.Color(0x0b1523);
const tmpLightDir = new THREE.Vector3();

export function hazeFor(weather: WeatherState): number {
  const vis = THREE.MathUtils.clamp((15 - weather.visibilityKm) / 14.3, 0, 1);
  const cloud = weather.clouds * 0.45;
  return Math.max(vis, cloud);
}

/** Advance smoothed atmospheric haze toward `targetHaze`. When paused (`dt <= 0`) and not snapping, haze freezes exactly. */
export function stepHaze(current: number, targetHaze: number, dt: number, snap = false): number {
  if (snap) return targetHaze;
  if (!(dt > 0)) return current;
  return current + (targetHaze - current) * Math.min(1, dt * 2.5);
}

export interface StageOptions {
  canvas: HTMLCanvasElement;
  preserveDrawingBuffer?: boolean;
}

/** Bake a crisp lightweight procedural Venetian sky + terracotta lagoon bounce PMREM for PBR IBL. */
function bakeSkyEnvironment(
  pmrem: THREE.PMREMGenerator,
  zenithHex: number,
  horizonHex: number,
  groundHex: number,
  sunHex: number,
  sunDir: [number, number, number],
): THREE.WebGLRenderTarget {
  const envScene = new THREE.Scene();
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE.Color(zenithHex) },
      uHorizon: { value: new THREE.Color(horizonHex) },
      uGround: { value: new THREE.Color(groundHex) },
      uSun: { value: new THREE.Color(sunHex) },
      uSunDir: { value: new THREE.Vector3(sunDir[0], sunDir[1], sunDir[2]).normalize() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      uniform vec3 uSun;
      uniform vec3 uSunDir;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float y = d.y;
        vec3 col = y >= 0.0
          ? mix(uHorizon, uZenith, pow(clamp(y, 0.0, 1.0), 0.58))
          : mix(uHorizon * 0.72, uGround, pow(clamp(-y, 0.0, 1.0), 0.42));
        float sunDot = max(dot(d, uSunDir), 0.0);
        col += uSun * (pow(sunDot, 24.0) * 0.55 + pow(sunDot, 220.0) * 2.2);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const geom = new THREE.SphereGeometry(20, 24, 16);
  const dome = new THREE.Mesh(geom, mat);
  envScene.add(dome);
  const rt = pmrem.fromScene(envScene, 0.035);
  geom.dispose();
  mat.dispose();
  return rt;
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly csm: CSM;
  readonly hemisphere = new THREE.HemisphereLight(0xc2daff, 0x7c6652, 1.12);
  readonly sky = new Sky();
  readonly fog = new THREE.FogExp2(0xc4d8e8, 0.000058);
  readonly post: PostPipeline;

  day = 1;
  golden = 0;
  haze = 0;
  sunDir: [number, number, number] = [0.4, 0.5, 0.6];

  private readonly envDay: THREE.WebGLRenderTarget;
  private readonly envGolden: THREE.WebGLRenderTarget;
  private readonly envNight: THREE.WebGLRenderTarget;
  private readonly reflectiveMats: THREE.MeshStandardMaterial[] = [];
  private readonly csmMats = new Set<THREE.Material>();
  private activeEnv: 'day' | 'golden' | 'night' = 'day';
  private readonly stars: THREE.Points;
  private readonly rainPoints: THREE.Points;
  private readonly rainMat: THREE.PointsMaterial;
  private readonly listeners: (() => void)[] = [];
  private readonly resizeCallbacks: ((w: number, h: number) => void)[] = [];
  private shadowFrame = 0;
  private lastShadowCamKey = '';
  private lastShadowSun = Number.NaN;
  private atmosphereInitialized = false;

  constructor(options: StageOptions) {
    this.renderer = new THREE.WebGLRenderer({
      canvas: options.canvas,
      antialias: false,
      stencil: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 0.96;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;

    // Pre-bake 3 Venetian sky PMREM environments once at startup (~8 ms) and bind selectively to hero reflective PBR meshes
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    pmrem.compileEquirectangularShader();
    this.envDay = bakeSkyEnvironment(pmrem, 0x3b78ba, 0xd8e6f0, 0x7c634c, 0xfff3d8, [0.45, 0.68, -0.55]);
    this.envGolden = bakeSkyEnvironment(pmrem, 0x56648b, 0xf2a86e, 0x6b4632, 0xffaa52, [-0.72, 0.24, -0.62]);
    this.envNight = bakeSkyEnvironment(pmrem, 0x0d1a33, 0x1e2c44, 0x261d17, 0x89a9dd, [-0.5, 0.65, 0.55]);
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(42, 1, 3.0, 20_000);
    this.scene.fog = this.fog;

    this.sky.scale.setScalar(30_000);
    this.sky.material.fog = false;
    this.sky.frustumCulled = false;
    this.sky.material.uniforms.skyGain = { value: 1 };
    this.sky.material.uniforms.skyAdd = { value: new THREE.Vector3() };
    this.sky.material.fragmentShader = this.sky.material.fragmentShader
      .replace('void main() {', 'uniform float skyGain;\nuniform vec3 skyAdd;\nvoid main() {')
      // Alpha 0 marks sky in the water's mirror pass, where everything built writes alpha 1
      .replace('gl_FragColor = vec4( texColor, 1.0 );', 'gl_FragColor = vec4( texColor * skyGain + skyAdd, 0.0 );');
    this.sky.material.needsUpdate = true;
    this.scene.add(this.sky);

    // 3-cascade directional CSM: razor-sharp street shadows (0..115 m), piazza/canal (115..450 m) & wide lagoon (450..1850 m)
    this.csm = new CSM({
      camera: this.camera,
      parent: this.scene,
      cascades: 3,
      maxFar: 1850,
      mode: 'custom',
      customSplitsCallback: (_cascades, _near, _far, breaks) => {
        breaks.push(0.062, 0.245, 1.0);
      },
      shadowMapSize: 1536,
      lightNear: 1,
      lightFar: 3200,
      lightMargin: 360,
      lightDirection: new THREE.Vector3(-0.4, -0.6, 0.5).normalize(),
      lightIntensity: 3.75,
      shadowBias: -0.00018,
    });
    this.csm.fade = true;
    const cascadeBiases = [-0.00012, -0.00022, -0.00040];
    const cascadeNormalBiases = [0.06, 0.20, 0.48];
    for (let i = 0; i < this.csm.lights.length; i += 1) {
      this.csm.lights[i].shadow.bias = cascadeBiases[i] ?? -0.00025;
      this.csm.lights[i].shadow.normalBias = cascadeNormalBiases[i] ?? 0.30;
    }
    this.scene.add(this.hemisphere);

    this.stars = makeStars();
    this.scene.add(this.stars);

    const { points, material } = makeRain();
    this.rainPoints = points;
    this.rainMat = material;
    this.scene.add(this.rainPoints);

    const db = new THREE.Vector2();
    this.renderer.getDrawingBufferSize(db);
    this.post = new PostPipeline(db.x || 1280, db.y || 720);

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

  /** Hidden from the water's mirror pass. The sky is not: the water mirrors the real sky. */
  get reflectionHidden(): readonly THREE.Object3D[] {
    return [this.stars, this.rainPoints];
  }

  onResize(cb: (w: number, h: number) => void): void {
    this.resizeCallbacks.push(cb);
    const canvas = this.renderer.domElement;
    cb(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
  }

  resize(): void {
    const canvas = this.renderer.domElement;
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    this.csm.updateFrustums();
    for (let i = 0; i < this.resizeCallbacks.length; i += 1) {
      this.resizeCallbacks[i](w, h);
    }
  }

  forceShadowUpdate(): void {
    this.lastShadowCamKey = '';
    this.renderer.shadowMap.needsUpdate = true;
  }

  /** Chain 3-cascade CSM onto every lit material (preserving custom onBeforeCompile hooks) and bind selective PMREM. */
  bindReflectiveMaterials(root: THREE.Object3D): void {
    const seenRefl = new Set<THREE.MeshStandardMaterial>(this.reflectiveMats);
    const tex =
      this.activeEnv === 'night'
        ? this.envNight.texture
        : this.activeEnv === 'golden'
          ? this.envGolden.texture
          : this.envDay.texture;
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (
          (m instanceof THREE.MeshStandardMaterial ||
            m instanceof THREE.MeshLambertMaterial ||
            m instanceof THREE.MeshPhongMaterial) &&
          !this.csmMats.has(m)
        ) {
          this.csmMats.add(m);
          const prevCompile = m.onBeforeCompile;
          const prevKey = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : null;
          this.csm.setupMaterial(m);
          const csmCompile = m.onBeforeCompile;
          m.onBeforeCompile = (shader, renderer) => {
            csmCompile(shader, renderer);
            prevCompile(shader, renderer);
          };
          if (prevKey) {
            m.customProgramCacheKey = () => `csm3-${prevKey()}`;
          }
          m.needsUpdate = true;
        }
        if (m instanceof THREE.MeshStandardMaterial && !m.userData.skipEnvMap && !seenRefl.has(m)) {
          seenRefl.add(m);
          const scale = typeof m.userData.envScale === 'number' ? m.userData.envScale : 1.0;
          m.envMap = tex;
          m.envMapIntensity = 0.85 * scale;
          m.needsUpdate = true;
          this.reflectiveMats.push(m);
        }
      }
    });
  }

  /** Update sun, 3-cascade CSM, Canaletto sky, IBL environment, fog, night stars and rain. */
  updateAtmosphere(
    secondsOfDay: number,
    weather: WeatherState,
    focusX: number,
    focusY: number,
    _distance: number,
    dt: number,
    snap = false,
  ): void {
    const pos = sunAt(secondsOfDay);
    this.sunDir = pos.dir;
    this.day = daylight(secondsOfDay);
    this.golden = goldenHour(secondsOfDay);
    const targetHaze = hazeFor(weather);
    this.haze = stepHaze(this.haze, targetHaze, dt, snap || !this.atmosphereInitialized);
    this.atmosphereInitialized = true;

    // Three.js world vector toward sun: (east, up, -north)
    const sx = pos.dir[0];
    const sy = Math.max(0.06, pos.dir[2]);
    const sz = -pos.dir[1];

    // Swap pre-baked Venetian Sky PMREM strictly on reflective hero materials across day / golden hour / night
    const nextEnv: 'day' | 'golden' | 'night' = this.day < 0.25 ? 'night' : this.golden > 0.45 ? 'golden' : 'day';
    const envIntensity = THREE.MathUtils.lerp(0.45, 0.88, this.day) * (1 - this.haze * 0.25);
    const envChanged = nextEnv !== this.activeEnv;
    if (envChanged) this.activeEnv = nextEnv;
    const nextTex = nextEnv === 'night' ? this.envNight.texture : nextEnv === 'golden' ? this.envGolden.texture : this.envDay.texture;
    for (let i = 0; i < this.reflectiveMats.length; i += 1) {
      const m = this.reflectiveMats[i];
      const scale = typeof m.userData.envScale === 'number' ? m.userData.envScale : 1.0;
      if (envChanged) m.envMap = nextTex;
      m.envMapIntensity = envIntensity * scale;
    }

    // Sky shader uniforms (with gentle Adriatic clouds synced to weather)
    const u = this.sky.material.uniforms;
    u.turbidity.value = 3.2 + this.haze * 9.0 + this.golden * 3.8;
    u.rayleigh.value = 1.65 + this.golden * 1.45 - this.haze * 0.7;
    u.mieCoefficient.value = 0.0045 + this.haze * 0.02 + this.golden * 0.0065;
    u.mieDirectionalG.value = 0.84;
    u.sunPosition.value.set(sx, Math.max(-0.08, pos.dir[2]), sz).multiplyScalar(1000);
    if (u.cloudCoverage) u.cloudCoverage.value = THREE.MathUtils.clamp(weather.clouds * 0.42, 0, 0.55);
    if (u.cloudDensity) u.cloudDensity.value = 0.35;
    u.skyGain.value = THREE.MathUtils.lerp(0.14, 0.82, this.day) * (1 - this.haze * 0.22);
    tmpNightZenith.set(0.015, 0.028, 0.062).multiplyScalar(1 - this.day);
    tmpCaigoAdd.set(0.45, 0.49, 0.52).multiplyScalar(this.haze * this.day * 0.42);
    u.skyAdd.value.copy(tmpNightZenith).add(tmpCaigoAdd);

    // 3-cascade CSM directional sunlight / moonlight (CSM.lightDirection points FROM light TOWARD ground)
    let lightIntensity: number;
    if (pos.elevation > -4 * DEG) {
      tmpLightDir.set(-sx, -sy, -sz).normalize();
      tmpWarmSun.setHex(0xfff4e0).lerp(tmpGoldSun, this.golden * 0.88);
      lightIntensity = THREE.MathUtils.lerp(0.35, 3.85, this.day) * (1 - weather.clouds * 0.52);
    } else {
      tmpLightDir.set(0.55, -0.74, -0.39).normalize();
      tmpWarmSun.copy(tmpMoonCol);
      lightIntensity = 0.56;
    }
    this.csm.lightDirection.copy(tmpLightDir);
    for (let i = 0; i < this.csm.lights.length; i += 1) {
      this.csm.lights[i].color.copy(tmpWarmSun);
      this.csm.lights[i].intensity = lightIntensity;
    }

    this.shadowFrame += 1;
    this.camera.updateMatrixWorld();
    const cm = this.camera.matrixWorld.elements;
    const camKey = `${Math.round(cm[12] * 4)},${Math.round(cm[13] * 4)},${Math.round(cm[14] * 4)},${Math.round(cm[8] * 400)},${Math.round(cm[9] * 400)},${Math.round(cm[10] * 400)}`;
    const sunKey = tmpLightDir.x * 3 + tmpLightDir.y * 5 + tmpLightDir.z * 7;
    if (
      camKey !== this.lastShadowCamKey ||
      !(Math.abs(sunKey - this.lastShadowSun) < 0.004) ||
      this.shadowFrame % 30 === 0
    ) {
      this.csm.update();
      this.renderer.shadowMap.needsUpdate = true;
      this.lastShadowCamKey = camKey;
      this.lastShadowSun = sunKey;
    }

    // Hemisphere ambient fill calibrated for AgX: crisp cool Adriatic shadow fill without washing out sunlit Canaletto contrast
    tmpSkyDay.setHex(0xb6d6f6).lerp(tmpSkyGold, this.golden * 0.58);
    this.hemisphere.color.copy(tmpSkyNight).lerp(tmpSkyDay, this.day);
    this.hemisphere.groundColor.copy(tmpGndNight).lerp(tmpGndDay, this.day);
    this.hemisphere.intensity = THREE.MathUtils.lerp(0.34, 0.78, this.day);

    // Calibrated AgX exposure: rich sunlit Venetian ochre & deep sculptural shadows without clipping highlights
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(1.48, 0.88, this.day);

    // Mediterranean aerial perspective haze blends distant islands & lagoon seamlessly
    tmpFogClear.setHex(0xc8dceb).lerp(tmpFogGold, this.golden * 0.72);
    tmpFogClear.lerp(tmpFogCaigo, this.haze);
    this.fog.color.copy(tmpFogNight).lerp(tmpFogClear, this.day);
    this.fog.density = 0.000066 + Math.pow(this.haze, 2.2) * 0.00145;

    // Stars fade in cleanly at night
    const starMat = this.stars.material as THREE.PointsMaterial;
    starMat.opacity = THREE.MathUtils.clamp((1 - this.day) * (1 - weather.clouds * 0.85), 0, 0.9);
    this.stars.visible = starMat.opacity > 0.02;

    // Rain streaks during Scirocco / Acqua Alta (frozen cleanly while paused when dt <= 0)
    this.rainPoints.visible = weather.rain > 0.08;
    if (this.rainPoints.visible) {
      this.rainMat.opacity = weather.rain * 0.45;
      this.rainPoints.position.set(focusX, 0, -focusY);
      if (dt > 0) {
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
  }

  render(nightBloom: number): { calls: number; triangles: number } {
    return this.post.render(this.renderer, this.scene, this.camera, nightBloom);
  }

  dispose(): void {
    for (const off of this.listeners) off();
    this.post.dispose();
    this.csm.dispose();
    this.envDay.dispose();
    this.envGolden.dispose();
    this.envNight.dispose();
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
