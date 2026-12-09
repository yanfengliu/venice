// Stencil-safe single-scene-pass HDR post-processing pipeline for Venice:
// 1. Renders scene once into a HalfFloat HDR target with DepthStencilFormat DepthTexture (preserving
//    ground.ts canal-stencil-mask cutouts with zero extra geometry passes!).
// 2. Half-resolution depth-reconstructed SSAO (8 rotated Poisson taps + edge-preserving normal
//    reconstruction + depth-aware bilateral blur) for palazzo-to-paving & bridge-arch contact darkening.
// 3. Quarter-resolution thresholded nocturnal bloom (skipped cleanly during daytime for zero cost & glare)
//    giving warm Venetian street lanterns, palazzo windows & night canal reflections soft halation.
// 4. Final composite pass with 5-tap subpixel FXAA, official Three.js AgXToneMapping and sRGB output.

import * as THREE from 'three';
import { compileAhead } from './compile.ts';

const FULLSCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const SSAO_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uDepthTex;
  uniform mat4 uInvProj;
  uniform vec2 uTexelSize;
  uniform float uNear;
  uniform float uFar;

  varying vec2 vUv;

  vec3 viewPosFromDepth(vec2 uv, float depth) {
    vec4 ndc = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
    vec4 vp = uInvProj * ndc;
    return vp.xyz / max(vp.w, 1e-6);
  }

  float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  void main() {
    float d0 = texture2D(uDepthTex, vUv).r;
    if (d0 >= 0.99985) {
      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }

    vec3 p0 = viewPosFromDepth(vUv, d0);
    float dist = -p0.z;
    if (dist > 950.0) {
      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }

    // Edge-preserving view-space normal from smaller horizontal & vertical depth deltas (zero silhouette halos!)
    float dR = texture2D(uDepthTex, min(vUv + vec2(uTexelSize.x, 0.0), vec2(0.999))).r;
    float dL = texture2D(uDepthTex, max(vUv - vec2(uTexelSize.x, 0.0), vec2(0.001))).r;
    float dU = texture2D(uDepthTex, min(vUv + vec2(0.0, uTexelSize.y), vec2(0.999))).r;
    float dD = texture2D(uDepthTex, max(vUv - vec2(0.0, uTexelSize.y), vec2(0.001))).r;
    vec3 pR = viewPosFromDepth(vUv + vec2(uTexelSize.x, 0.0), dR);
    vec3 pL = viewPosFromDepth(vUv - vec2(uTexelSize.x, 0.0), dL);
    vec3 pU = viewPosFromDepth(vUv + vec2(0.0, uTexelSize.y), dU);
    vec3 pD = viewPosFromDepth(vUv - vec2(0.0, uTexelSize.y), dD);

    vec3 dPdx = abs(pR.z - p0.z) < abs(p0.z - pL.z) ? (pR - p0) : (p0 - pL);
    vec3 dPdy = abs(pU.z - p0.z) < abs(p0.z - pD.z) ? (pU - p0) : (p0 - pD);
    vec3 N = normalize(cross(dPdx, dPdy) + vec3(1e-6, 1e-6, 1e-6));

    // Adaptive architectural occlusion radius (tight 0.6 m at street level, up to 2.6 m in overview courtyards)
    float radiusM = clamp(dist * 0.022, 0.55, 2.60);
    // Project world radius to screen UV radius using perspective scaling
    float screenRad = clamp((radiusM / max(dist, 4.0)) * 1.25, 0.0035, 0.032);
    float aspect = uTexelSize.y / max(uTexelSize.x, 1e-6);

    float angle = ign(gl_FragCoord.xy) * 6.2831853;
    float ca = cos(angle);
    float sa = sin(angle);
    mat2 rot = mat2(ca, -sa, sa, ca);

    // 8 well-distributed Poisson disk taps
    vec2 taps[8];
    taps[0] = vec2( 0.24,  0.12);
    taps[1] = vec2(-0.32,  0.26);
    taps[2] = vec2( 0.14, -0.45);
    taps[3] = vec2(-0.56, -0.22);
    taps[4] = vec2( 0.62,  0.34);
    taps[5] = vec2(-0.18,  0.74);
    taps[6] = vec2( 0.48, -0.68);
    taps[7] = vec2(-0.82,  0.42);

    float bias = 0.06 + dist * 0.0012;
    float occ = 0.0;
    for (int i = 0; i < 8; i += 1) {
      vec2 off = (rot * taps[i]) * screenRad;
      off.x /= aspect;
      vec2 suv = clamp(vUv + off, vec2(0.001), vec2(0.999));
      float sd = texture2D(uDepthTex, suv).r;
      if (sd >= 0.99985) continue;
      vec3 sp = viewPosFromDepth(suv, sd);
      vec3 diff = sp - p0;
      float len2 = dot(diff, diff);
      if (len2 < 1e-5) continue;
      float len = sqrt(len2);
      vec3 dir = diff / len;
      float nd = max(0.0, dot(N, dir) - 0.12);
      float rangeFalloff = 1.0 - smoothstep(radiusM * 0.45, radiusM * 1.85, len);
      float zBias = smoothstep(bias, bias * 2.5, diff.z);
      occ += nd * rangeFalloff * zBias;
    }

    float distFade = 1.0 - smoothstep(380.0, 920.0, dist);
    float ao = clamp(1.0 - (occ * 0.27) * distFade, 0.34, 1.0);
    gl_FragColor = vec4(ao, dist / 1000.0, 0.0, 1.0);
  }
`;

const AO_BLUR_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uAoTex;
  uniform vec2 uTexelSize;

  varying vec2 vUv;

  void main() {
    vec2 center = texture2D(uAoTex, vUv).rg;
    float cAo = center.r;
    float cDist = center.g;
    if (cDist >= 0.95) {
      gl_FragColor = vec4(cAo, cDist, 0.0, 1.0);
      return;
    }

    float sum = cAo * 2.0;
    float wSum = 2.0;
    float depthThresh = max(0.0025, cDist * 0.035);

    for (int y = -1; y <= 1; y += 1) {
      for (int x = -1; x <= 1; x += 1) {
        if (x == 0 && y == 0) continue;
        vec2 suv = clamp(vUv + vec2(float(x), float(y)) * uTexelSize * 1.5, vec2(0.001), vec2(0.999));
        vec2 s = texture2D(uAoTex, suv).rg;
        float dz = abs(s.g - cDist);
        float w = exp(-dz / depthThresh);
        sum += s.r * w;
        wSum += w;
      }
    }

    gl_FragColor = vec4(sum / wSum, cDist, 0.0, 1.0);
  }
`;

const BLOOM_EXTRACT_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uSceneTex;
  uniform float uThreshold;
  uniform float uNightBloom;

  varying vec2 vUv;

  void main() {
    vec3 col = texture2D(uSceneTex, vUv).rgb;
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    float soft = smoothstep(uThreshold * 0.78, uThreshold * 1.45, lum);
    float excess = max(0.0, lum - uThreshold * 0.65);
    vec3 bright = col * (soft * min(excess / max(lum, 1e-4), 1.6)) * uNightBloom;
    gl_FragColor = vec4(min(bright, vec3(3.5)), 1.0);
  }
`;

const BLOOM_BLUR_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uInputTex;
  uniform vec2 uStep;

  varying vec2 vUv;

  void main() {
    vec3 sum = texture2D(uInputTex, vUv).rgb * 0.227027;
    vec2 o1 = uStep * 1.384615;
    vec2 o2 = uStep * 3.230769;
    sum += (texture2D(uInputTex, clamp(vUv + o1, vec2(0.002), vec2(0.998))).rgb +
            texture2D(uInputTex, clamp(vUv - o1, vec2(0.002), vec2(0.998))).rgb) * 0.316216;
    sum += (texture2D(uInputTex, clamp(vUv + o2, vec2(0.002), vec2(0.998))).rgb +
            texture2D(uInputTex, clamp(vUv - o2, vec2(0.002), vec2(0.998))).rgb) * 0.070270;
    gl_FragColor = vec4(sum, 1.0);
  }
`;

const COMPOSITE_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uSceneTex;
  uniform sampler2D uAoTex;
  uniform sampler2D uBloomTex;
  uniform vec2 uTexelSize;
  uniform float uAoStrength;
  uniform float uBloomStrength;

  varying vec2 vUv;

  float luma(vec3 c) {
    return dot(c, vec3(0.299, 0.587, 0.114));
  }

  const float LOOK_CONTRAST = 0.32;
  const float LOOK_SATURATION = 1.2;

  void main() {
    // Fast edge-directed FXAA luma smoothing (keeps mullions, bridge rails & cornices razor-clean without MSAA)
    vec3 rgbM = texture2D(uSceneTex, vUv).rgb;
    vec3 rgbNW = texture2D(uSceneTex, clamp(vUv + vec2(-1.0, -1.0) * uTexelSize, vec2(0.0005), vec2(0.9995))).rgb;
    vec3 rgbNE = texture2D(uSceneTex, clamp(vUv + vec2( 1.0, -1.0) * uTexelSize, vec2(0.0005), vec2(0.9995))).rgb;
    vec3 rgbSW = texture2D(uSceneTex, clamp(vUv + vec2(-1.0,  1.0) * uTexelSize, vec2(0.0005), vec2(0.9995))).rgb;
    vec3 rgbSE = texture2D(uSceneTex, clamp(vUv + vec2( 1.0,  1.0) * uTexelSize, vec2(0.0005), vec2(0.9995))).rgb;

    float lM = luma(rgbM);
    float lNW = luma(rgbNW);
    float lNE = luma(rgbNE);
    float lSW = luma(rgbSW);
    float lSE = luma(rgbSE);
    float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
    float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));

    vec2 dir;
    dir.x = -((lNW + lNE) - (lSW + lSE));
    dir.y =  ((lNW + lSW) - (lNE + lSE));
    float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
    float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
    dir = clamp(dir * rcpDirMin, vec2(-5.0), vec2(5.0)) * uTexelSize;

    vec3 rgbA = 0.5 * (
      texture2D(uSceneTex, clamp(vUv + dir * (1.0 / 3.0 - 0.5), vec2(0.0005), vec2(0.9995))).rgb +
      texture2D(uSceneTex, clamp(vUv + dir * (2.0 / 3.0 - 0.5), vec2(0.0005), vec2(0.9995))).rgb
    );
    vec3 rgbB = rgbA * 0.5 + 0.25 * (
      texture2D(uSceneTex, clamp(vUv + dir * -0.5, vec2(0.0005), vec2(0.9995))).rgb +
      texture2D(uSceneTex, clamp(vUv + dir *  0.5, vec2(0.0005), vec2(0.9995))).rgb
    );
    float lB = luma(rgbB);
    vec3 color = (lB < lMin || lB > lMax) ? rgbA : rgbB;

    // Apply bilateral depth-buffer SSAO (crevice darkening under arches, cornices & piazza walls; untouched on sky)
    float ao = texture2D(uAoTex, vUv).r;
    color *= mix(1.0, ao, uAoStrength);

    // Subtle thresholded nocturnal bloom on warm Venetian lanterns, palazzo windows & night canal reflections
    if (uBloomStrength > 0.001) {
      vec3 bloom = texture2D(uBloomTex, vUv).rgb;
      color += bloom * uBloomStrength;
    }

    gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
    #include <tonemapping_fragment>
    // AgX keeps highlights from clipping but on its own renders midday flat and greyish. This is
    // the usual companion look: an S-curve that steepens the mid tones and leaves black and white
    // where they are, and fuller colour. Both are applied to display-encoded values.
    vec3 graded = pow(clamp(gl_FragColor.rgb, 0.0, 1.0), vec3(1.0 / 2.2));
    graded = mix(graded, graded * graded * (3.0 - 2.0 * graded), LOOK_CONTRAST);
    float gradedLuma = dot(graded, vec3(0.2126, 0.7152, 0.0722));
    graded = clamp(gradedLuma + (graded - gradedLuma) * LOOK_SATURATION, 0.0, 1.0);
    gl_FragColor.rgb = pow(graded, vec3(2.2));
    #include <colorspace_fragment>
  }
`;

export class PostPipeline {
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadGeo: THREE.BufferGeometry;
  private readonly quadMesh: THREE.Mesh;

  private readonly depthTex: THREE.DepthTexture;
  private readonly sceneRT: THREE.WebGLRenderTarget;
  private readonly aoRT: THREE.WebGLRenderTarget;
  private readonly aoBlurRT: THREE.WebGLRenderTarget;
  private readonly bloomA: THREE.WebGLRenderTarget;
  private readonly bloomB: THREE.WebGLRenderTarget;

  private readonly aoMat: THREE.ShaderMaterial;
  private readonly aoBlurMat: THREE.ShaderMaterial;
  private readonly bloomExtractMat: THREE.ShaderMaterial;
  private readonly bloomBlurMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;

  private readonly dbSize = new THREE.Vector2();
  private readonly invProj = new THREE.Matrix4();
  private curW = 0;
  private curH = 0;

  constructor(initialWidth = 1280, initialHeight = 720) {
    // Full-screen oversized triangle (1 draw call, zero diagonal seam)
    this.quadGeo = new THREE.BufferGeometry();
    this.quadGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
    );
    this.quadGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));

    const w = Math.max(16, initialWidth);
    const h = Math.max(16, initialHeight);
    const halfW = Math.max(8, Math.round(w * 0.5));
    const halfH = Math.max(8, Math.round(h * 0.5));
    const qtrW = Math.max(8, Math.round(w * 0.25));
    const qtrH = Math.max(8, Math.round(h * 0.25));
    this.curW = w;
    this.curH = h;

    // DepthStencilFormat DepthTexture preserves ground.ts canal-stencil-mask AND feeds depth-only SSAO in 1 pass!
    this.depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedInt248Type);
    this.depthTex.format = THREE.DepthStencilFormat;
    this.depthTex.minFilter = THREE.NearestFilter;
    this.depthTex.magFilter = THREE.NearestFilter;

    this.sceneRT = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: true,
      depthTexture: this.depthTex,
      generateMipmaps: false,
    });

    this.aoRT = new THREE.WebGLRenderTarget(halfW, halfH, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });

    this.aoBlurRT = new THREE.WebGLRenderTarget(halfW, halfH, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });

    this.bloomA = new THREE.WebGLRenderTarget(qtrW, qtrH, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });

    this.bloomB = new THREE.WebGLRenderTarget(qtrW, qtrH, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });

    this.aoMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: SSAO_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uDepthTex: { value: this.depthTex },
        uInvProj: { value: this.invProj },
        uTexelSize: { value: new THREE.Vector2(1 / halfW, 1 / halfH) },
        uNear: { value: 3.0 },
        uFar: { value: 20_000 },
      },
    });

    this.aoBlurMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: AO_BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uAoTex: { value: this.aoRT.texture },
        uTexelSize: { value: new THREE.Vector2(1 / halfW, 1 / halfH) },
      },
    });

    this.bloomExtractMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_EXTRACT_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uSceneTex: { value: this.sceneRT.texture },
        uThreshold: { value: 0.62 },
        uNightBloom: { value: 0 },
      },
    });

    this.bloomBlurMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLOOM_BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uInputTex: { value: this.bloomA.texture },
        uStep: { value: new THREE.Vector2(1 / qtrW, 0) },
      },
    });

    this.compositeMat = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: true,
      uniforms: {
        uSceneTex: { value: this.sceneRT.texture },
        uAoTex: { value: this.aoBlurRT.texture },
        uBloomTex: { value: this.bloomA.texture },
        uTexelSize: { value: new THREE.Vector2(1 / w, 1 / h) },
        uAoStrength: { value: 0.64 },
        uBloomStrength: { value: 0 },
      },
    });

    this.quadMesh = new THREE.Mesh(this.quadGeo, this.compositeMat);
    this.quadMesh.frustumCulled = false;
    this.quadScene.add(this.quadMesh);
  }

  private syncSize(w: number, h: number): void {
    const nw = Math.max(16, Math.round(w));
    const nh = Math.max(16, Math.round(h));
    if (nw === this.curW && nh === this.curH) return;
    this.curW = nw;
    this.curH = nh;
    const halfW = Math.max(8, Math.round(nw * 0.5));
    const halfH = Math.max(8, Math.round(nh * 0.5));
    const qtrW = Math.max(8, Math.round(nw * 0.25));
    const qtrH = Math.max(8, Math.round(nh * 0.25));
    this.sceneRT.setSize(nw, nh);
    this.aoRT.setSize(halfW, halfH);
    this.aoBlurRT.setSize(halfW, halfH);
    this.bloomA.setSize(qtrW, qtrH);
    this.bloomB.setSize(qtrW, qtrH);
    this.aoMat.uniforms.uTexelSize.value.set(1 / halfW, 1 / halfH);
    this.aoBlurMat.uniforms.uTexelSize.value.set(1 / halfW, 1 / halfH);
    this.compositeMat.uniforms.uTexelSize.value.set(1 / nw, 1 / nh);
  }

  render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    nightBloom: number,
  ): { calls: number; triangles: number } {
    renderer.getDrawingBufferSize(this.dbSize);
    if (this.dbSize.x > 0 && this.dbSize.y > 0) {
      this.syncSize(this.dbSize.x, this.dbSize.y);
    }

    // 1. Main HDR scene render (preserves canal-stencil-mask and writes hardware DepthTexture in 1 pass!)
    renderer.setRenderTarget(this.sceneRT);
    renderer.autoClear = true;
    renderer.state.buffers.depth.setMask(true);
    renderer.state.buffers.stencil.setMask(0xff);
    renderer.render(scene, camera);
    let calls = renderer.info.render.calls;
    let triangles = renderer.info.render.triangles;

    // 2. Half-resolution depth-buffer SSAO + depth-aware bilateral blur
    this.invProj.copy(camera.projectionMatrixInverse);
    this.aoMat.uniforms.uNear.value = camera.near;
    this.aoMat.uniforms.uFar.value = camera.far;
    this.quadMesh.material = this.aoMat;
    renderer.setRenderTarget(this.aoRT);
    renderer.render(this.quadScene, this.quadCam);
    calls += renderer.info.render.calls;
    triangles += renderer.info.render.triangles;

    this.quadMesh.material = this.aoBlurMat;
    renderer.setRenderTarget(this.aoBlurRT);
    renderer.render(this.quadScene, this.quadCam);
    calls += renderer.info.render.calls;
    triangles += renderer.info.render.triangles;

    // 3. Thresholded nocturnal bloom (strictly zero cost & zero glare during bright daytime!)
    const bloomAmt = Math.max(0, Math.min(1, nightBloom));
    if (bloomAmt > 0.02) {
      const qtrW = this.bloomA.width;
      const qtrH = this.bloomA.height;
      this.bloomExtractMat.uniforms.uNightBloom.value = bloomAmt;
      this.quadMesh.material = this.bloomExtractMat;
      renderer.setRenderTarget(this.bloomA);
      renderer.render(this.quadScene, this.quadCam);
      calls += renderer.info.render.calls;
      triangles += renderer.info.render.triangles;

      this.bloomBlurMat.uniforms.uInputTex.value = this.bloomA.texture;
      this.bloomBlurMat.uniforms.uStep.value.set(1.25 / qtrW, 0);
      this.quadMesh.material = this.bloomBlurMat;
      renderer.setRenderTarget(this.bloomB);
      renderer.render(this.quadScene, this.quadCam);
      calls += renderer.info.render.calls;
      triangles += renderer.info.render.triangles;

      this.bloomBlurMat.uniforms.uInputTex.value = this.bloomB.texture;
      this.bloomBlurMat.uniforms.uStep.value.set(0, 1.25 / qtrH);
      renderer.setRenderTarget(this.bloomA);
      renderer.render(this.quadScene, this.quadCam);
      calls += renderer.info.render.calls;
      triangles += renderer.info.render.triangles;
    }

    // 4. Final FXAA + SSAO + Bloom + official Three.js AgXToneMapping + sRGB composite to screen
    this.compositeMat.uniforms.uBloomStrength.value = bloomAmt > 0.02 ? bloomAmt * 0.62 : 0;
    this.quadMesh.material = this.compositeMat;
    renderer.setRenderTarget(null);
    renderer.render(this.quadScene, this.quadCam);
    calls += renderer.info.render.calls;
    triangles += renderer.info.render.triangles;

    return { calls, triangles };
  }

  /**
   * Starts compiling every program a frame needs (the scene's, for the target the scene is drawn into, and this
   * pipeline's own) and resolves when the GPU has them all. Nothing is drawn and nothing waits: the compiles run
   * on the GPU's own threads, so the caller can carry on with other start-up work meanwhile.
   * The water's mirror draws the scene with a clipping plane, which needs programs of its own: the water
   * compiles those (water.ts), and the wait here covers only the programs built here (compile.ts says why).
   */
  compileAsync(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): Promise<void> {
    const prevTarget = renderer.getRenderTarget();
    const prevMaterial = this.quadMesh.material;
    return compileAhead(renderer, () => {
      try {
        // A program is built for the target it draws into: only the screen gets tone mapping and sRGB encoding
        renderer.setRenderTarget(this.sceneRT);
        renderer.compile(scene, camera);
        const passes: [THREE.ShaderMaterial, THREE.WebGLRenderTarget | null][] = [
          [this.aoMat, this.aoRT],
          [this.aoBlurMat, this.aoBlurRT],
          [this.bloomExtractMat, this.bloomA],
          [this.bloomBlurMat, this.bloomB],
          [this.compositeMat, null],
        ];
        for (const [material, target] of passes) {
          this.quadMesh.material = material;
          renderer.setRenderTarget(target);
          renderer.compile(this.quadScene, this.quadCam);
        }
      } finally {
        this.quadMesh.material = prevMaterial;
        renderer.setRenderTarget(prevTarget);
      }
    });
  }

  dispose(): void {
    this.quadGeo.dispose();
    this.depthTex.dispose();
    this.sceneRT.dispose();
    this.aoRT.dispose();
    this.aoBlurRT.dispose();
    this.bloomA.dispose();
    this.bloomB.dispose();
    this.aoMat.dispose();
    this.aoBlurMat.dispose();
    this.bloomExtractMat.dispose();
    this.bloomBlurMat.dispose();
    this.compositeMat.dispose();
  }
}
