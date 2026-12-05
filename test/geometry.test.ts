// 3D rendering geometry, winding, concavity, Acqua Alta ground relief, binary model validation,
// directional Kelvin wake shader uniforms and occlusion-aware picking tests (F14, F15, F21-F24).

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pickEntity, screenOf } from '../src/app/inspect.ts';
import { decodeModel, type ModelInfo } from '../src/render/models/library.ts';
import { buildBridgesAndRails } from '../src/render/static/bridges.ts';
import { buildBuildings } from '../src/render/static/buildings.ts';
import { buildGround } from '../src/render/static/ground.ts';
import { createWaterLayer } from '../src/render/static/water.ts';
import { pointInFlatRing, project } from '../src/shared/geo.ts';
import { Sim } from '../src/sim/sim.ts';
import { loadDiskLayout } from './helpers/layout.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Venice 3D geometry, winding, models and occlusion-aware picking', async () => {
  const layout = await loadDiskLayout();
  let hadDocument = false;
  let origDocument: unknown;

  beforeAll(() => {
    hadDocument = 'document' in globalThis;
    origDocument = (globalThis as Record<string, unknown>).document;
    // Provide a lightweight no-op 2D canvas so buildGround/buildBuildings construct exact production meshes under Node
    const noopCtx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      closePath() {},
      fill() {},
      stroke() {},
    };
    (globalThis as Record<string, unknown>).document = {
      createElement: () => ({ width: 256, height: 256, getContext: () => noopCtx }),
    };
  });

  afterAll(() => {
    if (hadDocument) (globalThis as Record<string, unknown>).document = origDocument;
    else delete (globalThis as Record<string, unknown>).document;
  });

  it('subdivides Piazza San Marco ground relief below +0.85 m so Acqua Alta physically floods the piazza (F14)', () => {
    const ground = buildGround(layout.land, layout.canals);
    ground.group.updateMatrixWorld(true);
    const [sx, sy] = project(45.4342, 12.3385);
    const ray = new THREE.Raycaster(new THREE.Vector3(sx, 20, -sy), new THREE.Vector3(0, -1, 0));
    const groundMeshes = ground.group.children.filter((c) => c.name === 'venice-islands' || c.name === 'venice-surfaces');
    expect(groundMeshes.length).toBeGreaterThanOrEqual(2);
    const hits = ray.intersectObjects(groundMeshes, true);
    expect(hits.length).toBeGreaterThan(0);
    // Highest surface hit at Piazza San Marco must stay below +0.85 m so water at +0.87..+1.35 m physically submerges it
    expect(hits[0].point.y).toBeLessThan(0.85);
  });

  it('builds outward front-facing bridge decks on Ponte di Rialto and Venetian footbridges (F15)', () => {
    const bridges = buildBridgesAndRails(layout.streets);
    bridges.updateMatrixWorld(true);
    const rialto = layout.streets.bridges.find((b) => b.style === 'rialto')!;
    expect(rialto).toBeDefined();
    const mx = (rialto.x0 + rialto.x1) * 0.5;
    const my = (rialto.y0 + rialto.y1) * 0.5;
    const ray = new THREE.Raycaster(new THREE.Vector3(mx, 30, -my), new THREE.Vector3(0, -1, 0));
    const hits = ray.intersectObject(bridges, true);
    expect(hits.length).toBeGreaterThan(0);
    // Front-side downward ray hits the upper arch crown of Ponte di Rialto (> 6.5 m) with upward (+Y) face normal
    expect(hits[0].point.y).toBeGreaterThan(6.5);
    expect(hits[0].face?.normal.y ?? 0).toBeGreaterThan(0.5);

    // Sample 25 ordinary stone/iron footbridges: every bridge crown catches a front-side downward ray
    const sample = layout.streets.bridges.filter((b) => b.style === 'stone' || b.style === 'iron').slice(0, 25);
    let hitCount = 0;
    for (const br of sample) {
      const bx = (br.x0 + br.x1) * 0.5;
      const by = (br.y0 + br.y1) * 0.5;
      const r = new THREE.Raycaster(new THREE.Vector3(bx, 25, -by), new THREE.Vector3(0, -1, 0));
      const h = r.intersectObject(bridges, true);
      if (h.length > 0 && (h[0].face?.normal.y ?? 0) > 0.3) hitCount += 1;
    }
    expect(hitCount).toBe(sample.length);
  });

  it('decodes all Venetian vessel .bin models with outward front-facing hulls and rejects corrupt binaries (F15, F23)', () => {
    const indexPath = join(repoRoot, 'public/models/index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { models: ModelInfo[] };
    const vessels = index.models.filter((m) => m.category === 'vessel');
    expect(vessels.length).toBe(7);

    const mat = new THREE.MeshBasicMaterial({ side: THREE.FrontSide });
    for (const info of vessels) {
      const buf = readFileSync(join(repoRoot, 'public/models', info.file));
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const model = decodeModel(info, ab);
      const mesh = new THREE.Mesh(model.geometry, mat);
      mesh.updateMatrixWorld(true);

      // Front-side downward ray onto vessel center must hit upper deck/cabin (y > 0, +Y normal), never an inverted keel
      const down = new THREE.Raycaster(new THREE.Vector3(0, 10, 0), new THREE.Vector3(0, -1, 0));
      const downHits = down.intersectObject(mesh);
      expect(downHits.length, `${info.id} front-side top hit`).toBeGreaterThan(0);
      expect(downHits[0].point.y, `${info.id} top hit above waterline`).toBeGreaterThan(0);
      expect(downHits[0].face?.normal.y ?? 0, `${info.id} upward top normal`).toBeGreaterThan(0.2);

      // Front-side starboard lateral ray toward hull midship must hit the outward starboard flank (+Z normal)
      const midY = info.box[1] + info.box[4] * 0.25;
      const side = new THREE.Raycaster(new THREE.Vector3(0, midY, 20), new THREE.Vector3(0, 0, -1));
      const sideHits = side.intersectObject(mesh);
      expect(sideHits.length, `${info.id} front-side hull flank hit`).toBeGreaterThan(0);
      expect(sideHits[0].face?.normal.z ?? 0, `${info.id} outward starboard normal`).toBeGreaterThan(0.1);
      model.geometry.dispose();
    }
    mat.dispose();

    // F23: corrupt/truncated binary buffers must throw explicitly instead of producing silent broken geometry
    const sampleInfo = vessels[0];
    expect(() => decodeModel(sampleInfo, new ArrayBuffer(12))).toThrow(/Truncated model binary/);
    expect(() => decodeModel({ ...sampleInfo, vertices: 0 }, new ArrayBuffer(1024))).toThrow(/Invalid model header/);
    const offset = Math.ceil((sampleInfo.vertices * 6 + sampleInfo.vertices) / 4) * 4;
    const corrupt = new ArrayBuffer(offset + sampleInfo.triangles * 6);
    new Uint16Array(corrupt, offset, 3).set([0, 1, sampleInfo.vertices + 5]);
    expect(() => decodeModel(sampleInfo, corrupt)).toThrow(/Corrupt index/);
  });

  it('triangulates concave L/U-shaped building roofs strictly inside footprints with upward normals (F21)', () => {
    const concaveBuildings = [
      {
        poly: [0, 0, 30, 0, 30, 10, 10, 10, 10, 30, 0, 30],
        h: 12,
        roof: 'hip' as const,
        tone: 1,
        kind: 'palazzo' as const,
        sestiere: 'san-marco' as const,
      },
      {
        poly: [50, 0, 90, 0, 90, 35, 78, 35, 78, 12, 62, 12, 62, 35, 50, 35],
        h: 14,
        roof: 'pitched' as const,
        tone: 2,
        kind: 'palazzo' as const,
        sestiere: 'dorsoduro' as const,
      },
    ];
    const world = buildBuildings(concaveBuildings);
    const roofMesh = world.group.children.find((c) => c.name === 'venice-roofs') as THREE.Mesh;
    expect(roofMesh).toBeDefined();
    const pos = roofMesh.geometry.getAttribute('position');
    const idx = roofMesh.geometry.getIndex();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const n = new THREE.Vector3();
    const triCount = idx ? idx.count / 3 : pos.count / 3;
    expect(triCount).toBeGreaterThan(0);
    for (let t = 0; t < triCount; t += 1) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0);
      b.fromBufferAttribute(pos, i1);
      c.fromBufferAttribute(pos, i2);
      e1.subVectors(b, a);
      e2.subVectors(c, a);
      n.crossVectors(e1, e2);
      // Every roof triangle must face upward (+Y)
      expect(n.y).toBeGreaterThan(0);
      // Every roof triangle centroid (x, -z) must lie inside one of the two concave footprints (never spanning the courtyard!)
      const cx = (a.x + b.x + c.x) / 3;
      const cy = -(a.z + b.z + c.z) / 3;
      const inside = pointInFlatRing(cx, cy, concaveBuildings[0].poly) || pointInFlatRing(cx, cy, concaveBuildings[1].poly);
      expect(inside).toBe(true);
    }
  });

  it('rejects vessels occluded behind buildings during screen-space picking (F22)', () => {
    const sim = new Sim(layout, { seed: 7, startTime: 9 * 3600 });
    const target = sim.marine.vessels[0];
    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 1, 10000);
    // Position camera 80 m south of target looking straight at target
    const h = sim.tide.lagoonLevelM + 1.4;
    camera.position.set(target.x, 18, -target.y + 80);
    camera.lookAt(target.x, h, -target.y);
    camera.updateMatrixWorld(true);

    const w = 1280;
    const vh = 720;
    const scr = screenOf(camera, target.x, target.y, h, w, vh);
    expect(scr.onScreen).toBe(true);

    // Without occluders, clicking the vessel picks it cleanly
    const unoccluded = pickEntity(sim, camera, scr.sx, scr.sy, w, vh, []);
    expect(unoccluded).toEqual({ kind: 'vessel', id: target.id });

    // Place a tall Venetian palazzo wall directly between camera and target vessel
    const wall = new THREE.Mesh(new THREE.BoxGeometry(60, 40, 12), new THREE.MeshBasicMaterial());
    wall.position.set(target.x, 15, -target.y + 35);
    wall.updateMatrixWorld(true);
    const occluded = pickEntity(sim, camera, scr.sx, scr.sy, w, vh, [wall]);
    expect(occluded?.kind === 'vessel' && occluded.id === target.id).toBe(false);
    wall.geometry.dispose();
    (wall.material as THREE.Material).dispose();
  });

  it('configures directional Kelvin V-wake uniforms on the lagoon water shader (F24)', () => {
    const water = createWaterLayer();
    const mat = water.mesh.material as THREE.ShaderMaterial;
    expect(mat.uniforms.uWakes).toBeDefined();
    expect(mat.uniforms.uWakeDirs).toBeDefined();
    expect(mat.fragmentShader).toContain('uWakeDirs');
    water.mesh.geometry.dispose();
    mat.dispose();
  });
});
