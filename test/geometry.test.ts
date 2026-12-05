// 3D rendering geometry, winding, concavity, Acqua Alta ground relief, binary model validation,
// directional Kelvin wake shader uniforms and occlusion-aware picking tests (F14, F15, F21-F24).

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pickEntity, screenOf } from '../src/app/inspect.ts';
import { presetById } from '../src/app/presets.ts';
import { MeshBuilder, fillFlatPolygon, rgb } from '../src/render/builder.ts';
import { PeopleLayer } from '../src/render/dynamic/people-layer.ts';
import { VesselLayer } from '../src/render/dynamic/vessel-layer.ts';
import { assertRequiredModels, decodeModel, type Model, type ModelInfo } from '../src/render/models/library.ts';
import { buildBridgesAndRails } from '../src/render/static/bridges.ts';
import { buildBuildings } from '../src/render/static/buildings.ts';
import { buildGround } from '../src/render/static/ground.ts';
import { buildProps } from '../src/render/static/props.ts';
import { createWaterLayer } from '../src/render/static/water.ts';
import { buildStaticWorld } from '../src/render/world.ts';
import { bridgeArchOffset, closestOnSegment, pointInFlatRing, project } from '../src/shared/geo.ts';
import { elevationAt } from '../src/shared/sestieri.ts';
import { WalkNet } from '../src/sim/city/walk-net.ts';
import { CONFIG } from '../src/sim/config.ts';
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
    // F14: venice-surfaces must NOT use negative polygonOffset that pushes dry Piazza paving in front of +87 cm flood water
    const surfMesh = ground.group.getObjectByName('venice-surfaces') as THREE.Mesh;
    expect(surfMesh).toBeDefined();
    expect((surfMesh.material as THREE.MeshLambertMaterial).polygonOffset).toBe(false);
    // F22: opaque ACTV pier shelters are registered as picking occluders
    const fullWorld = buildStaticWorld(layout);
    expect(fullWorld.occluders.some((o) => o.name === 'actv-imbarcaderi')).toBe(true);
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

    // F1: every shipped vessel .bin model's 3D vertices stay strictly inside its CONFIG OBB (beamM, lengthM, airDraftM)
    const modelToKind: Record<string, keyof typeof CONFIG.marine.classes> = {
      'venice-vaporetto': 'vaporetto',
      'venice-gondola': 'gondola',
      'venice-traghetto': 'traghetto',
      'venice-water-taxi': 'waterTaxi',
      'venice-cargo-barge': 'cargoBarge',
      'venice-waste-barge': 'wasteBarge',
      'venice-emergency': 'emergency',
    };
    const mat = new THREE.MeshBasicMaterial({ side: THREE.FrontSide });
    for (const info of vessels) {
      const buf = readFileSync(join(repoRoot, 'public/models', info.file));
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const model = decodeModel(info, ab);
      model.geometry.computeBoundingBox();
      const bb = model.geometry.boundingBox!;
      const kind = modelToKind[info.id];
      if (kind) {
        const spec = CONFIG.marine.classes[kind];
        expect(Math.max(Math.abs(bb.min.x), Math.abs(bb.max.x)), `${info.id} beam <= beamM/2`).toBeLessThanOrEqual(spec.beamM * 0.5 + 1e-3);
        expect(Math.max(Math.abs(bb.min.z), Math.abs(bb.max.z)), `${info.id} length <= lengthM/2`).toBeLessThanOrEqual(spec.lengthM * 0.5 + 1e-3);
        expect(bb.max.y, `${info.id} height <= airDraftM`).toBeLessThanOrEqual(spec.airDraftM + 1e-3);
      }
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

    // F23: corrupt, truncated, zero-filled degenerate buffers and partial manifests must throw explicitly
    const sampleInfo = vessels[0];
    expect(() => decodeModel(sampleInfo, new ArrayBuffer(12))).toThrow(/Truncated model binary/);
    expect(() => decodeModel({ ...sampleInfo, vertices: 0 }, new ArrayBuffer(1024))).toThrow(/Invalid model header/);
    const offset = Math.ceil((sampleInfo.vertices * 6 + sampleInfo.vertices) / 4) * 4;
    const zeroBuf = new ArrayBuffer(offset + sampleInfo.triangles * 6);
    expect(() => decodeModel(sampleInfo, zeroBuf)).toThrow(/degenerate model geometry/i);
    // F23: partially zeroing a real vessel binary leaving only 1 surviving triangle MUST also throw!
    const vapInfo = vessels.find((m) => m.id === 'venice-vaporetto')!;
    const partialZero = new Uint8Array(readFileSync(join(repoRoot, 'public/models', vapInfo.file)));
    for (let i = 2190; i <= 3119 && i < partialZero.length; i += 1) partialZero[i] = 0;
    expect(() => decodeModel(vapInfo, partialZero.buffer.slice(partialZero.byteOffset, partialZero.byteOffset + partialZero.byteLength))).toThrow(
      /degenerate model geometry/i,
    );
    const corrupt = new ArrayBuffer(offset + sampleInfo.triangles * 6);
    new Uint16Array(corrupt, offset, 3).set([0, 1, sampleInfo.vertices + 5]);
    expect(() => decodeModel(sampleInfo, corrupt)).toThrow(/Corrupt index/);

    const handcartInfo = index.models.find((m) => m.id === 'venice-handcart')!;
    const hcBuf = readFileSync(join(repoRoot, 'public/models', handcartInfo.file));
    const hcModel = decodeModel(handcartInfo, hcBuf.buffer.slice(hcBuf.byteOffset, hcBuf.byteOffset + hcBuf.byteLength));
    expect(() => assertRequiredModels(new Map<string, Model>([[handcartInfo.id, hcModel]]))).toThrow(/Missing required 3D models/);
    hcModel.geometry.dispose();

    // F2: every shipped vessel 3D model fits within its configured airDraftM so no rendered mast clips a permitted bridge
    const idToClass = {
      'venice-vaporetto': 'vaporetto',
      'venice-gondola': 'gondola',
      'venice-traghetto': 'traghetto',
      'venice-water-taxi': 'waterTaxi',
      'venice-cargo-barge': 'cargoBarge',
      'venice-waste-barge': 'wasteBarge',
      'venice-emergency': 'emergency',
    } as const;
    for (const info of vessels) {
      const cls = idToClass[info.id as keyof typeof idToClass];
      const maxY = info.box[1] + info.box[4];
      expect(maxY, `${info.id} rendered topY <= airDraftM`).toBeLessThanOrEqual(CONFIG.marine.classes[cls].airDraftM + 1e-3);
    }
  });

  it('aligns 100% of passerella street edges with rendered timber planks and matches Rialto bridge subedge heights (F20)', () => {
    const ground = buildGround(layout.land, layout.canals);
    const bridges = buildBridgesAndRails(layout.streets);
    ground.group.updateMatrixWorld(true);
    bridges.updateMatrixWorld(true);
    const walk = new WalkNet(layout.streets);

    // Every single passerella-tagged street edge midpoint must hit the rendered wooden passerelle plank at ~1.48 m
    const passEdges = layout.streets.edges.filter((e) => e.passerella);
    expect(passEdges.length).toBeGreaterThanOrEqual(12);
    for (const e of passEdges) {
      const mx = (walk.x(e.a) + walk.x(e.b)) * 0.5;
      const my = (walk.y(e.a) + walk.y(e.b)) * 0.5;
      const rc = new THREE.Raycaster(new THREE.Vector3(mx, 10, -my), new THREE.Vector3(0, -1, 0));
      const h = rc.intersectObject(ground.passerelleMesh, true);
      expect(h.length, `passerella edge ${e.a}-${e.b} hits rendered plank`).toBeGreaterThan(0);
      expect(Math.abs(h[0].point.y - 1.48)).toBeLessThan(0.05);
    }

    // Every bridge subedge near Ponte di Rialto must match a rendered deck/ground hit within 1.1 m (no 7 m floating approaches!)
    const rialtoBr = layout.streets.bridges.find((b) => b.style === 'rialto')!;
    const rmx = (rialtoBr.x0 + rialtoBr.x1) * 0.5;
    const rmy = (rialtoBr.y0 + rialtoBr.y1) * 0.5;
    for (let i = 0; i < layout.streets.edges.length; i += 1) {
      const e = layout.streets.edges[i];
      if (e.kind !== 'bridge') continue;
      const mx = (walk.x(e.a) + walk.x(e.b)) * 0.5;
      const my = (walk.y(e.a) + walk.y(e.b)) * 0.5;
      if (Math.hypot(mx - rmx, my - rmy) > 35) continue;
      const simZ = walk.elevationOnEdge(i, 0.5, false);
      const rc = new THREE.Raycaster(new THREE.Vector3(mx, 30, -my), new THREE.Vector3(0, -1, 0));
      const hits = rc.intersectObjects([bridges, ground.group], true);
      expect(hits.length).toBeGreaterThan(0);
      const minErr = Math.min(...hits.map((hit) => Math.abs(hit.point.y - simZ)));
      expect(minErr, `Rialto bridge edge ${i} simZ=${simZ.toFixed(2)}`).toBeLessThan(1.1);
    }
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

    // F21 & F36: audit ALL 6,224 real Venetian buildings — 0 downward roof triangles, 0 outside footprints, and 0 gap above walls!
    const allWorld = buildBuildings(layout.buildings);
    const allRoofs = allWorld.group.children.find((c) => c.name === 'venice-roofs') as THREE.Mesh;
    const allPos = allRoofs.geometry.getAttribute('position');
    const allIdx = allRoofs.geometry.getIndex();
    const allTriCount = allIdx ? allIdx.count / 3 : allPos.count / 3;
    const bboxes = layout.buildings.map((bl) => {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < bl.poly.length; i += 2) {
        const x = bl.poly[i];
        const y = bl.poly[i + 1];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      return { poly: bl.poly, x0, y0, x1, y1 };
    });
    let down = 0;
    let outside = 0;
    for (let t = 0; t < allTriCount; t += 1) {
      const i0 = allIdx ? allIdx.getX(t * 3) : t * 3;
      const i1 = allIdx ? allIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = allIdx ? allIdx.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(allPos, i0);
      b.fromBufferAttribute(allPos, i1);
      c.fromBufferAttribute(allPos, i2);
      e1.subVectors(b, a);
      e2.subVectors(c, a);
      n.crossVectors(e1, e2);
      if (n.y < -1e-6) down += 1;
      const cx = (a.x + b.x + c.x) / 3;
      const cy = -(a.z + b.z + c.z) / 3;
      let hit = false;
      for (const bb of bboxes) {
        if (cx < bb.x0 - 0.01 || cx > bb.x1 + 0.01 || cy < bb.y0 - 0.01 || cy > bb.y1 + 0.01) continue;
        if (pointInFlatRing(cx, cy, bb.poly)) {
          hit = true;
          break;
        }
      }
      if (!hit) outside += 1;
    }
    expect(down).toBe(0);
    expect(outside).toBe(0);

    // Concave fallback roof on Palazzo Zane sits flush at topZ (0.000 m gap above walls, F36)
    const zane = layout.buildings.find((bl) => bl.name && /Zane/i.test(bl.name))!;
    expect(zane).toBeDefined();
    let zsx = 0;
    let zsy = 0;
    for (let i = 0; i < zane.poly.length; i += 2) {
      zsx += zane.poly[i];
      zsy += zane.poly[i + 1];
    }
    const zcx = zsx / (zane.poly.length / 2);
    const zcy = zsy / (zane.poly.length / 2);
    const zTop = elevationAt(zcx, zcy) + zane.h;
    allWorld.group.updateMatrixWorld(true);
    const zRay = new THREE.Raycaster(new THREE.Vector3(zcx, zTop + 10, -zcy), new THREE.Vector3(0, -1, 0));
    // F21: campanile base footprints are 100% roof-capped and spires stay strictly inside their own footprint
    const tallCamp = layout.buildings.find((b) => b.kind === 'campanile' && !b.landmark && b.h > 45)!;
    expect(tallCamp).toBeDefined();
    const camp4377 = buildBuildings([tallCamp]);
    camp4377.group.updateMatrixWorld(true);
    let c4x = 0;
    let c4y = 0;
    const p4 = tallCamp.poly;
    for (let i = 0; i < p4.length; i += 2) {
      c4x += p4[i];
      c4y += p4[i + 1];
    }
    c4x /= p4.length / 2;
    c4y /= p4.length / 2;
    const c4Ray = new THREE.Raycaster(new THREE.Vector3(c4x, 120, -c4y), new THREE.Vector3(0, -1, 0));
    const c4Hits = c4Ray.intersectObject(camp4377.group, true);
    expect(c4Hits.length).toBeGreaterThan(0);
    expect(c4Hits[0].point.y).toBeGreaterThan(45);

    const zHits = zRay.intersectObject(allRoofs, true);
    expect(zHits.length).toBeGreaterThan(0);
    expect(Math.abs(zHits[0].point.y - zTop)).toBeLessThan(0.02);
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

    // F22: vessel occluded just ~2 m behind a REAL rendered Venetian bridge MUST be rejected (tests tight 0.35 m occlusion tolerance)!
    const bWorld = buildBuildings(layout.buildings);
    const brGroup = buildBridgesAndRails(layout.streets);
    bWorld.group.updateMatrixWorld(true);
    brGroup.updateMatrixWorld(true);
    const rialto = layout.streets.bridges.find((b) => b.style === 'rialto')!;
    const brMx = (rialto.x0 + rialto.x1) * 0.5;
    const brMy = (rialto.y0 + rialto.y1) * 0.5;
    // Direction perpendicular to Rialto's span (along the Grand Canal)
    const spanLen = Math.hypot(rialto.x1 - rialto.x0, rialto.y1 - rialto.y0);
    const perpX = -(rialto.y1 - rialto.y0) / spanLen;
    const perpY = (rialto.x1 - rialto.x0) / spanLen;
    // Find a vessel and place camera on the opposite side of Rialto looking straight through the bridge deck at the vessel ~2 m past the bridge
    const testVessel = sim.marine.vessels.find((v) => v.kind === 'gondola')!;
    const origX = testVessel.x;
    const origY = testVessel.y;
    const halfDeck = rialto.width * 0.5;
    testVessel.x = brMx + perpX * (halfDeck + 2.0);
    testVessel.y = brMy + perpY * (halfDeck + 2.0);
    const brCam = new THREE.PerspectiveCamera(45, 1920 / 1080, 1, 20_000);
    const gh = sim.tide.lagoonLevelM + 1.0;
    // Look down through Rialto's solid bridge deck/arcade at the vessel ~2 m behind the deck
    brCam.position.set(brMx - perpX * 14, gh + 16, -(brMy - perpY * 14));
    brCam.lookAt(testVessel.x, gh, -testVessel.y);
    brCam.updateMatrixWorld(true);
    // Confirm the real bridge geometry actually intersects the center ray ahead of the vessel
    const rc = new THREE.Raycaster();
    rc.setFromCamera(new THREE.Vector2(0, 0), brCam);
    const brHits = rc.intersectObjects([brGroup], true);
    const vDist = brCam.position.distanceTo(new THREE.Vector3(testVessel.x, gh, -testVessel.y));
    expect(brHits.length).toBeGreaterThan(0);
    expect(brHits[0].distance).toBeLessThan(vDist - 1.0);
    const brPick = pickEntity(sim, brCam, 960, 540, 1920, 1080, [bWorld.group, brGroup]);
    expect(brPick?.kind === 'vessel' && brPick.id === testVessel.id).toBe(false);
    testVessel.x = origX;
    testVessel.y = origY;
  });

  it('configures directional Kelvin V-wake uniforms and prioritizes 100% of in-frustum craft (F24)', () => {
    const water = createWaterLayer();
    const mat = water.mesh.material as THREE.ShaderMaterial;
    expect(mat.uniforms.uWakes).toBeDefined();
    expect(mat.uniforms.uWakeDirs).toBeDefined();
    expect(mat.fragmentShader).toContain('uWakeDirs');
    water.mesh.geometry.dispose();
    mat.dispose();

    // Verify frustum-first wake allocation at Salute & Bacino view omits ZERO visible moving craft
    const indexPath = join(repoRoot, 'public/models/index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { models: ModelInfo[] };
    const models = new Map<string, Model>();
    for (const info of index.models) {
      const buf = readFileSync(join(repoRoot, 'public/models', info.file));
      models.set(info.id, decodeModel(info, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
    }
    expect(() => assertRequiredModels(models)).not.toThrow();
    const sim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - 720 });
    sim.warmUp(720);
    const smView = presetById('salute').view;
    const smCam = new THREE.PerspectiveCamera(45, 1920 / 1080, 1, 20_000);
    const st = (smView.tilt * Math.PI) / 180;
    const sb = (smView.bearing * Math.PI) / 180;
    const smH = smView.h ?? 0;
    smCam.position.set(
      smView.x - Math.sin(sb) * smView.distance * Math.sin(st),
      smH + smView.distance * Math.cos(st),
      -smView.y + Math.cos(sb) * smView.distance * Math.sin(st),
    );
    smCam.lookAt(smView.x, smH, -smView.y);
    smCam.updateMatrixWorld(true);
    const vLayer = new VesselLayer(models);
    const wakes = vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 10, smView.x, smView.y, smCam);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(smCam.projectionMatrix, smCam.matrixWorldInverse),
    );
    const inFrustumMoving = sim.marine.vessels.filter((v) => {
      if (v.groundSpeedMs <= 0.8) return false;
      const dx = Math.cos(v.heading);
      const dy = Math.sin(v.heading);
      const back = v.kind === 'vaporetto' ? 10 : v.kind === 'cargoBarge' || v.kind === 'wasteBarge' ? 6.5 : 4.2;
      const wx = v.x - dx * back;
      const wy = v.y - dy * back;
      return frustum.containsPoint(new THREE.Vector3(wx, sim.tide.lagoonLevelM, -wy));
    });
    const inFrustumWakes = wakes.filter((w) => frustum.containsPoint(new THREE.Vector3(w.x, sim.tide.lagoonLevelM, -w.y)));
    expect(inFrustumMoving.length).toBeGreaterThan(0);
    expect(inFrustumWakes.length).toBe(Math.min(48, inFrustumMoving.length));

    // F45: dynamic water uWakeBounds encloses outer-lagoon active wakes beyond the old 2800 m box
    const waterF45 = createWaterLayer();
    waterF45.update(0, sim.tide, [0.4, 0.8, 0.4], 1, 0, 0, new THREE.Color(0xc4d8e8), 0.00005, [
      { x: 2848.03, y: -1334.01, dx: 1, dy: 0, radius: 20, intensity: 1.0 },
    ]);
    const wb = (waterF45.mesh.material as THREE.ShaderMaterial).uniforms.uWakeBounds.value as THREE.Vector4;
    expect(2848.03).toBeGreaterThanOrEqual(wb.x);
    expect(2848.03).toBeLessThanOrEqual(wb.z);
    expect(-1334.01).toBeGreaterThanOrEqual(wb.y);
    expect(-1334.01).toBeLessThanOrEqual(wb.w);
    waterF45.mesh.geometry.dispose();
    (waterF45.mesh.material as THREE.Material).dispose();

    // F21: Roof coverage >= 98% of every building footprint (zero holes from untangled polygons) and 0 outside vertices
    let ownRoofOutside = 0;
    let roofHoleCount = 0;
    for (const b of layout.buildings) {
      let polyArea = 0;
      for (let i = 0, j = b.poly.length - 2; i < b.poly.length; j = i, i += 2) {
        polyArea += b.poly[j] * b.poly[i + 1] - b.poly[i] * b.poly[j + 1];
      }
      polyArea = Math.abs(polyArea) * 0.5;
      const rb = new MeshBuilder();
      fillFlatPolygon(rb, b.poly, undefined, () => 10, rgb(0xb86647), 0.1);
      const geo = rb.build();
      const pos = geo.getAttribute('position');
      const idx = geo.getIndex();
      const cnt = idx ? idx.count : pos.count;
      let triAreaSum = 0;
      for (let i = 0; i < cnt; i += 3) {
        const ia = idx ? idx.getX(i) : i;
        const ib = idx ? idx.getX(i + 1) : i + 1;
        const ic = idx ? idx.getX(i + 2) : i + 2;
        const p0x = pos.getX(ia);
        const p0y = -pos.getZ(ia);
        const p1x = pos.getX(ib);
        const p1y = -pos.getZ(ib);
        const p2x = pos.getX(ic);
        const p2y = -pos.getZ(ic);
        triAreaSum += Math.abs((p1x - p0x) * (p2y - p0y) - (p1y - p0y) * (p2x - p0x)) * 0.5;
        const cx = (p0x + p1x + p2x) / 3;
        const cy = (p0y + p1y + p2y) / 3;
        for (const [px, py] of [
          [cx, cy],
          [(p0x + p1x) * 0.5, (p0y + p1y) * 0.5],
          [(p1x + p2x) * 0.5, (p1y + p2y) * 0.5],
          [(p2x + p0x) * 0.5, (p2y + p0y) * 0.5],
        ]) {
          const qx = px + (cx - px) * 0.005;
          const qy = py + (cy - py) * 0.005;
          if (!pointInFlatRing(qx, qy, b.poly)) {
            ownRoofOutside += 1;
            break;
          }
        }
      }
      if (polyArea > 20 && triAreaSum < polyArea * 0.98) roofHoleCount += 1;
      geo.dispose();
    }
    expect(ownRoofOutside).toBe(0);
    expect(roofHoleCount).toBe(0);

    const saluteB = layout.buildings.find((b) => b.landmark === 'salute')!;
    const saluteWorld = buildBuildings([saluteB]);
    let saluteOutside = 0;
    let saluteVerts = 0;
    saluteWorld.group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const pos = obj.geometry.getAttribute('position');
      saluteVerts += pos.count;
      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.getX(i);
        const y = -pos.getZ(i);
        if (pointInFlatRing(x, y, saluteB.poly)) continue;
        let minD = Infinity;
        for (let k = 0; k < saluteB.poly.length; k += 2) {
          const nk = (k + 2) % saluteB.poly.length;
          const d = closestOnSegment([x, y], [saluteB.poly[k], saluteB.poly[k + 1]], [saluteB.poly[nk], saluteB.poly[nk + 1]]).distance;
          if (d < minD) minD = d;
        }
        if (minD > 0.05) saluteOutside += 1;
      }
    });
    expect(saluteOutside).toBe(0);
    // Main dome + volutes + rear sanctuary dome + twin bell towers all emit cleanly inside Salute's footprint
    expect(saluteVerts).toBeGreaterThan(1800);

    // F21: Exact Float32 dyadic building vertices (0.000 mm spillover) and Campanile di San Marco 100% covered & inside footprint
    let maxF32ErrMm = 0;
    for (const b of layout.buildings) {
      for (let k = 0; k < b.poly.length; k += 1) {
        const err = Math.abs(Math.fround(b.poly[k]) - b.poly[k]) * 1000;
        if (err > maxF32ErrMm) maxF32ErrMm = err;
      }
    }
    expect(maxF32ErrMm).toBe(0);
    const campB = layout.buildings.find((b) => b.landmark === 'campanile-san-marco')!;
    expect(campB).toBeDefined();
    const campGroup = buildBuildings([campB]).group;
    const campStone = campGroup.getObjectByName('venice-landmarks-and-stone') as THREE.Mesh;
    const campRoof = campGroup.getObjectByName('venice-roofs') as THREE.Mesh;
    const csPos = campStone.geometry.getAttribute('position');
    let campOutside = 0;
    for (let i = 0; i < csPos.count; i += 1) {
      const vx = csPos.getX(i);
      const vy = -csPos.getZ(i);
      if (!pointInFlatRing(vx, vy, campB.poly)) {
        let minD = Infinity;
        for (let k = 0; k < campB.poly.length; k += 2) {
          const nk = (k + 2) % campB.poly.length;
          const d = closestOnSegment([vx, vy], [campB.poly[k], campB.poly[k + 1]], [campB.poly[nk], campB.poly[nk + 1]]).distance;
          if (d < minD) minD = d;
        }
        if (minD > 0.005) campOutside += 1;
      }
    }
    expect(campOutside).toBe(0);
    expect(campRoof.geometry.getAttribute('position').count).toBeGreaterThan(0);

    // F22: Per-instance VesselLayer picking returns exact struck vessel (never a different neighbor via shared distance),
    // never picks a vessel via near-miss when the click ray hits a building façade (Overview 495,359), and refreshes boundingSphere
    const propsGroup = buildProps(layout.canals, layout.places).group;
    const bGroup = buildBuildings(layout.buildings).group;
    const brGroup = buildBridgesAndRails(layout.streets);
    propsGroup.updateMatrixWorld(true);
    bGroup.updateMatrixWorld(true);
    brGroup.updateMatrixWorld(true);
    vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 720);
    vLayer.group.updateMatrixWorld(true);
    const ovPreset = presetById('overview').view;
    const ovH = ovPreset.h ?? 0;
    const ovCam = new THREE.PerspectiveCamera(44, 1920 / 1080, 1.5, 16000);
    const ovTilt = (ovPreset.tilt * Math.PI) / 180;
    const ovBear = (ovPreset.bearing * Math.PI) / 180;
    ovCam.position.set(
      ovPreset.x + Math.sin(ovBear) * Math.cos(ovTilt) * ovPreset.distance,
      ovH + Math.sin(ovTilt) * ovPreset.distance,
      -ovPreset.y + Math.cos(ovBear) * Math.cos(ovTilt) * ovPreset.distance,
    );
    ovCam.lookAt(ovPreset.x, ovH, -ovPreset.y);
    ovCam.updateMatrixWorld(true);
    // In 11:30 Overview, façade pixels (494..496, 359) hit an opaque building wall and MUST return null (neither occluded vessel nor 15-px near-miss pedestrian, F22)!
    for (const px of [494, 495, 496]) {
      const facadePick = pickEntity(sim, ovCam, px, 359, 1920, 1080, [bGroup, brGroup, propsGroup], vLayer.group);
      expect(facadePick, `Overview facade pixel (${px}, 359)`).toBeNull();
    }
    // In 11:30 Overview, pixel (709, 622) MUST pick the exact vessel whose mesh was hit (never another neighbor!)
    const ovRc = new THREE.Raycaster();
    ovRc.setFromCamera(new THREE.Vector2((709 / 1920) * 2 - 1, -(622 / 1080) * 2 + 1), ovCam);
    const ovHits = ovRc.intersectObject(vLayer.group, true);
    if (ovHits.length > 0 && ovHits[0].instanceId !== undefined) {
      const expectedId = (ovHits[0].object.userData?.vesselIds as number[])?.[ovHits[0].instanceId];
      const occHits = ovRc.intersectObjects([bGroup, brGroup, propsGroup], true);
      const occD = occHits.length > 0 ? occHits[0].distance : Infinity;
      if (expectedId !== undefined && ovHits[0].distance < occD - 0.05) {
        const ovPick = pickEntity(sim, ovCam, 709, 622, 1920, 1080, [bGroup, brGroup, propsGroup], vLayer.group);
        expect(ovPick).toEqual({ kind: 'vessel', id: expectedId });
      }
    }
    // Direct ray onto an unobstructed vessel's rendered hull must return that EXACT vessel ID even after moving
    sim.run(60);
    vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 780);
    vLayer.group.updateMatrixWorld(true);
    const targetV = sim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    const vCam = new THREE.PerspectiveCamera(44, 1920 / 1080, 1.5, 16000);
    // Steep unobstructed overhead view down onto the open canal so buildings cannot sit between camera and hull
    vCam.position.set(targetV.x + 12, sim.tide.lagoonLevelM + 65, -targetV.y + 12);
    vCam.lookAt(targetV.x, sim.tide.lagoonLevelM + 1.5, -targetV.y);
    vCam.updateMatrixWorld(true);
    const vScreen = screenOf(vCam, targetV.x, targetV.y, sim.tide.lagoonLevelM + 1.5, 1920, 1080);
    const vPick = pickEntity(sim, vCam, vScreen.sx, vScreen.sy, 1920, 1080, [bGroup, brGroup, propsGroup], vLayer.group);
    expect(vPick).toEqual({ kind: 'vessel', id: targetV.id });

    // F32: PeopleLayer verifies EVERY decoded shoe & handcart wheel vertex sits strictly on solid stone or ABOVE rendered bridge decks,
    // AND poseCache prunes departed person IDs with zero retention leak!
    const pLayer = new PeopleLayer(models, layout);
    const maxDeckZAt = (x: number, y: number): number => {
      let best = -Infinity;
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const proj = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
        if (proj < -1e-4 || proj > len + 1e-4) continue;
        const perp = Math.abs(-(x - br.x0) * dy + (y - br.y0) * dx) / len;
        if (perp > br.width * 0.5 + 1e-4) continue;
        const u = Math.max(0, Math.min(1, proj / len));
        const z = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5) + 0.25 + bridgeArchOffset(u, br.arch);
        if (z > best) best = z;
      }
      return best;
    };
    const isSolid = (x: number, y: number): boolean => {
      const inIsl = layout.land.islands.some((i) => pointInFlatRing(x, y, i.poly.outer) && !(i.poly.holes ?? []).some((h) => pointInFlatRing(x, y, h)));
      if (!inIsl) return false;
      return !layout.land.canalCutouts.some((c) => pointInFlatRing(x, y, c.outer) && !(c.holes ?? []).some((h) => pointInFlatRing(x, y, h)));
    };
    const pMod = models.get('venice-person')!;
    const cMod = models.get('venice-handcart')!;
    const pLow: [number, number, number][] = [];
    const pPosAttr = pMod.geometry.getAttribute('position');
    for (let i = 0; i < pPosAttr.count; i += 1) {
      if (pPosAttr.getY(i) <= pMod.info.box[1] + 0.35) pLow.push([pPosAttr.getX(i), pPosAttr.getY(i), pPosAttr.getZ(i)]);
    }
    const cLow: [number, number, number][] = [];
    const cPosAttr = cMod.geometry.getAttribute('position');
    for (let i = 0; i < cPosAttr.count; i += 1) {
      if (cPosAttr.getY(i) <= cMod.info.box[1] + 0.45) cLow.push([cPosAttr.getX(i), cPosAttr.getY(i), cPosAttr.getZ(i)]);
    }
    const mTmp = new THREE.Matrix4();
    const vTmp = new THREE.Vector3();
    let overWaterPeople = 0;
    let overWaterCarts = 0;
    let belowDeckPeople = 0;
    let belowDeckCarts = 0;
    const auditPeopleSnapshot = (people: typeof sim.people.people, tSec: number): void => {
      pLayer.update(people, tSec);
      const crowdMesh = pLayer.group.getObjectByName('venice-crowd') as THREE.InstancedMesh;
      const cartMesh = pLayer.group.getObjectByName('venice-handcarts') as THREE.InstancedMesh;
      for (let i = 0; i < crowdMesh.count; i += 1) {
        crowdMesh.getMatrixAt(i, mTmp);
        for (const [lx, ly, lz] of pLow) {
          vTmp.set(lx, ly, lz).applyMatrix4(mTmp);
          const wx = vTmp.x, wy = -vTmp.z, wz = vTmp.y;
          const dz = maxDeckZAt(wx, wy);
          if (dz === -Infinity && !isSolid(wx, wy)) {
            overWaterPeople += 1;
            break;
          }
          if (dz > -Infinity && wz < dz - 0.01) {
            belowDeckPeople += 1;
            break;
          }
        }
      }
      for (let i = 0; i < cartMesh.count; i += 1) {
        cartMesh.getMatrixAt(i, mTmp);
        for (const [lx, ly, lz] of cLow) {
          vTmp.set(lx, ly, lz).applyMatrix4(mTmp);
          const wx = vTmp.x, wy = -vTmp.z, wz = vTmp.y;
          const dz = maxDeckZAt(wx, wy);
          if (dz === -Infinity && !isSolid(wx, wy)) {
            overWaterCarts += 1;
            break;
          }
          if (dz > -Infinity && wz < dz - 0.01) {
            belowDeckCarts += 1;
            break;
          }
        }
      }
      const cacheSize = (pLayer as unknown as { poseCache: Map<number, unknown> }).poseCache.size;
      expect(cacheSize).toBe(pLayer.renderedCount().people);
    };
    auditPeopleSnapshot(sim.people.people, 780);
    expect(pLayer.renderedCount().people).toBeGreaterThan(200);
    // Also check seed 53 spawn (05:00:00, bridge-over-water nodes) and 06:39:25 / 06:46:40 (Ponte Papadopoli & bridge 543)
    const sim53 = new Sim(layout, { seed: 53, startTime: 5 * 3600 });
    auditPeopleSnapshot(sim53.people.people, 0);
    sim53.run(5965);
    auditPeopleSnapshot(sim53.people.people, 5965);
    sim53.run(435);
    auditPeopleSnapshot(sim53.people.people, 6400);
    expect(overWaterPeople).toBe(0);
    expect(overWaterCarts).toBe(0);
    expect(belowDeckPeople).toBe(0);
    expect(belowDeckCarts).toBe(0);

    // F21: Preserved OSM inner courtyards stay open to the sky (0 roof hits over empty courtyards)
    const withHoles = layout.buildings.filter((b) => b.holes && b.holes.length > 0);
    expect(withHoles.length).toBeGreaterThanOrEqual(400);
    const roofMesh = bGroup.getObjectByName('venice-roofs') as THREE.Mesh;
    const skyRay = new THREE.Raycaster();
    let coveredEmptyCourtyards = 0;
    for (let bi = 0; bi < layout.buildings.length; bi += 1) {
      const b = layout.buildings[bi];
      if (!b.holes) continue;
      for (const h of b.holes) {
        let hx = 0, hy = 0;
        for (let i = 0; i < h.length; i += 2) { hx += h[i]; hy += h[i + 1]; }
        hx /= h.length / 2;
        hy /= h.length / 2;
        if (!pointInFlatRing(hx, hy, h)) continue;
        // Skip courtyards containing a separate distinct OSM inner pavilion/structure
        if (layout.buildings.some((o, oi) => oi !== bi && pointInFlatRing(hx, hy, o.poly))) continue;
        skyRay.set(new THREE.Vector3(hx, 150, -hy), new THREE.Vector3(0, -1, 0));
        if (skyRay.intersectObject(roofMesh, false).length > 0) coveredEmptyCourtyards += 1;
      }
    }
    expect(coveredEmptyCourtyards).toBe(0);
    // F21: Every rendered Venetian flared chimney stays strictly inside its own building footprint and outside any courtyard hole
    let exteriorChimneys = 0;
    let checkedChimneys = 0;
    for (let bi = 0; bi < layout.buildings.length; bi += 4) {
      const b = layout.buildings[bi];
      if (b.kind !== 'palazzo' && b.kind !== 'house') continue;
      const single = buildBuildings([b]);
      const st = single.group.getObjectByName('venice-landmarks-and-stone') as THREE.Mesh;
      const pos = st.geometry.getAttribute('position');
      if (!pos || pos.count === 0) continue;
      checkedChimneys += 1;
      for (let k = 0; k < pos.count; k += 1) {
        const x = pos.getX(k);
        const y = -pos.getZ(k);
        const inOuter = pointInFlatRing(x, y, b.poly);
        const inHole = b.holes?.some((h) => pointInFlatRing(x, y, h)) ?? false;
        if (!inOuter || inHole) {
          exteriorChimneys += 1;
          break;
        }
      }
    }
    expect(checkedChimneys).toBeGreaterThan(800);
    expect(exteriorChimneys).toBe(0);

    // Distant-view ground depth parity: island slab uses zero artificial polygonOffset so water never bleeds through dry paving
    const gnd = buildGround(layout.land, layout.canals);
    const islMesh = gnd.group.getObjectByName('venice-islands') as THREE.Mesh;
    expect((islMesh.material as THREE.MeshLambertMaterial).polygonOffset).toBe(false);
    // F0: Embankment walls never emit ghost walls inside open canal cutouts, AND decoded 3D vessel hull triangles
    // have strictly zero intersections with rendered embankments, bridges, bridge rails or solid island paving
    // across both opening clear tide and extreme natural Acqua Alta (seed 13).
    const wallMesh = gnd.group.getObjectByName('venice-embankments') as THREE.Mesh;
    const wPos = wallMesh.geometry.getAttribute('position');
    expect(wPos.count).toBeGreaterThan(1000);
    gnd.group.updateMatrixWorld(true);
    const CELL = 20;
    const envTris: [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, string][] = [];
    const envGrid = new Map<number, number[]>();
    const tv0 = new THREE.Vector3();
    const tv1 = new THREE.Vector3();
    const tv2 = new THREE.Vector3();
    const envNames = new Set(['venice-islands', 'venice-surfaces', 'venice-embankments', 'venice-bridges', 'venice-bridge-rails']);
    for (const root of [gnd.group, brGroup]) {
      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh) || !envNames.has(obj.name)) return;
        const pos = obj.geometry.getAttribute('position');
        const idx = obj.geometry.getIndex();
        const cnt = idx ? idx.count : pos.count;
        for (let i = 0; i < cnt; i += 3) {
          const ia = idx ? idx.getX(i) : i;
          const ib = idx ? idx.getX(i + 1) : i + 1;
          const ic = idx ? idx.getX(i + 2) : i + 2;
          tv0.fromBufferAttribute(pos, ia).applyMatrix4(obj.matrixWorld);
          tv1.fromBufferAttribute(pos, ib).applyMatrix4(obj.matrixWorld);
          tv2.fromBufferAttribute(pos, ic).applyMatrix4(obj.matrixWorld);
          const x0 = Math.min(tv0.x, tv1.x, tv2.x);
          const x1 = Math.max(tv0.x, tv1.x, tv2.x);
          const y0 = Math.min(tv0.y, tv1.y, tv2.y);
          const y1 = Math.max(tv0.y, tv1.y, tv2.y);
          const z0 = Math.min(tv0.z, tv1.z, tv2.z);
          const z1 = Math.max(tv0.z, tv1.z, tv2.z);
          const ti = envTris.length;
          envTris.push([tv0.x, tv0.y, tv0.z, tv1.x, tv1.y, tv1.z, tv2.x, tv2.y, tv2.z, x0, x1, y0, y1, z0, z1, obj.name]);
          for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx += 1) {
            for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz += 1) {
              const k = (cx + 10000) * 20000 + (cz + 10000);
              let bucket = envGrid.get(k);
              if (!bucket) {
                bucket = [];
                envGrid.set(k, bucket);
              }
              bucket.push(ti);
            }
          }
        }
      });
    }
    const segTri = (
      px: number, py: number, pz: number, qx: number, qy: number, qz: number,
      ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number,
    ): [number, number] | null => {
      const dx = qx - px, dy = qy - py, dz = qz - pz;
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
      const det = e1x * hx + e1y * hy + e1z * hz;
      if (Math.abs(det) < 1e-9) return null;
      const inv = 1 / det;
      const sx = px - ax, sy = py - ay, sz = pz - az;
      const u = (sx * hx + sy * hy + sz * hz) * inv;
      if (u < -1e-6 || u > 1 + 1e-6) return null;
      const qvx = sy * e1z - sz * e1y, qvy = sz * e1x - sx * e1z, qvz = sx * e1y - sy * e1x;
      const v = (dx * qvx + dy * qvy + dz * qvz) * inv;
      if (v < -1e-6 || u + v > 1 + 1e-6) return null;
      const t = (e2x * qvx + e2y * qvy + e2z * qvz) * inv;
      if (t < 1e-5 || t > 1 - 1e-5) return null;
      return [px + dx * t, -(pz + dz * t)];
    };
    const triHit = (a: number[], b: number[]): [number, number] | null => {
      if (a[10] < b[9] || a[9] > b[10] || a[12] < b[11] || a[11] > b[12] || a[14] < b[13] || a[13] > b[14]) return null;
      return (
        segTri(a[0], a[1], a[2], a[3], a[4], a[5], b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8]) ??
        segTri(a[3], a[4], a[5], a[6], a[7], a[8], b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8]) ??
        segTri(a[6], a[7], a[8], a[0], a[1], a[2], b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8]) ??
        segTri(b[0], b[1], b[2], b[3], b[4], b[5], a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8]) ??
        segTri(b[3], b[4], b[5], b[6], b[7], b[8], a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8]) ??
        segTri(b[6], b[7], b[8], b[0], b[1], b[2], a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8])
      );
    };
    const kindModelId: Record<string, string> = {
      vaporetto: 'venice-vaporetto', gondola: 'venice-gondola', traghetto: 'venice-traghetto',
      waterTaxi: 'venice-water-taxi', cargoBarge: 'venice-cargo-barge', wasteBarge: 'venice-waste-barge', emergency: 'venice-emergency',
    };
    const localHullTris = new Map<string, number[][]>();
    for (const [mid, mod] of models) {
      const pos = mod.geometry.getAttribute('position');
      const idx = mod.geometry.getIndex();
      const cnt = idx ? idx.count : pos.count;
      const arr: number[][] = [];
      for (let i = 0; i < cnt; i += 3) {
        const ia = idx ? idx.getX(i) : i;
        const ib = idx ? idx.getX(i + 1) : i + 1;
        const ic = idx ? idx.getX(i + 2) : i + 2;
        arr.push([pos.getX(ia), pos.getY(ia), pos.getZ(ia), pos.getX(ib), pos.getY(ib), pos.getZ(ib), pos.getX(ic), pos.getY(ic), pos.getZ(ic)]);
      }
      localHullTris.set(mid, arr);
    }
    const auditVesselMeshes = (sSim: Sim, tSec: number): number => {
      vLayer.update(sSim.marine.vessels, sSim.tide.lagoonLevelM, 0, tSec);
      let hits = 0;
      for (const child of vLayer.group.children) {
        if (!(child instanceof THREE.InstancedMesh)) continue;
        const vids = (child.userData?.vesselIds as number[]) ?? [];
        for (let i = 0; i < child.count; i += 1) {
          const v = sSim.marine.vessels.find((x) => x.id === vids[i]);
          if (!v) continue;
          child.getMatrixAt(i, mTmp);
          const lTris = localHullTris.get(kindModelId[v.kind]) ?? [];
          let vminX = Infinity, vmaxX = -Infinity, vminY = Infinity, vmaxY = -Infinity, vminZ = Infinity, vmaxZ = -Infinity;
          const wTris: number[][] = [];
          for (const t of lTris) {
            tv0.set(t[0], t[1], t[2]).applyMatrix4(mTmp);
            tv1.set(t[3], t[4], t[5]).applyMatrix4(mTmp);
            tv2.set(t[6], t[7], t[8]).applyMatrix4(mTmp);
            const x0 = Math.min(tv0.x, tv1.x, tv2.x), x1 = Math.max(tv0.x, tv1.x, tv2.x);
            const y0 = Math.min(tv0.y, tv1.y, tv2.y), y1 = Math.max(tv0.y, tv1.y, tv2.y);
            const z0 = Math.min(tv0.z, tv1.z, tv2.z), z1 = Math.max(tv0.z, tv1.z, tv2.z);
            if (x0 < vminX) vminX = x0; if (x1 > vmaxX) vmaxX = x1;
            if (y0 < vminY) vminY = y0; if (y1 > vmaxY) vmaxY = y1;
            if (z0 < vminZ) vminZ = z0; if (z1 > vmaxZ) vmaxZ = z1;
            wTris.push([tv0.x, tv0.y, tv0.z, tv1.x, tv1.y, tv1.z, tv2.x, tv2.y, tv2.z, x0, x1, y0, y1, z0, z1]);
          }
          const seen = new Set<number>();
          outerHull: for (let cx = Math.floor(vminX / CELL); cx <= Math.floor(vmaxX / CELL); cx += 1) {
            for (let cz = Math.floor(vminZ / CELL); cz <= Math.floor(vmaxZ / CELL); cz += 1) {
              const bucket = envGrid.get((cx + 10000) * 20000 + (cz + 10000));
              if (!bucket) continue;
              for (const ti of bucket) {
                if (seen.has(ti)) continue;
                seen.add(ti);
                const st = envTris[ti];
                if (vmaxX < st[9] || vminX > st[10] || vmaxY < st[11] || vminY > st[12] || vmaxZ < st[13] || vminZ > st[14]) continue;
                for (const wt of wTris) {
                  const pt = triHit(wt, st as unknown as number[]);
                  if (!pt) continue;
                  if ((st[15] === 'venice-islands' || st[15] === 'venice-surfaces') && !isSolid(pt[0], pt[1])) continue;
                  hits += 1;
                  break outerHull;
                }
              }
            }
          }
        }
      }
      return hits;
    };
    let mesh3dHullHits = auditVesselMeshes(sim, 780);
    const aaSim = new Sim(layout, { seed: 13, startTime: 8 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    mesh3dHullHits += auditVesselMeshes(aaSim, 0);
    aaSim.run(1800);
    mesh3dHullHits += auditVesselMeshes(aaSim, 1800);
    aaSim.run(1800);
    mesh3dHullHits += auditVesselMeshes(aaSim, 3600);
    expect(mesh3dHullHits).toBe(0);

    let ghostCanalWalls = 0;
    const vCenterWater = sim.marine.vessels.filter((v) => v.state === 'underway');
    for (const v of vCenterWater) {
      if (isSolid(v.x, v.y)) ghostCanalWalls += 1;
    }
    expect(ghostCanalWalls).toBe(0);

    for (const m of models.values()) m.geometry.dispose();
  });
});
