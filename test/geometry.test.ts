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
import { BirdsLayer } from '../src/render/dynamic/birds-layer.ts';
import { PeopleLayer } from '../src/render/dynamic/people-layer.ts';
import { VesselLayer, WAKE_MIN_INTENSITY } from '../src/render/dynamic/vessel-layer.ts';
import {
  assertRequiredModels,
  CHARACTER_MODEL_IDS,
  decodeModel,
  type Model,
  type ModelInfo,
} from '../src/render/models/library.ts';
import { buildHumanoidMotionAtlas, evaluateSkinnedVertex, VENICE_CLIP_NAMES } from '../src/render/models/motions.ts';
import { hazeFor, stepHaze } from '../src/render/stage.ts';
import { buildBridgesAndRails } from '../src/render/static/bridges.ts';
import { buildBuildings } from '../src/render/static/buildings.ts';
import { buildGround } from '../src/render/static/ground.ts';
import { buildProps } from '../src/render/static/props.ts';
import { buildStreetLife } from '../src/render/static/street-life.ts';
import {
  createWaterLayer,
  MAX_WAKES,
  WAKE_LEAD_M,
  WAKE_TRAIL_PER_RADIUS,
  wakeArmReach,
  wakeFootprintHalfWidth,
} from '../src/render/static/water.ts';
import { buildStaticWorld } from '../src/render/world.ts';
import { bridgeArchOffset, closestOnSegment, pointInFlatRing, project } from '../src/shared/geo.ts';
import { resolvePontoons } from '../src/shared/pontoons.ts';
import { elevationAt, PIAZZA_SAN_MARCO_RING } from '../src/shared/sestieri.ts';
import { WalkNet } from '../src/sim/city/walk-net.ts';
import { CONFIG } from '../src/sim/config.ts';
import { Sim } from '../src/sim/sim.ts';
import { WEATHER_PRESETS } from '../src/sim/water/weather.ts';
import { loadDiskLayout } from './helpers/layout.ts';
import { asEmitted } from './helpers/emitted.ts';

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
    const ground = buildGround(layout.land, layout.canals, layout.buildings);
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
    expect((surfMesh.material as THREE.MeshStandardMaterial).polygonOffset).toBe(false);
    // Round 9 Finding 8: dense raycast across the entire mapped OSM Piazza San Marco ring (excluding buildings & cutouts)
    // must flood cleanly at +0.87 m (0 dry paving hits >= 0.87 m), and 0 marble inlay triangles may sit above +0.85 m,
    // under any building footprint, or inside any canal cutout!
    const isSolidLand = (x: number, y: number): boolean => {
      const onIsl = layout.land.islands.some(
        (isl) => pointInFlatRing(x, y, isl.poly.outer) && !(isl.poly.holes ?? []).some((h) => pointInFlatRing(x, y, h)),
      );
      if (!onIsl) return false;
      return !layout.land.canalCutouts.some(
        (c) => pointInFlatRing(x, y, c.outer) && !(c.holes ?? []).some((h) => pointInFlatRing(x, y, h)),
      );
    };
    const piazzaBldgs = layout.buildings.filter((b) => {
      for (let k = 0; k < b.poly.length; k += 2) {
        if (b.poly[k] >= 360 && b.poly[k] <= 630 && b.poly[k + 1] >= -460 && b.poly[k + 1] <= -220) return true;
      }
      return false;
    });
    const inPiazzaBldg = (x: number, y: number): boolean =>
      piazzaBldgs.some((b) => pointInFlatRing(x, y, b.poly) && !(b.holes ?? []).some((h) => pointInFlatRing(x, y, h)));
    let exposedPiazzaRays = 0;
    let dryPiazzaAt87 = 0;
    const pRay = new THREE.Raycaster();
    for (let px = 395; px <= 605; px += 8) {
      for (let py = -425; py <= -245; py += 8) {
        if (!pointInFlatRing(px, py, PIAZZA_SAN_MARCO_RING)) continue;
        if (!isSolidLand(px, py) || inPiazzaBldg(px, py)) continue;
        pRay.set(new THREE.Vector3(px, 20, -py), new THREE.Vector3(0, -1, 0));
        const pHits = pRay.intersectObjects(groundMeshes, true);
        if (pHits.length === 0) continue;
        exposedPiazzaRays += 1;
        if (pHits[0].point.y >= 0.87) dryPiazzaAt87 += 1;
      }
    }
    expect(exposedPiazzaRays).toBeGreaterThan(100);
    expect(dryPiazzaAt87).toBe(0);
    // F14: ALL Piazza San Marco marble inlay triangles stay strictly < +0.85 m, outside buildings, and outside canals
    const sPos = surfMesh.geometry.getAttribute('position');
    const sCol = surfMesh.geometry.getAttribute('color');
    let marbleTris = 0;
    let marbleAbove85 = 0;
    let marbleInBldgOrCanal = 0;
    const sIdx = surfMesh.geometry.getIndex();
    const triCount = sIdx ? sIdx.count / 3 : sPos.count / 3;
    for (let t = 0; t < triCount; t += 1) {
      const i0 = sIdx ? sIdx.getX(t * 3) : t * 3;
      const i1 = sIdx ? sIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = sIdx ? sIdx.getX(t * 3 + 2) : t * 3 + 2;
      if (sCol.getX(i0) > 0.90 && sCol.getY(i0) > 0.86 && sCol.getZ(i0) > 0.78) {
        const cx = (sPos.getX(i0) + sPos.getX(i1) + sPos.getX(i2)) / 3;
        const cy = -(sPos.getZ(i0) + sPos.getZ(i1) + sPos.getZ(i2)) / 3;
        if (cx > 360 && cx < 630 && cy > -460 && cy < -220) {
          marbleTris += 1;
          if (Math.max(sPos.getY(i0), sPos.getY(i1), sPos.getY(i2)) >= 0.85) marbleAbove85 += 1;
          if (!isSolidLand(cx, cy) || inPiazzaBldg(cx, cy)) marbleInBldgOrCanal += 1;
        }
      }
    }
    expect(marbleTris).toBeGreaterThan(200);
    expect(marbleAbove85).toBe(0);
    expect(marbleInBldgOrCanal).toBe(0);
    // Round 9/12/13 Finding 5: Exact analytical 2D trapezoid integration over rendered ground (islands + surface paving
    // clipped outside canal cutouts, matching ground.ts:106!) verifies ALL 29 floating ACTV pontoons touch rendered
    // ground (> 0%) AND stay strictly <= 10.0% buried, catching BOTH Redentore +29 cm AND San Zaccaria +20 cm!
    const isInCutout = (x: number, y: number): boolean => {
      for (const c of layout.land.canalCutouts) {
        if (!pointInFlatRing(x, y, c.outer)) continue;
        let inH = false;
        for (const h of c.holes ?? []) if (pointInFlatRing(x, y, h)) { inH = true; break; }
        if (!inH) return true;
      }
      return false;
    };
    const isRenderedGround = (x: number, y: number): boolean => {
      if (isSolidLand(x, y)) return true;
      if (isInCutout(x, y)) return false;
      for (const s of layout.land.surfaces) {
        if (!pointInFlatRing(x, y, s.poly.outer)) continue;
        let inH = false;
        for (const h of s.poly.holes ?? []) if (pointInFlatRing(x, y, h)) { inH = true; break; }
        if (!inH) return true;
      }
      return false;
    };
    const allShoreRings: (readonly number[])[] = [];
    for (const isl of layout.land.islands) {
      allShoreRings.push(isl.poly.outer);
      for (const h of isl.poly.holes ?? []) allShoreRings.push(h);
    }
    for (const c of layout.land.canalCutouts) {
      allShoreRings.push(c.outer);
      for (const h of c.holes ?? []) allShoreRings.push(h);
    }
    for (const s of layout.land.surfaces) {
      allShoreRings.push(s.poly.outer);
      for (const h of s.poly.holes ?? []) allShoreRings.push(h);
    }
    const exactBuriedPct = (px: number, py: number, ph: number, len: number, wid: number): number => {
      const cH = Math.cos(ph), sH = Math.sin(ph), hL = len * 0.5, hW = wid * 0.5;
      const maxR = Math.hypot(hL, hW) + 1;
      const segs: [number, number, number, number][] = [];
      for (const ring of allShoreRings) {
        for (let i = 0; i < ring.length; i += 2) {
          const ni = (i + 2) % ring.length;
          const ax = ring[i], ay = ring[i + 1], bx = ring[ni], by = ring[ni + 1];
          if (Math.max(ax, bx) < px - maxR || Math.min(ax, bx) > px + maxR || Math.max(ay, by) < py - maxR || Math.min(ay, by) > py + maxR) continue;
          const u1 = (ax - px) * cH + (ay - py) * sH;
          const w1 = -(ax - px) * sH + (ay - py) * cH;
          const u2 = (bx - px) * cH + (by - py) * sH;
          const w2 = -(bx - px) * sH + (by - py) * cH;
          if (Math.max(u1, u2) < -hL - 1e-9 || Math.min(u1, u2) > hL + 1e-9 || Math.max(w1, w2) < -hW - 1e-9 || Math.min(w1, w2) > hW + 1e-9) continue;
          segs.push([u1, w1, u2, w2]);
        }
      }
      const us: number[] = [-hL, hL];
      const pushU = (u: number): void => { if (u > -hL + 1e-9 && u < hL - 1e-9) us.push(u); };
      for (const [u1, w1, u2, w2] of segs) {
        pushU(u1); pushU(u2);
        const dw = w2 - w1;
        if (Math.abs(dw) > 1e-12) {
          for (const wb of [-hW, hW]) {
            const t = (wb - w1) / dw;
            if (t > 0 && t < 1) pushU(u1 + (u2 - u1) * t);
          }
        }
      }
      for (let i = 0; i < segs.length; i += 1) {
        const [a1, b1, a2, b2] = segs[i];
        const da = a2 - a1, db = b2 - b1;
        for (let j = i + 1; j < segs.length; j += 1) {
          const [c1, d1, c2, d2] = segs[j];
          const dc = c2 - c1, dd = d2 - d1;
          const den = da * dd - db * dc;
          if (Math.abs(den) < 1e-12) continue;
          const t = ((c1 - a1) * dd - (d1 - b1) * dc) / den;
          const s = ((c1 - a1) * db - (d1 - b1) * da) / den;
          if (t > 0 && t < 1 && s > 0 && s < 1) pushU(a1 + da * t);
        }
      }
      us.sort((a, b) => a - b);
      let landArea = 0;
      for (let k = 0; k < us.length - 1; k += 1) {
        const du = us[k + 1] - us[k];
        if (du < 1e-10) continue;
        const um = 0.5 * (us[k] + us[k + 1]);
        const ws: number[] = [-hW, hW];
        for (const [u1, w1, u2, w2] of segs) {
          if ((u1 < um && u2 > um) || (u2 < um && u1 > um)) {
            const w = w1 + ((um - u1) / (u2 - u1)) * (w2 - w1);
            if (w > -hW + 1e-9 && w < hW - 1e-9) ws.push(w);
          }
        }
        ws.sort((a, b) => a - b);
        let solidW = 0;
        for (let j = 0; j < ws.length - 1; j += 1) {
          const dw = ws[j + 1] - ws[j];
          if (dw < 1e-10) continue;
          const wm = 0.5 * (ws[j] + ws[j + 1]);
          if (isRenderedGround(px + cH * um - sH * wm, py + sH * um + cH * wm)) solidW += dw;
        }
        landArea += du * solidW;
      }
      return (landArea / (len * wid)) * 100;
    };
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
      expect(minShore, `ACTV pontoon ${pt.pierId} stranded offshore`).toBeLessThanOrEqual(2.5);
      const buriedPct = exactBuriedPct(pt.x, pt.y, pt.heading, pt.lengthM, pt.widthM);
      expect(buriedPct, `ACTV pontoon ${pt.pierId} has air gap to rendered stone`).toBeGreaterThan(0);
      expect(buriedPct, `ACTV pontoon ${pt.pierId} exact analytical buried deck percentage`).toBeLessThanOrEqual(10);
    }
    // Verify analytical rendered-ground oracle catches BOTH Redentore +29 cm (> 10.5%) AND San Zaccaria +20 cm (> 10.5%, including Riva paving)!
    const redPt = pontoons.find((pt) => pt.pierId === 'redentore')!;
    const redBase = exactBuriedPct(redPt.x, redPt.y, redPt.heading, redPt.lengthM, redPt.widthM);
    const redShiftA = exactBuriedPct(redPt.x - Math.sin(redPt.heading) * 0.29, redPt.y + Math.cos(redPt.heading) * 0.29, redPt.heading, redPt.lengthM, redPt.widthM);
    const redShiftB = exactBuriedPct(redPt.x + Math.sin(redPt.heading) * 0.29, redPt.y - Math.cos(redPt.heading) * 0.29, redPt.heading, redPt.lengthM, redPt.widthM);
    expect(Math.max(redShiftA, redShiftB), `analytical oracle catches Redentore +29 cm shoreward (base=${redBase.toFixed(2)}%)`).toBeGreaterThan(10.5);
    const szPt = pontoons.find((pt) => pt.pierId === 'san-zaccaria')!;
    const szShiftA = exactBuriedPct(szPt.x - Math.sin(szPt.heading) * 0.20, szPt.y + Math.cos(szPt.heading) * 0.20, szPt.heading, szPt.lengthM, szPt.widthM);
    const szShiftB = exactBuriedPct(szPt.x + Math.sin(szPt.heading) * 0.20, szPt.y - Math.cos(szPt.heading) * 0.20, szPt.heading, szPt.lengthM, szPt.widthM);
    expect(Math.max(szShiftA, szShiftB), 'analytical rendered-ground oracle catches San Zaccaria +20 cm shoreward including Riva paving').toBeGreaterThan(10.5);
    const fullWorld = buildStaticWorld(layout);
    expect(fullWorld.occluders.some((o) => o.name === 'actv-imbarcaderi')).toBe(true);
    expect(fullWorld.occluders.some((o) => o.name === 'venice-islands')).toBe(true);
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
    const vapIdxOff = Math.ceil((vapInfo.vertices * 6 + vapInfo.vertices) / 4) * 4;
    for (let i = vapIdxOff + 6; i < vapIdxOff + vapInfo.triangles * 6 && i < partialZero.length; i += 1) partialZero[i] = 0;
    expect(() => decodeModel(vapInfo, partialZero.buffer.slice(partialZero.byteOffset, partialZero.byteOffset + partialZero.byteLength))).toThrow(
      /degenerate model geometry/i,
    );
    const corrupt = new ArrayBuffer(offset + sampleInfo.triangles * 6);
    new Uint16Array(corrupt, offset, 3).set([0, 1, sampleInfo.vertices + 5]);
    expect(() => decodeModel(sampleInfo, corrupt)).toThrow(/Corrupt index/);

    // M3: verify ALL 36 3d-maker + original Venetian models decode cleanly, all 15 characters are skinned
    // on the 19-bone studio rig, and humanoid-motions.bin decodes all 85 CC0 clips with grounded 0 mm soles.
    expect(index.models.length, 'shipped 3d-maker + original model count').toBeGreaterThanOrEqual(36);
    for (const cid of CHARACTER_MODEL_IDS) {
      const cInfo = index.models.find((m) => m.id === cid);
      expect(cInfo, `character silhouette ${cid} present in index.json`).toBeDefined();
      expect(cInfo!.skinned, `${cid} carries 19-bone skin weights`).toBe(true);
    }
    for (const info of index.models) {
      const buf = readFileSync(join(repoRoot, 'public/models', info.file));
      expect(buf.byteLength, `${info.file} strictly under 512 KiB tracked-binary limit`).toBeLessThan(512 * 1024);
      const m = decodeModel(info, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      if (info.skinned) {
        const si = m.geometry.getAttribute('aSkinIndex');
        const sw = m.geometry.getAttribute('aSkinWeight');
        expect(si && si.count === info.vertices, `${info.id} aSkinIndex count`).toBe(true);
        expect(sw && sw.count === info.vertices, `${info.id} aSkinWeight count`).toBe(true);
      }
      m.geometry.dispose();
    }
    const motionBytes = readFileSync(join(repoRoot, 'public/models/humanoid-motions.bin'));
    expect(motionBytes.byteLength, 'humanoid-motions.bin strictly under 512 KiB').toBeLessThan(512 * 1024);
    const motionAtlas = buildHumanoidMotionAtlas(motionBytes);
    expect(motionAtlas.totalPackClips).toBe(85);
    expect(motionAtlas.clipDurations.length).toBe(VENICE_CLIP_NAMES.length);
    for (let i = 0; i < motionAtlas.data.length; i += 1) {
      expect(Number.isFinite(motionAtlas.data[i]), `finite bone matrix entry ${i}`).toBe(true);
    }
    const personInfo = index.models.find((m) => m.id === 'venice-person')!;
    const personBuf = readFileSync(join(repoRoot, 'public/models', personInfo.file));
    const personModel = decodeModel(personInfo, personBuf.buffer.slice(personBuf.byteOffset, personBuf.byteOffset + personBuf.byteLength));
    const ppPos = personModel.geometry.getAttribute('position');
    const ppSi = personModel.geometry.getAttribute('aSkinIndex');
    const ppSw = personModel.geometry.getAttribute('aSkinWeight');
    const skOut = new THREE.Vector3();
    for (let c = 0; c < VENICE_CLIP_NAMES.length; c += 1) {
      let minSkY = Infinity;
      for (let i = 0; i < ppPos.count; i += 1) {
        evaluateSkinnedVertex(motionAtlas, c, 0.7, 1, ppPos.getX(i), ppPos.getY(i), ppPos.getZ(i), ppSi.getX(i), ppSi.getY(i), ppSw.getX(i), ppSw.getY(i), skOut);
        if (skOut.y < minSkY) minSkY = skOut.y;
      }
      expect(minSkY, `clip ${VENICE_CLIP_NAMES[c]} grounded sole >= 0 and <= 0.04 m`).toBeGreaterThanOrEqual(0);
      expect(minSkY, `clip ${VENICE_CLIP_NAMES[c]} grounded sole <= 0.04 m`).toBeLessThanOrEqual(0.04);
    }
    personModel.geometry.dispose();
    motionAtlas.dispose();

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

    // The roof of Palazzo Zane meets the top of every one of its walls with no gap (F36). The defect was a roof
    // floating half a metre above the walls; the roof is pitched now, so the check is made where the gap was,
    // at the walls: a ray dropped 3 cm inside the middle of each wall must meet the roof within 2 cm of the wall top.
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
    const zRay = new THREE.Raycaster();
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

    let zaneWalls = 0;
    const zaneRings = [zane.poly, ...(zane.holes ?? [])];
    for (const ring of zaneRings) {
      for (let i = 0; i < ring.length; i += 2) {
        const j = (i + 2) % ring.length;
        const ex = ring[j] - ring[i];
        const ey = ring[j + 1] - ring[i + 1];
        const len = Math.hypot(ex, ey);
        if (len < 0.5) continue;
        // The footprint's interior is to the left of every ring edge (outer counter-clockwise, courtyards clockwise)
        const px = (ring[i] + ring[j]) / 2 - (ey / len) * 0.03;
        const py = (ring[i + 1] + ring[j + 1]) / 2 + (ex / len) * 0.03;
        expect(pointInFlatRing(px, py, zane.poly) && !(zane.holes ?? []).some((h) => pointInFlatRing(px, py, h))).toBe(true);
        zRay.set(new THREE.Vector3(px, zTop + 30, -py), new THREE.Vector3(0, -1, 0));
        const zHits = zRay.intersectObject(allRoofs, true);
        expect(zHits.length, `roof above wall ${i / 2} of Palazzo Zane`).toBeGreaterThan(0);
        expect(Math.abs(zHits[0].point.y - zTop), `roof height at wall ${i / 2} of Palazzo Zane`).toBeLessThan(0.02);
        zaneWalls += 1;
      }
    }
    expect(zaneWalls).toBeGreaterThanOrEqual(4);
    // And the roof is a real one: it rises above the eave inside the footprint
    zRay.set(new THREE.Vector3(zcx, zTop + 30, -zcy), new THREE.Vector3(0, -1, 0));
    const zMid = zRay.intersectObject(allRoofs, true);
    expect(zMid.length).toBeGreaterThan(0);
    expect(zMid[0].point.y).toBeGreaterThan(zTop + 0.3);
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

  it('draws a directional Kelvin V-wake footprint per craft and prioritizes 100% of in-frustum craft (F24)', () => {
    const water = createWaterLayer();
    const mat = water.mesh.material as THREE.ShaderMaterial;
    // The water samples the mirror pass and the screen-space wake map...
    expect(mat.uniforms.uReflectionMap).toBeDefined();
    expect(mat.uniforms.uTextureMatrix).toBeDefined();
    expect(mat.uniforms.uHasReflection).toBeDefined();
    expect(mat.uniforms.uWakeMap).toBeDefined();
    expect(mat.fragmentShader).toContain('uWakeMap');
    expect(mat.fragmentShader).toContain('uReflectionMap');
    // ...and writes linear light into the scene target, so it gets the one tone mapping the city gets
    expect(mat.fragmentShader).not.toMatch(/acesFilmic|linearToSrgb|tonemapping_fragment/);
    // The wake map is drawn from one footprint per wake carrying position, size, intensity and heading
    const wakeGeom = water.wakeMesh.geometry;
    expect(wakeGeom.getAttribute('aWake').itemSize).toBe(4);
    expect(wakeGeom.getAttribute('aDir').itemSize).toBe(2);
    expect(wakeGeom.getAttribute('aWake').count).toBe(MAX_WAKES);
    expect(wakeGeom.getAttribute('aDir').count).toBe(MAX_WAKES);
    expect(water.wakeMesh.material.vertexShader).toContain('aDir');
    expect(water.wakeMesh.material.vertexShader).toContain(WAKE_TRAIL_PER_RADIUS.toFixed(5));
    expect(water.wakeMesh.material.vertexShader).toContain(WAKE_LEAD_M.toFixed(5));
    expect(water.wakeMesh.material.uniforms.uTime).toBe(mat.uniforms.uTime);
    water.dispose();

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
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(smCam.projectionMatrix, smCam.matrixWorldInverse),
    );
    const wakeInView = (v: (typeof sim.marine.vessels)[number]): boolean => {
      if (v.wakeIntensity <= WAKE_MIN_INTENSITY) return false;
      const dx = Math.cos(v.heading);
      const dy = Math.sin(v.heading);
      const back = v.kind === 'vaporetto' ? 10 : v.kind === 'cargoBarge' || v.kind === 'wasteBarge' ? 6.5 : 4.2;
      const wx = v.x - dx * back;
      const wy = v.y - dy * back;
      return frustum.containsPoint(new THREE.Vector3(wx, sim.tide.lagoonLevelM, -wy));
    };
    // Only a boat near its hull speed leaves a wake to draw (physics.ts wakeIntensityFor), none at canal speeds, so
    // run on, for half an hour at most, until one crosses the view: the check below then has wakes to allocate.
    for (let s = 0; s < 1800 && !sim.marine.vessels.some(wakeInView); s += 1) sim.step();
    const vLayer = new VesselLayer(models);
    const wakes = vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 10, smView.x, smView.y, smCam);
    const inFrustumMoving = sim.marine.vessels.filter(wakeInView);
    const inFrustumWakes = wakes.filter((w) => frustum.containsPoint(new THREE.Vector3(w.x, sim.tide.lagoonLevelM, -w.y)));
    expect(inFrustumMoving.length).toBeGreaterThan(0);
    expect(inFrustumWakes.length).toBe(Math.min(MAX_WAKES, inFrustumMoving.length));
    // F45: Even at 5,200 m full-lagoon Overview zoom, 100% of ALL wake-producing in-frustum vessels (including head-current
    // craft with low groundSpeedMs but high waterSpeedMs/wakeIntensity!) receive wakes (Round 9 Finding 9). A vessel makes
    // a wake when the simulation says so (wakeIntensity, physics.ts wakeIntensityFor), whatever its speed over ground.
    const wideCam = new THREE.PerspectiveCamera(42, 1920 / 1080, 3, 20_000);
    wideCam.position.set(0, 3500, 3800);
    wideCam.lookAt(0, 0, 0);
    wideCam.updateMatrixWorld(true);
    const wideWakes = vLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 10, 0, 0, wideCam);
    const allWakeProducers = sim.marine.vessels.filter(
      (v) => v.wakeIntensity > WAKE_MIN_INTENSITY,
    );
    expect(MAX_WAKES).toBeGreaterThanOrEqual(sim.marine.vessels.length);
    expect(wideWakes.length).toBe(allWakeProducers.length);
    // Explicit head-current regression: low groundSpeedMs (0.402 m/s) + high waterSpeedMs (4.278 m/s) + wakeIntensity=1.0 MUST emit wake
    const taxiHeadCurrent = {
      ...sim.marine.vessels.find((v) => v.kind === 'waterTaxi')!,
      x: 0,
      y: 0,
      heading: 0,
      groundSpeedMs: 0.402,
      waterSpeedMs: 4.278,
      wakeIntensity: 1.0,
    };
    const hcWakes = vLayer.update([taxiHeadCurrent], sim.tide.lagoonLevelM, 0, 10, 0, 0, wideCam);
    expect(hcWakes.length).toBe(1);
    expect(hcWakes[0].intensity).toBeGreaterThan(0.5);
    // GLSL ES 3.00 compliance: water and wake fragment shaders have zero reversed smoothstep(a > b) and zero signed-base pow(..., 2.0)
    const glslLayer = createWaterLayer();
    for (const glsl of [(glslLayer.mesh.material as THREE.ShaderMaterial).fragmentShader, glslLayer.wakeMesh.material.fragmentShader]) {
      for (const m of glsl.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g)) {
        expect(Number(m[1]), `reversed smoothstep(${m[1]}, ${m[2]})`).toBeLessThan(Number(m[2]));
      }
      expect(glsl).not.toMatch(/pow\(\s*\(across\s*-/);
    }
    glslLayer.dispose();

    // F45: every active wake gets its own footprint wherever it is (outer lagoon included). Nothing clusters,
    // bounds or culls wakes by position, and each footprint encloses its whole trail and both Kelvin arms.
    const waterF45 = createWaterLayer();
    const multiWakes = [
      { x: 2848.03, y: -1334.01, dx: 1, dy: 0, radius: 20, intensity: 1.0 },
      { x: -1100, y: 420, dx: 0, dy: 1, radius: 14, intensity: 0.8 },
      { x: 520, y: 610, dx: -1, dy: 0, radius: 16, intensity: 0.9 },
      { x: -780, y: -620, dx: 0, dy: -1, radius: 12, intensity: 0.7 },
    ];
    const f45Fog = new THREE.Color(0xc4d8e8);
    waterF45.update(0, sim.tide, 1, 0, 0, f45Fog, 0.00005, multiWakes);
    const f45Geom = waterF45.wakeMesh.geometry;
    const f45Wake = f45Geom.getAttribute('aWake');
    const f45Dir = f45Geom.getAttribute('aDir');
    expect(f45Geom.instanceCount).toBe(multiWakes.length);
    expect(waterF45.wakeMesh.frustumCulled).toBe(false);
    expect(WAKE_TRAIL_PER_RADIUS).toBeGreaterThanOrEqual(3.6);
    expect(WAKE_LEAD_M).toBeGreaterThanOrEqual(2.2);
    for (let i = 0; i < multiWakes.length; i += 1) {
      const mw = multiWakes[i];
      expect(f45Wake.getX(i)).toBeCloseTo(mw.x, 2);
      expect(f45Wake.getY(i)).toBeCloseTo(mw.y, 2);
      expect(f45Wake.getZ(i)).toBeCloseTo(mw.radius, 4);
      expect(f45Wake.getW(i)).toBeCloseTo(mw.intensity, 4);
      expect(f45Dir.getX(i)).toBe(mw.dx);
      expect(f45Dir.getY(i)).toBe(mw.dy);
      const trail = mw.radius * WAKE_TRAIL_PER_RADIUS;
      for (let along = -WAKE_LEAD_M; along <= trail; along += 0.25) {
        expect(wakeFootprintHalfWidth(along), `footprint encloses Kelvin arms ${along} m astern`).toBeGreaterThanOrEqual(wakeArmReach(along));
      }
    }
    // A spent emitter takes no footprint, and a fleet larger than the buffer fills it without overflow
    waterF45.update(0, sim.tide, 1, 0, 0, f45Fog, 0.00005, [...multiWakes, { x: 0, y: 0, dx: 1, dy: 0, radius: 10, intensity: 0 }]);
    expect(f45Geom.instanceCount).toBe(multiWakes.length);
    const fleet = Array.from({ length: MAX_WAKES + 5 }, (_, i) => ({ x: i * 40 - 1600, y: (i % 7) * 300 - 900, dx: 0, dy: 1, radius: 9, intensity: 0.5 }));
    waterF45.update(0, sim.tide, 1, 0, 0, f45Fog, 0.00005, fleet);
    expect(f45Geom.instanceCount).toBe(MAX_WAKES);
    waterF45.dispose();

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
      const pos = asEmitted(obj.geometry).getAttribute('position');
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
    const csPos = asEmitted(campStone.geometry).getAttribute('position');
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
    const groundWorld = buildGround(layout.land, layout.canals, layout.buildings);
    const propsWorld = buildProps(layout.canals, layout.places, layout.land, layout.buildings);
    const propsGroup = propsWorld.group;
    const bGroup = buildBuildings(layout.buildings).group;
    const brGroup = buildBridgesAndRails(layout.streets);
    const slT0 = performance.now();
    const streetLife = buildStreetLife(layout, models);
    const slMs = performance.now() - slT0;
    // Note B (Round 9): spatial-hashed buildStreetLife must stay fast at startup (< 300 ms, down from 743 ms)
    expect(slMs, 'buildStreetLife startup latency (ms)').toBeLessThan(300);
    groundWorld.group.updateMatrixWorld(true);
    propsGroup.updateMatrixWorld(true);
    bGroup.updateMatrixWorld(true);
    brGroup.updateMatrixWorld(true);
    streetLife.group.updateMatrixWorld(true);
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
    // Match production main.ts/world.ts occluders: opaque ground islands/surfaces, buildings, bridges, pontoons, trees, MOSE, streetLife!
    const prodOccluders = [
      ...groundWorld.opaqueOccluders,
      bGroup,
      brGroup,
      propsWorld.pontoons,
      propsWorld.treesMesh,
      propsWorld.moseGates,
      streetLife.group,
    ];
    // In 11:30 Overview, façade pixels (494..496, 359) and (444, 521) hit opaque walls, and (1216, 638) hits dry island paving -> MUST return null!
    // In 11:30 San Marco & Salute, ANY pedestrian occluded behind foreground street furniture (café parasol / stall) MUST NOT be selected (Round 9 Finding 6)!
    for (const px of [494, 495, 496]) {
      const facadePick = pickEntity(sim, ovCam, px, 359, 1920, 1080, prodOccluders, vLayer.group, pLayer.group);
      expect(facadePick, `Overview facade pixel (${px}, 359)`).toBeNull();
    }
    expect(pickEntity(sim, ovCam, 444, 521, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toBeNull();
    expect(pickEntity(sim, ovCam, 1216, 638, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toBeNull();
    // Dynamic foreground street-furniture occlusion check across real Piazza San Marco cafés & Rialto market stalls (Round 9 Finding 6)
    {
      const sfRc = new THREE.Raycaster();
      const sfM = new THREE.Matrix4();
      const propBoxes: [number, number, number, number][] = [];
      for (const name of ['venice-campo-cafes', 'venice-market-stalls']) {
        const im = streetLife.group.getObjectByName(name) as THREE.InstancedMesh | undefined;
        if (!im) continue;
        for (let c = 0; c < im.count; c += 1) {
          im.getMatrixAt(c, sfM);
          propBoxes.push([sfM.elements[12], sfM.elements[13] + 2.25, sfM.elements[14], name === 'venice-market-stalls' ? 3.5 : 2.6]);
        }
      }
      // Build realistic elevated cameras looking straight through real café parasol / stall canopies toward live nearby pedestrians
      let checkedSfBlocked = 0;
      let attempts = 0;
      const sfCam = new THREE.PerspectiveCamera(42, 1920 / 1080, 0.5, 5000);
      for (const sfCrowd of pLayer.crowdMeshes) {
        for (let i = 0; i < sfCrowd.count && checkedSfBlocked < 5 && attempts < 24; i += 1) {
          sfCrowd.getMatrixAt(i, sfM);
          const px = sfM.elements[12];
          const py = sfM.elements[13] + 0.9;
          const pz = sfM.elements[14];
          let targetProp: [number, number, number, number] | null = null;
          for (let c = 0; c < propBoxes.length; c += 1) {
            const d = Math.hypot(propBoxes[c][0] - px, propBoxes[c][2] - pz);
            if (d >= 2.2 && d <= 16.0) {
              targetProp = propBoxes[c];
              break;
            }
          }
          if (!targetProp) continue;
          attempts += 1;
          const vx = targetProp[0] - px;
          const vy = targetProp[1] - py;
          const vz = targetProp[2] - pz;
          const vLen = Math.hypot(vx, vy, vz) || 1;
          const camDist = 5.0;
          sfCam.position.set(
            targetProp[0] + (vx / vLen) * camDist,
            targetProp[1] + (vy / vLen) * camDist,
            targetProp[2] + (vz / vLen) * camDist,
          );
          sfCam.lookAt(px, py, pz);
          sfCam.updateMatrixWorld(true);
          const sp = screenOf(sfCam, px, -pz, py, 1920, 1080);
          if (!sp.onScreen || sp.sx < 2 || sp.sx > 1918 || sp.sy < 2 || sp.sy > 1078) continue;
          const pDist = Math.hypot(px - sfCam.position.x, py - sfCam.position.y, pz - sfCam.position.z);
          sfRc.setFromCamera(new THREE.Vector2((sp.sx / 1920) * 2 - 1, -(sp.sy / 1080) * 2 + 1), sfCam);
          const sfHits = sfRc.intersectObject(streetLife.group, true);
          if (sfHits.length === 0 || sfHits[0].distance >= pDist - 0.35) continue;
          const pick = pickEntity(sim, sfCam, sp.sx, sp.sy, 1920, 1080, prodOccluders, vLayer.group, pLayer.group);
          expect(pick, `pedestrian occluded behind foreground street-life prop`).not.toEqual({
            kind: 'person',
            id: (sfCrowd.userData.personIds as number[])[i],
          });
          checkedSfBlocked += 1;
        }
        if (checkedSfBlocked >= 5) break;
      }
      expect(checkedSfBlocked).toBeGreaterThanOrEqual(3);
    }
    // In 11:30 Rialto, direct click on unobstructed rendered pedestrians must select that exact person (F22)!
    const riRc = new THREE.Raycaster();
    pLayer.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh && obj.count > 0) obj.computeBoundingSphere();
    });
    const riM = new THREE.Matrix4();
    let riDirectVerified = 0;
    for (const riCrowd of pLayer.crowdMeshes) {
      for (let i = 0; i < riCrowd.count && riDirectVerified < 5; i += 1) {
        riCrowd.getMatrixAt(i, riM);
        const sp = screenOf(riCam, riM.elements[12], -riM.elements[14], riM.elements[13] + 1.0, 1920, 1080);
        if (!sp.onScreen || sp.sx < 2 || sp.sx > 1918 || sp.sy < 2 || sp.sy > 1078) continue;
        riRc.setFromCamera(new THREE.Vector2((sp.sx / 1920) * 2 - 1, -(sp.sy / 1080) * 2 + 1), riCam);
        const riPHits = riRc.intersectObject(pLayer.group, true);
        if (riPHits.length === 0 || riPHits[0].instanceId === undefined) continue;
        const riVHits = riRc.intersectObject(vLayer.group, true);
        const riOcc = riRc.intersectObjects(prodOccluders, true);
        const occD = riOcc[0]?.distance ?? Infinity;
        const vD = riVHits[0]?.distance ?? Infinity;
        if (riPHits[0].distance >= occD - 0.05 || riPHits[0].distance >= vD) continue;
        const expectedPid = (riPHits[0].object.userData?.personIds as number[])?.[riPHits[0].instanceId];
        expect(expectedPid).toBeDefined();
        expect(pickEntity(sim, riCam, sp.sx, sp.sy, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toEqual({
          kind: 'person',
          id: expectedPid,
        });
        riDirectVerified += 1;
      }
      if (riDirectVerified >= 5) break;
    }
    expect(riDirectVerified, 'verified unobstructed Rialto pedestrians').toBeGreaterThanOrEqual(3);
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
    expect(streetLife.group.getObjectByName('venice-ambient-visitors')).toBeUndefined();
    const slBBoxes = layout.buildings.map((b) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < b.poly.length; i += 2) {
        if (b.poly[i] < x0) x0 = b.poly[i]; if (b.poly[i] > x1) x1 = b.poly[i];
        if (b.poly[i + 1] < y0) y0 = b.poly[i + 1]; if (b.poly[i + 1] > y1) y1 = b.poly[i + 1];
      }
      return { x0, y0, x1, y1, b };
    });
    let propBldgPenetrations = 0;
    const slM = new THREE.Matrix4();
    const slV = new THREE.Vector3();
    for (const pName of ['venice-campo-cafes', 'venice-market-stalls']) {
      const m = streetLife.group.getObjectByName(pName) as THREE.InstancedMesh;
      const pa = m.geometry.getAttribute('position');
      for (let i = 0; i < m.count; i += 1) {
        m.getMatrixAt(i, slM);
        const ix = slM.elements[12];
        const iy = -slM.elements[14];
        const nearBldgs = slBBoxes.filter((bb) => ix >= bb.x0 - 6 && ix <= bb.x1 + 6 && iy >= bb.y0 - 6 && iy <= bb.y1 + 6);
        if (nearBldgs.length === 0) continue;
        for (let k = 0; k < pa.count; k += 1) {
          slV.set(pa.getX(k), pa.getY(k), pa.getZ(k)).applyMatrix4(slM);
          const vx = slV.x;
          const vy = -slV.z;
          if (
            nearBldgs.some(
              (bb) =>
                vx >= bb.x0 && vx <= bb.x1 && vy >= bb.y0 && vy <= bb.y1 &&
                pointInFlatRing(vx, vy, bb.b.poly) && !(bb.b.holes?.some((h) => pointInFlatRing(vx, vy, h))),
            )
          ) {
            propBldgPenetrations += 1;
            break;
          }
        }
      }
    }
    expect(propBldgPenetrations).toBe(0);
    let verifiedPeopleAcrossPresets = 0;
    let presetsWithHits = 0;
    const pmTmp = new THREE.Matrix4();
    const isSolidForPick = (x: number, y: number): boolean => {
      const onIsl = layout.land.islands.some(
        (isl) => pointInFlatRing(x, y, isl.poly.outer) && !(isl.poly.holes ?? []).some((h) => pointInFlatRing(x, y, h)),
      );
      if (!onIsl) return false;
      return !layout.land.canalCutouts.some(
        (c) => pointInFlatRing(x, y, c.outer) && !(c.holes ?? []).some((h) => pointInFlatRing(x, y, h)),
      );
    };
    const firstOpaqueOccDist = (rc: THREE.Raycaster): number => {
      const hits = rc.intersectObjects(prodOccluders, true);
      for (const h of hits) {
        if ((h.object.name === 'venice-islands' || h.object.name === 'venice-surfaces') && !isSolidForPick(h.point.x, -h.point.z)) {
          continue;
        }
        return h.distance;
      }
      return Infinity;
    };
    for (const preset of PRESETS) {
      const cam = makeProdCam(preset.id);
      // Sort on-screen crowd candidates across ALL 15 silhouettes nearest-to-camera first (F22)
      const cands: { sx: number; sy: number; d2: number }[] = [];
      for (const crowdForPick of pLayer.crowdMeshes) {
        for (let i = 0; i < crowdForPick.count; i += 1) {
          crowdForPick.getMatrixAt(i, pmTmp);
          const wx = pmTmp.elements[12];
          const wy = pmTmp.elements[13] + 1.0;
          const wz = pmTmp.elements[14];
          const sp = screenOf(cam, wx, -wz, wy, 1920, 1080);
          if (!sp.onScreen || sp.sx < 2 || sp.sx > 1918 || sp.sy < 2 || sp.sy > 1078) continue;
          const dx = wx - cam.position.x;
          const dy = wy - cam.position.y;
          const dz = wz - cam.position.z;
          cands.push({ sx: sp.sx, sy: sp.sy, d2: dx * dx + dy * dy + dz * dz });
        }
      }
      cands.sort((a, b) => a.d2 - b.d2);
      let perPreset = 0;
      for (let ci = 0; ci < cands.length && ci < 40 && perPreset < 5; ci += 1) {
        const sp = cands[ci];
        riRc.setFromCamera(new THREE.Vector2((sp.sx / 1920) * 2 - 1, -(sp.sy / 1080) * 2 + 1), cam);
        const vHits = riRc.intersectObject(vLayer.group, true);
        const pHits = riRc.intersectObject(pLayer.group, true);
        if (pHits.length === 0 || pHits[0].instanceId === undefined) continue;
        const occD = firstOpaqueOccDist(riRc);
        const vD = vHits.length > 0 ? vHits[0].distance : Infinity;
        if (pHits[0].distance >= occD - 0.05 || pHits[0].distance >= vD) continue;
        const hitPid = (pHits[0].object.userData?.personIds as number[])?.[pHits[0].instanceId];
        if (hitPid === undefined) continue;
        expect(pickEntity(sim, cam, sp.sx, sp.sy, 1920, 1080, prodOccluders, vLayer.group, pLayer.group)).toEqual({
          kind: 'person',
          id: hitPid,
        });
        perPreset += 1;
        verifiedPeopleAcrossPresets += 1;
      }
      if (perPreset > 0) presetsWithHits += 1;
    }
    expect(presetsWithHits, 'presets with verified unobstructed pedestrians').toBeGreaterThanOrEqual(7);
    expect(verifiedPeopleAcrossPresets, 'verified unobstructed pedestrians across 9 presets').toBeGreaterThanOrEqual(30);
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
    const brFast = layout.streets.bridges
      .map((br) => {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        const hw = br.width * 0.5;
        const segs =
          br.style === 'rialto'
            ? 16
            : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
              ? 12
              : 6;
        return {
          x0: br.x0,
          y0: br.y0,
          dx,
          dy,
          len,
          hw,
          segs,
          arch: br.arch,
          baseZ: elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5),
          minX: Math.min(br.x0, br.x1) - hw - 0.5,
          maxX: Math.max(br.x0, br.x1) + hw + 0.5,
          minY: Math.min(br.y0, br.y1) - hw - 0.5,
          maxY: Math.max(br.y0, br.y1) + hw + 0.5,
        };
      })
      .filter((b) => b.len >= 1);
    const maxDeckZAt = (x: number, y: number): number => {
      let best = -Infinity;
      for (let i = 0; i < brFast.length; i += 1) {
        const br = brFast[i];
        if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
        const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
        if (proj < 0 || proj > br.len) continue;
        const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
        if (perp > br.hw) continue;
        const u = Math.max(0, Math.min(1, proj / br.len));
        const segF = u * br.segs;
        const i0 = Math.min(br.segs - 1, Math.floor(segF));
        const frac = segF - i0;
        const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
        const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
        const z = z0 + (z1 - z0) * frac;
        if (z > best) best = z;
      }
      return best;
    };
    const isOnRenderedPasserella = (x: number, y: number): boolean => {
      // Exact 1.85 m rectangular timber walkway match (no circular end-cap bloat, Round 9 Finding 5!)
      const halfW = 1.85 * 0.5;
      for (const line of layout.land.passerelle) {
        for (let k = 0; k < line.length - 2; k += 2) {
          const ax = line[k], ay = line[k + 1], bx = line[k + 2], by = line[k + 3];
          const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
          if (len < 1e-4) continue;
          const proj = ((x - ax) * dx + (y - ay) * dy) / len;
          if (proj < 0 || proj > len) continue;
          const perp = Math.abs(-(x - ax) * dy + (y - ay) * dx) / len;
          if (perp <= halfW) return true;
        }
      }
      return false;
    };
    const makeRingBox = (outer: readonly number[], holes?: readonly (readonly number[])[]) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < outer.length; i += 2) {
        if (outer[i] < x0) x0 = outer[i];
        if (outer[i] > x1) x1 = outer[i];
        if (outer[i + 1] < y0) y0 = outer[i + 1];
        if (outer[i + 1] > y1) y1 = outer[i + 1];
      }
      return { x0, y0, x1, y1, outer, holes };
    };
    const islFast = layout.land.islands.map((isl) => makeRingBox(isl.poly.outer, isl.poly.holes));
    const cutFast = layout.land.canalCutouts.map((c) => makeRingBox(c.outer, c.holes));
    const isSolid = (x: number, y: number): boolean => {
      let inIsl = false;
      for (let i = 0; i < islFast.length; i += 1) {
        const b = islFast[i];
        if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
        if (pointInFlatRing(x, y, b.outer) && !(b.holes?.some((h) => pointInFlatRing(x, y, h)))) {
          inIsl = true;
          break;
        }
      }
      if (!inIsl) return false;
      for (let i = 0; i < cutFast.length; i += 1) {
        const b = cutFast[i];
        if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
        if (pointInFlatRing(x, y, b.outer) && !(b.holes?.some((h) => pointInFlatRing(x, y, h)))) return false;
      }
      return true;
    };
    const pMod = models.get('venice-person')!;
    const cMod = models.get('venice-handcart')!;
    // Round 9 Finding 5: measure sole-contact height strictly on BOTTOM sole vertices (<= box[1] + 0.05),
    // while separately verifying shin vertices (<= box[1] + 0.35) never clip below rendered bridge decks!
    const pSoles: [number, number, number][] = [];
    const pShins: [number, number, number][] = [];
    const pPosAttr = pMod.geometry.getAttribute('position');
    for (let i = 0; i < pPosAttr.count; i += 1) {
      const ly = pPosAttr.getY(i);
      if (ly <= pMod.info.box[1] + 0.05) pSoles.push([pPosAttr.getX(i), ly, pPosAttr.getZ(i)]);
      else if (ly <= pMod.info.box[1] + 0.35) pShins.push([pPosAttr.getX(i), ly, pPosAttr.getZ(i)]);
    }
    const cLow: [number, number, number][] = [];
    const cPosAttr = cMod.geometry.getAttribute('position');
    for (let i = 0; i < cPosAttr.count; i += 1) {
      if (cPosAttr.getY(i) <= cMod.info.box[1] + 0.08) cLow.push([cPosAttr.getX(i), cPosAttr.getY(i), cPosAttr.getZ(i)]);
    }
    const mTmp = new THREE.Matrix4();
    const vTmp = new THREE.Vector3();
    let overWaterPeople = 0;
    let overWaterCarts = 0;
    let belowDeckPeople = 0;
    let belowDeckCarts = 0;
    let floatingPeople = 0;
    let floatingCarts = 0;
    let shadowDefects = 0;
    const auditPeopleSnapshot = (people: typeof sim.people.people, tSec: number, passerelleOn = false): void => {
      pLayer.update(people, tSec, passerelleOn);
      const shadowMesh = pLayer.group.getObjectByName('venice-crowd-shadows') as THREE.InstancedMesh;
      const cartMesh = pLayer.group.getObjectByName('venice-handcarts') as THREE.InstancedMesh;
      const shSamples: [number, number, number][] = [];
      for (const sx of [-0.3, 0, 0.3]) {
        for (const sz of [-0.3, 0, 0.3]) shSamples.push([sx, 0, sz]);
      }
      const pByIdSnap = new Map(people.map((pp) => [pp.id, pp]));
      const plBridgeCheck = pLayer as unknown as {
        deckInfoAt: (x: number, y: number, targetZ?: number) => { z: number } | null;
      };
      for (const crowdMesh of pLayer.crowdMeshes) {
        const snapIds = crowdMesh.userData.personIds as number[];
        for (let i = 0; i < crowdMesh.count; i += 1) {
          crowdMesh.getMatrixAt(i, mTmp);
          const pRec = pByIdSnap.get(snapIds[i]);
          const onGroundUnderpass = pRec !== undefined && pRec.z <= elevationAt(pRec.x, pRec.y) + 0.08;
          const targetZ = onGroundUnderpass ? -1e9 : (pRec?.z ?? Infinity);
          let minSoleGap = Infinity;
          for (const [lx, ly, lz] of pSoles) {
            vTmp.set(lx, ly, lz).applyMatrix4(mTmp);
            const wx = vTmp.x, wy = -vTmp.z, wz = vTmp.y;
            const dzAny = maxDeckZAt(wx, wy);
            if (dzAny === -Infinity && !isSolid(wx, wy)) {
              overWaterPeople += 1;
              break;
            }
            const ownDeck = plBridgeCheck.deckInfoAt(wx, wy, targetZ)?.z ?? -Infinity;
            const surf = ownDeck > -Infinity ? ownDeck : passerelleOn && isOnRenderedPasserella(wx, wy) ? 1.48 : elevationAt(wx, wy);
            if (wz < surf - 0.01) {
              belowDeckPeople += 1;
              break;
            }
            if (wz - surf < minSoleGap) minSoleGap = wz - surf;
          }
          if (minSoleGap > 0.12) floatingPeople += 1;
          for (const [lx, ly, lz] of pShins) {
            vTmp.set(lx, ly, lz).applyMatrix4(mTmp);
            const wx = vTmp.x, wy = -vTmp.z, wz = vTmp.y;
            const ownDeck = plBridgeCheck.deckInfoAt(wx, wy, targetZ)?.z ?? -Infinity;
            if (ownDeck > -Infinity && wz < ownDeck - 0.01) {
              belowDeckPeople += 1;
              break;
            }
          }
        }
      }
      if (shadowMesh) {
        const plCheck = pLayer as unknown as {
          surfaceAt: (x: number, y: number, pass: boolean, targetZ?: number) => number;
          hasLowObstacleAt: (x: number, y: number, wz: number, pass: boolean) => boolean;
        };
        for (let i = 0; i < shadowMesh.count; i += 1) {
          shadowMesh.getMatrixAt(i, mTmp);
          for (const [cx, cy, cz] of shSamples) {
            vTmp.set(cx, cy, cz).applyMatrix4(mTmp);
            const sx = vTmp.x, sy = -vTmp.z, sz = vTmp.y;
            const sSurf = plCheck.surfaceAt(sx, sy, passerelleOn, sz - 0.028);
            const penPass = passerelleOn && isOnRenderedPasserella(sx, sy) && 1.48 > sz - 0.001 && 1.48 - sz <= 0.70;
            if (sz < sSurf + 0.001 || sz - sSurf > 0.08 || penPass) {
              shadowDefects += 1;
              break;
            }
          }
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
    // seed 7 @ 07:03:38 & 07:04:16 (porter 8 cart on bridge 680 & stone approach), and seed 13 Acqua Alta passerelle at 10:00,
    // when the surge on the rising spring tide (high water 11:36) stands over the Piazza!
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
    const sim13p = new Sim(layout, { seed: 13, startTime: 10 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    expect(sim13p.tide.passerelleDeployed).toBe(true);
    auditPeopleSnapshot(sim13p.people.people, 0, true);
    expect(overWaterPeople).toBe(0);
    expect(overWaterCarts).toBe(0);
    expect(belowDeckPeople).toBe(0);
    expect(belowDeckCarts).toBe(0);
    expect(floatingPeople).toBe(0);
    expect(floatingCarts).toBe(0);
    expect(shadowDefects).toBe(0);

    // Round 9 Finding 7: independently tagged inner-courtyard buildings (Questura tower & Campo Santa Margherita huts)
    // and outer-way palazzo names are preserved rather than erased by multipolygon deduplication!
    const hasBuildingNear = (tx: number, ty: number, r = 12): boolean =>
      layout.buildings.some((b) => {
        let cx = 0, cy = 0;
        const n = b.poly.length / 2;
        for (let k = 0; k < b.poly.length; k += 2) { cx += b.poly[k]; cy += b.poly[k + 1]; }
        return Math.hypot(cx / n - tx, cy / n - ty) <= r;
      });
    // Questura tower (way 138842176, 26.5 m²) & Campo Santa Margherita hut (way 138841223, 41.9 m²)
    const questura = layout.buildings.find((b) => {
      let cx = 0, cy = 0;
      const n = b.poly.length / 2;
      for (let k = 0; k < b.poly.length; k += 2) { cx += b.poly[k]; cy += b.poly[k + 1]; }
      return Math.hypot(cx / n - -1237.5, cy / n - 289.4) <= 5;
    });
    expect(questura, 'Questura tower preserved at exact coordinates').toBeDefined();
    expect(questura!.kind, 'Questura tower preserves campanile kind').toBe('campanile');
    expect(questura!.roof, 'Questura tower preserves spire roof').toBe('spire');
    expect(questura!.h, 'Questura tower preserves tall height').toBeGreaterThanOrEqual(30);
    expect(hasBuildingNear(-615.4, -289.8, 8), 'Campo Santa Margherita hut preserved').toBe(true);
    // Round 11/12 Finding 6: ALL mapped OSM bell towers & building:part bell_towers (including Sant'Elena 45 m,
    // Frari 55 m, San Giobbe 30 m, and < 18 m² towers) are preserved as `campanile` footprints!
    const campanili = layout.buildings.filter((b) => b.kind === 'campanile');
    expect(campanili.length, 'historic Venetian campanili preserved from building + building:part').toBeGreaterThanOrEqual(52);
    expect(campanili.filter((b) => b.h >= 40).length, 'tall >= 40 m campanili').toBeGreaterThanOrEqual(24);
    const findCampNear = (tx: number, ty: number, minH: number, r = 25) =>
      campanili.find((b) => {
        let cx = 0, cy = 0;
        const n = b.poly.length / 2;
        for (let k = 0; k < b.poly.length; k += 2) { cx += b.poly[k]; cy += b.poly[k + 1]; }
        return Math.hypot(cx / n - tx, cy / n - ty) < r && b.h >= minH;
      });
    expect(findCampNear(2597.3, -1132.3, 44), 'Sant Elena 45 m bell tower preserved').toBeDefined();
    expect(findCampNear(-472.5, -92.4, 54), 'Frari 55 m bell tower preserved as campanile (not swallowed by church)').toBeDefined();
    expect(findCampNear(-932.7, 833.8, 29), 'San Giobbe 30 m bell tower preserved as campanile (not 12 m warehouse)').toBeDefined();
    // Outer-way palazzo names inherited on building relations
    const namedPalazzi = layout.buildings.filter((b) => b.name && /Palazzo/i.test(b.name)).length;
    expect(namedPalazzi).toBeGreaterThanOrEqual(80);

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
          return Math.abs(oArea) * 0.5 <= hArea * 1.05;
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
    expect((islMesh.material as THREE.MeshStandardMaterial).polygonOffset).toBe(false);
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
    const wPos = asEmitted(wallMesh.geometry).getAttribute('position');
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

    // 8b. M3: Verify 3d-maker instanced Venetian street props (ferale lanterns, wellheads, bricole, bollards, urns, benches)
    const propsModels = buildProps(layout.canals, layout.places, layout.land, layout.buildings, layout.streets, models);
    for (const propName of ['venice-lantern-posts', 'venice-wellheads', 'venice-bricole', 'venice-bollards', 'venice-benches-stone', 'venice-olive-urns']) {
      const im = propsModels.group.getObjectByName(propName) as THREE.InstancedMesh | undefined;
      expect(im, `3d-maker prop batch ${propName} exists`).toBeDefined();
      expect(im!.count, `3d-maker prop batch ${propName} has >= 1 valid placement`).toBeGreaterThan(0);
    }
    const bricoleMesh = propsModels.group.getObjectByName('venice-bricole') as THREE.InstancedMesh;
    const brM = new THREE.Matrix4();
    let bricoleOnLand = 0;
    for (let i = 0; i < bricoleMesh.count; i += 1) {
      bricoleMesh.getMatrixAt(i, brM);
      const bx = brM.elements[12];
      const by = -brM.elements[14];
      const onIsl = layout.land.islands.some(
        (isl) => pointInFlatRing(bx, by, isl.poly.outer) && !(isl.poly.holes ?? []).some((h) => pointInFlatRing(bx, by, h)),
      );
      const inCut = layout.land.canalCutouts.some(
        (c) => pointInFlatRing(bx, by, c.outer) && !(c.holes ?? []).some((h) => pointInFlatRing(bx, by, h)),
      );
      if (onIsl && !inCut) bricoleOnLand += 1;
    }
    expect(bricoleOnLand, 'zero lagoon bricole sit on dry island paving (M3)').toBe(0);

    for (const m of models.values()) m.geometry.dispose();
  });

  it('interpolates walking pedestrians & boats smoothly across 60 FPS sub-frames with zero teleports and aligns Piazza San Marco cafes along the Procuratie arcades (R17)', () => {
    const indexPath = join(repoRoot, 'public/models/index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { models: ModelInfo[] };
    const models = new Map<string, Model>();
    for (const info of index.models) {
      const buf = readFileSync(join(repoRoot, 'public/models', info.file));
      models.set(info.id, decodeModel(info, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
    }
    const sim = new Sim(layout, { seed: 7, startTime: 11.25 * 3600, weather: 'clear', moseMode: 'auto' });
    sim.run(120);

    // 1. Sim-level walking continuity: across 300 ticks, zero walking pedestrians teleport further than the fastest
    //    walker can go in a tick (the fastest pace, plus drifting sideways across the street) + 0.15 m
    let simWalkTeleports = 0;
    const fastestPace = Math.max(CONFIG.people.walkSpeedResidentMs, CONFIG.people.walkSpeedTouristMs, CONFIG.people.walkSpeedPorterMs) * CONFIG.people.paceClamp.max;
    const maxWalkStep = (fastestPace + CONFIG.people.laneShiftMs) * CONFIG.dt + 0.15;
    const prevPos = new Map<number, { x: number; y: number; walking: boolean }>();
    const isWalkState = (st: string): boolean => st === 'walking' || st === 'porter-to-wharf' || st === 'porter-delivering';
    for (let s = 0; s < 300; s += 1) {
      prevPos.clear();
      for (const p of sim.people.people) prevPos.set(p.id, { x: p.x, y: p.y, walking: isWalkState(p.state) });
      sim.step();
      for (const p of sim.people.people) {
        const prev = prevPos.get(p.id);
        if (prev && prev.walking && isWalkState(p.state)) {
          if (Math.hypot(p.x - prev.x, p.y - prev.y) > maxWalkStep) simWalkTeleports += 1;
        }
      }
    }
    expect(simWalkTeleports).toBe(0);

    // 2. Render-level 60 FPS sub-tick interpolation: walking pedestrians & underway vessels glide smoothly across alpha = 0, 0.25, 0.5, 0.75, 1.0
    const peopleLayer = new PeopleLayer(models, layout);
    const vesselLayer = new VesselLayer(models);
    peopleLayer.update(sim.people.people, 0, sim.tide.passerelleDeployed, 1);
    vesselLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 0, 0, 0, undefined, 1);
    const prevSimZ = new Map(sim.people.people.map((p) => [p.id, p.z]));
    peopleLayer.capturePrev();
    vesselLayer.capturePrev(sim.marine.vessels);
    sim.step();

    expect(peopleLayer.crowdMeshes.length, 'all 15 diverse Venetian character silhouettes instantiated').toBeGreaterThanOrEqual(15);
    for (const cm of peopleLayer.crowdMeshes) {
      expect(cm.geometry.getAttribute('aStride')).toBeDefined();
    }

    const alphas = [0, 0.25, 0.5, 0.75, 1.0];
    const pTraj = new Map<number, { x: number; y: number; z: number }[]>();
    const vTraj = new Map<number, { x: number; y: number }[]>();
    const tmpM = new THREE.Matrix4();
    const tmpP = new THREE.Vector3();
    let walkingGaitActive = 0;
    let standingGaitZero = 0;
    const personById = new Map(sim.people.people.map((p) => [p.id, p]));

    for (let ai = 0; ai < alphas.length; ai += 1) {
      const a = alphas[ai];
      peopleLayer.update(sim.people.people, 1.0 + a, sim.tide.passerelleDeployed, a);
      vesselLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, 0, 1.0 + a, 0, 0, undefined, a);
      for (const pMesh of peopleLayer.crowdMeshes) {
        const strideAttr = pMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
        const pIds = pMesh.userData.personIds as number[];
        for (let i = 0; i < pMesh.count; i += 1) {
          pMesh.getMatrixAt(i, tmpM);
          tmpP.setFromMatrixPosition(tmpM);
          const id = pIds[i];
          let arr = pTraj.get(id);
          if (!arr) {
            arr = [];
            pTraj.set(id, arr);
          }
          arr.push({ x: tmpP.x, y: -tmpP.z, z: tmpP.y });
          if (ai === 2) {
            const pObj = personById.get(id);
            const amp = strideAttr.getY(i);
            if (pObj && pObj.speedMs > 0.5 && amp > 0.3) walkingGaitActive += 1;
            if (pObj && pObj.speedMs < 0.05 && amp === 0) standingGaitZero += 1;
          }
        }
      }
      for (const v of sim.marine.vessels) {
        if (v.state !== 'underway' || v.groundSpeedMs < 0.8) continue;
        const rp = vesselLayer.renderedPositionOf(v.id);
        if (!rp) continue;
        let arr = vTraj.get(v.id);
        if (!arr) {
          arr = [];
          vTraj.set(v.id, arr);
        }
        arr.push({ x: rp.x, y: rp.y });
      }
    }

    let smoothWalkers = 0;
    let frozenWalkers = 0;
    let jerkyWalkers = 0;
    let teleportWalkers = 0;
    for (const [id, pts] of pTraj) {
      const pObj = personById.get(id);
      if (!pObj || !isWalkState(pObj.state) || pObj.speedMs < 0.6 || pts.length !== alphas.length) continue;
      const totalD = Math.hypot(pts[4].x - pts[0].x, pts[4].y - pts[0].y);
      // The fastest walker's tick, plus the 1.12 m the old 2.5 m bound allowed beyond a 1.38 m/s walk, when everyone
      // walked at 1.38 m/s.
      if (totalD > (fastestPace + CONFIG.people.laneShiftMs) * CONFIG.dt + 1.12) {
        teleportWalkers += 1;
        continue;
      }
      if (totalD < 0.4) continue;
      let maxSub = 0;
      let maxSubZ = 0;
      let minSub = Infinity;
      for (let k = 1; k < pts.length; k += 1) {
        const d = Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
        const dz = Math.abs(pts[k].z - pts[k - 1].z);
        if (d > maxSub) maxSub = d;
        if (dz > maxSubZ) maxSubZ = dz;
        // Frozen means stopping dead for a sub-frame. A walker dropping off a bridge abutment, feet held at the
        // step's edge while they come down, is moving.
        const moved = Math.hypot(d, dz);
        if (moved < minSub) minSub = moved;
      }
      const simDz = Math.abs(pObj.z - (prevSimZ.get(id) ?? pObj.z));
      if (minSub < 0.02) frozenWalkers += 1;
      if (maxSub > totalD * 0.45 + 0.1 || maxSubZ > simDz + 0.65 || Math.abs(pts[4].z - pts[0].z) > simDz + 0.65) {
        jerkyWalkers += 1;
      } else {
        smoothWalkers += 1;
      }
    }
    expect(teleportWalkers).toBe(0);
    expect(smoothWalkers).toBeGreaterThan(100);
    expect(frozenWalkers).toBe(0);
    expect(jerkyWalkers).toBe(0);
    expect(walkingGaitActive).toBeGreaterThan(100);
    expect(standingGaitZero).toBeGreaterThan(50);

    // Round 10/11/12 Finding 2: Verify walking continuity at BOTH:
    // (a) 300 s warm-up at 09:00 over 50 s at 10 Hz (covers person 771 at 44.92 s & canal-corner Bezier smoothing), AND
    // (b) exact production main.ts:98 720 s warm-up at 11:30 over 15 s at 60 Hz (covers person 490 at Ponte de l'Ogio!).
    const openSim = new Sim(layout, { seed: 7, startTime: 9 * 3600 });
    openSim.run(300);
    const openPl = new PeopleLayer(models, layout);
    openPl.update(openSim.people.people, 0, openSim.tide.passerelleDeployed, 1);
    const prevOpen = new Map<number, { x: number; y: number; z: number; state: string }>();
    let openMaxH = 0;
    let openMaxZ = 0;
    let openVertJumps = 0;
    for (let sec = 0; sec < 50; sec += 1) {
      openPl.capturePrev();
      openSim.step();
      const byId = new Map(openSim.people.people.map((p) => [p.id, p]));
      for (let sub = 1; sub <= 10; sub += 1) {
        const a = sub / 10;
        openPl.update(openSim.people.people, sec + a, openSim.tide.passerelleDeployed, a);
        for (const openMesh of openPl.crowdMeshes) {
          const ids = openMesh.userData.personIds as number[];
          for (let i = 0; i < openMesh.count; i += 1) {
            const id = ids[i];
            openMesh.getMatrixAt(i, tmpM);
            tmpP.setFromMatrixPosition(tmpM);
            const po = byId.get(id);
            if (!po) continue;
            const cur = { x: tmpP.x, y: -tmpP.z, z: tmpP.y, state: po.state };
            const pr = prevOpen.get(id);
            if (pr && pr.state === cur.state && isWalkState(po.state)) {
              const dh = Math.hypot(cur.x - pr.x, cur.y - pr.y);
              const dz = Math.abs(cur.z - pr.z);
              if (dh > openMaxH) openMaxH = dh;
              if (dz > openMaxZ) openMaxZ = dz;
              if (dz > 0.22) openVertJumps += 1;
            }
            prevOpen.set(id, cur);
          }
        }
      }
    }
    expect(openMaxH, '50 s post-warmup horizontal walker step <= 0.50 m per 0.1 s').toBeLessThanOrEqual(0.50);
    expect(openVertJumps, 'zero > 0.22 m vertical walking jumps across 50 s after 300 s warm-up at 10 Hz (Round 13)').toBe(0);
    expect(openMaxZ, '50 s post-warmup max vertical walker step <= 0.22 m per 0.1 s').toBeLessThanOrEqual(0.22);

    const appOpenSim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - 720 });
    appOpenSim.warmUp(719);
    const appOpenPl = new PeopleLayer(models, layout);
    appOpenPl.update(appOpenSim.people.people, 0, appOpenSim.tide.passerelleDeployed, 1);
    appOpenPl.capturePrev();
    appOpenSim.step();
    appOpenPl.update(appOpenSim.people.people, 0, appOpenSim.tide.passerelleDeployed, 1);
    const prevApp = new Map<number, { x: number; y: number; z: number; state: string }>();
    const appVertAttr = models.get('venice-person')!.geometry.getAttribute('position');
    const appBodyVerts: [number, number, number][] = [];
    const seenAppV = new Set<string>();
    for (let vi = 0; vi < appVertAttr.count; vi += 1) {
      const vx = appVertAttr.getX(vi), vy = appVertAttr.getY(vi), vz = appVertAttr.getZ(vi);
      const vk = `${Math.round(vx * 50)},${Math.round(vy * 50)},${Math.round(vz * 50)}`;
      if (!seenAppV.has(vk)) {
        seenAppV.add(vk);
        appBodyVerts.push([vx, vy, vz]);
      }
    }
    const evalAppBody = (e: readonly number[], gPhase: number, gAmp: number): Float64Array => {
      const out = new Float64Array(appBodyVerts.length * 3);
      const gSin = gAmp > 0.0001 ? Math.sin(gPhase) : 0;
      const gSwing = gSin * 0.44 * gAmp;
      const cL = Math.cos(gSwing);
      const sPos = Math.sin(gSwing);
      const armA = gSwing * 0.72;
      const cA = Math.cos(armA);
      const sAPos = Math.sin(armA);
      for (let vi = 0; vi < appBodyVerts.length; vi += 1) {
        const vx = appBodyVerts[vi][0];
        const origY = appBodyVerts[vi][1];
        let ty = origY;
        let tz = appBodyVerts[vi][2];
        if (gAmp > 0.0001) {
          if (origY < 0.80 && Math.abs(vx) > 0.02) {
            const sL = vx < 0 ? sPos : -sPos;
            const dy = origY - 0.80;
            ty = Math.max(0, 0.80 + dy * cL - tz * sL);
            tz = dy * sL + tz * cL;
          } else if (origY >= 0.74 && origY <= 1.32 && Math.abs(vx) > 0.20) {
            const sA = vx < 0 ? -sAPos : sAPos;
            const dy = origY - 1.30;
            ty = 1.30 + dy * cA - tz * sA;
            tz = dy * sA + tz * cA;
          }
          if (origY >= 0.80) ty += Math.abs(gSin) * 0.032 * gAmp;
        }
        out[vi * 3] = e[0] * vx + e[4] * ty + e[8] * tz + e[12];
        out[vi * 3 + 1] = -(e[2] * vx + e[6] * ty + e[10] * tz + e[14]);
        out[vi * 3 + 2] = e[1] * vx + e[5] * ty + e[9] * tz + e[13];
      }
      return out;
    };
    let appMaxH = 0;
    let appMaxZ = 0;
    let appJumps = 0;
    let maxMicroAll = 0;
    let maxEndpointMicro = 0;
    let maxEndpointBodyVertMicro = 0;
    let rigidGaitSlides = 0;
    for (let sec = 0; sec < 15; sec += 1) {
      appOpenPl.capturePrev();
      appOpenSim.step();
      const byId = new Map(appOpenSim.people.people.map((p) => [p.id, p]));
      // Round 13/14/15/16/18: Verify 2-microsecond Lipschitz continuity on BOTH center Z AND every decoded animated body vertex!
      const microPairs: [number, number, boolean][] =
        sec === 1
          ? [
              [0.745463, 0.745465, false],
              [0.999899, 0.999901, true],
              [0.999998, 1.0, true],
            ]
          : sec === 8
            ? [
                [0.5657048, 0.5657068, false],
                [0.999899, 0.999901, true],
                [0.999998, 1.0, true],
              ]
            : sec === 12
              ? [
                  [0.856461, 0.856463, false],
                  [0.999899, 0.999901, true],
                  [0.999998, 1.0, true],
                ]
              : [
                  [0.249999, 0.250001, false],
                  [0.499999, 0.500001, false],
                  [0.999899, 0.999901, true],
                  [0.999998, 1.0, true],
                ];
      for (const [a0, a1, isEnd] of microPairs) {
        appOpenPl.update(appOpenSim.people.people, sec + a0, appOpenSim.tide.passerelleDeployed, a0);
        const z0 = new Map<number, number>();
        const v0 = isEnd ? new Map<number, Float64Array>() : null;
        for (const appOpenMesh of appOpenPl.crowdMeshes) {
          const appStride = appOpenMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
          const ids0 = appOpenMesh.userData.personIds as number[];
          for (let i = 0; i < appOpenMesh.count; i += 1) {
            appOpenMesh.getMatrixAt(i, tmpM);
            z0.set(ids0[i], tmpM.elements[13]);
            if (v0) v0.set(ids0[i], evalAppBody(tmpM.elements, appStride.getX(i), appStride.getY(i)));
          }
        }
        appOpenPl.update(appOpenSim.people.people, sec + a1, appOpenSim.tide.passerelleDeployed, a1);
        for (const appOpenMesh of appOpenPl.crowdMeshes) {
          const appStride = appOpenMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
          const ids1 = appOpenMesh.userData.personIds as number[];
          for (let i = 0; i < appOpenMesh.count; i += 1) {
            appOpenMesh.getMatrixAt(i, tmpM);
            const prevZ = z0.get(ids1[i]);
            if (prevZ !== undefined) {
              const mdz = Math.abs(tmpM.elements[13] - prevZ);
              if (mdz > maxMicroAll) maxMicroAll = mdz;
              if (isEnd && mdz > maxEndpointMicro) maxEndpointMicro = mdz;
            }
            if (v0) {
              const pv = v0.get(ids1[i]);
              if (pv) {
                const cv = evalAppBody(tmpM.elements, appStride.getX(i), appStride.getY(i));
                for (let k = 0; k < cv.length; k += 3) {
                  const dv = Math.hypot(cv[k] - pv[k], cv[k + 1] - pv[k + 1], cv[k + 2] - pv[k + 2]);
                  if (dv > maxEndpointBodyVertMicro) maxEndpointBodyVertMicro = dv;
                }
              }
            }
          }
        }
      }
      let steepest = { id: -1, dz: 0, lo: 0, hi: 0 };
      const secPrevZ = new Map<number, number>();
      const secStartXY = new Map<number, [number, number]>();
      const secMaxAmp = new Map<number, number>();
      for (let sub = 0; sub <= 60; sub += 1) {
        const a = sub / 60;
        appOpenPl.update(appOpenSim.people.people, sec + a, appOpenSim.tide.passerelleDeployed, a);
        for (const appOpenMesh of appOpenPl.crowdMeshes) {
          const appStride = appOpenMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
          const ids = appOpenMesh.userData.personIds as number[];
          for (let i = 0; i < appOpenMesh.count; i += 1) {
            const id = ids[i];
            const gA = appStride.getY(i);
            if (gA > (secMaxAmp.get(id) ?? 0)) secMaxAmp.set(id, gA);
            appOpenMesh.getMatrixAt(i, tmpM);
            tmpP.setFromMatrixPosition(tmpM);
            if (sub === 0) secStartXY.set(id, [tmpP.x, -tmpP.z]);
            const po = byId.get(id);
            if (!po) continue;
            const pzPrev = secPrevZ.get(id);
            if (sub > 0 && pzPrev !== undefined) {
              const subDz = Math.abs(tmpP.y - pzPrev);
              if (subDz > steepest.dz) steepest = { id, dz: subDz, lo: (sub - 1) / 60, hi: a };
            }
            secPrevZ.set(id, tmpP.y);
            if (sub === 60) {
              const sxy = secStartXY.get(id);
              if (sxy && isWalkState(po.state) && Math.hypot(tmpP.x - sxy[0], -tmpP.z - sxy[1]) > 0.8 && (secMaxAmp.get(id) ?? 0) < 0.05) {
                rigidGaitSlides += 1;
              }
            }
            if (sub === 0) continue;
            const cur = { x: tmpP.x, y: -tmpP.z, z: tmpP.y, state: po.state };
            const pr = prevApp.get(id);
            if (pr && pr.state === cur.state && isWalkState(po.state)) {
              const dh = Math.hypot(cur.x - pr.x, cur.y - pr.y);
              const dz = Math.abs(cur.z - pr.z);
              if (dh > appMaxH) appMaxH = dh;
              if (dz > appMaxZ) appMaxZ = dz;
              if (dz > 0.06) appJumps += 1;
            }
            prevApp.set(id, cur);
          }
        }
      }
      // Bisect the steepest 60 Hz vertical transition of this second down to ~2 microseconds (catches ANY hidden step!)
      if (steepest.id >= 0 && steepest.dz > 0.002) {
        let lo = steepest.lo;
        let hi = steepest.hi;
        while ((hi - lo) * 1e6 > 2.5) {
          const mid = (lo + hi) * 0.5;
          appOpenPl.update(appOpenSim.people.people, sec + lo, appOpenSim.tide.passerelleDeployed, lo);
          const zL = appOpenPl.renderedPositionOf(steepest.id)?.h ?? 0;
          appOpenPl.update(appOpenSim.people.people, sec + mid, appOpenSim.tide.passerelleDeployed, mid);
          const zM = appOpenPl.renderedPositionOf(steepest.id)?.h ?? 0;
          appOpenPl.update(appOpenSim.people.people, sec + hi, appOpenSim.tide.passerelleDeployed, hi);
          const zH = appOpenPl.renderedPositionOf(steepest.id)?.h ?? 0;
          if (Math.abs(zM - zL) >= Math.abs(zH - zM)) hi = mid;
          else lo = mid;
        }
        appOpenPl.update(appOpenSim.people.people, sec + lo, appOpenSim.tide.passerelleDeployed, lo);
        const zLo = appOpenPl.renderedPositionOf(steepest.id)?.h ?? 0;
        appOpenPl.update(appOpenSim.people.people, sec + hi, appOpenSim.tide.passerelleDeployed, hi);
        const zHi = appOpenPl.renderedPositionOf(steepest.id)?.h ?? 0;
        const bDz = Math.abs(zHi - zLo);
        if (bDz > maxMicroAll) maxMicroAll = bDz;
      }
    }
    expect(maxEndpointMicro, 'alpha-end [0.999899, 0.999901] & [0.999998, 1.0] 2-microsecond step < 10 µm (Round 16)').toBeLessThan(0.00001);
    expect(maxEndpointBodyVertMicro, 'decoded animated body vertex 2-microsecond endpoint step < 1 mm (catches gait resume snaps, R18)').toBeLessThan(0.001);
    expect(rigidGaitSlides, 'zero walking pedestrians move > 0.8 m with frozen gait across all 60 frames (R18)').toBe(0);
    expect(maxMicroAll, 'ALL pedestrians 2-microsecond vertical step < 1 mm (zero cutoff discontinuities, Round 14)').toBeLessThan(0.001);
    expect(appMaxH, 'exact main.ts 720 s warm-up 60 Hz max horizontal step <= 0.15 m').toBeLessThanOrEqual(0.15);
    expect(appJumps, 'exact main.ts 720 s warm-up 60 Hz zero > 0.06 m vertical jumps (Round 13)').toBe(0);
    expect(appMaxZ, 'exact main.ts 720 s warm-up 60 Hz max vertical step <= 0.06 m').toBeLessThanOrEqual(0.06);

    // Round 10/11/12/13 Finding 3: Flooded Acqua Alta (seed 7, 120 s warm-up + 10 s replay):
    // (a) ZERO GPU-gait sole corners leave the rendered 1.85 m timber passerelle (deck, corner disks & boarding ramps) at 20 Hz,
    // (b) ZERO sunken soles on person 676 across ALL 200 frames (no 1.44 m height exclusion!),
    // (c) ZERO interpolated shadow points (all 9 points including center!) clip into the ACTUAL RENDERED `acqua-alta-passerelle` mesh,
    // (d) 60x flooded CPU peopleLayer.update median < 25 ms (R22!).
    const floodSim = new Sim(layout, { seed: 7, startTime: 9 * 3600, weather: 'acqua-alta', moseMode: 'lowered' });
    floodSim.setWeather('acqua-alta', true);
    floodSim.setMoseMode('lowered', true);
    floodSim.run(120);
    expect(floodSim.tide.passerelleDeployed).toBe(true);
    const floodPl = new PeopleLayer(models, layout);
    const floodShMesh = floodPl.group.getObjectByName('venice-crowd-shadows') as THREE.InstancedMesh;
    const floodGround = buildGround(layout.land, layout.canals, layout.buildings, layout.streets);
    const renderedPasserelle = floodGround.group.getObjectByName('acqua-alta-passerelle') as THREE.Mesh;
    expect(renderedPasserelle).toBeDefined();
    renderedPasserelle.visible = true;
    renderedPasserelle.updateMatrixWorld(true);
    const passRay = new THREE.Raycaster();
    const downRayDir = new THREE.Vector3(0, -1, 0);
    const floodPlAny = floodPl as unknown as {
      soleVerts: number[];
      isOnPasserella: (x: number, y: number) => boolean;
      passerellaInfoAt: (x: number, y: number) => { z: number } | null;
      isNearPasserella: (x: number, y: number, pad?: number) => boolean;
      deckInfoAt: (x: number, y: number, targetZ?: number) => unknown;
      surfaceAt: (x: number, y: number, pass: boolean, targetZ?: number) => number;
    };
    floodPl.update(floodSim.people.people, 0, true, 1);
    let passerellaOffTimber = 0;
    let allPasserellaSunk = 0;
    let allPasserellaAir = 0;
    let interpShadowBad = 0;
    let renderedPassShadowHits = 0;
    for (let sec = 0; sec < 10; sec += 1) {
      floodPl.capturePrev();
      floodSim.step();
      for (let sub = 1; sub <= 20; sub += 1) {
        const a = sub / 20;
        floodPl.update(floodSim.people.people, sec + a, true, a);
        for (const floodMesh of floodPl.crowdMeshes) {
          const floodStride = floodMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
          for (let i = 0; i < floodMesh.count; i += 1) {
            floodMesh.getMatrixAt(i, tmpM);
            const cx = tmpM.elements[12];
            const cy = -tmpM.elements[14];
            const cz = tmpM.elements[13];
            const nearPassAny = floodPlAny.isNearPasserella(cx, cy, 1.0) && floodPlAny.deckInfoAt(cx, cy, cz) === null;
            if (nearPassAny) {
              const onFlatPass =
                (floodPlAny.isOnPasserella(cx, cy) || (Math.abs(cz - 1.48) < 0.04 && floodPlAny.isNearPasserella(cx, cy, 1.0))) &&
                cz >= 1.44;
              const gPhase = floodStride.getX(i);
              const gAmp = floodStride.getY(i);
              const gSin = gAmp > 0.0001 ? Math.sin(gPhase) : 0;
              const gSwing = gSin * 0.44 * gAmp;
              const cL = Math.cos(gSwing);
              const sPos = Math.sin(gSwing);
              for (let k = 0; k < floodPlAny.soleVerts.length; k += 3) {
                const vx = floodPlAny.soleVerts[k];
                const vy = floodPlAny.soleVerts[k + 1];
                const vz = floodPlAny.soleVerts[k + 2];
                let ty = vy;
                let tz = vz;
                if (gAmp > 0.0001 && vy < 0.80 && Math.abs(vx) > 0.02) {
                  const sL = vx < 0 ? sPos : -sPos;
                  ty = Math.max(0, 0.80 + (vy - 0.80) * cL - vz * sL);
                  tz = (vy - 0.80) * sL + vz * cL;
                }
                const wp = new THREE.Vector3(vx, ty, tz).applyMatrix4(tmpM);
                if (onFlatPass && !floodPlAny.isOnPasserella(wp.x, -wp.z)) passerellaOffTimber += 1;
                passRay.set(new THREE.Vector3(wp.x, 4.0, wp.z), downRayDir);
                const rHits = passRay.intersectObject(renderedPasserelle, false);
                const highestSup = Math.max(elevationAt(wp.x, -wp.z), rHits.length > 0 ? rHits[0].point.y : -Infinity);
                if (highestSup - wp.y > 0.02) allPasserellaSunk += 1;
                if (wp.y - highestSup > 0.15) allPasserellaAir += 1;
              }
            }
          }
        }
        if (sub % 5 === 0) {
          for (let i = 0; i < floodShMesh.count; i += 1) {
            floodShMesh.getMatrixAt(i, tmpM);
            const scx = tmpM.elements[12];
            const scy = tmpM.elements[13];
            const scz = -tmpM.elements[14];
            const nearP = scy < 1.46 && floodPlAny.isNearPasserella(scx, scz, 2.5);
            for (const sx of [-0.3, 0, 0.3]) {
              for (const sz of [-0.3, 0, 0.3]) {
                const wp = new THREE.Vector3(sx, 0, sz).applyMatrix4(tmpM);
                const surfOwn = floodPlAny.surfaceAt(wp.x, -wp.z, true, wp.y - 0.028);
                const gap = wp.y - surfOwn;
                const pInf = floodPlAny.passerellaInfoAt(wp.x, -wp.z);
                const penPass = pInf !== null && pInf.z > wp.y - 0.001 && pInf.z - wp.y <= 0.78;
                if (gap < 0.001 || gap > 0.080 || penPass) {
                  interpShadowBad += 1;
                  break;
                }
                if (nearP) {
                  passRay.set(new THREE.Vector3(wp.x, 2.0, wp.z), downRayDir);
                  const hits = passRay.intersectObject(renderedPasserelle, false);
                  if (hits.length > 0 && hits[0].point.y > wp.y - 0.002 && hits[0].point.y - wp.y < 0.85) {
                    renderedPassShadowHits += 1;
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(passerellaOffTimber, '20 Hz GPU-gait soles never overhang 1.85 m passerella timber (Round 13)').toBe(0);
    expect(allPasserellaSunk, 'ALL pedestrians near passerelle/ramps have zero > 2 cm sunken soles across ALL 200 frames (Round 13)').toBe(0);
    expect(allPasserellaAir, 'ALL pedestrians near passerelle/ramps have zero > 15 cm mid-air sole overhangs across ALL 200 frames (Round 13)').toBe(0);
    expect(interpShadowBad, 'all 9 shadow sample points flush with zero plank/ramp penetration (Round 13)').toBe(0);
    expect(renderedPassShadowHits, 'all 9 shadow points have ZERO clipping intersections with rendered acqua-alta-passerelle mesh (Round 13)').toBe(0);
    const floodCpuMs: number[] = [];
    for (let f = 0; f < 40; f += 1) {
      floodPl.capturePrev();
      floodSim.step();
      const t0 = performance.now();
      floodPl.update(floodSim.people.people, f + 0.5, true, 0.5);
      floodCpuMs.push(performance.now() - t0);
    }
    floodCpuMs.sort((a, b) => a - b);
    expect(floodCpuMs[20], 'flooded 60x peopleLayer.update median < 25 ms').toBeLessThan(25);

    // Round 10/11/12 Finding 7 (F45): Under raised MOSE (zero current), real Sim.step() reconciles an
    // UNDERWAY-BLOCKED stationary craft (exercising stepHydrodynamics -> movement block -> reconciliation, NOT docked!)
    // so waterSpeedMs === 0, wakeIntensity === 0, totalWakeEnergy increases by 0, AND VesselLayer emits 0 phantom wakes!
    const moseSim = new Sim(layout, { seed: 7, startTime: 9 * 3600, moseMode: 'raised' });
    moseSim.setMoseMode('raised', true);
    moseSim.run(120);
    const underwayCraft = moseSim.marine.vessels.find(
      (v) => v.state === 'underway' && v.route.length > 0 && !v.mergingOntoLane && v.dockingTarget === null,
    )!;
    expect(underwayCraft).toBeDefined();
    // Place an idle blocker directly ahead on the same spot so stepHydrodynamics computes thrust but movement constraints hold moved === 0
    const blockerCraft = moseSim.marine.vessels.find((v) => v.id !== underwayCraft.id && v.kind === 'gondola')!;
    blockerCraft.state = 'idle';
    blockerCraft.dwellRemainingS = 9999;
    blockerCraft.idleGlideTarget = null;
    blockerCraft.route = [];
    const blockDist = 7.5;
    blockerCraft.x = underwayCraft.x + Math.cos(underwayCraft.heading) * blockDist;
    blockerCraft.y = underwayCraft.y + Math.sin(underwayCraft.heading) * blockDist;
    blockerCraft.heading = underwayCraft.heading + Math.PI * 0.5;
    underwayCraft.waterSpeedMs = 2.8;
    underwayCraft.groundSpeedMs = 2.8;
    underwayCraft.wakeIntensity = 0.6;
    const wakeBefore = moseSim.marine.totalWakeEnergy;
    // Measure isolated energy contribution by freezing other vessels for 1 tick
    const savedStates = moseSim.marine.vessels.map((v) => ({ v, st: v.state, dw: v.dwellRemainingS }));
    for (const entry of savedStates) {
      if (entry.v.id !== underwayCraft.id) {
        entry.v.state = 'idle';
        entry.v.dwellRemainingS = 9999;
      }
    }
    moseSim.step();
    expect(underwayCraft.groundSpeedMs, 'underway-blocked craft stays stationary').toBe(0);
    expect(underwayCraft.waterSpeedMs, 'Sim.step reconciles underway-blocked waterSpeedMs to 0 under raised MOSE (Round 12)').toBe(0);
    expect(underwayCraft.wakeIntensity, 'Sim.step zeroes underway-blocked wakeIntensity (Round 12)').toBe(0);
    expect(moseSim.marine.totalWakeEnergy - wakeBefore, 'stationary zero-current craft adds ZERO wake energy (Round 12)').toBe(0);
    const zeroWakes = vesselLayer.update([underwayCraft], moseSim.tide.lagoonLevelM, 0, 2.0, 0, 0, undefined, 1);
    expect(zeroWakes.length).toBe(0);

    // Round 10 F22: iron lantern poles occlude pedestrians behind them AND GPU-animated swung legs are directly pickable!
    const pickWorld = buildStaticWorld(layout);
    expect(pickWorld.occluders.some((o) => o.name === 'venice-lantern-posts')).toBe(true);
    const pickCam = new THREE.PerspectiveCamera(45, 2560 / 1440, 0.5, 4000);
    peopleLayer.update(sim.people.people, 1.5, sim.tide.passerelleDeployed, 0.5);
    const rcStatic = new THREE.Raycaster();
    let swungTests = 0;
    let swungHits = 0;
    // Everyone drawn, as an upright 0.6 m cylinder over their feet (a full stride's reach). A sampled leg must be in clear view of the pick
    // camera: a click on someone standing in front of it rightly picks them, and two walkers can share a spot (on a
    // bridge's middle line, one overtaking another).
    const drawnBodies: { pid: number; x: number; y: number; z: number; h: number }[] = [];
    for (const m of peopleLayer.crowdMeshes) {
      const ids = m.userData.personIds as number[];
      for (let i = 0; i < m.count; i += 1) {
        m.getMatrixAt(i, tmpM);
        const e = tmpM.elements;
        drawnBodies.push({ pid: ids[i], x: e[12], y: e[13], z: e[14], h: 1.9 * Math.hypot(e[4], e[5], e[6]) });
      }
    }
    const inClearView = (pid: number, from: THREE.Vector3, to: THREE.Vector3): boolean => {
      const steps = Math.ceil(from.distanceTo(to) / 0.05);
      for (const b of drawnBodies) {
        if (b.pid === pid || Math.hypot(b.x - to.x, b.z - to.z) > 3.5) continue;
        for (let k = 0; k <= steps; k += 1) {
          const t = k / steps;
          const px = from.x + (to.x - from.x) * t;
          const py = from.y + (to.y - from.y) * t;
          const pz = from.z + (to.z - from.z) * t;
          if (py >= b.y && py <= b.y + b.h && Math.hypot(px - b.x, pz - b.z) < 0.6) return false;
        }
      }
      return true;
    };
    for (const pMesh of peopleLayer.crowdMeshes) {
      const posAttr = pMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      const idxAttr = pMesh.geometry.getIndex();
      const strideAttr = pMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
      const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(posAttr.count / 3);
      const evalV = (vi: number, gAmp: number, gSin: number, gSwing: number): THREE.Vector3 => {
        const x = posAttr.getX(vi), origY = posAttr.getY(vi);
        let y = origY, z = posAttr.getZ(vi);
        if (gAmp > 0.0001) {
          if (origY < 0.80 && Math.abs(x) > 0.02) {
            const cL = Math.cos(gSwing), sL = x < 0 ? Math.sin(gSwing) : -Math.sin(gSwing);
            const dy = origY - 0.80, dz = z;
            y = Math.max(0, 0.80 + dy * cL - dz * sL);
            z = dy * sL + dz * cL;
          }
          if (origY >= 0.80) y += Math.abs(gSin) * 0.032 * gAmp;
        }
        return new THREE.Vector3(x, y, z);
      };
      const pIdsNow = pMesh.userData.personIds as number[];
      for (let i = 0; i < pMesh.count && swungTests < 6; i += 1) {
        const gAmp = strideAttr.getY(i);
        const gSin = Math.sin(strideAttr.getX(i));
        if (gAmp < 0.7 || Math.abs(gSin) < 0.75) continue;
        const pid = pIdsNow[i];
        pMesh.getMatrixAt(i, tmpM);
        const gSwing = gSin * 0.44 * gAmp;
        for (let t = 0; t < triCount; t += 1) {
          const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
          const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
          if (posAttr.getY(i0) > 0.5 || posAttr.getY(i1) > 0.5 || posAttr.getY(i2) > 0.5) continue;
          const a = evalV(i0, gAmp, gSin, gSwing).applyMatrix4(tmpM);
          const b = evalV(i1, gAmp, gSin, gSwing).applyMatrix4(tmpM);
          const c = evalV(i2, gAmp, gSin, gSwing).applyMatrix4(tmpM);
          const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize();
          if (n.lengthSq() < 0.5 || Math.abs(n.y) > 0.5) continue;
          const cent = a.clone().add(b).add(c).multiplyScalar(1 / 3);
          pickCam.position.copy(cent).addScaledVector(n, 2.5);
          pickCam.lookAt(cent);
          pickCam.updateMatrixWorld(true);
          const ndc = cent.clone().project(pickCam);
          rcStatic.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), pickCam);
          if (rcStatic.intersectObject(pMesh, false).length > 0) continue;
          if (!inClearView(pid, pickCam.position, cent)) continue;
          const picked = pickEntity(sim, pickCam, (ndc.x * 0.5 + 0.5) * 2560, (-ndc.y * 0.5 + 0.5) * 1440, 2560, 1440, [], vesselLayer.group, peopleLayer.group);
          swungTests += 1;
          if (picked?.kind === 'person' && picked.id === pid) swungHits += 1;
          break;
        }
      }
      if (swungTests >= 6) break;
    }
    expect(swungTests).toBeGreaterThanOrEqual(4);
    expect(swungHits).toBe(swungTests);
    const lampX = layout.places.lamps[0];
    const lampY = layout.places.lamps[1];
    const occPerson = sim.people.people.find((p) => isWalkState(p.state))!;
    occPerson.x = lampX + 3.0;
    occPerson.y = lampY;
    occPerson.z = 1.2;
    peopleLayer.update(sim.people.people, 2.0, false, 1);
    const occPos = peopleLayer.renderedPositionOf(occPerson.id)!;
    const dxLamp = occPos.x - lampX;
    const dyLamp = occPos.y - lampY;
    const dLamp = Math.hypot(dxLamp, dyLamp) || 1;
    const lampTarget = new THREE.Vector3(lampX, occPos.h, -lampY);
    pickCam.position.set(lampX - (dxLamp / dLamp) * 4.0, occPos.h, -(lampY - (dyLamp / dLamp) * 4.0));
    pickCam.lookAt(lampTarget);
    pickCam.updateMatrixWorld(true);
    const ndcLamp = lampTarget.clone().project(pickCam);
    const sxLamp = (ndcLamp.x * 0.5 + 0.5) * 2560;
    const syLamp = (-ndcLamp.y * 0.5 + 0.5) * 1440;
    expect(pickEntity(sim, pickCam, sxLamp, syLamp, 2560, 1440, [], vesselLayer.group, peopleLayer.group)?.kind).toBe('person');
    expect(pickEntity(sim, pickCam, sxLamp, syLamp, 2560, 1440, pickWorld.occluders, vesselLayer.group, peopleLayer.group)).toBeNull();

    // Round 11: Opaque floodwater occludes submerged shoes beneath Acqua Alta water, while a visible shoe
    // only 1.8 cm in front of stone paving still picks cleanly (5 mm lead epsilon)!
    expect(pickWorld.occluders.some((o) => o.name === 'venice-lagoon-water')).toBe(true);
    const waterMeshObj = pickWorld.occluders.find((o) => o.name === 'venice-lagoon-water')!;
    const subPerson = sim.people.people.find((p) => p.role !== 'porter' && isWalkState(p.state))!;
    subPerson.x = 442.0;
    subPerson.y = -384.0; // Open Piazza San Marco stone (elevation ~0.82 m)
    subPerson.z = 0.82;
    subPerson.heading = 0; // Facing +X so toes protrude toward +X clearly in front of shins
    subPerson.speedMs = 0;
    peopleLayer.update(sim.people.people, 3.0, false, 1);
    const subMesh = peopleLayer.crowdMeshes.find((m) => (m.userData.personIds as number[]).includes(subPerson.id))!;
    expect(subMesh, 'subPerson rendered in one of the 15 crowd silhouette meshes').toBeDefined();
    const subSlot = (subMesh.userData.personIds as number[]).indexOf(subPerson.id);
    expect(subSlot).toBeGreaterThanOrEqual(0);
    subMesh.getMatrixAt(subSlot, tmpM);
    const posAttr = subMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const idxAttr = subMesh.geometry.getIndex();
    const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(posAttr.count / 3);
    // Locate the LOWEST outward-facing bottom shoe triangle (y ~0.84 m, ~2 cm above paving,
    // ~26 cm beneath +1.10 m Acqua Alta floodwater!) so shoeLeadM sits strictly inside (0.008, 0.045) m.
    let shoeAim: THREE.Vector3 | null = null;
    let shoeNorm: THREE.Vector3 | null = null;
    const minShoeTargetY = elevationAt(442.0, -384.0) + 0.024;
    for (let t = 0; t < triCount; t += 1) {
      const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
      const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
      if (posAttr.getY(i0) > 0.20 || posAttr.getY(i1) > 0.20 || posAttr.getY(i2) > 0.20) continue;
      const a = new THREE.Vector3(posAttr.getX(i0), posAttr.getY(i0), posAttr.getZ(i0)).applyMatrix4(tmpM);
      const b = new THREE.Vector3(posAttr.getX(i1), posAttr.getY(i1), posAttr.getZ(i1)).applyMatrix4(tmpM);
      const c = new THREE.Vector3(posAttr.getX(i2), posAttr.getY(i2), posAttr.getZ(i2)).applyMatrix4(tmpM);
      const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize();
      if (n.x > 0.5) {
        const lowV = a.y <= b.y && a.y <= c.y ? a : b.y <= c.y ? b : c;
        const cent = a.clone().add(b).add(c).multiplyScalar(1 / 3).lerp(lowV, 0.35);
        if (cent.y >= minShoeTargetY && cent.y < minShoeTargetY + 0.035 && (!shoeAim || cent.x > shoeAim.x)) {
          shoeAim = cent;
          shoeNorm = n;
        }
      }
    }
    expect(shoeAim, 'decoded person model has outward shoe triangle').not.toBeNull();
    pickCam.position.copy(shoeAim!).addScaledVector(shoeNorm!, 0.75).add(new THREE.Vector3(0, 2.2, 0));
    pickCam.lookAt(shoeAim!);
    pickCam.updateMatrixWorld(true);
    const ndcShoe = shoeAim!.clone().project(pickCam);
    const sxShoe = (ndcShoe.x * 0.5 + 0.5) * 2560;
    const syShoe = (-ndcShoe.y * 0.5 + 0.5) * 1440;
    waterMeshObj.position.y = 0.35;
    waterMeshObj.updateMatrixWorld(true);
    rcStatic.setFromCamera(new THREE.Vector2(ndcShoe.x, ndcShoe.y), pickCam);
    const shoeRayHits = rcStatic.intersectObject(subMesh, false);
    const paveRayHits = rcStatic.intersectObjects(pickWorld.occluders, true);
    expect(shoeRayHits.length).toBeGreaterThan(0);
    expect(paveRayHits.length).toBeGreaterThan(0);
    const shoeLeadM = paveRayHits[0].distance - shoeRayHits[0].distance;
    expect(shoeLeadM, 'dry-shoe fixture lead sits strictly inside (0.008, 0.045) m so 50 mm epsilon fails').toBeGreaterThan(0.008);
    expect(shoeLeadM, 'dry-shoe fixture lead sits strictly inside (0.008, 0.045) m so 50 mm epsilon fails').toBeLessThan(0.045);
    const dryPick = pickEntity(sim, pickCam, sxShoe, syShoe, 2560, 1440, pickWorld.occluders, vesselLayer.group, peopleLayer.group);
    expect(dryPick?.kind, 'visible shoe leading paving by < 4.5 cm picks cleanly at 5 mm lead epsilon (Round 12)').toBe('person');
    expect(dryPick?.id).toBe(subPerson.id);
    // Flooded Acqua Alta tide (+1.10 m): submerged shoe beneath opaque floodwater MUST be occluded!
    waterMeshObj.position.y = 1.10;
    waterMeshObj.updateMatrixWorld(true);
    expect(
      pickEntity(sim, pickCam, sxShoe, syShoe, 2560, 1440, pickWorld.occluders, vesselLayer.group, peopleLayer.group),
      'submerged shoe beneath opaque floodwater is occluded (Round 11)',
    ).toBeNull();
    waterMeshObj.position.y = 0.35;
    waterMeshObj.updateMatrixWorld(true);

    // Round 12/14 Finding 4: Genuine open-water near-miss at Salute pixel (1126, 332) where the direct hull ray
    // misses vessel 13 AND submerged `venice-embankments` sits behind opaque water MUST select vessel 13,
    // while adjacent exposed embankment (1122, 329) still returns null!
    const salSim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - 720 });
    salSim.warmUp(734);
    const salV13 = salSim.marine.vessels.find((v) => v.id === 13)!;
    // Position vessel 13 cleanly in open water beside (430.8, -546.6) so (1126, 332) is a genuine 0-hit near-miss
    // over submerged embankment while (1122, 329) remains exposed above-water embankment.
    salV13.x = 432.0;
    salV13.y = -554.5;
    salV13.heading = 0.45;
    const salVLayer = new VesselLayer(models);
    const salPLayer = new PeopleLayer(models, layout);
    salPLayer.update(salSim.people.people, 0, salSim.tide.passerelleDeployed, 1);
    salVLayer.update(salSim.marine.vessels, salSim.tide.lagoonLevelM, 0, 0.5, 0, 0, undefined, 1);
    waterMeshObj.position.y = salSim.tide.lagoonLevelM;
    waterMeshObj.updateMatrixWorld(true);
    const salView = presetById('salute').view;
    const salCam = new THREE.PerspectiveCamera(42, 1920 / 1080, 3.0, 20_000);
    const salTilt = (salView.tilt * Math.PI) / 180;
    const salBear = (salView.bearing * Math.PI) / 180;
    const salH = salView.distance * Math.cos(salTilt);
    const salZ = salView.distance * Math.sin(salTilt);
    salCam.position.set(salView.x - Math.sin(salBear) * salH, Math.max(3, (salView.h ?? 0) + salZ), -(salView.y - Math.cos(salBear) * salH));
    salCam.lookAt(salView.x, salView.h ?? 0, -salView.y);
    salCam.updateMatrixWorld(true);
    const salRay = new THREE.Raycaster();
    salRay.setFromCamera(new THREE.Vector2((1126 / 1920) * 2 - 1, -(332 / 1080) * 2 + 1), salCam);
    expect(salRay.intersectObjects([salVLayer.group], true).length, '(1126, 332) is a genuine near-miss (0 direct hull hits)').toBe(0);
    const salOccHits = salRay.intersectObjects(pickWorld.occluders, true);
    expect(salOccHits[0]?.object.name, '(1126, 332) hits lagoon water first').toBe('venice-lagoon-water');
    expect(salOccHits.some((h) => h.object.name === 'venice-embankments' && h.distance > salOccHits[0].distance), '(1126, 332) has submerged embankment strictly behind water').toBe(true);
    const salPick = pickEntity(salSim, salCam, 1126, 332, 1920, 1080, pickWorld.occluders, salVLayer.group, salPLayer.group);
    expect(salPick, 'open-water near-miss Salute click (1126, 332) selects ACTV 2-03 despite submerged embankment behind water (Round 14)').toEqual({
      kind: 'vessel',
      id: 13,
    });
    expect(
      pickEntity(salSim, salCam, 1122, 329, 1920, 1080, pickWorld.occluders, salVLayer.group, salPLayer.group),
      'exposed above-water embankment click (1122, 329) still returns null (Round 14)',
    ).toBeNull();
    waterMeshObj.position.y = 0.35;
    waterMeshObj.updateMatrixWorld(true);

    let smoothVessels = 0;
    let jerkyVessels = 0;
    for (const pts of vTraj.values()) {
      if (pts.length !== alphas.length) continue;
      const totalD = Math.hypot(pts[4].x - pts[0].x, pts[4].y - pts[0].y);
      if (totalD < 0.5) continue;
      let maxSub = 0;
      for (let k = 1; k < pts.length; k += 1) {
        maxSub = Math.max(maxSub, Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y));
      }
      if (maxSub > totalD * 0.35 + 0.05) jerkyVessels += 1;
      else smoothVessels += 1;
    }
    expect(smoothVessels).toBeGreaterThan(10);
    expect(jerkyVessels).toBe(0);

    // 3. Piazza San Marco outdoor café terraces (Caffè Quadri & Caffè Florian) align along real OSM Procuratie
    // colonnades and NEVER slash diagonally across the open central Piazza promenade!
    const sl = buildStreetLife(layout, models);
    const cafeMesh = sl.group.getObjectByName('venice-campo-cafes') as THREE.InstancedMesh;
    expect(cafeMesh).toBeDefined();
    const smX = 442.0;
    const smY = -384.0;
    const smAng = 0.5416;
    const smC = Math.cos(smAng);
    const smS = Math.sin(smAng);
    const florianAng = smAng - Math.atan2(10.0, 60.0);
    const tmpQ = new THREE.Quaternion();
    const tmpE = new THREE.Euler(0, 0, 0, 'YXZ');
    const tmpS = new THREE.Vector3();
    let piazzaCafes = 0;
    let centerPromenadeIntrusions = 0;
    let misalignedPiazzaCafes = 0;
    const angleModPi = (a: number, b: number): number => {
      let d = Math.abs(a - b) % Math.PI;
      if (d > Math.PI * 0.5) d = Math.PI - d;
      return d;
    };
    for (let i = 0; i < cafeMesh.count; i += 1) {
      cafeMesh.getMatrixAt(i, tmpM);
      tmpM.decompose(tmpP, tmpQ, tmpS);
      const wx = tmpP.x;
      const wy = -tmpP.z;
      if (!pointInFlatRing(wx, wy, PIAZZA_SAN_MARCO_RING)) continue;
      piazzaCafes += 1;
      const dx = wx - smX;
      const dy = wy - smY;
      const v = -dx * smS + dy * smC;
      if (Math.abs(v) < 16.0) centerPromenadeIntrusions += 1;
      tmpE.setFromQuaternion(tmpQ);
      const expectedAng = v > 0 ? smAng : florianAng;
      if (angleModPi(tmpE.y, expectedAng) > 0.09) misalignedPiazzaCafes += 1;
    }
    expect(piazzaCafes).toBeGreaterThanOrEqual(24);
    expect(centerPromenadeIntrusions).toBe(0);
    expect(misalignedPiazzaCafes).toBe(0);

    // 4. R17 whole-class bridge integrity: ZERO SAT-overlapping/penetrating bridges (e.g. Ponte della Paglia
    // is ONE clean span, not 3 intersecting arches), every bridge has solid 3D parapets with inner walls & end caps,
    // and ZERO street lamps stand in open canal water, inside buildings, or inside bridge footprints!
    const brCorners = (b: { x0: number; y0: number; x1: number; y1: number; width: number }): [number, number][] => {
      const dx = b.x1 - b.x0;
      const dy = b.y1 - b.y0;
      const l = Math.hypot(dx, dy) || 1;
      const nx = (-dy / l) * (b.width * 0.5);
      const ny = (dx / l) * (b.width * 0.5);
      return [
        [b.x0 - nx, b.y0 - ny],
        [b.x1 - nx, b.y1 - ny],
        [b.x1 + nx, b.y1 + ny],
        [b.x0 + nx, b.y0 + ny],
      ];
    };
    const satHit = (p1: [number, number][], p2: [number, number][]): boolean => {
      for (const poly of [p1, p2]) {
        for (let i = 0; i < 4; i += 1) {
          const u = poly[i];
          const v = poly[(i + 1) % 4];
          const ax = -(v[1] - u[1]);
          const ay = v[0] - u[0];
          let min1 = Infinity, max1 = -Infinity, min2 = Infinity, max2 = -Infinity;
          for (const pt of p1) { const pr = pt[0] * ax + pt[1] * ay; if (pr < min1) min1 = pr; if (pr > max1) max1 = pr; }
          for (const pt of p2) { const pr = pt[0] * ax + pt[1] * ay; if (pr < min2) min2 = pr; if (pr > max2) max2 = pr; }
          if (max1 <= min2 + 0.01 || max2 <= min1 + 1e-2) return false;
        }
      }
      return true;
    };
    const brPolys = layout.streets.bridges.map(brCorners);
    let bridgeOverlaps = 0;
    for (let i = 0; i < brPolys.length; i += 1) {
      for (let j = i + 1; j < brPolys.length; j += 1) {
        if (satHit(brPolys[i], brPolys[j])) bridgeOverlaps += 1;
      }
    }
    expect(bridgeOverlaps, 'zero SAT-overlapping/penetrating bridge pairs across all of Venice (R17)').toBe(0);
    const pagliaBridges = layout.streets.bridges.filter((b) => (b.name ?? '').toLowerCase().includes('paglia'));
    expect(pagliaBridges.length, 'Ponte della Paglia is ONE single clean stone bridge span (R17)').toBe(1);
    const bridgesGrp = buildBridgesAndRails(layout.streets);
    const bridgesMesh = bridgesGrp.getObjectByName('venice-bridges') as THREE.Mesh;
    expect(bridgesMesh).toBeDefined();
    // Direct inward-facing parapet triangle normal & vertical-span verification across Ponte della Paglia + 25 sampled
    // bridges (fails immediately if inner parapet faces are omitted or back-face culled, R17!).
    const brPosAttr = bridgesMesh.geometry.getAttribute('position');
    const brIdxAttr = bridgesMesh.geometry.getIndex();
    const brTriCount = brIdxAttr ? brIdxAttr.count / 3 : brPosAttr.count / 3;
    const sampledBridges = [
      ...pagliaBridges,
      ...layout.streets.bridges.filter((b) => b.style === 'rialto' || b.style === 'accademia' || b.style === 'scalzi' || b.style === 'costituzione'),
      ...layout.streets.bridges.filter((b) => b.style === 'stone' || b.style === 'iron').filter((_, idx) => idx % 20 === 0).slice(0, 22),
    ];
    const brInnerStats = sampledBridges.map((br) => {
      const dx = br.x1 - br.x0;
      const dy = br.y1 - br.y0;
      const len = Math.hypot(dx, dy);
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      const hw = br.width * 0.5;
      const paraW = br.style === 'rialto' ? 0.34 : 0.24;
      const innerHW = hw - paraW;
      const segs =
        br.style === 'rialto'
          ? 16
          : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
            ? 12
            : 6;
      return { br, dx, dy, len, ux, uy, nx, ny, innerHW, segs, negTris: 0, posTris: 0, negMinVert: Infinity, posMinVert: Infinity };
    });
    for (let t = 0; t < brTriCount; t += 1) {
      const i0 = brIdxAttr ? brIdxAttr.getX(t * 3) : t * 3;
      const i1 = brIdxAttr ? brIdxAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = brIdxAttr ? brIdxAttr.getX(t * 3 + 2) : t * 3 + 2;
      const x0 = brPosAttr.getX(i0), y0 = brPosAttr.getY(i0), z0 = brPosAttr.getZ(i0);
      const x1 = brPosAttr.getX(i1), y1 = brPosAttr.getY(i1), z1 = brPosAttr.getZ(i1);
      const x2 = brPosAttr.getX(i2), y2 = brPosAttr.getY(i2), z2 = brPosAttr.getZ(i2);
      const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
      const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;
      const fl = Math.hypot(fnx, fny, fnz);
      if (fl < 1e-6) continue;
      // Vertical face only (|ny| < 0.1)
      if (Math.abs(fny / fl) > 0.1) continue;
      // Measure true vertical edge height independent of bridge arch rise (catches 0.74 m parapet height faults, R18!)
      let vertEdgeH = 0;
      if (Math.hypot(x1 - x0, z1 - z0) < 0.01) vertEdgeH = Math.max(vertEdgeH, Math.abs(y1 - y0));
      if (Math.hypot(x2 - x1, z2 - z1) < 0.01) vertEdgeH = Math.max(vertEdgeH, Math.abs(y2 - y1));
      if (Math.hypot(x0 - x2, z0 - z2) < 0.01) vertEdgeH = Math.max(vertEdgeH, Math.abs(y0 - y2));
      if (vertEdgeH < 0.45) continue;
      // Map-space centroid & outward normal (mapX = X, mapY = -Z)
      const cx = (x0 + x1 + x2) / 3;
      const cy = -(z0 + z1 + z2) / 3;
      const mnX = fnx / fl;
      const mnY = -fnz / fl;
      for (const st of brInnerStats) {
        const proj = ((cx - st.br.x0) * st.dx + (cy - st.br.y0) * st.dy) / st.len;
        if (proj < 0 || proj > st.len) continue;
        const sPerp = (-(cx - st.br.x0) * st.dy + (cy - st.br.y0) * st.dx) / st.len;
        const dotN = mnX * st.nx + mnY * st.ny;
        if (Math.abs(sPerp + st.innerHW) < 0.04 && dotN > 0.92) {
          st.negTris += 1;
          if (vertEdgeH < st.negMinVert) st.negMinVert = vertEdgeH;
        } else if (Math.abs(sPerp - st.innerHW) < 0.04 && dotN < -0.92) {
          st.posTris += 1;
          if (vertEdgeH < st.posMinVert) st.posMinVert = vertEdgeH;
        }
      }
    }
    for (const st of brInnerStats) {
      expect(st.negTris, `${st.br.name ?? st.br.id} emits solid inward-facing -n parapet wall triangles (R17)`).toBeGreaterThanOrEqual(st.segs * 2);
      expect(st.posTris, `${st.br.name ?? st.br.id} emits solid inward-facing +n parapet wall triangles (R17)`).toBeGreaterThanOrEqual(st.segs * 2);
      expect(Math.min(st.negMinVert, st.posMinVert), `${st.br.name ?? st.br.id} true vertical inner parapet edge height >= 0.85 m (R17/R18)`).toBeGreaterThanOrEqual(0.85);
    }

    // 4b. R17/R18 unconditional whole-class pedestrian-vs-bridge-solid clearance: across 45 s of production 11:30 seed-7
    // opening (60 Hz across critical intervals covering 190@Frati at 12.4 s & 633@Balote at 32.5 s, ZERO foot-height skip!),
    // ZERO animated body vertices penetrate inside ANY bridge parapet masonry OR solid bridge deck slab across all 499 bridges!
    {
      const WARM_UP_S = 12 * 60;
      const pSim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 - WARM_UP_S, weather: 'clear', moseMode: 'auto' });
      pSim.warmUp(WARM_UP_S - 1);
      const pPl = new PeopleLayer(models, layout);
      pPl.update(pSim.people.people, 0, pSim.tide.passerelleDeployed, 1);
      pPl.capturePrev();
      pSim.step();
      const pPos = models.get('venice-person')!.geometry.getAttribute('position');
      const bodyVerts: [number, number, number][] = [];
      const seenBv = new Set<string>();
      for (let i = 0; i < pPos.count; i += 1) {
        const vx = pPos.getX(i), vy = pPos.getY(i), vz = pPos.getZ(i);
        const bk = `${Math.round(vx * 50)},${Math.round(vy * 50)},${Math.round(vz * 50)}`;
        if (!seenBv.has(bk)) {
          seenBv.add(bk);
          bodyVerts.push([vx, vy, vz]);
        }
      }
      const brInfo = layout.streets.bridges.map((br) => {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        const hw = br.width * 0.5;
        const paraW = br.style === 'rialto' ? 0.34 : br.style === 'accademia' ? 0.32 : 0.24;
        const outerHW = br.style === 'accademia' ? hw + 0.04 : hw;
        const paraH = br.style === 'rialto' ? 1.25 : br.style === 'accademia' ? 1.26 : 0.94;
        const deckThick = br.style === 'rialto' ? 1.05 : 0.44;
        const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
        const segs =
          br.style === 'rialto'
            ? 16
            : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
              ? 12
              : 6;
        return { br, dx, dy, len, innerHW: hw - paraW, outerHW, paraH, deckThick, baseZ, segs };
      });
      const deckZ = (b: (typeof brInfo)[number], proj: number): number => {
        const u = Math.max(0, Math.min(1, proj / b.len));
        const f = u * b.segs;
        const i0 = Math.min(b.segs - 1, Math.floor(f));
        const a = f - i0;
        return b.baseZ + 0.25 + bridgeArchOffset(i0 / b.segs, b.br.arch) * (1 - a) + bridgeArchOffset((i0 + 1) / b.segs, b.br.arch) * a;
      };
      let parapetPenetrations = 0;
      let deckPenetrations = 0;
      let crossTickOver1mm = 0;
      let rollingRigidSlides = 0;
      let full45sVertJumps = 0;
      let full45sMax1us = 0;
      let full45sFloaters = 0;
      const soleVertIdxs: number[] = [];
      for (let vi = 0; vi < bodyVerts.length; vi += 1) {
        if (bodyVerts[vi][1] <= 0.005) soleVertIdxs.push(vi);
      }
      const prevZPar = new Map<number, number>();
      const CELL = 24;
      const bGrid = new Map<string, (typeof brInfo)[number][]>();
      for (const b of brInfo) {
        const pad = b.outerHW + 1.2;
        const x0 = Math.floor((Math.min(b.br.x0, b.br.x1) - pad) / CELL);
        const x1 = Math.floor((Math.max(b.br.x0, b.br.x1) + pad) / CELL);
        const y0 = Math.floor((Math.min(b.br.y0, b.br.y1) - pad) / CELL);
        const y1 = Math.floor((Math.max(b.br.y0, b.br.y1) + pad) / CELL);
        for (let gx = x0; gx <= x1; gx += 1) {
          for (let gy = y0; gy <= y1; gy += 1) {
            const k = `${gx},${gy}`;
            let arr = bGrid.get(k);
            if (!arr) {
              arr = [];
              bGrid.set(k, arr);
            }
            arr.push(b);
          }
        }
      }
      const m4Par = new THREE.Matrix4();
      const evalParBody = (e: readonly number[], gPhase: number, gAmp: number): Float64Array => {
        const out = new Float64Array(bodyVerts.length * 3);
        const gSin = gAmp > 0.0001 ? Math.sin(gPhase) : 0;
        const gSwing = gSin * 0.44 * gAmp;
        const cL = Math.cos(gSwing);
        const sPos = Math.sin(gSwing);
        const armA = gSwing * 0.72;
        const cA = Math.cos(armA);
        const sAPos = Math.sin(armA);
        for (let vi = 0; vi < bodyVerts.length; vi += 1) {
          const vx = bodyVerts[vi][0];
          const origY = bodyVerts[vi][1];
          let ty = origY;
          let tz = bodyVerts[vi][2];
          if (gAmp > 0.0001) {
            if (origY < 0.80 && Math.abs(vx) > 0.02) {
              const sL = vx < 0 ? sPos : -sPos;
              const dy = origY - 0.80;
              ty = Math.max(0, 0.80 + dy * cL - tz * sL);
              tz = dy * sL + tz * cL;
            } else if (origY >= 0.74 && origY <= 1.32 && Math.abs(vx) > 0.20) {
              const sA = vx < 0 ? -sAPos : sAPos;
              const dy = origY - 1.30;
              ty = 1.30 + dy * cA - tz * sA;
              tz = dy * sA + tz * cA;
            }
            if (origY >= 0.80) ty += Math.abs(gSin) * 0.032 * gAmp;
          }
          out[vi * 3] = e[0] * vx + e[4] * ty + e[8] * tz + e[12];
          out[vi * 3 + 1] = -(e[2] * vx + e[6] * ty + e[10] * tz + e[14]);
          out[vi * 3 + 2] = e[1] * vx + e[5] * ty + e[9] * tz + e[13];
        }
        return out;
      };
      const rollHist = new Map<number, { x: number; y: number; amp: number; walk: boolean }[]>();
      const isWalkPar = (st: string): boolean =>
        st === 'walking' || st === 'porter-to-wharf' || st === 'porter-delivering' || st === 'exiting';
      let prevEndVerts = new Map<number, Float64Array>();
      // Full 60 Hz 45 s replay (all 2,700 frames x all bridges x all 216 body verts, 0.5 mm slab threshold,
      // plus cross-tick 0.999999 -> capturePrev() -> step() -> 0.000001 continuity & rolling 60-frame gait scan, R19!)
      for (let sec = 0; sec < 45; sec += 1) {
        const byIdPar = new Map(pSim.people.people.map((p) => [p.id, p]));
        if (sec > 0) {
          pPl.update(pSim.people.people, sec + 0.000001, pSim.tide.passerelleDeployed, 0.000001);
          for (const pMeshPar of pPl.crowdMeshes) {
            const pStride = pMeshPar.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
            const idsStart = pMeshPar.userData.personIds as number[];
            for (let idxI = 0; idxI < pMeshPar.count; idxI += 1) {
              const pv = prevEndVerts.get(idsStart[idxI]);
              if (!pv) continue;
              pMeshPar.getMatrixAt(idxI, m4Par);
              const cv = evalParBody(m4Par.elements, pStride.getX(idxI), pStride.getY(idxI));
              for (let k = 0; k < cv.length; k += 3) {
                if (Math.hypot(cv[k] - pv[k], cv[k + 1] - pv[k + 1], cv[k + 2] - pv[k + 2]) > 0.001) {
                  crossTickOver1mm += 1;
                  break;
                }
              }
            }
          }
        }
        // Collect EVERY person's steepest > 15 mm 60 Hz frame in this second across ALL 15 silhouettes (R21).
        const secSteepByPid = new Map<number, { sub: number; dz: number }>();
        for (let sub = 0; sub < 60; sub += 1) {
          const alpha = sub / 60;
          pPl.update(pSim.people.people, sec + alpha, pSim.tide.passerelleDeployed, alpha);
          for (const pMeshPar of pPl.crowdMeshes) {
            const pStride = pMeshPar.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
            const idsNow = pMeshPar.userData.personIds as number[];
            for (let idxI = 0; idxI < pMeshPar.count; idxI += 1) {
              const pid = idsNow[idxI];
              pMeshPar.getMatrixAt(idxI, m4Par);
              const e = m4Par.elements;
              const wx0 = e[12], wy0 = -e[14], wz0 = e[13];
              const prevZVal = prevZPar.get(pid);
              if (prevZVal !== undefined) {
                const dzFrame = Math.abs(wz0 - prevZVal);
                if (dzFrame > 0.06) full45sVertJumps += 1;
                if (sub > 0 && dzFrame > 0.015) {
                  const curBest = secSteepByPid.get(pid);
                  if (!curBest || dzFrame > curBest.dz) {
                    secSteepByPid.set(pid, { sub, dz: dzFrame });
                  }
                }
              }
              prevZPar.set(pid, wz0);
              const gPhase = pStride.getX(idxI), gAmp = pStride.getY(idxI);
              const po = byIdPar.get(pid);
              let histArr = rollHist.get(pid);
              if (!histArr) {
                histArr = [];
                rollHist.set(pid, histArr);
              }
              histArr.push({ x: wx0, y: wy0, amp: gAmp, walk: po ? isWalkPar(po.state) : false });
              if (histArr.length > 60) histArr.shift();
              if (histArr.length === 60 && histArr.every((f) => f.walk)) {
                if (Math.hypot(histArr[59].x - histArr[0].x, histArr[59].y - histArr[0].y) > 0.8) {
                  let mA = 0;
                  for (let fi = 0; fi < 60; fi += 1) if (histArr[fi].amp > mA) mA = histArr[fi].amp;
                  if (mA < 0.05) rollingRigidSlides += 1;
                }
              }
              const bList = bGrid.get(`${Math.floor(wx0 / CELL)},${Math.floor(wy0 / CELL)}`);
              let bv: Float64Array | null = null;
              if (wz0 > elevationAt(wx0, wy0) + 0.28) {
                bv = evalParBody(e, gPhase, gAmp);
                let minSoleClr = Infinity;
                for (let si = 0; si < soleVertIdxs.length; si += 1) {
                  const vi = soleVertIdxs[si];
                  const sx = bv[vi * 3];
                  const sy = bv[vi * 3 + 1];
                  const sz = bv[vi * 3 + 2];
                  let surf = elevationAt(sx, sy);
                  if (bList) {
                    for (let bi = 0; bi < bList.length; bi += 1) {
                      const b = bList[bi];
                      const proj = ((sx - b.br.x0) * b.dx + (sy - b.br.y0) * b.dy) / b.len;
                      if (proj < -0.35 || proj > b.len + 0.35) continue;
                      const perp = Math.abs(-(sx - b.br.x0) * b.dy + (sy - b.br.y0) * b.dx) / b.len;
                      if (perp > b.outerHW + 0.20) continue;
                      const dzS = deckZ(b, Math.max(0, Math.min(b.len, proj)));
                      if (dzS > surf) surf = dzS;
                    }
                  }
                  const clr = sz - surf;
                  if (clr < minSoleClr) minSoleClr = clr;
                }
                if (minSoleClr > 0.35) full45sFloaters += 1;
              }
              if (!bList) continue;
              for (let bi = 0; bi < bList.length; bi += 1) {
                const b = bList[bi];
                const projC = ((wx0 - b.br.x0) * b.dx + (wy0 - b.br.y0) * b.dy) / b.len;
                if (projC < -0.7 || projC > b.len + 0.7) continue;
                const perpC = Math.abs(-(wx0 - b.br.x0) * b.dy + (wy0 - b.br.y0) * b.dx) / b.len;
                if (perpC > b.outerHW + 0.7) continue;
                if (!bv) bv = evalParBody(e, gPhase, gAmp);
                let hitP = false;
                let hitD = false;
                for (let vi = 0; vi < bodyVerts.length; vi += 1) {
                  const wx = bv[vi * 3];
                  const wy = bv[vi * 3 + 1];
                  const wz = bv[vi * 3 + 2];
                  const proj = ((wx - b.br.x0) * b.dx + (wy - b.br.y0) * b.dy) / b.len;
                  if (proj <= 0.002 || proj >= b.len - 0.002) continue;
                  const perp = Math.abs(-(wx - b.br.x0) * b.dy + (wy - b.br.y0) * b.dx) / b.len;
                  if (perp >= b.outerHW - 0.002) continue;
                  const dz = deckZ(b, proj);
                  if (perp > b.innerHW + 0.002) {
                    if (wz >= dz - b.deckThick + 0.002 && wz <= dz + b.paraH - 0.002) {
                      hitP = true;
                      break;
                    }
                  } else if (wz >= dz - b.deckThick + 0.002 && wz <= dz - 0.0005) {
                    hitD = true;
                  }
                }
                if (hitP) parapetPenetrations += 1;
                if (hitD) deckPenetrations += 1;
              }
            }
          }
        }
        // Also check the final 59/60 -> 1.0 interval so steepest >15 mm frames at the tick end are never skipped (R22).
        pPl.update(pSim.people.people, sec + 1, pSim.tide.passerelleDeployed, 1);
        for (const pMeshPar of pPl.crowdMeshes) {
          const idsAt1 = pMeshPar.userData.personIds as number[];
          for (let idxI = 0; idxI < pMeshPar.count; idxI += 1) {
            const pid = idsAt1[idxI];
            pMeshPar.getMatrixAt(idxI, m4Par);
            const wz1 = m4Par.elements[13];
            const prevZVal = prevZPar.get(pid);
            if (prevZVal !== undefined) {
              const dzFrame = Math.abs(wz1 - prevZVal);
              if (dzFrame > 0.06) full45sVertJumps += 1;
              if (dzFrame > 0.015) {
                const curBest = secSteepByPid.get(pid);
                if (!curBest || dzFrame > curBest.dz) {
                  secSteepByPid.set(pid, { sub: 60, dz: dzFrame });
                }
              }
            }
            prevZPar.set(pid, wz1);
          }
        }
        for (const [candPid, cand] of secSteepByPid) {
          const zAt = (a: number): number | null => {
            pPl.update(pSim.people.people, sec + a, pSim.tide.passerelleDeployed, a);
            for (const pMeshPar of pPl.crowdMeshes) {
              const idsQ = pMeshPar.userData.personIds as number[];
              const ii = idsQ.indexOf(candPid);
              if (ii >= 0) {
                pMeshPar.getMatrixAt(ii, m4Par);
                return m4Par.elements[13];
              }
            }
            return null;
          };
          let lo = (cand.sub - 1) / 60;
          let hi = cand.sub / 60;
          let zLo = zAt(lo);
          let zHi = zAt(hi);
          if (zLo !== null && zHi !== null) {
            for (let it = 0; it < 14; it += 1) {
              const mid = 0.5 * (lo + hi);
              const zM = zAt(mid);
              if (zM === null) break;
              if (Math.abs(zM - zLo) >= Math.abs(zHi - zM)) {
                hi = mid;
                zHi = zM;
              } else {
                lo = mid;
                zLo = zM;
              }
            }
            const d1us = Math.abs(zHi - zLo);
            if (d1us > full45sMax1us) full45sMax1us = d1us;
          }
        }
        pPl.update(pSim.people.people, sec + 0.999999, pSim.tide.passerelleDeployed, 0.999999);
        prevEndVerts = new Map<number, Float64Array>();
        for (const pMeshPar of pPl.crowdMeshes) {
          const pStride = pMeshPar.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
          const idsEnd = pMeshPar.userData.personIds as number[];
          for (let idxI = 0; idxI < pMeshPar.count; idxI += 1) {
            pMeshPar.getMatrixAt(idxI, m4Par);
            prevEndVerts.set(idsEnd[idxI], evalParBody(m4Par.elements, pStride.getX(idxI), pStride.getY(idxI)));
          }
        }
        pPl.capturePrev();
        pSim.step();
      }
      expect(parapetPenetrations, 'zero animated pedestrian vertices penetrate any solid bridge parapet across all 2,700 frames (R17/R18/R19)').toBe(0);
      expect(deckPenetrations, 'zero animated pedestrian vertices penetrate >0.5 mm into any solid bridge deck slab across all 2,700 frames (R18/R19)').toBe(0);
      expect(crossTickOver1mm, 'zero continuing walkers exceed 1 mm decoded body-vertex step across alpha=0.999999 -> capturePrev() -> step() -> 0.000001 (R19)').toBe(0);
      expect(rollingRigidSlides, 'zero rolling 60-frame walking windows move >0.8 m with maxAmp < 0.05 across 45 s (R19)').toBe(0);
      expect(full45sVertJumps, 'zero pedestrians jump >60 mm in one 60 Hz frame across all 45 s (R20)').toBe(0);
      expect(full45sMax1us, 'steepest vertical motion bisected to 1 us across all 45 s is < 1 mm (R20)').toBeLessThan(0.001);
      expect(full45sFloaters, 'zero pedestrians float with both soles >350 mm above paving/bridge across all 45 s (R20)').toBe(0);
    }

    // 5. R17 whole-class marina timber pier integrity: piers are a dedicated 3D timber mesh with solid 24 cm
    // deck side-skirts (strictly inside y in [0.80, 1.12], independent of pilings!), submerged oak pilings,
    // AND zero outside-corner gaps across ALL separate-path angled OSM pier junctions (including (-445.4, -930.9))!
    const gndCheck = buildGround(layout.land, layout.canals, layout.buildings, layout.streets);
    const piersMesh = gndCheck.group.getObjectByName('venice-timber-piers') as THREE.Mesh;
    const embMesh = gndCheck.group.getObjectByName('venice-embankments') as THREE.Mesh;
    expect(piersMesh, 'dedicated venice-timber-piers 3D mesh exists (R17)').toBeDefined();
    expect((piersMesh.material as THREE.MeshStandardMaterial).map).not.toBe((embMesh.material as THREE.MeshStandardMaterial).map);
    // Work Unit 1 M1: verify full PBR normalMap + roughnessMap wiring on facades, roofs, stone, Ducale, bridges & ground
    const pbrWorld = buildStaticWorld(layout);
    for (const name of [
      'venice-facades',
      'venice-roofs',
      'venice-landmarks-and-stone',
      'venice-palazzo-ducale',
      'venice-bridges',
      'venice-bridge-roofs',
      'venice-islands',
      'venice-surfaces',
      'venice-parks',
      'venice-embankments',
      'venice-timber-piers',
      'acqua-alta-passerelle',
    ]) {
      const msh = pbrWorld.group.getObjectByName(name) as THREE.Mesh | undefined;
      expect(msh, `PBR mesh ${name} exists`).toBeDefined();
      const mat = msh!.material as THREE.MeshStandardMaterial;
      expect(mat, `PBR mesh ${name} uses MeshStandardMaterial`).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect(mat.normalMap, `PBR mesh ${name} has normalMap`).toBeTruthy();
      expect(mat.roughnessMap, `PBR mesh ${name} has roughnessMap`).toBeTruthy();
    }
    pbrWorld.dispose();
    piersMesh.geometry.computeBoundingBox();
    const pBB = piersMesh.geometry.boundingBox!;
    expect(pBB.min.y, 'timber pier oak pilings extend below lagoon waterline (<= -1.5 m, R17)').toBeLessThanOrEqual(-1.5);
    expect(pBB.max.y, 'timber pier bollards rise above deck (>= 1.25 m, R17)').toBeGreaterThanOrEqual(1.25);
    // Direct straight-span deck-thickness check strictly in y in [0.80, 1.12] AND > 1.26 m away from every pier
    // polyline vertex so corner pads cannot mask flattened straight timber spans (R17/R18)!
    const pierVertsXY: [number, number][] = [];
    for (const line of layout.land.piers) {
      for (let k = 0; k < line.length; k += 2) pierVertsXY.push([line[k], line[k + 1]]);
    }
    const pierPos = piersMesh.geometry.getAttribute('position');
    const pierIdx = piersMesh.geometry.getIndex();
    const pierTris = pierIdx ? pierIdx.count / 3 : pierPos.count / 3;
    let pierDeckTopTris = 0;
    let pierDeckSkirtTris = 0;
    let straightSpanSkirtTris = 0;
    for (let t = 0; t < pierTris; t += 1) {
      const i0 = pierIdx ? pierIdx.getX(t * 3) : t * 3;
      const i1 = pierIdx ? pierIdx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = pierIdx ? pierIdx.getX(t * 3 + 2) : t * 3 + 2;
      const y0 = pierPos.getY(i0), y1 = pierPos.getY(i1), y2 = pierPos.getY(i2);
      const minY = Math.min(y0, y1, y2);
      const maxY = Math.max(y0, y1, y2);
      if (minY < 0.80 || maxY > 1.12) continue;
      const x0 = pierPos.getX(i0), z0 = pierPos.getZ(i0);
      const x1 = pierPos.getX(i1), z1 = pierPos.getZ(i1);
      const x2 = pierPos.getX(i2), z2 = pierPos.getZ(i2);
      const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
      const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;
      const fl = Math.hypot(fnx, fny, fnz);
      if (fl < 1e-6) continue;
      const ny = fny / fl;
      if (ny > 0.9 && minY >= 1.07) pierDeckTopTris += 1;
      else if (Math.abs(ny) < 0.1 && minY <= 0.85 && maxY >= 1.07 && maxY - minY >= 0.20) {
        pierDeckSkirtTris += 1;
        const mx = (x0 + x1 + x2) / 3;
        const my = -(z0 + z1 + z2) / 3;
        let nearVertex = false;
        for (let vi = 0; vi < pierVertsXY.length; vi += 1) {
          if (Math.hypot(mx - pierVertsXY[vi][0], my - pierVertsXY[vi][1]) <= 1.26) {
            nearVertex = true;
            break;
          }
        }
        if (!nearVertex) straightSpanSkirtTris += 1;
      }
    }
    expect(pierDeckTopTris, 'timber piers emit upward-facing planked deck top triangles (R17)').toBeGreaterThan(500);
    expect(pierDeckSkirtTris, 'timber piers emit solid >=20 cm vertical deck side-skirt faces (R17)').toBeGreaterThan(500);
    expect(straightSpanSkirtTris, 'straight timber pier spans (outside corner pads) emit solid >=20 cm side-skirts (fails when straight decks are flattened, R18)').toBeGreaterThan(400);
    // Raycast 0.60 m out along the outside-corner bisector of EVERY angled shared-endpoint junction between separate OSM pier paths
    piersMesh.updateMatrixWorld(true);
    const pierEnds: { pi: number; x: number; y: number; dx: number; dy: number }[] = [];
    for (let pi = 0; pi < layout.land.piers.length; pi += 1) {
      const line = layout.land.piers[pi];
      if (line.length < 4) continue;
      const n = line.length / 2;
      const l0 = Math.hypot(line[2] - line[0], line[3] - line[1]) || 1;
      pierEnds.push({ pi, x: line[0], y: line[1], dx: (line[2] - line[0]) / l0, dy: (line[3] - line[1]) / l0 });
      const ax = line[(n - 1) * 2], ay = line[(n - 1) * 2 + 1];
      const bx = line[(n - 2) * 2], by = line[(n - 2) * 2 + 1];
      const l1 = Math.hypot(bx - ax, by - ay) || 1;
      pierEnds.push({ pi, x: ax, y: ay, dx: (bx - ax) / l1, dy: (by - ay) / l1 });
    }
    const pierRc = new THREE.Raycaster();
    const downDir = new THREE.Vector3(0, -1, 0);
    let angledPierJunctions = 0;
    let missedPierJunctions = 0;
    for (let i = 0; i < pierEnds.length; i += 1) {
      for (let j = i + 1; j < pierEnds.length; j += 1) {
        if (pierEnds[i].pi === pierEnds[j].pi) continue;
        if (Math.hypot(pierEnds[i].x - pierEnds[j].x, pierEnds[i].y - pierEnds[j].y) > 0.05) continue;
        const dot = pierEnds[i].dx * pierEnds[j].dx + pierEnds[i].dy * pierEnds[j].dy;
        if (Math.abs(dot) > 0.92) continue;
        const bx = -(pierEnds[i].dx + pierEnds[j].dx);
        const by = -(pierEnds[i].dy + pierEnds[j].dy);
        const bl = Math.hypot(bx, by);
        if (bl < 1e-4) continue;
        angledPierJunctions += 1;
        const qx = pierEnds[i].x + (bx / bl) * 0.60;
        const qy = pierEnds[i].y + (by / bl) * 0.60;
        pierRc.set(new THREE.Vector3(qx, 5, -qy), downDir);
        const hits = pierRc.intersectObject(piersMesh, false);
        if (hits.length === 0 || hits[0].point.y < 1.05) missedPierJunctions += 1;
      }
    }
    expect(angledPierJunctions, 'all separate-path angled OSM pier junctions are audited (R17)').toBeGreaterThanOrEqual(27);
    expect(missedPierJunctions, 'zero outside-corner deck gaps at separate-path angled OSM pier junctions (R17)').toBe(0);

    // 6. R17/R18 whole-class street lamp placement: ZERO rendered lantern globe OR bracket/post vertices sit
    // in open water, inside bridge footprints, OR inside building footprints (catches partial corner intersections)!
    const propsCheck = buildProps(layout.canals, layout.places, layout.land, layout.buildings, layout.streets);
    const globesMesh = propsCheck.group.getObjectByName('venice-lantern-globes') as THREE.Mesh;
    const postsMesh = propsCheck.group.getObjectByName('venice-lantern-posts') as THREE.Mesh;
    const gPos = asEmitted(globesMesh.geometry).getAttribute('position');
    const postPos = asEmitted(postsMesh.geometry).getAttribute('position');
    const bldgBBoxes = layout.buildings.map((b) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < b.poly.length; k += 2) {
        const px = b.poly[k], py = b.poly[k + 1];
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      return { x0, y0, x1, y1, poly: b.poly, holes: b.holes };
    });
    const isInvalidLampPt = (lx: number, ly: number): boolean => {
      const onIsl = layout.land.islands.some(
        (isl) => pointInFlatRing(lx, ly, isl.poly.outer) && !(isl.poly.holes ?? []).some((h) => pointInFlatRing(lx, ly, h)),
      );
      if (!onIsl) return true;
      const inCut = layout.land.canalCutouts.some(
        (c) => pointInFlatRing(lx, ly, c.outer) && !(c.holes ?? []).some((h) => pointInFlatRing(lx, ly, h)),
      );
      if (inCut) return true;
      const onBr = layout.streets.bridges.some((br) => {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy) || 1;
        const proj = ((lx - br.x0) * dx + (ly - br.y0) * dy) / len;
        const perp = Math.abs(-(lx - br.x0) * dy + (ly - br.y0) * dx) / len;
        return proj >= -0.05 && proj <= len + 0.05 && perp <= br.width * 0.5 + 0.05;
      });
      if (onBr) return true;
      return bldgBBoxes.some(
        (b) =>
          lx >= b.x0 &&
          lx <= b.x1 &&
          ly >= b.y0 &&
          ly <= b.y1 &&
          pointInFlatRing(lx, ly, b.poly) &&
          !(b.holes ?? []).some((h) => pointInFlatRing(lx, ly, h)),
      );
    };
    let invalidLampVerts = 0;
    for (let i = 0; i < gPos.count; i += 1) {
      if (isInvalidLampPt(gPos.getX(i), -gPos.getZ(i))) invalidLampVerts += 1;
    }
    // Lamp poles & brackets extend above 3.0 m (wellheads top out at ~2.8 m)
    for (let i = 0; i < postPos.count; i += 1) {
      if (postPos.getY(i) > 3.0 && isInvalidLampPt(postPos.getX(i), -postPos.getZ(i))) invalidLampVerts += 1;
    }
    expect(gPos.count, 'valid dry Venetian street lanterns remain rendered').toBeGreaterThan(240 * 30);
    expect(invalidLampVerts, 'zero rendered lamp globe or bracket vertices enter open water, bridges, or building facades (R17/R18)').toBe(0);

    // 7. R17 whole-class pause-freeze check: constant (animSeconds, interpAlpha) produces bit-for-bit identical
    // pedestrian walking strides, pedestrian matrices, vessel matrices, and bird matrices; paused atmosphere updates
    // (dt = 0) never snap or advance an in-progress fog transition; and main.ts never advances animSeconds or snaps interpAlpha!
    const clearHaze = hazeFor(WEATHER_PRESETS.find((w) => w.id === 'clear')!);
    const caigoHaze = hazeFor(WEATHER_PRESETS.find((w) => w.id === 'caigo')!);
    const midHaze = stepHaze(clearHaze, caigoHaze, 1 / 60, false);
    expect(midHaze, 'running 1 frame toward Caigo advances haze partway').toBeGreaterThan(clearHaze);
    expect(midHaze, 'running 1 frame toward Caigo does not finish haze transition').toBeLessThan(caigoHaze);
    expect(stepHaze(midHaze, caigoHaze, 0, false), 'pausing (dt=0) freezes in-progress fog haze bit-for-bit (R17)').toBe(midHaze);
    expect(stepHaze(clearHaze, caigoHaze, 0, true), 'explicit initial snap initializes weather haze cleanly').toBe(caigoHaze);
    const stageSrc = readFileSync(join(repoRoot, 'src/render/stage.ts'), 'utf8');
    expect(stageSrc, 'stage.ts must not snap haze to target when dt === 0 (R17)').not.toMatch(/dt\s*>\s*0\s*\?\s*dt\s*\*\s*2\.5\s*:\s*1/);
    expect(stageSrc, 'stage.ts lights the city with one sun whose cascades follow the view').toContain('new GroundFitSunShadow(this.camera)');
    expect(stageSrc, 'stage.ts no longer pays for one light per shadow cascade').not.toMatch(/addons\/csm\//);
    expect(stageSrc, 'stage.ts uses AgXToneMapping (M2)').toContain('AgXToneMapping');
    const postSrc = readFileSync(join(repoRoot, 'src/render/post.ts'), 'utf8');
    expect(postSrc, 'post.ts uses DepthStencilFormat DepthTexture so canal-stencil-mask is preserved (M2)').toContain('DepthStencilFormat');
    for (const m of postSrc.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g)) {
      expect(Number(m[1]), `reversed smoothstep(${m[1]}, ${m[2]}) in post.ts`).toBeLessThan(Number(m[2]));
    }
    const birdsCheck = new BirdsLayer();
    salPLayer.update(salSim.people.people, 42.5, salSim.tide.passerelleDeployed, 0.37);
    salVLayer.update(salSim.marine.vessels, salSim.tide.lagoonLevelM, 0, 42.5, 0, 0, undefined, 0.37);
    birdsCheck.update(42.5, 1.0);
    const pMeshC = salPLayer.group.getObjectByName('venice-crowd') as THREE.InstancedMesh;
    const strideCopy = Float32Array.from((pMeshC.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute).array as Float32Array);
    const pMatCopy = Float32Array.from(pMeshC.instanceMatrix.array as Float32Array);
    const bMatCopy = Float32Array.from((birdsCheck.group.children[0] as THREE.InstancedMesh).instanceMatrix.array as Float32Array);
    salPLayer.update(salSim.people.people, 42.5, salSim.tide.passerelleDeployed, 0.37);
    salVLayer.update(salSim.marine.vessels, salSim.tide.lagoonLevelM, 0, 42.5, 0, 0, undefined, 0.37);
    birdsCheck.update(42.5, 1.0);
    expect(Array.from((pMeshC.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute).array as Float32Array)).toEqual(Array.from(strideCopy));
    expect(Array.from(pMeshC.instanceMatrix.array as Float32Array)).toEqual(Array.from(pMatCopy));
    expect(Array.from((birdsCheck.group.children[0] as THREE.InstancedMesh).instanceMatrix.array as Float32Array)).toEqual(Array.from(bMatCopy));
    const mainSrc = readFileSync(join(repoRoot, 'src/app/main.ts'), 'utf8');
    expect(mainSrc, 'main.ts must never advance animSeconds while paused (R17)').not.toMatch(/else\s*\{\s*animSeconds\s*\+=/);
    expect(mainSrc, 'main.ts must never snap interpAlpha to 1 on pause (R17)').not.toMatch(/interpAlpha\s*=\s*speed\s*>\s*0\s*\?.*:\s*1/);
    expect(mainSrc, 'main.ts must report true 1-per-rAF renderedFrames in renderInfo() instead of multi-pass renderer.info.render.frame (M0)').not.toMatch(/frame:\s*stage\.renderer\.info\.render\.frame/);
    expect(mainSrc, 'main.ts must increment renderedFrames once per animation frame (M0)').toMatch(/renderedFrames\s*\+=\s*1/);

    // 8. R22 VesselLayer exact -pi heading wrap parity with MarineSim.sweptHullsOverlap (`angleDiff` maps -pi -> +pi)
    const testV = { ...salSim.marine.vessels[0], x: 0, y: 0, heading: 0, heaveM: 0, pitchRad: 0, rollRad: 0, wakeIntensity: 0, waterSpeedMs: 0 };
    const parityLayer = new VesselLayer(models);
    parityLayer.capturePrev([testV]);
    parityLayer.update([{ ...testV, heading: -Math.PI }], 0, 0, 0, 0, 0, undefined, 0.5);
    const parityMesh = parityLayer.group.getObjectByName(`vessels-${testV.kind}`) as THREE.InstancedMesh;
    const parityMat = new THREE.Matrix4();
    parityMesh.getMatrixAt(0, parityMat);
    // vh = +pi/2 => yaw = vh + pi/2 = pi => local +z maps to -z (elements[10] === -1), NOT +z (+1)
    expect(parityMat.elements[10], 'VesselLayer -pi rotation must sweep +pi matching MarineSim sweptHullsOverlap (R22)').toBeCloseTo(-1, 5);

    // 8b. M3: Verify 3d-maker instanced Venetian street props (ferale lanterns, wellheads, bricole, bollards, urns, benches)
    const propsModels = buildProps(layout.canals, layout.places, layout.land, layout.buildings, layout.streets, models);
    for (const propName of ['venice-lantern-posts', 'venice-wellheads', 'venice-bricole', 'venice-bollards', 'venice-benches-stone', 'venice-olive-urns']) {
      const im = propsModels.group.getObjectByName(propName) as THREE.InstancedMesh | undefined;
      expect(im, `3d-maker prop batch ${propName} exists`).toBeDefined();
      expect(im!.count, `3d-maker prop batch ${propName} has >= 1 valid placement`).toBeGreaterThan(0);
    }
    const bricoleMesh = propsModels.group.getObjectByName('venice-bricole') as THREE.InstancedMesh;
    const brM = new THREE.Matrix4();
    let bricoleOnLand = 0;
    for (let i = 0; i < bricoleMesh.count; i += 1) {
      bricoleMesh.getMatrixAt(i, brM);
      const bx = brM.elements[12];
      const by = -brM.elements[14];
      const onIsl = layout.land.islands.some(
        (isl) => pointInFlatRing(bx, by, isl.poly.outer) && !(isl.poly.holes ?? []).some((h) => pointInFlatRing(bx, by, h)),
      );
      const inCut = layout.land.canalCutouts.some(
        (c) => pointInFlatRing(bx, by, c.outer) && !(c.holes ?? []).some((h) => pointInFlatRing(bx, by, h)),
      );
      if (onIsl && !inCut) bricoleOnLand += 1;
    }
    expect(bricoleOnLand, 'zero lagoon bricole sit on dry island paving (M3)').toBe(0);

    // 8c. M4: Verify 10 Hz live PeopleLayer (stepDt = 0.1 s) gait rate, smooth vertical continuity, and < 12 ms CPU
    const live10Sim = new Sim(layout, { seed: 7, startTime: 11.5 * 3600 });
    live10Sim.warmUp(180);
    const live10Pl = new PeopleLayer(models, layout);
    live10Pl.update(live10Sim.people.people, 0, live10Sim.tide.passerelleDeployed, 1, 0.1);
    const prevZ10 = new Map<number, { frame: number; y: number }>();
    const prevPhase10 = new Map<number, { s: number; ph: number }>();
    const subStartY10 = new Map<number, number>();
    const subMaxDy10 = new Map<number, number>();
    const cpu10Ms: number[] = [];
    let maxPhaseDelta10 = 0;
    let maxFlatDy10 = 0;
    let maxAllDy10 = 0;
    let frame10 = 0;
    const m10 = new THREE.Matrix4();
    for (const pm of live10Pl.crowdMeshes) {
      const ids = pm.userData.personIds as number[];
      for (let ii = 0; ii < pm.count; ii += 1) {
        pm.getMatrixAt(ii, m10);
        prevZ10.set(ids[ii], { frame: 0, y: m10.elements[13] });
      }
    }
    for (let s10 = 0; s10 < 30; s10 += 1) {
      subStartY10.clear();
      subMaxDy10.clear();
      for (const [pid, rec] of prevZ10) {
        if (rec.frame === frame10) subStartY10.set(pid, rec.y);
      }
      live10Pl.capturePrev();
      live10Sim.stepMove();
      const t0 = performance.now();
      for (let f = 1; f <= 6; f += 1) {
        frame10 += 1;
        const a = f / 6;
        live10Pl.update(live10Sim.people.people, (s10 + a) * 0.1, live10Sim.tide.passerelleDeployed, a, 0.1);
        for (const pm of live10Pl.crowdMeshes) {
          const ids = pm.userData.personIds as number[];
          const str = pm.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute;
          for (let ii = 0; ii < pm.count; ii += 1) {
            const pid = ids[ii];
            pm.getMatrixAt(ii, m10);
            const yNow = m10.elements[13];
            const prev = prevZ10.get(pid);
            if (prev !== undefined && prev.frame === frame10 - 1) {
              const dy = Math.abs(yNow - prev.y);
              if (dy > (subMaxDy10.get(pid) ?? 0)) subMaxDy10.set(pid, dy);
              if (dy > maxAllDy10) maxAllDy10 = dy;
            }
            prevZ10.set(pid, { frame: frame10, y: yNow });
            if (f === 6) {
              const sy0 = subStartY10.get(pid);
              const smd = subMaxDy10.get(pid) ?? 0;
              if (sy0 !== undefined && Math.abs(yNow - sy0) <= 0.20 && smd > maxFlatDy10) maxFlatDy10 = smd;
              if (str.getY(ii) > 0.1) {
                const ph = str.getX(ii);
                const prevPh = prevPhase10.get(pid);
                if (prevPh !== undefined && prevPh.s === s10 - 1) {
                  const dph = Math.abs((((ph - prevPh.ph) % (Math.PI * 2)) + Math.PI * 3) % (Math.PI * 2) - Math.PI);
                  if (dph > maxPhaseDelta10) maxPhaseDelta10 = dph;
                }
                prevPhase10.set(pid, { s: s10, ph });
              }
            }
          }
        }
      }
      cpu10Ms.push((performance.now() - t0) / 6);
    }
    cpu10Ms.sort((a, b) => a - b);
    expect(maxPhaseDelta10, '10 Hz stride phase advances ~0.6-0.9 rad per 0.1 s sub-step, never 6.7 rad (M4)').toBeGreaterThan(0.35);
    expect(maxPhaseDelta10, '10 Hz stride phase stays realistic (< 1.2 rad per 0.1 s sub-step, M4)').toBeLessThan(1.2);
    expect(maxFlatDy10, 'zero > 90 mm single-frame vertical jumps on non-abutment 10 Hz sub-steps (M4)').toBeLessThanOrEqual(0.09);
    expect(maxAllDy10, 'bridge abutment 0.1 s descents spread smoothly across 6 frames (<= 220 mm/frame, M4)').toBeLessThanOrEqual(0.22);
    expect(cpu10Ms[15], '10 Hz live PeopleLayer.update median < 12 ms/frame (M4)').toBeLessThan(12);

    for (const m of models.values()) m.geometry.dispose();
  });
});
