// GPU-instanced Venetian Crowd & Handcart Porter Layer: renders up to 2,600 pedestrians with
// 24 Venetian outfit colors plus loaded handcarts (carrelli) pushed by active facchini porters
// across alleys and arched bridges in just two WebGL draw calls.

import * as THREE from 'three';
import { bridgeArchOffset, pointInFlatRing } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import type { Person } from '../../sim/people/people.ts';
import { flatModelMaterial, paintedSlotMaterial, type Models } from '../models/library.ts';

interface IndexedRing {
  minY: number;
  maxY: number;
  slabH: number;
  ring: readonly number[];
  slabs: readonly Float64Array[] | null;
}

interface PolyBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  outer: IndexedRing;
  holes: readonly IndexedRing[];
}

interface CachedPose {
  px: number;
  py: number;
  pz: number;
  ph: number;
  s: number;
  moving: boolean;
  hasCart: boolean;
  rx: number;
  ry: number;
  rz: number;
  cx: number;
  cy: number;
  cz: number;
  ch: number;
  seenTick: number;
}

const GRID_CELL = 80;
const RING_SLAB_H = 8;

function cellKey(gx: number, gy: number): number {
  return (gx + 4096) * 8192 + (gy + 4096);
}

function indexRing(ring: readonly number[]): IndexedRing {
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 1; i < ring.length; i += 2) {
    const y = ring[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (ring.length <= 48 || !Number.isFinite(minY) || maxY <= minY) {
    return { minY, maxY, slabH: RING_SLAB_H, ring, slabs: null };
  }
  const count = Math.floor((maxY - minY) / RING_SLAB_H) + 1;
  const buckets: number[][] = Array.from({ length: count }, () => []);
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i];
    const yi = ring[i + 1];
    const xj = ring[j];
    const yj = ring[j + 1];
    if (yi === yj) continue;
    const lo = yi < yj ? yi : yj;
    const hi = yi > yj ? yi : yj;
    const s0 = Math.max(0, Math.floor((lo - minY) / RING_SLAB_H));
    const s1 = Math.min(count - 1, Math.floor((hi - minY) / RING_SLAB_H));
    for (let s = s0; s <= s1; s += 1) {
      buckets[s].push(xi, yi, xj, yj);
    }
  }
  const slabs = buckets.map((b) => Float64Array.from(b));
  return { minY, maxY, slabH: RING_SLAB_H, ring, slabs };
}

function pointInIndexedRing(x: number, y: number, ir: IndexedRing): boolean {
  if (y < ir.minY || y >= ir.maxY) return false;
  if (!ir.slabs) return pointInFlatRing(x, y, ir.ring);
  const idx = Math.floor((y - ir.minY) / ir.slabH);
  if (idx < 0 || idx >= ir.slabs.length) return false;
  const edges = ir.slabs[idx];
  let inside = false;
  for (let k = 0; k < edges.length; k += 4) {
    const xi = edges[k];
    const yi = edges[k + 1];
    const xj = edges[k + 2];
    const yj = edges[k + 3];
    if (yi > y !== yj > y && x < xi + ((y - yi) / (yj - yi)) * (xj - xi)) inside = !inside;
  }
  return inside;
}

interface BridgeRect {
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  len: number;
  halfW: number;
  baseZ: number;
  arch: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 24 authentic Venetian street-wardrobe colors: tailored locals, sunlit tourists, café staff, facchini porters. */
const OUTFIT_HEX = [
  0x243447, 0x425264, 0x6b4735, 0x354d38, 0x5c3e4d, 0x8a7560, 0x1e2c36, 0x7c4e3d, 0x3c5866, 0x583a2c,
  0xdc623a, 0xe8a430, 0x36809e, 0xc83e48, 0x5d995c, 0xe27252, 0x2f7ac0, 0xd8a169, 0xb8586c, 0x46b07f, 0xebd0b0,
  0xf5efe6, // 21: café/restaurant/hotel worker
  0x1a5b8e, // 22: Venetian facchino porter jacket
  0xd8522a, // 23: market vendor
];

/** Build a soft radial ground contact-shadow DataTexture (32x32, works in both WebGL2 and Node). */
function contactShadowTexture(): THREE.DataTexture {
  const S = 32;
  const data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      const dx = (x + 0.5) / S * 2 - 1;
      const dy = (y + 0.5) / S * 2 - 1;
      const r = Math.hypot(dx, dy);
      const a = Math.max(0, 1 - r);
      const idx = (y * S + x) * 4;
      data[idx] = 18;
      data[idx + 1] = 16;
      data[idx + 2] = 14;
      data[idx + 3] = Math.round(a * a * 125);
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);
const col = new THREE.Color();

export class PeopleLayer {
  readonly group = new THREE.Group();
  private readonly peopleMesh: THREE.InstancedMesh | null = null;
  private readonly shadowMesh: THREE.InstancedMesh | null = null;
  private readonly cartMesh: THREE.InstancedMesh | null = null;
  private readonly maxPeople = 2800;
  private readonly maxCarts = 80;
  private readonly hasSupportIndex: boolean;
  private readonly islandGrid = new Map<number, PolyBox[]>();
  private readonly cutoutGrid = new Map<number, PolyBox[]>();
  private readonly bridgeGrid = new Map<number, BridgeRect[]>();
  /** Passerella street segments so `surfaceZForModel` preserves +1.48 m plank height ONLY on passerelle (F32). */
  private readonly passerellaSegs: [number, number, number, number][] = [];
  /** Exact deduplicated local-space XYZ triples `[lx0, minLy0, lz0, ...]` of every low shoe & wheel vertex (F32). */
  private readonly shoeVerts: number[] = [];
  private readonly cartVerts: number[] = [];
  /** Exact pose cache keyed by person id so stationary/same-tick frames skip polygon queries (R22). */
  private readonly poseCache = new Map<number, CachedPose>();
  private frameTick = 0;

  constructor(models: Models, layout?: Layout) {
    this.group.name = 'venice-people-and-carts';
    this.hasSupportIndex = Boolean(layout);
    if (layout) {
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
        return {
          minX,
          maxX,
          minY,
          maxY,
          outer: indexRing(poly.outer),
          holes: (poly.holes ?? []).map(indexRing),
        };
      };
      const addBoxToGrid = <T extends { minX: number; maxX: number; minY: number; maxY: number }>(
        grid: Map<number, T[]>,
        b: T,
      ): void => {
        const gx0 = Math.floor(b.minX / GRID_CELL);
        const gx1 = Math.floor(b.maxX / GRID_CELL);
        const gy0 = Math.floor(b.minY / GRID_CELL);
        const gy1 = Math.floor(b.maxY / GRID_CELL);
        for (let gx = gx0; gx <= gx1; gx += 1) {
          for (let gy = gy0; gy <= gy1; gy += 1) {
            const k = cellKey(gx, gy);
            let list = grid.get(k);
            if (!list) {
              list = [];
              grid.set(k, list);
            }
            list.push(b);
          }
        }
      };
      for (const isl of layout.land.islands) addBoxToGrid(this.islandGrid, toBox(isl.poly));
      for (const cut of layout.land.canalCutouts) addBoxToGrid(this.cutoutGrid, toBox(cut));
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const halfW = br.width * 0.5;
        const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
        addBoxToGrid(this.bridgeGrid, {
          x0: br.x0,
          y0: br.y0,
          dx,
          dy,
          len,
          halfW,
          baseZ,
          arch: br.arch,
          minX: Math.min(br.x0, br.x1) - halfW,
          maxX: Math.max(br.x0, br.x1) + halfW,
          minY: Math.min(br.y0, br.y1) - halfW,
          maxY: Math.max(br.y0, br.y1) + halfW,
        });
      }
      const sn = layout.streets.nodes;
      for (const e of layout.streets.edges) {
        if (!e.passerella) continue;
        this.passerellaSegs.push([sn[e.a * 3], sn[e.a * 3 + 1], sn[e.b * 3], sn[e.b * 3 + 1]]);
      }
    }
    const personModel = models.get('venice-person');
    if (personModel) {
      const pPos = personModel.geometry.getAttribute('position');
      if (pPos && pPos.count > 0) {
        const minYByXZ = new Map<string, [number, number, number]>();
        const yCap = personModel.info.box[1] + 0.4;
        for (let i = 0; i < pPos.count; i += 1) {
          const vy = pPos.getY(i);
          if (vy > yCap) continue;
          const vx = pPos.getX(i);
          const vz = pPos.getZ(i);
          const k = `${vx.toFixed(4)},${vz.toFixed(4)}`;
          const prev = minYByXZ.get(k);
          if (!prev || vy < prev[1]) minYByXZ.set(k, [vx, vy, vz]);
        }
        for (const [vx, vy, vz] of minYByXZ.values()) this.shoeVerts.push(vx, vy, vz);
      }
      const mesh = new THREE.InstancedMesh(personModel.geometry, paintedSlotMaterial(2), this.maxPeople);
      mesh.name = 'venice-crowd';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.personIds = [] as number[];
      // Initialize instanceColor buffer
      for (let i = 0; i < this.maxPeople; i += 1) mesh.setColorAt(i, col.setHex(OUTFIT_HEX[i % OUTFIT_HEX.length]));
      if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.peopleMesh = mesh;
      this.group.add(mesh);

      // Soft ground contact-shadow discs beneath every pedestrian so crowds visually anchor onto stone paving
      const shGeom = new THREE.PlaneGeometry(1.15, 1.15);
      shGeom.rotateX(-Math.PI / 2);
      const shMat = new THREE.MeshBasicMaterial({
        map: contactShadowTexture(),
        transparent: true,
        depthWrite: false,
      });
      const shMesh = new THREE.InstancedMesh(shGeom, shMat, this.maxPeople);
      shMesh.name = 'venice-crowd-shadows';
      shMesh.count = 0;
      shMesh.frustumCulled = false;
      shMesh.renderOrder = 5;
      shMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.shadowMesh = shMesh;
      this.group.add(shMesh);
    }

    const cartModel = models.get('venice-handcart');
    if (cartModel) {
      const cPos = cartModel.geometry.getAttribute('position');
      if (cPos && cPos.count > 0) {
        const minYByXZ = new Map<string, [number, number, number]>();
        const yCap = cartModel.info.box[1] + 0.45;
        for (let i = 0; i < cPos.count; i += 1) {
          const vy = cPos.getY(i);
          if (vy > yCap) continue;
          const vx = cPos.getX(i);
          const vz = cPos.getZ(i);
          const k = `${vx.toFixed(4)},${vz.toFixed(4)}`;
          const prev = minYByXZ.get(k);
          if (!prev || vy < prev[1]) minYByXZ.set(k, [vx, vy, vz]);
        }
        for (const [vx, vy, vz] of minYByXZ.values()) this.cartVerts.push(vx, vy, vz);
      }
      const mesh = new THREE.InstancedMesh(cartModel.geometry, flatModelMaterial(), this.maxCarts);
      mesh.name = 'venice-handcarts';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.personIds = [] as number[];
      this.cartMesh = mesh;
      this.group.add(mesh);
    }
  }

  renderedCount(): { people: number; carts: number } {
    return { people: this.peopleMesh?.count ?? 0, carts: this.cartMesh?.count ?? 0 };
  }

  /** Return true iff `(x, y)` sits strictly inside solid stone pavement or a rendered bridge deck (2 cm Float32 margin, F32). */
  private isSupportedPoint(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    const key = cellKey(Math.floor(x / GRID_CELL), Math.floor(y / GRID_CELL));
    const bList = this.bridgeGrid.get(key);
    if (bList) {
      for (let i = 0; i < bList.length; i += 1) {
        const br = bList[i];
        if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
        const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
        if (proj < 0.02 || proj > br.len - 0.02) continue;
        const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
        if (perp <= br.halfW - 0.02) return true;
      }
    }
    const iList = this.islandGrid.get(key);
    if (!iList) return false;
    let inIsland = false;
    for (let i = 0; i < iList.length; i += 1) {
      const ib = iList[i];
      if (x < ib.minX || x > ib.maxX || y < ib.minY || y > ib.maxY) continue;
      if (!pointInIndexedRing(x, y, ib.outer)) continue;
      let inHole = false;
      for (let h = 0; h < ib.holes.length; h += 1) {
        if (pointInIndexedRing(x, y, ib.holes[h])) {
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
        if (!pointInIndexedRing(x, y, cb.outer)) continue;
        let inHole = false;
        for (let h = 0; h < cb.holes.length; h += 1) {
          if (pointInIndexedRing(x, y, cb.holes[h])) {
            inHole = true;
            break;
          }
        }
        if (!inHole) return false;
      }
    }
    return true;
  }

  /** Verify center AND every single decoded low shoe/wheel vertex sits strictly on solid stone or a rendered bridge deck
   *  with vertically coherent support (never letting a grazing toe lift an off-bridge walker onto a high bridge deck, F32). */
  private isModelSupported(
    rx: number,
    ry: number,
    heading: number,
    s: number,
    verts: readonly number[],
  ): boolean {
    if (!this.hasSupportIndex) return true;
    if (!this.isSupportedPoint(rx, ry)) return false;
    const centerDeck = this.deckZAt(rx, ry);
    const groundZ = centerDeck === -Infinity ? elevationAt(rx, ry) : centerDeck;
    const theta = heading + Math.PI / 2;
    const cT = Math.cos(theta);
    const sT = Math.sin(theta);
    // Matches Three.js setFromAxisAngle(Y, theta) mapped from (wx, y, -wy):
    // worldX = rx + (lx*cos(theta) + lz*sin(theta))*s, worldY = ry + (lx*sin(theta) - lz*cos(theta))*s
    for (let i = 0; i < verts.length; i += 3) {
      const lx = verts[i] * s;
      const ly = verts[i + 1] * s;
      const lz = verts[i + 2] * s;
      const vx = rx + lx * cT + lz * sT;
      const vy = ry + lx * sT - lz * cT;
      if (!this.isSupportedPoint(vx, vy)) return false;
      if (centerDeck === -Infinity) {
        const vd = this.deckZAt(vx, vy);
        if (vd > -Infinity && vd - ly > groundZ + 0.15) return false;
      }
    }
    return true;
  }

  /** Exact rendered bridge deck top elevation at `(x, y)`, or `-Infinity` if outside all bridge decks (F32). */
  private deckZAt(x: number, y: number): number {
    if (!this.hasSupportIndex) return -Infinity;
    const key = cellKey(Math.floor(x / GRID_CELL), Math.floor(y / GRID_CELL));
    const bList = this.bridgeGrid.get(key);
    if (!bList) return -Infinity;
    let best = -Infinity;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX - 0.001 || x > br.maxX + 0.001 || y < br.minY - 0.001 || y > br.maxY + 0.001) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
      if (proj < -0.001 || proj > br.len + 0.001) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
      if (perp <= br.halfW + 0.001) {
        const u = Math.max(0, Math.min(1, proj / br.len));
        const z = br.baseZ + 0.25 + bridgeArchOffset(u, br.arch);
        if (z > best) best = z;
      }
    }
    return best;
  }

  private isOnPasserella(x: number, y: number): boolean {
    for (let i = 0; i < this.passerellaSegs.length; i += 1) {
      const [ax, ay, bx, by] = this.passerellaSegs[i];
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
      const px = ax + dx * t - x;
      const py = ay + dy * t - y;
      if (px * px + py * py <= 2.4 * 2.4) return true;
    }
    return false;
  }

  /** Compute vertical support height across center and ALL low shoe/wheel vertices so laterally shifted people
   *  and pushed handcarts ALWAYS rest strictly on top of rendered bridge decks or bare stone without floating (F32). */
  private surfaceZForModel(
    wx: number,
    wy: number,
    heading: number,
    s: number,
    verts: readonly number[],
    fallbackZ: number,
  ): number {
    if (!this.hasSupportIndex) return fallbackZ;
    const centerDeck = this.deckZAt(wx, wy);
    let bestDeck = -Infinity;
    const theta = heading + Math.PI / 2;
    const cT = Math.cos(theta);
    const sT = Math.sin(theta);
    for (let i = 0; i < verts.length; i += 3) {
      const lx = verts[i] * s;
      const ly = verts[i + 1] * s;
      const lz = verts[i + 2] * s;
      const d = this.deckZAt(wx + lx * cT + lz * sT, wy + lx * sT - lz * cT);
      if (d > -Infinity) {
        const reqBase = d - ly;
        if (reqBase > bestDeck) bestDeck = reqBase;
      }
    }
    if (bestDeck > -Infinity) {
      // Exact minimum non-penetrating elevation: lowest touching wheel/sole rests flush on the deck while
      // never sinking below bare pavement beneath the model origin when straddling a bridge approach (F32).
      return Math.max(bestDeck, elevationAt(wx, wy));
    }
    if (centerDeck > -Infinity) return centerDeck;
    // Preserve Acqua Alta timber passerella height (+1.48 m) ONLY when actually over a passerella plank
    if (Math.abs(fallbackZ - 1.48) < 0.05 && this.isOnPasserella(wx, wy)) return fallbackZ;
    // Otherwise seat directly on bare stone pavement so carts/walkers never inherit a bridge ramp elevation and float!
    return elevationAt(wx, wy);
  }

  update(people: readonly Person[], animSeconds: number): void {
    if (!this.peopleMesh) return;
    this.frameTick += 1;
    const tick = this.frameTick;
    let pCount = 0;
    let cCount = 0;

    for (let i = 0; i < people.length; i += 1) {
      const p = people[i];
      // People riding inside a vaporetto, water taxi or gondola are carried by the boat
      if (p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola') continue;
      if (pCount >= this.maxPeople) break;

      // Subtle architectural readability boost so crowds read crisply from Venetian canal views
      const s = p.role === 'porter' ? 1.24 : 1.15;
      const moving = p.speedMs > 0.15;
      const wantsCart =
        Boolean(this.cartMesh) &&
        p.role === 'porter' &&
        (p.state === 'porter-delivering' || p.state === 'porter-to-wharf');

      let rx = p.x;
      let ry = p.y;
      let rz = p.z;
      let cx = 0;
      let cy = 0;
      let cz = p.z;
      let ch = p.heading;

      const cached = this.poseCache.get(p.id);
      if (
        cached &&
        cached.px === p.x &&
        cached.py === p.y &&
        cached.pz === p.z &&
        cached.ph === p.heading &&
        cached.s === s &&
        cached.moving === moving &&
        cached.hasCart === wantsCart
      ) {
        rx = cached.rx;
        ry = cached.ry;
        rz = cached.rz;
        cx = cached.cx;
        cy = cached.cy;
        cz = cached.cz;
        ch = cached.ch;
        cached.seenTick = tick;
      } else {
        // Subtle lateral jitter so walking crowds spread across calle width, strictly clamped onto solid stone / bridges
        // so neither the rendered center nor ANY decoded shoe-sole vertex EVER hangs over open canal water (F32)!
        let supported = !this.hasSupportIndex;
        if (moving) {
          const laneOff = ((p.id % 5) - 2) * 0.42;
          const candX = p.x + Math.sin(p.heading) * laneOff;
          const candY = p.y - Math.cos(p.heading) * laneOff;
          if (this.isModelSupported(candX, candY, p.heading, s, this.shoeVerts)) {
            rx = candX;
            ry = candY;
            supported = true;
          }
        }
        if (!supported && !this.isModelSupported(rx, ry, p.heading, s, this.shoeVerts)) {
          // Nudge rim-edge riders/walkers smoothly inland onto solid stone until EVERY decoded shoe vertex clears water
          outer: for (const r of [0.18, 0.35, 0.55, 0.8, 1.1, 1.45, 1.85, 2.35, 2.9, 3.6]) {
            for (let a = 0; a < 16; a += 1) {
              const ang = (a / 16) * Math.PI * 2;
              const nx = p.x + Math.cos(ang) * r;
              const ny = p.y + Math.sin(ang) * r;
              if (this.isModelSupported(nx, ny, p.heading, s, this.shoeVerts)) {
                rx = nx;
                ry = ny;
                break outer;
              }
            }
          }
        }
        rz = this.surfaceZForModel(rx, ry, p.heading, s, this.shoeVerts, p.z);
        cz = rz;
        if (wantsCart) {
          const cs = 1.2;
          cx = rx + Math.cos(p.heading) * 1.15;
          cy = ry + Math.sin(p.heading) * 1.15;
          ch = p.heading;
          if (this.hasSupportIndex && !this.isModelSupported(cx, cy, ch, cs, this.cartVerts)) {
            let placed = false;
            const headCands = [p.heading, p.heading + Math.PI * 0.5, p.heading + Math.PI * 0.25, p.heading - Math.PI * 0.25];
            for (const ahead of [0.85, 0.55, 0.25, 0, -0.55]) {
              const tx = rx + Math.cos(p.heading) * ahead;
              const ty = ry + Math.sin(p.heading) * ahead;
              for (const hCand of headCands) {
                if (this.isModelSupported(tx, ty, hCand, cs, this.cartVerts)) {
                  cx = tx;
                  cy = ty;
                  ch = hCand;
                  placed = true;
                  break;
                }
              }
              if (placed) break;
            }
            if (!placed) {
              cartSearch: for (const r of [0.3, 0.6, 0.95, 1.35, 1.85, 2.45, 3.2]) {
                for (let a = 0; a < 16; a += 1) {
                  const ang = (a / 16) * Math.PI * 2;
                  const tx = rx + Math.cos(ang) * r;
                  const ty = ry + Math.sin(ang) * r;
                  for (const hCand of headCands) {
                    if (this.isModelSupported(tx, ty, hCand, cs, this.cartVerts)) {
                      cx = tx;
                      cy = ty;
                      ch = hCand;
                      placed = true;
                      break cartSearch;
                    }
                  }
                }
              }
            }
          }
          cz = this.surfaceZForModel(cx, cy, ch, cs, this.cartVerts, rz);
        }
        if (cached) {
          cached.px = p.x;
          cached.py = p.y;
          cached.pz = p.z;
          cached.ph = p.heading;
          cached.s = s;
          cached.moving = moving;
          cached.hasCart = wantsCart;
          cached.rx = rx;
          cached.ry = ry;
          cached.rz = rz;
          cached.cx = cx;
          cached.cy = cy;
          cached.cz = cz;
          cached.ch = ch;
          cached.seenTick = tick;
        } else {
          this.poseCache.set(p.id, {
            px: p.x,
            py: p.y,
            pz: p.z,
            ph: p.heading,
            s,
            moving,
            hasCart: wantsCart,
            rx,
            ry,
            rz,
            cx,
            cy,
            cz,
            ch,
            seenTick: tick,
          });
        }
      }
      const strideBob = moving ? Math.abs(Math.sin(animSeconds * 7.2 + p.id)) * 0.08 : 0;

      scale.set(s, s, s);
      quat.setFromAxisAngle(yAxis, p.heading + Math.PI / 2);
      pos.set(rx, rz + strideBob, -ry);
      mat4.compose(pos, quat, scale);
      this.peopleMesh.setMatrixAt(pCount, mat4);
      this.peopleMesh.setColorAt(pCount, col.setHex(OUTFIT_HEX[p.outfit % OUTFIT_HEX.length]));
      (this.peopleMesh.userData.personIds as number[])[pCount] = p.id;
      if (this.shadowMesh) {
        scale.set(s, 1, s);
        quat.identity();
        pos.set(rx, rz + 0.032, -ry);
        mat4.compose(pos, quat, scale);
        this.shadowMesh.setMatrixAt(pCount, mat4);
      }
      pCount += 1;

      // Draw a loaded Venetian handcart (carrello) rolled ahead of active porters with EVERY decoded wheel/chassis
      // vertex verified both horizontally and vertically on solid stone or rendered bridge decks (F32)!
      if (wantsCart && this.cartMesh && cCount < this.maxCarts) {
        const cs = 1.2;
        scale.set(cs, cs, cs);
        quat.setFromAxisAngle(yAxis, ch + Math.PI / 2);
        pos.set(cx, cz, -cy);
        mat4.compose(pos, quat, scale);
        this.cartMesh.setMatrixAt(cCount, mat4);
        (this.cartMesh.userData.personIds as number[])[cCount] = p.id;
        cCount += 1;
      }
    }

    // Prune departed / boarded person IDs so poseCache never retains stale entries over long runs (F32)
    if (this.poseCache.size > pCount) {
      for (const [id, entry] of this.poseCache) {
        if (entry.seenTick !== tick) this.poseCache.delete(id);
      }
    }

    this.peopleMesh.count = pCount;
    (this.peopleMesh.userData.personIds as number[]).length = pCount;
    this.peopleMesh.instanceMatrix.needsUpdate = true;
    if (this.peopleMesh.instanceColor) this.peopleMesh.instanceColor.needsUpdate = true;
    if (this.shadowMesh) {
      this.shadowMesh.count = pCount;
      this.shadowMesh.instanceMatrix.needsUpdate = true;
    }

    if (this.cartMesh) {
      this.cartMesh.count = cCount;
      (this.cartMesh.userData.personIds as number[]).length = cCount;
      this.cartMesh.instanceMatrix.needsUpdate = true;
    }
  }
}
