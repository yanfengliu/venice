// GPU-instanced Venetian Crowd & Handcart Porter Layer: renders up to 2,600 pedestrians with
// 24 Venetian outfit colors plus loaded handcarts (carrelli) pushed by active facchini porters
// across alleys and arched bridges in just two WebGL draw calls.

import * as THREE from 'three';
import { pointInFlatRing } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import type { Person } from '../../sim/people/people.ts';
import { flatModelMaterial, paintedSlotMaterial, type Models } from '../models/library.ts';

interface PolyBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  outer: readonly number[];
  holes: readonly (readonly number[])[];
}

interface BridgeRect {
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  len: number;
  halfW: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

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
  private readonly hasSupportIndex: boolean;
  private readonly islandBoxes: PolyBox[] = [];
  private readonly cutoutGrid = new Map<string, PolyBox[]>();
  private readonly bridgeGrid = new Map<string, BridgeRect[]>();

  constructor(models: Models, layout?: Layout) {
    this.group.name = 'venice-people-and-carts';
    this.hasSupportIndex = Boolean(layout);
    if (layout) {
      const CELL = 80;
      const toBox = (poly: { outer: readonly number[]; holes?: readonly (readonly number[])[] }): PolyBox => {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < poly.outer.length; i += 2) {
          const x = poly.outer[i];
          const y = poly.outer[i + 1];
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        return { minX, maxX, minY, maxY, outer: poly.outer, holes: poly.holes ?? [] };
      };
      for (const isl of layout.land.islands) this.islandBoxes.push(toBox(isl.poly));
      for (const cut of layout.land.canalCutouts) {
        const b = toBox(cut);
        for (let gx = Math.floor(b.minX / CELL); gx <= Math.floor(b.maxX / CELL); gx += 1) {
          for (let gy = Math.floor(b.minY / CELL); gy <= Math.floor(b.maxY / CELL); gy += 1) {
            const k = `${gx},${gy}`;
            let list = this.cutoutGrid.get(k);
            if (!list) {
              list = [];
              this.cutoutGrid.set(k, list);
            }
            list.push(b);
          }
        }
      }
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const halfW = br.width * 0.5;
        const rect: BridgeRect = {
          x0: br.x0,
          y0: br.y0,
          dx,
          dy,
          len,
          halfW,
          minX: Math.min(br.x0, br.x1) - halfW,
          maxX: Math.max(br.x0, br.x1) + halfW,
          minY: Math.min(br.y0, br.y1) - halfW,
          maxY: Math.max(br.y0, br.y1) + halfW,
        };
        for (let gx = Math.floor(rect.minX / CELL); gx <= Math.floor(rect.maxX / CELL); gx += 1) {
          for (let gy = Math.floor(rect.minY / CELL); gy <= Math.floor(rect.maxY / CELL); gy += 1) {
            const k = `${gx},${gy}`;
            let list = this.bridgeGrid.get(k);
            if (!list) {
              list = [];
              this.bridgeGrid.set(k, list);
            }
            list.push(rect);
          }
        }
      }
    }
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

  /** Return true iff `(x, y)` sits on solid stone pavement or a rendered square-ended bridge deck (F32). */
  private isSupportedPoint(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    const key = `${Math.floor(x / 80)},${Math.floor(y / 80)}`;
    const bList = this.bridgeGrid.get(key);
    if (bList) {
      for (let i = 0; i < bList.length; i += 1) {
        const br = bList[i];
        if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
        const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
        if (proj < 0 || proj > br.len) continue;
        const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
        if (perp <= br.halfW) return true;
      }
    }
    let inIsland = false;
    for (let i = 0; i < this.islandBoxes.length; i += 1) {
      const ib = this.islandBoxes[i];
      if (x < ib.minX || x > ib.maxX || y < ib.minY || y > ib.maxY) continue;
      if (!pointInFlatRing(x, y, ib.outer)) continue;
      let inHole = false;
      for (let h = 0; h < ib.holes.length; h += 1) {
        if (pointInFlatRing(x, y, ib.holes[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) {
        inIsland = true;
        break;
      }
    }
    if (!inIsland) return false;
    const cList = this.cutoutGrid.get(key);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const cb = cList[i];
        if (x < cb.minX || x > cb.maxX || y < cb.minY || y > cb.maxY) continue;
        if (!pointInFlatRing(x, y, cb.outer)) continue;
        let inHole = false;
        for (let h = 0; h < cb.holes.length; h += 1) {
          if (pointInFlatRing(x, y, cb.holes[h])) {
            inHole = true;
            break;
          }
        }
        if (!inHole) return false;
      }
    }
    return true;
  }

  /** Verify center and full +/-0.24 m shoe-sole footprint sit strictly on solid stone or bridge deck (F32). */
  private isFootprintSupported(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    const pad = 0.24;
    return (
      this.isSupportedPoint(x, y) &&
      this.isSupportedPoint(x + pad, y + pad) &&
      this.isSupportedPoint(x - pad, y + pad) &&
      this.isSupportedPoint(x + pad, y - pad) &&
      this.isSupportedPoint(x - pad, y - pad)
    );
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

      // Subtle lateral jitter so walking crowds spread across calle width, strictly clamped onto solid stone / bridges
      // so neither the rendered center nor shoe-sole corners EVER hang over open canal water (F32)!
      let rx = p.x;
      let ry = p.y;
      if (p.speedMs > 0.15) {
        const laneOff = ((p.id % 5) - 2) * 0.42;
        const candX = p.x + Math.sin(p.heading) * laneOff;
        const candY = p.y - Math.cos(p.heading) * laneOff;
        if (this.isFootprintSupported(candX, candY)) {
          rx = candX;
          ry = candY;
        }
      }
      if (this.hasSupportIndex && !this.isFootprintSupported(rx, ry)) {
        // If standing right on a quay rim, nudge up to 0.5 m strictly inland onto solid stone
        outer: for (const r of [0.3, 0.55]) {
          for (let a = 0; a < 8; a += 1) {
            const ang = (a / 8) * Math.PI * 2;
            const nx = p.x + Math.cos(ang) * r;
            const ny = p.y + Math.sin(ang) * r;
            if (this.isFootprintSupported(nx, ny)) {
              rx = nx;
              ry = ny;
              break outer;
            }
          }
        }
      }
      const strideBob = p.speedMs > 0.15 ? Math.abs(Math.sin(animSeconds * 7.2 + p.id)) * 0.08 : 0;

      // Subtle architectural readability boost (1.18x) so crowds read crisply from Venetian canal views
      const s = p.role === 'porter' ? 1.24 : 1.15;
      scale.set(s, s, s);
      quat.setFromAxisAngle(yAxis, p.heading + Math.PI / 2);
      pos.set(rx, p.z + strideBob, -ry);
      mat4.compose(pos, quat, scale);
      this.peopleMesh.setMatrixAt(pCount, mat4);
      this.peopleMesh.setColorAt(pCount, col.setHex(OUTFIT_HEX[p.outfit % OUTFIT_HEX.length]));
      pCount += 1;

      // Draw a loaded Venetian handcart (carrello) rolled directly ahead of active porters (kept on solid ground/bridges)!
      if (this.cartMesh && p.role === 'porter' && (p.state === 'porter-delivering' || p.state === 'porter-to-wharf') && cCount < this.maxCarts) {
        let ahead = 1.15;
        if (this.hasSupportIndex && !this.isFootprintSupported(rx + Math.cos(p.heading) * ahead, ry + Math.sin(p.heading) * ahead)) {
          ahead = this.isFootprintSupported(rx + Math.cos(p.heading) * 0.5, ry + Math.sin(p.heading) * 0.5) ? 0.5 : 0;
        }
        scale.set(1.2, 1.2, 1.2);
        pos.set(rx + Math.cos(p.heading) * ahead, p.z, -(ry + Math.sin(p.heading) * ahead));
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
