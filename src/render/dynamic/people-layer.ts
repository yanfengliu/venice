// GPU-instanced Venetian Crowd & Handcart Porter Layer: renders up to 2,600 pedestrians with
// 24 Venetian outfit colors plus loaded handcarts (carrelli) pushed by active facchini porters
// across alleys and arched bridges in just two WebGL draw calls.

import * as THREE from 'three';
import type { Person } from '../../sim/people/people.ts';
import { flatModelMaterial, paintedSlotMaterial, type Models } from '../models/library.ts';

/** 24 Venetian outfit colors: 0..9 chic locals, 10..20 vibrant tourists, 21 staff, 22 porter high-vis. */
const OUTFIT_HEX = [
  0x2c3e50, 0x4a5568, 0x6b4c3b, 0x3b4d3b, 0x5d4a5a, 0x8c7a6b, 0x263238, 0x7c5c4a, 0x455a64, 0x5c4033,
  0xd96b43, 0xe8a838, 0x4389a2, 0xc84b52, 0x6ba368, 0xe07a5f, 0x3d85c6, 0xd4a373, 0xb56576, 0x52b788, 0xe9c46a,
  0xf2eee6, // 21: café/restaurant/hotel worker
  0x1e6091, // 22: Venetian facchino porter jacket
  0xd65a31, // 23: market vendor
];

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);
const col = new THREE.Color();

export class PeopleLayer {
  readonly group = new THREE.Group();
  private readonly peopleMesh: THREE.InstancedMesh | null = null;
  private readonly cartMesh: THREE.InstancedMesh | null = null;
  private readonly maxPeople = 2800;
  private readonly maxCarts = 80;

  constructor(models: Models) {
    this.group.name = 'venice-people-and-carts';
    const personModel = models.get('venice-person');
    if (personModel) {
      const mesh = new THREE.InstancedMesh(personModel.geometry, paintedSlotMaterial(2), this.maxPeople);
      mesh.name = 'venice-crowd';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      // Initialize instanceColor buffer
      for (let i = 0; i < this.maxPeople; i += 1) mesh.setColorAt(i, col.setHex(OUTFIT_HEX[i % OUTFIT_HEX.length]));
      if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.peopleMesh = mesh;
      this.group.add(mesh);
    }

    const cartModel = models.get('venice-handcart');
    if (cartModel) {
      const mesh = new THREE.InstancedMesh(cartModel.geometry, flatModelMaterial(), this.maxCarts);
      mesh.name = 'venice-handcarts';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.cartMesh = mesh;
      this.group.add(mesh);
    }
  }

  renderedCount(): { people: number; carts: number } {
    return { people: this.peopleMesh?.count ?? 0, carts: this.cartMesh?.count ?? 0 };
  }

  update(people: readonly Person[], animSeconds: number): void {
    if (!this.peopleMesh) return;
    let pCount = 0;
    let cCount = 0;

    for (let i = 0; i < people.length; i += 1) {
      const p = people[i];
      // People riding inside a vaporetto, water taxi or gondola are carried by the boat
      if (p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola') continue;
      if (pCount >= this.maxPeople) break;

      // Subtle lateral jitter so crowds spread across calle width rather than walking single-file on one line
      const laneOff = ((p.id % 5) - 2) * 0.42;
      const sx = Math.sin(p.heading) * laneOff;
      const sy = -Math.cos(p.heading) * laneOff;
      const strideBob = p.speedMs > 0.15 ? Math.abs(Math.sin(animSeconds * 7.2 + p.id)) * 0.08 : 0;

      // Subtle architectural readability boost (1.18x) so crowds read crisply from Venetian canal views
      const s = p.role === 'porter' ? 1.24 : 1.15;
      scale.set(s, s, s);
      quat.setFromAxisAngle(yAxis, p.heading + Math.PI / 2);
      pos.set(p.x + sx, p.z + strideBob, -(p.y + sy));
      mat4.compose(pos, quat, scale);
      this.peopleMesh.setMatrixAt(pCount, mat4);
      this.peopleMesh.setColorAt(pCount, col.setHex(OUTFIT_HEX[p.outfit % OUTFIT_HEX.length]));
      pCount += 1;

      // Draw a loaded Venetian handcart (carrello) rolled directly ahead of active porters!
      if (this.cartMesh && p.role === 'porter' && (p.state === 'porter-delivering' || p.state === 'porter-to-wharf') && cCount < this.maxCarts) {
        const ahead = 1.15;
        scale.set(1.2, 1.2, 1.2);
        pos.set(p.x + sx + Math.cos(p.heading) * ahead, p.z, -(p.y + sy + Math.sin(p.heading) * ahead));
        mat4.compose(pos, quat, scale);
        this.cartMesh.setMatrixAt(cCount, mat4);
        cCount += 1;
      }
    }

    this.peopleMesh.count = pCount;
    this.peopleMesh.instanceMatrix.needsUpdate = true;
    if (this.peopleMesh.instanceColor) this.peopleMesh.instanceColor.needsUpdate = true;

    if (this.cartMesh) {
      this.cartMesh.count = cCount;
      this.cartMesh.instanceMatrix.needsUpdate = true;
    }
  }
}
