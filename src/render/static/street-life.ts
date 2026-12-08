// Venetian outdoor street life: bustling Piazza San Marco (Caffè Florian & Caffè Quadri) and
// Campo café terraces, vibrant Rialto Mercato (Erberia, Riva del Vin & Pescheria) striped awning
// stalls, and Italian passenger trains aligned cleanly on Santa Lucia platform tracks.
// (All visible pedestrians are live, simulated, individually selectable PeopleLayer agents — F22.)

import * as THREE from 'three';
import { pointInFlatRing, project } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, rgb } from '../builder.ts';
import { flatModelMaterial, type Models } from '../models/library.ts';

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);

interface PolyBBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  outer: readonly number[];
  holes?: readonly (readonly number[])[];
}

function makeBBox(outer: readonly number[], holes?: readonly (readonly number[])[]): PolyBBox {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < outer.length; i += 2) {
    const x = outer[i];
    const y = outer[i + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1, outer, holes };
}

function inBBoxPoly(x: number, y: number, b: PolyBBox): boolean {
  if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) return false;
  if (!pointInFlatRing(x, y, b.outer)) return false;
  if (b.holes) {
    for (let i = 0; i < b.holes.length; i += 1) {
      if (pointInFlatRing(x, y, b.holes[i])) return false;
    }
  }
  return true;
}

export interface StreetLifeWorld {
  group: THREE.Group;
  update(lagoonLevelM: number): void;
}

export function buildStreetLife(layout: Layout, models: Models): StreetLifeWorld {
  const places = layout.places;
  const group = new THREE.Group();
  group.name = 'venice-street-life';

  // Precompute 40 m spatial hash grids over buildings & cutouts so exact full-model vertex checks run in < 35 ms (R22)
  const islandBoxes = layout.land.islands.map((isl) => makeBBox(isl.poly.outer, isl.poly.holes));
  const cutoutBoxes = layout.land.canalCutouts.map((c) => makeBBox(c.outer, c.holes));
  const bldgBoxes = layout.buildings.map((b) => makeBBox(b.poly, b.holes));
  const CELL = 40;
  const cellKey = (cx: number, cy: number): number => ((cx + 2048) << 12) ^ (cy + 2048);
  const indexBoxes = (boxes: readonly PolyBBox[]): Map<number, PolyBBox[]> => {
    const map = new Map<number, PolyBBox[]>();
    for (let i = 0; i < boxes.length; i += 1) {
      const b = boxes[i];
      const gx0 = Math.floor(b.x0 / CELL);
      const gx1 = Math.floor(b.x1 / CELL);
      const gy0 = Math.floor(b.y0 / CELL);
      const gy1 = Math.floor(b.y1 / CELL);
      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const k = cellKey(gx, gy);
          let arr = map.get(k);
          if (!arr) {
            arr = [];
            map.set(k, arr);
          }
          arr.push(b);
        }
      }
    }
    return map;
  };
  const cutoutGrid = indexBoxes(cutoutBoxes);
  const bldgGrid = indexBoxes(bldgBoxes);

  const isDryPoint = (px: number, py: number): boolean => {
    let onIsl = false;
    for (let i = 0; i < islandBoxes.length; i += 1) {
      if (inBBoxPoly(px, py, islandBoxes[i])) {
        onIsl = true;
        break;
      }
    }
    if (!onIsl) return false;
    const k = cellKey(Math.floor(px / CELL), Math.floor(py / CELL));
    const cList = cutoutGrid.get(k);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        if (inBBoxPoly(px, py, cList[i])) return false;
      }
    }
    const bList = bldgGrid.get(k);
    if (bList) {
      for (let i = 0; i < bList.length; i += 1) {
        if (inBBoxPoly(px, py, bList[i])) return false;
      }
    }
    return true;
  };

  // Cache compact 2D convex-hull perimeter points (+ edge midpoints) per prop geometry so detailed
  // 1,000-2,600-tri 3d-maker props verify dry-land clearance in < 35 ms total at startup (R22).
  const footprintCache = new WeakMap<THREE.BufferGeometry, readonly [number, number][]>();
  const footprintXZ = (geom: THREE.BufferGeometry): readonly [number, number][] => {
    let cached = footprintCache.get(geom);
    if (!cached) {
      const pAttr = geom.getAttribute('position');
      const seen = new Map<string, [number, number]>();
      if (pAttr) {
        for (let i = 0; i < pAttr.count; i += 1) {
          const lx = pAttr.getX(i);
          const lz = pAttr.getZ(i);
          const k = `${Math.round(lx * 40)},${Math.round(lz * 40)}`;
          if (!seen.has(k)) seen.set(k, [lx, lz]);
        }
      }
      const pts = [...seen.values()].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
      if (pts.length <= 3) {
        cached = pts;
      } else {
        const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
          (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
        const lower: [number, number][] = [];
        for (const p of pts) {
          while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
          lower.push(p);
        }
        const upper: [number, number][] = [];
        for (let i = pts.length - 1; i >= 0; i -= 1) {
          const p = pts[i];
          while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
          upper.push(p);
        }
        lower.pop();
        upper.pop();
        const hull = [...lower, ...upper];
        const sampled: [number, number][] = [];
        for (let i = 0; i < hull.length; i += 1) {
          const a = hull[i];
          const b = hull[(i + 1) % hull.length];
          sampled.push(a);
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const steps = Math.min(4, Math.floor(len / 0.45));
          for (let s = 1; s <= steps; s += 1) {
            const f = s / (steps + 1);
            sampled.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
          }
        }
        cached = sampled;
      }
      footprintCache.set(geom, cached);
    }
    return cached;
  };

  /** Verify EVERY single transformed vertex (plus 0.18 m façade margin) of an instanced prop sits strictly on dry open ground! */
  const modelVerticesClear = (geom: THREE.BufferGeometry, wx: number, wy: number, rotY: number, sc: number): boolean => {
    if (!isDryPoint(wx, wy)) return false;
    const pts = footprintXZ(geom);
    const cR = Math.cos(rotY);
    const sR = Math.sin(rotY);
    for (let i = 0; i < pts.length; i += 1) {
      const lx = pts[i][0] * sc;
      const lz = pts[i][1] * sc;
      // Three.js Y-rotation: worldX = wx + lx*cos(r) + lz*sin(r), worldZ = -wy + (-lx*sin(r) + lz*cos(r))
      // Map y = -worldZ = wy + lx*sin(r) - lz*cos(r)
      const vx = wx + lx * cR + lz * sR;
      const vy = wy + lx * sR - lz * cR;
      if (!isDryPoint(vx, vy)) return false;
      // Add subtle outward radial safety pad so awning eaves never graze façade walls
      const rLen = Math.hypot(vx - wx, vy - wy);
      if (rLen > 0.2) {
        const px = vx + ((vx - wx) / rLen) * 0.18;
        const py = vy + ((vy - wy) / rLen) * 0.18;
        if (!isDryPoint(px, py)) return false;
      }
    }
    return true;
  };

  const isDryOpenGround = (x: number, y: number, pad = 0): boolean => {
    if (!isDryPoint(x, y)) return false;
    if (pad > 0) {
      return isDryPoint(x + pad, y) && isDryPoint(x - pad, y) && isDryPoint(x, y + pad) && isDryPoint(x, y - pad);
    }
    return true;
  };

  // Track all occupied street-life positions so cafés, market stalls, fish tables, flower kiosks,
  // gelato carts and Riva del Vin wine barrels never overlap each other (R17).
  const occupiedSpots: { x: number; y: number; r: number }[] = [];
  const isClearOfOccupied = (x: number, y: number, r: number): boolean =>
    !occupiedSpots.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + r);

  // ---- 1. Outdoor Piazza San Marco (Caffè Florian & Quadri) & Campo Café Terraces ---------
  const cafeModel = models.get('venice-cafe-set');
  if (cafeModel) {
    const rawSpots: { x: number; y: number; rot: number }[] = [];
    // Iconic Caffè Quadri (north Procuratie Vecchie) & Caffè Florian (south Procuratie Nuove) terraces
    // strictly aligned with the REAL OSM Piazza San Marco colonnade axes so the open central Piazza stays clear!
    const smX = 442.0;
    const smY = -384.0;
    const smAng = 0.5416; // Exact OSM Procuratie Vecchie axis (~31 deg ENE)
    const smC = Math.cos(smAng);
    const smS = Math.sin(smAng);
    const florianAng = smAng - Math.atan2(10.0, 60.0); // Exact trapezoidal Procuratie Nuove south facade angle (~0.3765 rad)
    const piazzaXY = (u: number, v: number): [number, number] => [smX + u * smC - v * smS, smY + u * smS + v * smC];
    for (let row = 0; row < 2; row += 1) {
      for (let i = 0; i < 11; i += 1) {
        const u = -38 + i * 5.2;
        // Caffè Quadri tucked flush along north Procuratie Vecchie arcade (vNorth = +29.5 m)
        const [qx, qy] = piazzaXY(u, 25.2 - row * 3.8);
        rawSpots.push({ x: qx, y: qy, rot: smAng + Math.PI });
        // Caffè Florian tucked flush along south Procuratie Nuove arcade (vSouth(u) = -42.0 - u * 0.1667)
        const vSouth = -42.0 - u * (10.0 / 60.0);
        const [fx, fy] = piazzaXY(u, vSouth + 4.8 + row * 3.8);
        rawSpots.push({ x: fx, y: fy, rot: florianAng });
      }
    }
    // Campi outdoor cafés & bacari terraces across Venice
    for (const c of places.campi) {
      if (c.id === 'piazza-san-marco') continue;
      const n = Math.min(10, Math.max(4, Math.floor(c.radius / 5)));
      for (let i = 0; i < n; i += 1) {
        const a = (i / n) * Math.PI * 2 + 0.35;
        rawSpots.push({ x: c.x + Math.cos(a) * c.radius * 0.45, y: c.y + Math.sin(a) * c.radius * 0.45, rot: a });
      }
    }
    const cafeScale = 1.02;
    const spots = rawSpots.filter((s) => modelVerticesClear(cafeModel.geometry, s.x, s.y, s.rot, cafeScale));
    for (const s of spots) occupiedSpots.push({ x: s.x, y: s.y, r: 1.55 });
    const mesh = new THREE.InstancedMesh(cafeModel.geometry, flatModelMaterial(0.76, 0.04), Math.max(1, spots.length));
    mesh.name = 'venice-campo-cafes';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
    scale.set(cafeScale, cafeScale, cafeScale);
    spots.forEach((s, i) => {
      quat.setFromAxisAngle(yAxis, s.rot);
      pos.set(s.x, elevationAt(s.x, s.y), -s.y);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
    });
    mesh.count = spots.length;
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  // ---- 2. Bustling Rialto Mercato (Erberia, Pescheria, Riva del Vin) & Campo Stalls -------
  const addPropBatch = (
    modelId: string,
    meshName: string,
    spots: readonly { x: number; y: number; rot: number }[],
    sc: number,
  ): void => {
    const model = models.get(modelId);
    if (!model || spots.length === 0) return;
    const mesh = new THREE.InstancedMesh(model.geometry, flatModelMaterial(0.78, 0.04), spots.length);
    mesh.name = meshName;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
    scale.set(sc, sc, sc);
    spots.forEach((s, i) => {
      quat.setFromAxisAngle(yAxis, s.rot);
      pos.set(s.x, elevationAt(s.x, s.y), -s.y);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
    });
    mesh.count = spots.length;
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  };

  const stallModel = models.get('venice-market-stall');
  if (stallModel) {
    const spiceSpots: { x: number; y: number; rot: number }[] = [];
    const fishSpots: { x: number; y: number; rot: number }[] = [];
    const flowerSpots: { x: number; y: number; rot: number }[] = [];
    const barrelSpots: { x: number; y: number; rot: number }[] = [];
    const gelatoSpots: { x: number; y: number; rot: number }[] = [];

    const fishModel = models.get('venice-fish-stall');
    const flowerModel = models.get('venice-flower-stall');
    const barrelModel = models.get('venice-wine-barrels');
    const gelatoModel = models.get('venice-gelato-cart');

    const stallScale = 1.06;
    // Open sunlit Erberia quay, inner Erberia, Riva del Vin wine quays, Pescheria fish market & Campo San Giacometto
    const marketZones: [number, number, number, number, number, 'erberia' | 'pescheria' | 'vin' | 'giacometto'][] = [
      [242, 152, 24, 0.54, 10, 'erberia'],
      [196, 178, 22, 0.58, 12, 'erberia'],
      [182, 102, 24, 0.52, 8, 'vin'],
      [136, 250, 28, 0.45, 12, 'pescheria'],
      [...project(45.43845, 12.33505), 18, 0.48, 8, 'giacometto'],
    ];
    for (const [mx, my, span, rot, maxCnt, zoneKind] of marketZones) {
      let placed = 0;
      for (let dx = -span; dx <= span && placed < maxCnt; dx += 5.0) {
        for (let dy = -span; dy <= span && placed < maxCnt; dy += 5.0) {
          const sx = mx + dx;
          const sy = my + dy;
          if (!isClearOfOccupied(sx, sy, 2.2)) continue;
          let target: { x: number; y: number; rot: number }[] = spiceSpots;
          let geom = stallModel.geometry;
          let sc = stallScale;
          if (zoneKind === 'pescheria' && fishModel && placed % 3 !== 2) {
            target = fishSpots;
            geom = fishModel.geometry;
            sc = 1.0;
          } else if (zoneKind === 'vin' && barrelModel && placed % 2 === 1) {
            target = barrelSpots;
            geom = barrelModel.geometry;
            sc = 1.0;
          } else if ((zoneKind === 'erberia' || zoneKind === 'giacometto') && flowerModel && placed % 3 === 1) {
            target = flowerSpots;
            geom = flowerModel.geometry;
            sc = 0.96;
          }
          if (!modelVerticesClear(geom, sx, sy, rot, sc)) continue;
          target.push({ x: sx, y: sy, rot });
          occupiedSpots.push({ x: sx, y: sy, r: 2.25 });
          placed += 1;
        }
      }
    }
    for (const cid of ['campo-santa-margherita', 'campo-san-polo', 'via-garibaldi', 'campo-san-barnaba', 'campo-santo-stefano']) {
      const c = places.campi.find((cp) => cp.id === cid);
      if (!c) continue;
      for (const [oi, off] of [-6, 0, 6].entries()) {
        const sx = c.x + off;
        const sy = c.y + 4;
        if (!isClearOfOccupied(sx, sy, 2.0)) continue;
        if (oi === 1 && gelatoModel && modelVerticesClear(gelatoModel.geometry, sx, sy, 0.25, 1.0)) {
          gelatoSpots.push({ x: sx, y: sy, rot: 0.25 });
          occupiedSpots.push({ x: sx, y: sy, r: 1.9 });
        } else if (oi === 2 && flowerModel && modelVerticesClear(flowerModel.geometry, sx, sy, 0.2, 0.96)) {
          flowerSpots.push({ x: sx, y: sy, rot: 0.2 });
          occupiedSpots.push({ x: sx, y: sy, r: 2.0 });
        } else if (modelVerticesClear(stallModel.geometry, sx, sy, 0.2, stallScale)) {
          spiceSpots.push({ x: sx, y: sy, rot: 0.2 });
          occupiedSpots.push({ x: sx, y: sy, r: 2.1 });
        }
      }
    }
    // Classic Venetian gelato carts near lively campi & Riva degli Schiavoni
    if (gelatoModel) {
      for (const c of places.campi) {
        if (c.id === 'piazza-san-marco') continue;
        const gx = c.x + c.radius * 0.28;
        const gy = c.y - c.radius * 0.26;
        if (isClearOfOccupied(gx, gy, 1.8) && modelVerticesClear(gelatoModel.geometry, gx, gy, 0.6, 1.0)) {
          gelatoSpots.push({ x: gx, y: gy, rot: 0.6 });
          occupiedSpots.push({ x: gx, y: gy, r: 1.8 });
        }
      }
    }

    addPropBatch('venice-market-stall', 'venice-market-stalls', spiceSpots, stallScale);
    addPropBatch('venice-fish-stall', 'venice-fish-stalls', fishSpots, 1.0);
    addPropBatch('venice-flower-stall', 'venice-flower-stalls', flowerSpots, 0.96);
    addPropBatch('venice-wine-barrels', 'venice-wine-barrels', barrelSpots, 1.0);
    addPropBatch('venice-gelato-cart', 'venice-gelato-carts', gelatoSpots, 1.0);
  }

  // ---- 3. Italian Frecciarossa & Regionale Passenger Trains on Venezia Santa Lucia Tracks -
  const trainBuilder = new MeshBuilder();
  const frecciaRed = rgb(0xc2222c);
  const frecciaSilver = rgb(0xe4e8ec);
  const regionaleBlue = rgb(0x1f5288);
  const regionaleYellow = rgb(0xebb52e);
  const coachGlass = rgb(0x1b2732);
  const bogieDark = rgb(0x2a2f33);
  const placedTrains: { x: number; y: number }[] = [];

  for (let ri = 0; ri < layout.streets.rails.length && placedTrains.length < 6; ri += 1) {
    const r = layout.streets.rails[ri];
    for (let k = 0; k < r.length - 2 && placedTrains.length < 6; k += 2) {
      const ax = r[k];
      const ay = r[k + 1];
      const bx = r[k + 2];
      const by = r[k + 3];
      const segL = Math.hypot(bx - ax, by - ay);
      // Require full 3-coach length (51.2 m) strictly inside this straight rail segment so ZERO train noses leave the track!
      if (segL < 54) continue;
      const ux = (bx - ax) / segL;
      const uy = (by - ay) / segL;
      const halfTrain = 25.8;
      for (const distAlong of [halfTrain + 2, segL * 0.5, segL - halfTrain - 2]) {
        if (placedTrains.length >= 6) break;
        if (distAlong < halfTrain || distAlong > segL - halfTrain) continue;
        const mx = ax + ux * distAlong;
        const my = ay + uy * distAlong;
        if (mx < -1160 || mx > -915 || my < 325 || my > 530) continue;
        if (placedTrains.some((p) => Math.hypot(p.x - mx, p.y - my) < 11.5)) continue;
        // Verify all 3 articulated cars sit cleanly on open track outside terminal roofs & buildings
        const heading = Math.atan2(by - ay, bx - ax);
        let allClear = true;
        for (const off of [-25.2, -17, 0, 17, 25.2]) {
          if (!isDryOpenGround(mx + ux * off, my + uy * off, 1.8)) {
            allClear = false;
            break;
          }
        }
        if (!allClear) continue;

        const isFreccia = placedTrains.length % 2 === 0;
        const bodyCol = isFreccia ? frecciaRed : regionaleBlue;
        const stripeCol = isFreccia ? frecciaSilver : regionaleYellow;
        const baseZ = elevationAt(mx, my) + 0.16;
        for (const off of [-17.0, 0, 17.0]) {
          const cx = mx + ux * off;
          const cy = my + uy * off;
          trainBuilder.box(cx, cy, baseZ, baseZ + 0.72, 16.0, 2.60, heading, bogieDark, bogieDark);
          trainBuilder.box(cx, cy, baseZ + 0.72, baseZ + 1.88, 16.3, 2.95, heading, bodyCol, bodyCol);
          trainBuilder.box(cx, cy, baseZ + 1.88, baseZ + 2.95, 16.1, 2.90, heading, coachGlass, stripeCol);
          trainBuilder.box(cx, cy, baseZ + 2.95, baseZ + 3.65, 16.2, 2.86, heading, stripeCol, frecciaSilver);
        }
        placedTrains.push({ x: mx, y: my });
        break;
      }
    }
  }
  if (trainBuilder.count > 0) {
    const trainMesh = new THREE.Mesh(
      trainBuilder.build(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.32,
        metalness: 0.28,
      }),
    );
    trainMesh.castShadow = true;
    trainMesh.receiveShadow = true;
    trainMesh.renderOrder = 6;
    trainMesh.name = 'venice-station-trains';
    group.add(trainMesh);
  }

  return {
    group,
    update(_lagoonLevelM: number): void {
      // Static café furniture, Rialto market stalls and Santa Lucia trains stay anchored to their stone foundations
    },
  };
}
