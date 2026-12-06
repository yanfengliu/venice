// Venetian outdoor street life: bustling Piazza San Marco (Caffè Florian & Caffè Quadri) and
// Campo café terraces, vibrant Rialto Mercato (Erberia, Riva del Vin & Pescheria) striped awning
// stalls, ambient seated café patrons & market shoppers, and Italian passenger trains at Santa Lucia.

import * as THREE from 'three';
import { pointInFlatRing, project } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, rgb } from '../builder.ts';
import { flatModelMaterial, paintedSlotMaterial, type Models } from '../models/library.ts';

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);
const tmpCol = new THREE.Color();

const AMBIENT_OUTFITS = [
  0x243447, 0xf2eadf, 0xc85a3a, 0x385e46, 0xd8a138, 0x7c333f, 0x3b6c8c, 0x5c4738,
  0xe4d4bd, 0x2f4f5c, 0xb84a45, 0x4b6e58, 0xc97b52, 0x344459, 0x8a6d52, 0xdfb868,
];

function hash1(n: number): number {
  let h = Math.imul(n | 0, 2654435761);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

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
  const ambientPeople: { x: number; y: number; rot: number; outfit: number }[] = [];
  let ambientMesh: THREE.InstancedMesh | null = null;

  // Precompute AABBs once so dry open-ground checks run in < 12 ms total instead of 5 seconds (R22)
  const islandBoxes = layout.land.islands.map((isl) => makeBBox(isl.poly.outer, isl.poly.holes));
  const cutoutBoxes = layout.land.canalCutouts.map((c) => makeBBox(c.outer, c.holes));
  const bldgBoxes = layout.buildings.map((b) => makeBBox(b.poly, b.holes));

  const isDryPoint = (px: number, py: number): boolean => {
    let onIsl = false;
    for (let i = 0; i < islandBoxes.length; i += 1) {
      if (inBBoxPoly(px, py, islandBoxes[i])) {
        onIsl = true;
        break;
      }
    }
    if (!onIsl) return false;
    for (let i = 0; i < cutoutBoxes.length; i += 1) {
      if (inBBoxPoly(px, py, cutoutBoxes[i])) return false;
    }
    for (let i = 0; i < bldgBoxes.length; i += 1) {
      if (inBBoxPoly(px, py, bldgBoxes[i])) return false;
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

  // ---- 1. Outdoor Piazza San Marco (Caffè Florian & Quadri) & Campo Café Terraces ---------
  const cafeModel = models.get('venice-cafe-set');
  if (cafeModel) {
    const rawSpots: { x: number; y: number; rot: number }[] = [];
    // Iconic Caffè Florian (south Procuratie Nuove) & Caffè Quadri (north Procuratie Vecchie) double-row terraces
    const [flX, flY] = project(45.43402, 12.3379);
    const [quX, quY] = project(45.43440, 12.3380);
    for (let row = 0; row < 2; row += 1) {
      for (let i = 0; i < 14; i += 1) {
        rawSpots.push({ x: flX - 42 + i * 6.0, y: flY + 5.5 + row * 5.2, rot: 0.07 });
        rawSpots.push({ x: quX - 40 + i * 6.0, y: quY - 5.5 - row * 5.2, rot: Math.PI + 0.07 });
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
    const spots = rawSpots.filter((s) => isDryOpenGround(s.x, s.y, 1.3));
    const mesh = new THREE.InstancedMesh(cafeModel.geometry, flatModelMaterial(0.76, 0.04), Math.max(1, spots.length));
    mesh.name = 'venice-campo-cafes';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
    spots.forEach((s, i) => {
      quat.setFromAxisAngle(yAxis, s.rot);
      pos.set(s.x, elevationAt(s.x, s.y), -s.y);
      scale.set(1.14, 1.14, 1.14);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
      for (let p = 0; p < 2; p += 1) {
        const ang = s.rot + p * Math.PI + (hash1(i * 17 + p) - 0.5) * 0.8;
        const px = s.x + Math.cos(ang) * 1.45;
        const py = s.y + Math.sin(ang) * 1.45;
        if (isDryOpenGround(px, py, 0.5)) {
          ambientPeople.push({ x: px, y: py, rot: ang + Math.PI, outfit: (i * 3 + p * 5) % AMBIENT_OUTFITS.length });
        }
      }
    });
    mesh.count = spots.length;
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  // ---- 2. Bustling Rialto Mercato (Erberia Waterfront, Riva del Vin & Pescheria) Stalls ---
  const stallModel = models.get('venice-market-stall');
  if (stallModel) {
    const rawStalls: { x: number; y: number; rot: number }[] = [];
    // Open sunlit Erberia quay directly beside Rialto Mercato pontoon + Riva del Vin + Pescheria + San Giacometto
    const marketZones: [number, number, number, number, number][] = [
      [242, 152, 24, 0.54, 10], // Foreground sunlit Erberia waterfront quay right beside Rialto Mercato pontoon!
      [196, 178, 22, 0.58, 12], // Inner Erberia market square
      [182, 102, 24, 0.52, 8],  // Riva del Vin approach near Ponte di Rialto
      [136, 250, 28, 0.45, 12], // Campo della Pescaria fish market plaza
      [...project(45.43845, 12.33505), 18, 0.48, 8], // Campo San Giacometto
    ];
    for (const [mx, my, span, rot, maxCnt] of marketZones) {
      let placed = 0;
      for (let dx = -span; dx <= span && placed < maxCnt; dx += 5.0) {
        for (let dy = -span; dy <= span && placed < maxCnt; dy += 5.0) {
          const sx = mx + dx;
          const sy = my + dy;
          if (!isDryOpenGround(sx, sy, 1.8)) continue;
          if (rawStalls.some((p) => Math.hypot(p.x - sx, p.y - sy) < 4.6)) continue;
          rawStalls.push({ x: sx, y: sy, rot });
          placed += 1;
        }
      }
    }
    for (const cid of ['campo-santa-margherita', 'campo-san-polo', 'via-garibaldi', 'campo-san-barnaba']) {
      const c = places.campi.find((cp) => cp.id === cid);
      if (c) {
        for (const off of [-6, 0, 6]) {
          if (isDryOpenGround(c.x + off, c.y + 4, 1.8)) {
            rawStalls.push({ x: c.x + off, y: c.y + 4, rot: 0.2 });
          }
        }
      }
    }
    const stalls = rawStalls.filter((s) => isDryOpenGround(s.x, s.y, 1.5));
    const mesh = new THREE.InstancedMesh(stallModel.geometry, flatModelMaterial(0.80, 0.04), Math.max(1, stalls.length));
    mesh.name = 'venice-market-stalls';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
    scale.set(1.20, 1.20, 1.20);
    stalls.forEach((s, i) => {
      quat.setFromAxisAngle(yAxis, s.rot);
      pos.set(s.x, elevationAt(s.x, s.y), -s.y);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
      for (let k = 0; k < 3; k += 1) {
        const ang = s.rot + (k === 0 ? -Math.PI * 0.5 : Math.PI * 0.5 + (k - 1.5) * 0.7);
        const dist = k === 0 ? 1.55 : 2.4;
        const px = s.x + Math.cos(ang) * dist;
        const py = s.y + Math.sin(ang) * dist;
        if (isDryOpenGround(px, py, 0.55)) {
          ambientPeople.push({
            x: px,
            y: py,
            rot: k === 0 ? s.rot + Math.PI * 0.5 : s.rot - Math.PI * 0.5,
            outfit: k === 0 ? 12 : (i * 5 + k * 7) % AMBIENT_OUTFITS.length,
          });
        }
      }
    });
    mesh.count = stalls.length;
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  // ---- 3. Ambient Piazza San Marco & Piazzetta Strolling / Gathering Visitors -------------
  const [smX, smY] = project(45.43415, 12.33815);
  for (let i = 0; i < 70; i += 1) {
    const px = smX + (hash1(i * 41 + 3) - 0.45) * 115;
    const py = smY + (hash1(i * 67 + 9) - 0.50) * 58;
    if (!isDryOpenGround(px, py, 0.8)) continue;
    ambientPeople.push({ x: px, y: py, rot: hash1(i * 89) * Math.PI * 2, outfit: i % AMBIENT_OUTFITS.length });
  }
  const personModel = models.get('venice-person');
  if (personModel && ambientPeople.length > 0) {
    const mesh = new THREE.InstancedMesh(personModel.geometry, paintedSlotMaterial(2), ambientPeople.length);
    mesh.name = 'venice-ambient-visitors';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
    scale.set(1.16, 1.16, 1.16);
    ambientPeople.forEach((ap, i) => {
      quat.setFromAxisAngle(yAxis, ap.rot);
      pos.set(ap.x, elevationAt(ap.x, ap.y), -ap.y);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
      mesh.setColorAt(i, tmpCol.setHex(AMBIENT_OUTFITS[ap.outfit % AMBIENT_OUTFITS.length]));
    });
    mesh.count = ambientPeople.length;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    ambientMesh = mesh;
    group.add(mesh);
  }

  // ---- 4. Italian Frecciarossa & Regionale Passenger Trains at Venezia Santa Lucia --------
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
      if (segL < 45) continue;
      // Sample along open-air Santa Lucia platform tracks right inside the visible terminal yard
      const ux = (bx - ax) / segL;
      const uy = (by - ay) / segL;
      for (const frac of [0.22, 0.45, 0.68]) {
        if (placedTrains.length >= 6) break;
        const mx = ax + (bx - ax) * frac;
        const my = ay + (by - ay) * frac;
        if (mx < -1160 || mx > -915 || my < 325 || my > 530) continue;
        if (placedTrains.some((p) => Math.hypot(p.x - mx, p.y - my) < 11.5)) continue;
        if (!isDryOpenGround(mx, my, 2.0)) continue;
        // Verify all 3 articulated cars sit cleanly on open track outside terminal roofs
        const heading = Math.atan2(by - ay, bx - ax);
        let allClear = true;
        for (const off of [-17, 0, 17]) {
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
    update(lagoonLevelM: number): void {
      if (ambientMesh) ambientMesh.visible = lagoonLevelM < 0.86;
    },
  };
}
