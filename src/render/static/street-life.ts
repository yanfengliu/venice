// Venetian outdoor street life: Piazza San Marco & Campo café parasols/tables and Rialto Mercato awning stalls.

import * as THREE from 'three';
import { pointInFlatRing, project } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { flatModelMaterial, type Models } from '../models/library.ts';

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);

/** Deterministic placement guard: ensures every café table & market stall sits on dry island land outside all canals and buildings. */
function isDryOpenGround(x: number, y: number, layout: Layout): boolean {
  let onIsland = false;
  for (const isl of layout.land.islands) {
    if (pointInFlatRing(x, y, isl.poly.outer)) {
      onIsland = true;
      break;
    }
  }
  if (!onIsland) return false;
  for (const cut of layout.land.canalCutouts) {
    if (pointInFlatRing(x, y, cut.outer)) return false;
  }
  for (const b of layout.buildings) {
    if (pointInFlatRing(x, y, b.poly)) return false;
  }
  return true;
}

export function buildStreetLife(layout: Layout, models: Models): THREE.Group {
  const places = layout.places;
  const group = new THREE.Group();
  group.name = 'venice-street-life';

  // ---- Outdoor Campo & Piazza San Marco Café Tables & Parasols ----------------------------
  const cafeModel = models.get('venice-cafe-set');
  if (cafeModel) {
    const rawSpots: { x: number; y: number; rot: number }[] = [];
    // Iconic Caffè Florian (south Procuratie) & Caffè Quadri (north Procuratie) open Piazza terraces
    const [flX, flY] = project(45.43402, 12.3380);
    const [quX, quY] = project(45.43440, 12.3381);
    for (let i = 0; i < 10; i += 1) {
      rawSpots.push({ x: flX - 28 + i * 6.2, y: flY + 8, rot: 0 });
      rawSpots.push({ x: quX - 26 + i * 6.2, y: quY - 8, rot: Math.PI });
    }
    // Campi outdoor cafés & bacari terraces
    for (const c of places.campi) {
      if (c.id === 'piazza-san-marco') continue;
      const n = Math.min(8, Math.max(3, Math.floor(c.radius / 6)));
      for (let i = 0; i < n; i += 1) {
        const a = (i / n) * Math.PI * 2 + 0.4;
        rawSpots.push({ x: c.x + Math.cos(a) * c.radius * 0.48, y: c.y + Math.sin(a) * c.radius * 0.48, rot: a });
      }
    }
    const spots = rawSpots.filter((s) => isDryOpenGround(s.x, s.y, layout));
    const mesh = new THREE.InstancedMesh(cafeModel.geometry, flatModelMaterial(), Math.max(1, spots.length));
    mesh.name = 'venice-campo-cafes';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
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

  // ---- Rialto Mercato (Erberia & Pescheria) colorful market stalls ------------------------
  const stallModel = models.get('venice-market-stall');
  if (stallModel) {
    const rawStalls: { x: number; y: number; rot: number }[] = [];
    // Open sunlit Erberia waterfront quay & Campo San Giacometto beside the Grand Canal
    const [erX, erY] = project(45.43845, 12.33505);
    const rialtoStalls: { x: number; y: number; rot: number }[] = [];
    for (let dx = -34; dx <= 30 && rialtoStalls.length < 10; dx += 5.5) {
      for (let dy = -34; dy <= 30 && rialtoStalls.length < 10; dy += 5.5) {
        const sx = erX + dx;
        const sy = erY + dy;
        if (!isDryOpenGround(sx, sy, layout)) continue;
        // Ensure a clear 1.6 m buffer around the stall footprint so it never clips walls or canal edge
        if (
          !isDryOpenGround(sx + 1.6, sy, layout) ||
          !isDryOpenGround(sx - 1.6, sy, layout) ||
          !isDryOpenGround(sx, sy + 1.6, layout) ||
          !isDryOpenGround(sx, sy - 1.6, layout)
        ) {
          continue;
        }
        if (rialtoStalls.some((p) => Math.hypot(p.x - sx, p.y - sy) < 5.0)) continue;
        rialtoStalls.push({ x: sx, y: sy, rot: 0.48 });
      }
    }
    rawStalls.push(...rialtoStalls);
    // Produce stalls in open Campo Santa Margherita & Campo San Polo
    for (const cid of ['campo-santa-margherita', 'campo-san-polo', 'via-garibaldi']) {
      const c = places.campi.find((cp) => cp.id === cid);
      if (c) {
        rawStalls.push({ x: c.x - 5, y: c.y, rot: 0 }, { x: c.x + 5, y: c.y, rot: 0 });
      }
    }
    const stalls = rawStalls.filter((s) => isDryOpenGround(s.x, s.y, layout));
    const mesh = new THREE.InstancedMesh(stallModel.geometry, flatModelMaterial(), Math.max(1, stalls.length));
    mesh.name = 'venice-market-stalls';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.renderOrder = 6;
    stalls.forEach((s, i) => {
      quat.setFromAxisAngle(yAxis, s.rot);
      pos.set(s.x, elevationAt(s.x, s.y), -s.y);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
    });
    mesh.count = stalls.length;
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  return group;
}
