// 3D rendering geometry, winding, concavity, Acqua Alta ground relief, binary model validation,
// directional Kelvin wake shader uniforms and occlusion-aware picking tests (F14, F15, F21-F24).

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pickEntity, screenOf } from '../src/app/inspect.ts';
import { PRESETS, presetById } from '../src/app/presets.ts';
import { MeshBuilder, fillFlatPolygon, rgb } from '../src/render/builder.ts';
import { PeopleLayer } from '../src/render/dynamic/people-layer.ts';
import { VesselLayer } from '../src/render/dynamic/vessel-layer.ts';
import { assertRequiredModels, decodeModel, type Model, type ModelInfo } from '../src/render/models/library.ts';
import { buildBridgesAndRails } from '../src/render/static/bridges.ts';
import { buildBuildings } from '../src/render/static/buildings.ts';
import { buildGround } from '../src/render/static/ground.ts';
import { buildProps } from '../src/render/static/props.ts';
import { buildStreetLife } from '../src/render/static/street-life.ts';
import { createWaterLayer, MAX_WAKES } from '../src/render/static/water.ts';
import { buildStaticWorld } from '../src/render/world.ts';
import { bridgeArchOffset, closestOnSegment, pointInFlatRing, project } from '../src/shared/geo.ts';
import { resolvePontoons } from '../src/shared/pontoons.ts';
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
    // F14: ALL Piazza San Marco marble inlay vertices must stay strictly below +0.85 m so Acqua Alta submerges the whole grid
    const sPos = surfMesh.geometry.getAttribute('position');
    const sCol = surfMesh.geometry.getAttribute('color');
    let marbleCount = 0;
    let marbleAbove85 = 0;
    for (let i = 0; i < sPos.count; i += 1) {
      if (sCol.getX(i) > 0.90 && sCol.getY(i) > 0.86 && sCol.getZ(i) > 0.78) {
        const x = sPos.getX(i);
        const y = -sPos.getZ(i);
        if (x > 340 && x < 490 && y > -420 && y < -330) {
          marbleCount += 1;
          if (sPos.getY(i) >= 0.85) marbleAbove85 += 1;
        }
      }
    }
    expect(marbleCount).toBeGreaterThan(200);
    expect(marbleAbove85).toBe(0);
    // F22: opaque ACTV pier shelters are registered as picking occluders, and ALL 29 pontoons hug stone embankments (<= 3.5 m, F0)
    const pontoons = resolvePontoons(layout.canals, layout.land, layout.buildings);
    expect(pontoons.length).toBe(layout.canals.piers.length);
    for (const pt of pontoons) {
      let minShore = Infinity;
      const scan = (ring: readonly number[]) => {
        for (let k = 0; k < ring.length; k += 2) {
          const nk = (k + 2) % ring.length;
          const d = closestOnSegment([pt.x, pt.y], [ring[k], ring[k + 1]], [ring[nk], ring[nk + 1]]).distance;
          if (d < minShore) minShore = d;
        }
      };
      for (const isl of layout.land.islands) {
        scan(isl.poly.outer);
        for (const h of isl.poly.holes ?? []) scan(h);
      }
      for (const c of layout.land.canalCutouts) {
        scan(c.outer);
        for (const h of c.holes ?? []) scan(h);
      }
      expect(minShore, `ACTV pontoon ${pt.pierId} stranded offshore`).toBeLessThanOrEqual(3.5);
    }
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
    expect(inFrustumWakes.length).toBe(Math.min(MAX_WAKES, inFrustumMoving.length));
    // F45: Even at 5,200 m full-lagoon Overview zoom, 100% of ALL moving in-frustum vessels receive wakes (zero dropped!)
    const wideCam = new THREE.PerspectiveCamera(42, 1920 / 1080, 3, 20_000);
    wideCam.position.set(0, 3500, 3800);
    wideCam.lookAt(0, 0, 0);
    wideCam.updateMatrixWorld(true);
    const wideWakes = vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 10, 0, 0, wideCam);
    const allMoving = sim.marine.vessels.filter((v) => v.groundSpeedMs > 0.8);
    expect(MAX_WAKES).toBeGreaterThanOrEqual(sim.marine.vessels.length);
    expect(wideWakes.length).toBe(allMoving.length);
    // GLSL ES 3.00 compliance: water fragment shader has zero reversed smoothstep(a > b) and zero signed-base pow(..., 2.0)
    const waterGlsl = (createWaterLayer().mesh.material as THREE.ShaderMaterial).fragmentShader;
    for (const m of waterGlsl.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g)) {
      expect(Number(m[1]), `reversed smoothstep(${m[1]}, ${m[2]})`).toBeLessThan(Number(m[2]));
    }
    expect(waterGlsl).not.toMatch(/pow\(\s*\(across\s*-/);

    // F45: dynamic water uWakeBounds & 4-quadrant uClusterBounds enclose 100% of active wakes (including outer lagoon)
    const waterF45 = createWaterLayer();
    const multiWakes = [
      { x: 2848.03, y: -1334.01, dx: 1, dy: 0, radius: 20, intensity: 1.0 },
      { x: -1100, y: 420, dx: 0, dy: 1, radius: 14, intensity: 0.8 },
      { x: 520, y: 610, dx: -1, dy: 0, radius: 16, intensity: 0.9 },
      { x: -780, y: -620, dx: 0, dy: -1, radius: 12, intensity: 0.7 },
    ];
    waterF45.update(0, sim.tide, [0.4, 0.8, 0.4], 1, 0, 0, new THREE.Color(0xc4d8e8), 0.00005, multiWakes);
    const wMat = waterF45.mesh.material as THREE.ShaderMaterial;
    const wb = wMat.uniforms.uWakeBounds.value as THREE.Vector4;
    const cBounds = wMat.uniforms.uClusterBounds.value as THREE.Vector4[];
    const cRanges = wMat.uniforms.uClusterRange.value as THREE.Vector2[];
    const uWakes = wMat.uniforms.uWakes.value as THREE.Vector4[];
    let packedActive = 0;
    for (let c = 0; c < 4; c += 1) {
      const s = Math.round(cRanges[c].x);
      const e = Math.round(cRanges[c].y);
      for (let i = s; i < e; i += 1) {
        const wk = uWakes[i];
        const trail = wk.z * 3.6;
        expect(wk.x - trail).toBeGreaterThanOrEqual(cBounds[c].x);
        expect(wk.x + trail).toBeLessThanOrEqual(cBounds[c].z);
        expect(wk.y - trail).toBeGreaterThanOrEqual(cBounds[c].y);
        expect(wk.y + trail).toBeLessThanOrEqual(cBounds[c].w);
        packedActive += 1;
      }
    }
    expect(packedActive).toBe(multiWakes.length);
    for (const mw of multiWakes) {
      const trail = mw.radius * 3.6;
      expect(mw.x - trail).toBeGreaterThanOrEqual(wb.x);
      expect(mw.x + trail).toBeLessThanOrEqual(wb.z);
      expect(mw.y - trail).toBeGreaterThanOrEqual(wb.y);
      expect(mw.y + trail).toBeLessThanOrEqual(wb.w);
    }
    waterF45.mesh.geometry.dispose();
    wMat.dispose();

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

    // F22: Exact production 42° OrbitCamera picking returns exact struck vessels & pedestrians, rejects façade
    // near-misses (Overview 494..496,359 & 444,521), and selects unoccluded direct pedestrian hits (Rialto 1465,497)
    const propsWorld = buildProps(layout.canals, layout.places, layout.land, layout.buildings);
    const propsGroup = propsWorld.group;
    const bGroup = buildBuildings(layout.buildings).group;
    const brGroup = buildBridgesAndRails(layout.streets);
    propsGroup.updateMatrixWorld(true);
    bGroup.updateMatrixWorld(true);
    brGroup.updateMatrixWorld(true);
    const pLayer = new PeopleLayer(models, layout);
    vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 720);
    vLayer.group.updateMatrixWorld(true);
    pLayer.update(sim.people.people, 0);
    pLayer.group.updateMatrixWorld(true);
    const makeProdCam = (presetId: string): THREE.PerspectiveCamera => {
      const vp = presetById(presetId).view;
      const vh = vp.h ?? 0;
      const cam = new THREE.PerspectiveCamera(42, 1920 / 1080, 1.5, 22_000);
      const tiltRad = (vp.tilt * Math.PI) / 180;
      const bearRad = (vp.bearing * Math.PI) / 180;
      const horiz = vp.distance * Math.cos(tiltRad);
      const vert = vp.distance * Math.sin(tiltRad);
      // Matches OrbitCamera.apply() in src/render/camera.ts:240
      cam.position.set(vp.x - Math.sin(bearRad) * horiz, Math.max(3, vh + vert), -(vp.y - Math.cos(bearRad) * horiz));
      cam.lookAt(vp.x, vh, -vp.y);
      cam.updateMatrixWorld(true);
      return cam;
    };
    const ovCam = makeProdCam('overview');
    const riCam = makeProdCam('rialto');
    const prodOccluders = [bGroup, brGroup, propsWorld.pontoons];
    // In 11:30 Overview, façade pixels (494..496, 359) and (444, 521) hit opaque walls and MUST return null (F22)!
    for (const px of [494, 495, 496]) {
      const facadePick = pickEntity(sim, ovCam, px, 359, 1920, 1080, prodOccluders, vLayer.group, pLayer.group);
      expect(facadePick, `Overview facade pixel (${px}, 359)`).toBeNull();
    }
    expect(pickEntity(sim, ovCam, 444, 521, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toBeNull();
    // In 11:30 Rialto, direct click on unobstructed rendered pedestrian must select that exact person (F22)!
    const riRc = new THREE.Raycaster();
    riRc.setFromCamera(new THREE.Vector2((1465 / 1920) * 2 - 1, -(497 / 1080) * 2 + 1), riCam);
    pLayer.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh && obj.count > 0) obj.computeBoundingSphere();
    });
    const riPHits = riRc.intersectObject(pLayer.group, true);
    expect(riPHits.length, 'Rialto (1465, 497) hits rendered pedestrian mesh').toBeGreaterThan(0);
    const expectedPid = (riPHits[0].object.userData?.personIds as number[])?.[riPHits[0].instanceId!];
    expect(expectedPid).toBeDefined();
    const riOcc = riRc.intersectObjects(prodOccluders, true);
    expect(riPHits[0].distance).toBeLessThan((riOcc[0]?.distance ?? Infinity) - 0.05);
    expect(pickEntity(sim, riCam, 1465, 497, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toEqual({
      kind: 'person',
      id: expectedPid,
    });
    // In 11:30 Overview, EVERY unobstructed vessel mesh hit must pick that exact vessel ID (never a neighbor!),
    // AND in 11:30 Rialto, EVERY unobstructed rendered pedestrian mesh hit must pick that exact person ID (F22)!
    const ovRc = new THREE.Raycaster();
    let verifiedOverviewVessels = 0;
    for (const v of sim.marine.vessels) {
      const sp = screenOf(ovCam, v.x, v.y, sim.tide.lagoonLevelM + 1.2, 1920, 1080);
      if (!sp.onScreen || sp.sx < 2 || sp.sx > 1918 || sp.sy < 2 || sp.sy > 1078) continue;
      ovRc.setFromCamera(new THREE.Vector2((sp.sx / 1920) * 2 - 1, -(sp.sy / 1080) * 2 + 1), ovCam);
      const ovHits = ovRc.intersectObject(vLayer.group, true);
      if (ovHits.length === 0 || ovHits[0].instanceId === undefined) continue;
      const expectedId = (ovHits[0].object.userData?.vesselIds as number[])?.[ovHits[0].instanceId];
      const occHits = ovRc.intersectObjects(prodOccluders, true);
      const occD = occHits.length > 0 ? occHits[0].distance : Infinity;
      if (expectedId === undefined || ovHits[0].distance >= occD - 0.05) continue;
      expect(pickEntity(sim, ovCam, sp.sx, sp.sy, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toEqual({
        kind: 'vessel',
        id: expectedId,
      });
      verifiedOverviewVessels += 1;
    }
    expect(verifiedOverviewVessels, 'verified unobstructed Overview vessels').toBeGreaterThanOrEqual(15);
    // Direct pedestrian mesh hits MUST win over nearby vessel screen-space fallback across all 9 presets (F22),
    // and zero unselectable static ambient mannequin meshes exist in StreetLife!
    const streetLife = buildStreetLife(layout, models);
    expect(streetLife.group.getObjectByName('venice-ambient-visitors')).toBeUndefined();
    const slBBoxes = layout.buildings.map((b) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < b.poly.length; i += 2) {
        if (b.poly[i] < x0) x0 = b.poly[i]; if (b.poly[i] > x1) x1 = b.poly[i];
        if (b.poly[i + 1] < y0) y0 = b.poly[i + 1]; if (b.poly[i + 1] > y1) y1 = b.poly[i + 1];
      }
      return { x0, y0, x1, y1, b };
    });
    const inAnySlBldg = (x: number, y: number): boolean =>
      slBBoxes.some(
        (bb) =>
          x >= bb.x0 && x <= bb.x1 && y >= bb.y0 && y <= bb.y1 &&
          pointInFlatRing(x, y, bb.b.poly) && !(bb.b.holes?.some((h) => pointInFlatRing(x, y, h))),
      );
    let propBldgPenetrations = 0;
    const slM = new THREE.Matrix4();
    const slV = new THREE.Vector3();
    for (const pName of ['venice-campo-cafes', 'venice-market-stalls']) {
      const m = streetLife.group.getObjectByName(pName) as THREE.InstancedMesh;
      const pa = m.geometry.getAttribute('position');
      for (let i = 0; i < m.count; i += 1) {
        m.getMatrixAt(i, slM);
        for (let k = 0; k < pa.count; k += 1) {
          slV.set(pa.getX(k), pa.getY(k), pa.getZ(k)).applyMatrix4(slM);
          if (inAnySlBldg(slV.x, -slV.z)) { propBldgPenetrations += 1; break; }
        }
      }
    }
    expect(propBldgPenetrations).toBe(0);
    let verifiedRialtoPeople = 0;
    const crowdForPick = pLayer.group.getObjectByName('venice-crowd') as THREE.InstancedMesh;
    const pmTmp = new THREE.Matrix4();
    for (const preset of PRESETS) {
      const cam = makeProdCam(preset.id);
      for (let i = 0; i < crowdForPick.count && verifiedRialtoPeople < 80; i += 1) {
        crowdForPick.getMatrixAt(i, pmTmp);
        const sp = screenOf(cam, pmTmp.elements[12], -pmTmp.elements[14], pmTmp.elements[13] + 1.0, 1920, 1080);
        if (!sp.onScreen || sp.sx < 2 || sp.sx > 1918 || sp.sy < 2 || sp.sy > 1078) continue;
        riRc.setFromCamera(new THREE.Vector2((sp.sx / 1920) * 2 - 1, -(sp.sy / 1080) * 2 + 1), cam);
        const vHits = riRc.intersectObject(vLayer.group, true);
        const pHits = riRc.intersectObject(pLayer.group, true);
        if (pHits.length === 0 || pHits[0].instanceId === undefined) continue;
        const occHits = riRc.intersectObjects(prodOccluders, true);
        const occD = occHits.length > 0 ? occHits[0].distance : Infinity;
        const vD = vHits.length > 0 ? vHits[0].distance : Infinity;
        if (pHits[0].distance >= occD - 0.05 || pHits[0].distance >= vD) continue;
        const hitPid = (pHits[0].object.userData?.personIds as number[])?.[pHits[0].instanceId];
        if (hitPid === undefined) continue;
        expect(pickEntity(sim, cam, sp.sx, sp.sy, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toEqual({
          kind: 'person',
          id: hitPid,
        });
        verifiedRialtoPeople += 1;
      }
    }
    expect(verifiedRialtoPeople, 'verified unobstructed pedestrians across 9 presets').toBeGreaterThanOrEqual(40);
    // Direct ray onto an unobstructed vessel's rendered hull must return that EXACT vessel ID even after moving
    sim.run(60);
    vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 780);
    vLayer.group.updateMatrixWorld(true);
    const targetV = sim.marine.vessels.find((v) => v.kind === 'vaporetto')!;
    const vCam = new THREE.PerspectiveCamera(42, 1920 / 1080, 1.5, 22_000);
    // Steep unobstructed overhead view down onto the open canal so buildings cannot sit between camera and hull
    vCam.position.set(targetV.x + 12, sim.tide.lagoonLevelM + 65, -targetV.y + 12);
    vCam.lookAt(targetV.x, sim.tide.lagoonLevelM + 1.5, -targetV.y);
    vCam.updateMatrixWorld(true);
    const vScreen = screenOf(vCam, targetV.x, targetV.y, sim.tide.lagoonLevelM + 1.5, 1920, 1080);
    const vPick = pickEntity(sim, vCam, vScreen.sx, vScreen.sy, 1920, 1080, prodOccluders, vLayer.group, pLayer.group);
    expect(vPick).toEqual({ kind: 'vessel', id: targetV.id });

    // F32: PeopleLayer verifies EVERY decoded shoe & handcart wheel vertex sits strictly on solid stone,
    // piecewise-linear rendered bridge decks, or deployed Acqua Alta passerelle WITHOUT floating (and shadows stay grounded!)
    const maxDeckZAt = (x: number, y: number): number => {
      let best = -Infinity;
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const proj = ((x - br.x0) * dx + (y - br.y0) * dy) / len;
        if (proj < 0 || proj > len) continue;
        const perp = Math.abs(-(x - br.x0) * dy + (y - br.y0) * dx) / len;
        if (perp > br.width * 0.5) continue;
        const segs =
          br.style === 'rialto'
            ? 16
            : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
              ? 12
              : 6;
        const u = Math.max(0, Math.min(1, proj / len));
        const segF = u * segs;
        const i0 = Math.min(segs - 1, Math.floor(segF));
        const frac = segF - i0;
        const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
        const z0 = baseZ + 0.25 + bridgeArchOffset(i0 / segs, br.arch);
        const z1 = baseZ + 0.25 + bridgeArchOffset((i0 + 1) / segs, br.arch);
        const z = z0 + (z1 - z0) * frac;
        if (z > best) best = z;
      }
      return best;
    };
    const isOnRenderedPasserella = (x: number, y: number): boolean => {
      for (const line of layout.land.passerelle) {
        for (let k = 0; k < line.length - 2; k += 2) {
          const ax = line[k], ay = line[k + 1], bx = line[k + 2], by = line[k + 3];
          const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
          const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
          const px = ax + dx * t - x, py = ay + dy * t - y;
          if (px * px + py * py <= 1.05 * 1.05) return true;
        }
      }
      return false;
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
    let floatingPeople = 0;
    let floatingCarts = 0;
    const auditPeopleSnapshot = (people: typeof sim.people.people, tSec: number, passerelleOn = false): void => {
      pLayer.update(people, tSec, passerelleOn);
      const crowdMesh = pLayer.group.getObjectByName('venice-crowd') as THREE.InstancedMesh;
      const shadowMesh = pLayer.group.getObjectByName('venice-crowd-shadows') as THREE.InstancedMesh;
      const cartMesh = pLayer.group.getObjectByName('venice-handcarts') as THREE.InstancedMesh;
      for (let i = 0; i < crowdMesh.count; i += 1) {
        crowdMesh.getMatrixAt(i, mTmp);
        let minSoleGap = Infinity;
        for (const [lx, ly, lz] of pLow) {
          vTmp.set(lx, ly, lz).applyMatrix4(mTmp);
          const wx = vTmp.x, wy = -vTmp.z, wz = vTmp.y;
          const dz = maxDeckZAt(wx, wy);
          if (dz === -Infinity && !isSolid(wx, wy)) {
            overWaterPeople += 1;
            break;
          }
          const surf = dz > -Infinity ? dz : passerelleOn && isOnRenderedPasserella(wx, wy) ? 1.48 : elevationAt(wx, wy);
          if (wz < surf - 0.01) {
            belowDeckPeople += 1;
            break;
          }
          if (wz - surf < minSoleGap) minSoleGap = wz - surf;
        }
        if (minSoleGap > 0.12) floatingPeople += 1;
        if (shadowMesh) {
          shadowMesh.getMatrixAt(i, mTmp);
          const sx = mTmp.elements[12], sy = -mTmp.elements[14], sz = mTmp.elements[13];
          const sdz = maxDeckZAt(sx, sy);
          const sSurf = sdz > -Infinity ? sdz : passerelleOn && isOnRenderedPasserella(sx, sy) ? 1.48 : elevationAt(sx, sy);
          if (Math.abs(sz - sSurf) > 0.08) floatingPeople += 1;
        }
      }
      for (let i = 0; i < cartMesh.count; i += 1) {
        cartMesh.getMatrixAt(i, mTmp);
        let minWheelGap = Infinity;
        for (const [lx, ly, lz] of cLow) {
          vTmp.set(lx, ly, lz).applyMatrix4(mTmp);
          const wx = vTmp.x, wy = -vTmp.z, wz = vTmp.y;
          const dz = maxDeckZAt(wx, wy);
          if (dz === -Infinity && !isSolid(wx, wy)) {
            overWaterCarts += 1;
            break;
          }
          const surf = dz > -Infinity ? dz : passerelleOn && isOnRenderedPasserella(wx, wy) ? 1.48 : elevationAt(wx, wy);
          if (wz < surf - 0.01) {
            belowDeckCarts += 1;
            break;
          }
          if (wz - surf < minWheelGap) minWheelGap = wz - surf;
        }
        if (minWheelGap > 0.12) floatingCarts += 1;
      }
      const cacheSize = (pLayer as unknown as { poseCache: Map<number, unknown> }).poseCache.size;
      expect(cacheSize).toBe(pLayer.renderedCount().people);
    };
    auditPeopleSnapshot(sim.people.people, 780);
    expect(pLayer.renderedCount().people).toBeGreaterThan(200);
    // Also check seed 53 spawn (05:00:00, resident 271 & bridge-over-water nodes) and 06:39:25 / 06:46:40,
    // seed 7 @ 07:03:38 & 07:04:16 (porter 8 cart on bridge 680 & stone approach), and seed 13 Acqua Alta passerella (resident 412)!
    const sim53 = new Sim(layout, { seed: 53, startTime: 5 * 3600 });
    auditPeopleSnapshot(sim53.people.people, 0);
    sim53.run(5965);
    auditPeopleSnapshot(sim53.people.people, 5965);
    sim53.run(435);
    auditPeopleSnapshot(sim53.people.people, 6400);
    const sim7m = new Sim(layout, { seed: 7, startTime: 5 * 3600 });
    sim7m.run(7 * 3600 + 3 * 60 + 38 - 5 * 3600);
    auditPeopleSnapshot(sim7m.people.people, 0);
    sim7m.run(38);
    auditPeopleSnapshot(sim7m.people.people, 0);
    const sim13p = new Sim(layout, { seed: 13, startTime: 8 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    expect(sim13p.tide.passerelleDeployed).toBe(true);
    auditPeopleSnapshot(sim13p.people.people, 0, true);
    expect(overWaterPeople).toBe(0);
    expect(overWaterCarts).toBe(0);
    expect(belowDeckPeople).toBe(0);
    expect(belowDeckCarts).toBe(0);
    expect(floatingPeople).toBe(0);
    expect(floatingCarts).toBe(0);

    // F21: Preserved OSM inner courtyards (including small < 6 m² courtyards) stay open to the sky (0 roof hits
    // AND 0 exterior neighbor vertex/edge intrusions across ALL 709 courtyards!)
    const withHoles = layout.buildings.filter((b) => b.holes && b.holes.length > 0);
    expect(withHoles.length).toBeGreaterThanOrEqual(430);
    const totalCourtyards = withHoles.reduce((s, b) => s + (b.holes?.length ?? 0), 0);
    expect(totalCourtyards).toBeGreaterThanOrEqual(700);
    const roofMesh = bGroup.getObjectByName('venice-roofs') as THREE.Mesh;
    const skyRay = new THREE.Raycaster();
    // House 3120 & Convitto Liceo Marco Foscarini courtyards stay 100% open to the sky (F21)
    skyRay.set(new THREE.Vector3(-121.45295, 150, 495.015968), new THREE.Vector3(0, -1, 0));
    expect(skyRay.intersectObject(roofMesh, false).length).toBe(0);
    skyRay.set(new THREE.Vector3(315.948, 150, -660.996), new THREE.Vector3(0, -1, 0));
    expect(skyRay.intersectObject(roofMesh, false).length).toBe(0);
    const bBoxes = layout.buildings.map((b) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, cx = 0, cy = 0;
      for (let i = 0; i < b.poly.length; i += 2) {
        const x = b.poly[i], y = b.poly[i + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        cx += x; cy += y;
      }
      const n = b.poly.length / 2;
      return { x0, y0, x1, y1, cx: cx / n, cy: cy / n };
    });
    const segCrossStrict = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean => {
      const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
      if (Math.abs(den) < 1e-12) return false;
      const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den;
      const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / den;
      return t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6;
    };
    let coveredEmptyCourtyards = 0;
    let exteriorCourtyardIntrusions = 0;
    for (let bi = 0; bi < layout.buildings.length; bi += 1) {
      const b = layout.buildings[bi];
      if (!b.holes) continue;
      for (const h of b.holes) {
        let hx = 0, hy = 0, hx0 = Infinity, hy0 = Infinity, hx1 = -Infinity, hy1 = -Infinity;
        for (let i = 0; i < h.length; i += 2) {
          const x = h[i], y = h[i + 1];
          hx += x; hy += y;
          if (x < hx0) hx0 = x; if (x > hx1) hx1 = x;
          if (y < hy0) hy0 = y; if (y > hy1) hy1 = y;
        }
        hx /= h.length / 2;
        hy /= h.length / 2;
        let hArea = 0;
        for (let i = 0, j = h.length - 2; i < h.length; j = i, i += 2) {
          hArea += h[j] * h[i + 1] - h[i] * h[j + 1];
        }
        hArea = Math.abs(hArea) * 0.5;
        // Only skip genuine smaller inner courtyard pavilions (< 0.9 * holeArea); NEVER skip duplicate outer buildings (F21)!
        const hasGenuineInnerPavilion = layout.buildings.some((o, oi) => {
          if (oi === bi || !pointInFlatRing(hx, hy, o.poly)) return false;
          if (o.holes?.some((oh) => pointInFlatRing(hx, hy, oh))) return false;
          let oArea = 0;
          for (let i = 0, j = o.poly.length - 2; i < o.poly.length; j = i, i += 2) {
            oArea += o.poly[j] * o.poly[i + 1] - o.poly[i] * o.poly[j + 1];
          }
          return Math.abs(oArea) * 0.5 < hArea * 0.9;
        });
        if (pointInFlatRing(hx, hy, h) && !hasGenuineInnerPavilion) {
          skyRay.set(new THREE.Vector3(hx, 150, -hy), new THREE.Vector3(0, -1, 0));
          if (skyRay.intersectObject(roofMesh, false).length > 0) coveredEmptyCourtyards += 1;
        }
        for (let oi = 0; oi < layout.buildings.length; oi += 1) {
          if (oi === bi) continue;
          const ob = bBoxes[oi];
          if (ob.x1 < hx0 || ob.x0 > hx1 || ob.y1 < hy0 || ob.y0 > hy1) continue;
          if (pointInFlatRing(ob.cx, ob.cy, h)) continue; // Distinct inner courtyard annex/pavilion
          const op = layout.buildings[oi].poly;
          let intrudes = false;
          for (let i = 0; i < op.length && !intrudes; i += 2) {
            const j = (i + 2) % op.length;
            const x0 = op[i], y0 = op[i + 1], x1 = op[j], y1 = op[j + 1];
            if (pointInFlatRing(x0, y0, h) || pointInFlatRing((x0 + x1) * 0.5, (y0 + y1) * 0.5, h)) {
              intrudes = true;
              break;
            }
            for (let k = 0; k < h.length; k += 2) {
              const nk = (k + 2) % h.length;
              if (segCrossStrict(x0, y0, x1, y1, h[k], h[k + 1], h[nk], h[nk + 1])) {
                intrudes = true;
                break;
              }
            }
          }
          if (intrudes) exteriorCourtyardIntrusions += 1;
        }
      }
    }
    expect(coveredEmptyCourtyards).toBe(0);
    expect(exteriorCourtyardIntrusions).toBe(0);
    // F21: EVERY rendered Venetian flared chimney triangle across ALL 6,220 buildings stays strictly inside its footprint
    let exteriorChimneys = 0;
    let checkedChimneys = 0;
    for (let bi = 0; bi < layout.buildings.length; bi += 1) {
      const b = layout.buildings[bi];
      if (b.landmark || (b.kind !== 'palazzo' && b.kind !== 'house')) continue;
      const single = buildBuildings([b]);
      const st = single.group.getObjectByName('venice-landmarks-and-stone') as THREE.Mesh;
      const pos = st.geometry.getAttribute('position');
      const idx = st.geometry.getIndex();
      if (!pos || pos.count === 0) continue;
      checkedChimneys += 1;
      const cnt = idx ? idx.count : pos.count;
      for (let i = 0; i < cnt; i += 3) {
        const ia = idx ? idx.getX(i) : i;
        const ib = idx ? idx.getX(i + 1) : i + 1;
        const ic = idx ? idx.getX(i + 2) : i + 2;
        const pts: [number, number][] = [
          [pos.getX(ia), -pos.getZ(ia)],
          [pos.getX(ib), -pos.getZ(ib)],
          [pos.getX(ic), -pos.getZ(ic)],
          [(pos.getX(ia) + pos.getX(ib)) * 0.5, -(pos.getZ(ia) + pos.getZ(ib)) * 0.5],
          [(pos.getX(ib) + pos.getX(ic)) * 0.5, -(pos.getZ(ib) + pos.getZ(ic)) * 0.5],
          [(pos.getX(ic) + pos.getX(ia)) * 0.5, -(pos.getZ(ic) + pos.getZ(ia)) * 0.5],
        ];
        if (pts.some(([x, y]) => !pointInFlatRing(x, y, b.poly) || (b.holes?.some((h) => pointInFlatRing(x, y, h)) ?? false))) {
          exteriorChimneys += 1;
          break;
        }
      }
    }
    expect(checkedChimneys).toBeGreaterThan(3500);
    expect(exteriorChimneys).toBe(0);

    // Distant-view ground depth parity: island slab uses zero artificial polygonOffset so water never bleeds through dry paving
    const gnd = buildGround(layout.land, layout.canals);
    const islMesh = gnd.group.getObjectByName('venice-islands') as THREE.Mesh;
    expect((islMesh.material as THREE.MeshLambertMaterial).polygonOffset).toBe(false);
    // F41: EVERY walking edge stays 100% outside the Float32 rendered `canal-stencil-mask` unless covered by a bridge deck!
    const maskMesh = gnd.group.getObjectByName('canal-stencil-mask') as THREE.Mesh;
    const mPos = maskMesh.geometry.getAttribute('position');
    const mIdx = maskMesh.geometry.getIndex();
    const mCnt = mIdx ? mIdx.count : mPos.count;
    const maskTris: [number, number, number, number, number, number, number, number, number, number][] = [];
    const maskGrid = new Map<number, number[]>();
    for (let i = 0; i < mCnt; i += 3) {
      const ia = mIdx ? mIdx.getX(i) : i;
      const ib = mIdx ? mIdx.getX(i + 1) : i + 1;
      const ic = mIdx ? mIdx.getX(i + 2) : i + 2;
      const ax = mPos.getX(ia), ay = -mPos.getZ(ia);
      const bx = mPos.getX(ib), by = -mPos.getZ(ib);
      const cx = mPos.getX(ic), cy = -mPos.getZ(ic);
      const x0 = Math.min(ax, bx, cx), x1 = Math.max(ax, bx, cx);
      const y0 = Math.min(ay, by, cy), y1 = Math.max(ay, by, cy);
      const ti = maskTris.length;
      maskTris.push([ax, ay, bx, by, cx, cy, x0, x1, y0, y1]);
      for (let gx = Math.floor(x0 / 40); gx <= Math.floor(x1 / 40); gx += 1) {
        for (let gy = Math.floor(y0 / 40); gy <= Math.floor(y1 / 40); gy += 1) {
          const k = (gx + 5000) * 10000 + (gy + 5000);
          let bkt = maskGrid.get(k);
          if (!bkt) { bkt = []; maskGrid.set(k, bkt); }
          bkt.push(ti);
        }
      }
    }
    const inF32Stencil = (x: number, y: number): boolean => {
      const bkt = maskGrid.get((Math.floor(x / 40) + 5000) * 10000 + (Math.floor(y / 40) + 5000));
      if (!bkt) return false;
      for (let i = 0; i < bkt.length; i += 1) {
        const t = maskTris[bkt[i]];
        if (x < t[6] || x > t[7] || y < t[8] || y > t[9]) continue;
        const d1 = (x - t[2]) * (t[1] - t[3]) - (t[0] - t[2]) * (y - t[3]);
        const d2 = (x - t[4]) * (t[3] - t[5]) - (t[2] - t[4]) * (y - t[5]);
        const d3 = (x - t[0]) * (t[5] - t[1]) - (t[4] - t[0]) * (y - t[1]);
        if (!((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0))) return true;
      }
      return false;
    };
    const walkNetF41 = new WalkNet(layout.streets);
    let unsupF32Stencil = 0;
    for (const e of walkNetF41.streets.edges) {
      const ax = walkNetF41.x(e.a), ay = walkNetF41.y(e.a);
      const bx = walkNetF41.x(e.b), by = walkNetF41.y(e.b);
      const steps = Math.max(12, Math.ceil(e.length * 6));
      for (let s = 0; s <= steps; s += 1) {
        const u = s / steps;
        const x = ax + (bx - ax) * u;
        const y = ay + (by - ay) * u;
        if (inF32Stencil(x, y) && maxDeckZAt(x, y) === -Infinity) {
          unsupF32Stencil += 1;
          break;
        }
      }
    }
    expect(unsupF32Stencil).toBe(0);
    // F41 3D perspective stencil check: coplanar canal-stencil-mask NEVER masks dry edge 5419 from Rialto's 42° camera!
    const e5419 = walkNetF41.streets.edges[5419];
    let rialtoMaskedDry = 0;
    const perspRc = new THREE.Raycaster();
    for (let s = 0; s <= 4; s += 1) {
      const u = s / 4;
      const x = walkNetF41.x(e5419.a) + (walkNetF41.x(e5419.b) - walkNetF41.x(e5419.a)) * u;
      const y = walkNetF41.y(e5419.a) + (walkNetF41.y(e5419.b) - walkNetF41.y(e5419.a)) * u;
      const tgt = new THREE.Vector3(x, elevationAt(x, y), -y);
      const dir = tgt.clone().sub(riCam.position);
      const dist = dir.length();
      perspRc.set(riCam.position, dir.divideScalar(dist));
      perspRc.far = dist - 0.01;
      if (perspRc.intersectObject(maskMesh, false).length > 0) rialtoMaskedDry += 1;
    }
    expect(rialtoMaskedDry).toBe(0);
    // F0: Embankment walls never emit ghost walls inside open canal cutouts, AND decoded 3D vessel hull triangles
    // have strictly zero intersections with rendered embankments, bridges, bridge roofs, rails, bricole/poles,
    // solid island paving, and live-tide floating ACTV pontoons across opening clear tide and extreme Acqua Alta (seed 13).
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
    const envNames = new Set([
      'venice-islands',
      'venice-surfaces',
      'venice-embankments',
      'venice-bricole-and-poles',
      'venice-bridges',
      'venice-bridge-roofs',
      'venice-bridge-rails',
    ]);
    const pierTris: [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number][] = [];
    const pierGrid = new Map<number, number[]>();
    for (const root of [gnd.group, brGroup, propsGroup]) {
      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const isPier = obj.name === 'actv-imbarcaderi';
        if (!isPier && !envNames.has(obj.name)) return;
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
          const grid = isPier ? pierGrid : envGrid;
          const ti = isPier ? pierTris.length : envTris.length;
          if (isPier) {
            pierTris.push([tv0.x, tv0.y, tv0.z, tv1.x, tv1.y, tv1.z, tv2.x, tv2.y, tv2.z, x0, x1, y0, y1, z0, z1]);
          } else {
            envTris.push([tv0.x, tv0.y, tv0.z, tv1.x, tv1.y, tv1.z, tv2.x, tv2.y, tv2.z, x0, x1, y0, y1, z0, z1, obj.name]);
          }
          for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx += 1) {
            for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz += 1) {
              const k = (cx + 10000) * 20000 + (cz + 10000);
              let bucket = grid.get(k);
              if (!bucket) {
                bucket = [];
                grid.set(k, bucket);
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
          const lvl = sSim.tide.lagoonLevelM;
          const seen = new Set<number>();
          let hit = false;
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
                  hit = true;
                  break outerHull;
                }
              }
            }
          }
          // Also verify zero 3D triangle hits against live-tide floating ACTV imbarcaderi pontoons (F0)
          if (!hit) {
            const seenP = new Set<number>();
            outerPier: for (let cx = Math.floor(vminX / CELL); cx <= Math.floor(vmaxX / CELL); cx += 1) {
              for (let cz = Math.floor(vminZ / CELL); cz <= Math.floor(vmaxZ / CELL); cz += 1) {
                const bucket = pierGrid.get((cx + 10000) * 20000 + (cz + 10000));
                if (!bucket) continue;
                for (const ti of bucket) {
                  if (seenP.has(ti)) continue;
                  seenP.add(ti);
                  const s0 = pierTris[ti];
                  if (vmaxX < s0[9] || vminX > s0[10] || vmaxY < s0[11] + lvl || vminY > s0[12] + lvl || vmaxZ < s0[13] || vminZ > s0[14]) continue;
                  const st = [
                    s0[0], s0[1] + lvl, s0[2], s0[3], s0[4] + lvl, s0[5], s0[6], s0[7] + lvl, s0[8],
                    s0[9], s0[10], s0[11] + lvl, s0[12] + lvl, s0[13], s0[14],
                  ];
                  for (const wt of wTris) {
                    if (triHit(wt, st)) {
                      hit = true;
                      break outerPier;
                    }
                  }
                }
              }
            }
          }
          if (hit) hits += 1;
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
