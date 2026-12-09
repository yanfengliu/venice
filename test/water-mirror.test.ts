// The water's mirror must show nothing that lies under the water, and must get there without the GPU clipping
// the scene's geometry: on the owner's GPU an oblique near plane, which clipped every quay wall and pile at the
// waterline, cost 2 to 2.4 ms of every frame while the camera moved over the whole city. Checked with a
// stand-in renderer that records what the mirror is drawn and compiled with.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createWaterLayer } from '../src/render/static/water.ts';

interface Seen {
  scene: THREE.Object3D;
  camera: THREE.Camera;
  clipping: THREE.Plane[];
  projection: THREE.Matrix4;
  target: unknown;
}

function recordingRenderer(): { renderer: THREE.WebGLRenderer; drawn: Seen[]; compiled: Seen[]; clippingNow: () => THREE.Plane[] } {
  const drawn: Seen[] = [];
  const compiled: Seen[] = [];
  let target: unknown = null;
  const see = (scene: THREE.Object3D, camera: THREE.Camera): Seen => ({
    scene,
    camera,
    clipping: fake.clippingPlanes.map((p) => p.clone()),
    projection: camera.projectionMatrix.clone(),
    target,
  });
  const fake = {
    clippingPlanes: [] as THREE.Plane[],
    autoClear: true,
    xr: { enabled: false },
    shadowMap: { needsUpdate: false, autoUpdate: false },
    info: { render: { calls: 0, triangles: 0 } },
    state: { buffers: { depth: { setMask: (): void => {} }, stencil: { setMask: (): void => {} } } },
    getDrawingBufferSize: (v: THREE.Vector2): THREE.Vector2 => v.set(3200, 1800),
    getRenderTarget: (): unknown => target,
    setRenderTarget: (t: unknown): void => {
      target = t;
    },
    getClearColor: (c: THREE.Color): THREE.Color => c,
    getClearAlpha: (): number => 1,
    setClearColor: (): void => {},
    render: (scene: THREE.Object3D, camera: THREE.Camera): void => {
      drawn.push(see(scene, camera));
    },
    compileAsync: (scene: THREE.Object3D, camera: THREE.Camera): Promise<THREE.Object3D> => {
      compiled.push(see(scene, camera));
      return Promise.resolve(scene);
    },
  };
  return { renderer: fake as unknown as THREE.WebGLRenderer, drawn, compiled, clippingNow: () => fake.clippingPlanes };
}

const WATER_Y = 0.42;

function view(): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(42, 2560 / 1440, 3, 20_000);
  camera.position.set(120, 260, 380);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return camera;
}

describe("the water's mirror", () => {
  it('cuts away what is under the water with a plane at the waterline, not by clipping geometry in the projection', () => {
    const water = createWaterLayer();
    water.mesh.position.y = WATER_Y;
    const scene = new THREE.Scene();
    const camera = view();
    const { renderer, drawn, clippingNow } = recordingRenderer();
    water.renderReflection(renderer, scene, camera, [], 4);

    expect(drawn).toHaveLength(1);
    const mirror = drawn[0];
    expect(mirror.scene).toBe(scene);
    expect(mirror.camera).not.toBe(camera);
    // The view's own projection: an oblique near plane would have rewritten its third row
    for (let i = 0; i < 16; i += 1) expect(mirror.projection.elements[i]).toBeCloseTo(camera.projectionMatrix.elements[i], 9);
    // One plane, facing up, just under the waterline: what lies 5 cm down is cut away, what is 3 cm down is kept
    expect(mirror.clipping).toHaveLength(1);
    const [plane] = mirror.clipping;
    expect(plane.normal.y).toBeCloseTo(1, 9);
    expect(plane.distanceToPoint(new THREE.Vector3(37, WATER_Y - 0.05, -12))).toBeLessThan(0);
    expect(plane.distanceToPoint(new THREE.Vector3(37, WATER_Y - 0.03, -12))).toBeGreaterThan(0);
    // The rest of the frame is drawn without it
    expect(clippingNow()).toHaveLength(0);
    water.dispose();
  });

  it('follows the tide', () => {
    const water = createWaterLayer();
    const scene = new THREE.Scene();
    const { renderer, drawn } = recordingRenderer();
    for (const level of [-0.6, 0.35, 1.4]) {
      water.mesh.position.y = level;
      water.renderReflection(renderer, scene, view(), [], 1);
      const plane = drawn[drawn.length - 1].clipping[0];
      expect(plane.distanceToPoint(new THREE.Vector3(0, level - 0.04, 0))).toBeCloseTo(0, 9);
    }
    water.dispose();
  });

  it("has its programs compiled ahead with the same plane, into the mirror's own target", () => {
    const water = createWaterLayer();
    const scene = new THREE.Scene();
    const camera = view();
    const { renderer, drawn, compiled, clippingNow } = recordingRenderer();
    void water.compileAsync(renderer, scene, camera);
    const ofScene = compiled.filter((c) => c.scene === scene);
    expect(ofScene, 'the scene is compiled once for the mirror').toHaveLength(1);
    expect(ofScene[0].clipping).toHaveLength(1);
    expect(clippingNow()).toHaveLength(0);
    // The target it was compiled for is the one the mirror is drawn into
    water.mesh.position.y = WATER_Y;
    water.renderReflection(renderer, scene, camera, [], 4);
    expect(drawn[drawn.length - 1].target).toBe(ofScene[0].target);
    expect(ofScene[0].target).not.toBeNull();
    water.dispose();
  });
});
