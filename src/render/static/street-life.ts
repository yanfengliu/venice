// Venetian outdoor street life: Piazza San Marco & Campo café parasols/tables and Rialto Mercato awning stalls.

import * as THREE from 'three';
import { project } from '../../shared/geo.ts';
import type { Places } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { flatModelMaterial, type Models } from '../models/library.ts';

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);

export function buildStreetLife(places: Places, models: Models): THREE.Group {
  const group = new THREE.Group();
  group.name = 'venice-street-life';

  // ---- Outdoor Campo & Piazza San Marco Café Tables & Parasols ----------------------------
  const cafeModel = models.get('venice-cafe-set');
  if (cafeModel) {
    const spots: { x: number; y: number; rot: number }[] = [];
    // Iconic Caffè Florian (south Procuratie) & Caffè Quadri (north Procuratie) open Piazza terraces
    const [flX, flY] = project(45.43402, 12.3380);
    const [quX, quY] = project(45.43440, 12.3381);
    for (let i = 0; i < 10; i += 1) {
      spots.push({ x: flX - 28 + i * 6.2, y: flY + 8, rot: 0 });
      spots.push({ x: quX - 26 + i * 6.2, y: quY - 8, rot: Math.PI });
    }
    // Campi outdoor cafés & bacari terraces
    for (const c of places.campi) {
      if (c.id === 'piazza-san-marco') continue;
      const n = Math.min(8, Math.max(3, Math.floor(c.radius / 6)));
      for (let i = 0; i < n; i += 1) {
        const a = (i / n) * Math.PI * 2 + 0.4;
        spots.push({ x: c.x + Math.cos(a) * c.radius * 0.48, y: c.y + Math.sin(a) * c.radius * 0.48, rot: a });
      }
    }
    const mesh = new THREE.InstancedMesh(cafeModel.geometry, flatModelMaterial(), spots.length);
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
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  // ---- Rialto Mercato (Erberia & Pescheria) colorful market stalls ------------------------
  const stallModel = models.get('venice-market-stall');
  if (stallModel) {
    const stalls: { x: number; y: number; rot: number }[] = [];
    // Open sunlit Erberia waterfront promenade right along the Grand Canal
    const [erX, erY] = project(45.43842, 12.33548);
    for (let i = 0; i < 8; i += 1) {
      stalls.push({ x: erX + (i % 4) * 4.5 - 6, y: erY + Math.floor(i / 4) * 5.2 - 3, rot: 0.45 });
    }
    const [peX, peY] = project(45.43938, 12.33535);
    for (let i = 0; i < 4; i += 1) {
      stalls.push({ x: peX + i * 4.5 - 6, y: peY, rot: 0.2 });
    }
    // Also a couple of produce stalls in Campo Santa Margherita & Via Garibaldi
    for (const cid of ['campo-santa-margherita', 'via-garibaldi']) {
      const c = places.campi.find((cp) => cp.id === cid);
      if (c) {
        stalls.push({ x: c.x - 4, y: c.y, rot: 0 }, { x: c.x + 4, y: c.y, rot: 0 });
      }
    }
    const mesh = new THREE.InstancedMesh(stallModel.geometry, flatModelMaterial(), stalls.length);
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
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  return group;
}
