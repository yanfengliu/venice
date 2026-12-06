// GPU-instanced Venetian Crowd & Handcart Porter Layer: renders up to 2,600 pedestrians with
// 24 Venetian outfit colors plus loaded handcarts (carrelli) pushed by active facchini porters
// across alleys and arched bridges in just two WebGL draw calls.

import * as THREE from 'three';
import { bridgeArchOffset, pointInFlatRing } from '../../shared/geo.ts';
import type { Layout } from '../../shared/layout.ts';
import {
  buildPasserellaCorners,
  buildPasserellaRamps,
  PASSERELLA_DECK_H,
  PASSERELLA_HALF_W,
  rampZAtU,
  type PasserellaCorner,
  type PasserellaRamp,
} from '../../shared/passerelle.ts';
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
  shZ: number;
  shNx: number;
  shNy: number;
  shNz: number;
  shScale: number;
  cx: number;
  cy: number;
  cz: number;
  ch: number;
  cPitch: number;
  hasPrev: boolean;
  prevPz: number;
  prevRx: number;
  prevRy: number;
  prevRz: number;
  prevShZ: number;
  prevShNx: number;
  prevShNy: number;
  prevShNz: number;
  prevShScale: number;
  prevH: number;
  prevHasCart: boolean;
  prevCx: number;
  prevCy: number;
  prevCz: number;
  prevCh: number;
  prevCPitch: number;
  onElevated: boolean;
  prevOnElevated: boolean;
  targetZ: number;
  prevTargetZ: number;
  interpMode: 'linear' | 'surface' | 'ramp' | 'curve' | 'hold';
  curveMidX: number;
  curveMidY: number;
  zK1: number;
  zK2: number;
  zK3: number;
  gaitScale: number;
  prevGaitScale: number;
  lastX: number;
  lastY: number;
  lastZ: number;
  seenTick: number;
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

const GRID_CELL = 80;
const STRUCT_CELL = 16;
const SOLID_CELL = 2;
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
  innerHW: number;
  outerHW: number;
  paraH: number;
  deckThick: number;
  baseZ: number;
  arch: number;
  segs: number;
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

const OUTFIT_COLORS: readonly THREE.Color[] = OUTFIT_HEX.map((h) => new THREE.Color(h));

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const pitchQuat = new THREE.Quaternion();
const yAxis = new THREE.Vector3(0, 1, 0);
const xAxis = new THREE.Vector3(1, 0, 0);
const shNormal = new THREE.Vector3(0, 1, 0);
const scale = new THREE.Vector3(1, 1, 1);

export class PeopleLayer {
  readonly group = new THREE.Group();
  private readonly peopleMesh: THREE.InstancedMesh | null = null;
  private readonly strideAttr: THREE.InstancedBufferAttribute | null = null;
  private readonly shadowMesh: THREE.InstancedMesh | null = null;
  private readonly cartMesh: THREE.InstancedMesh | null = null;
  private readonly maxPeople = 2800;
  private readonly maxCarts = 80;
  private readonly hasSupportIndex: boolean;
  private readonly islandGrid = new Map<number, PolyBox[]>();
  private readonly cutoutGrid = new Map<number, PolyBox[]>();
  private readonly bridgeGrid = new Map<number, BridgeRect[]>();
  /** 16 m direct-indexed occupancy bitmask (bit 1 = bridge, bit 2 = passerella/corner/ramp) for O(1) empty-cell skip (R22). */
  private readonly structMask: Uint8Array = new Uint8Array(0);
  private readonly structOriginX: number = 0;
  private readonly structOriginY: number = 0;
  private readonly structCols: number = 0;
  private readonly structRows: number = 0;
  /** Exact lazy 2 m solid-land classifier: 0=unknown, 1=boundary(edge touches cell), 2=solid interior, 3=water interior (R22). */
  private readonly solidGrid: Uint8Array = new Uint8Array(0);
  private readonly solidOriginX: number = 0;
  private readonly solidOriginY: number = 0;
  private readonly solidCols: number = 0;
  private readonly solidRows: number = 0;
  private readonly maxShoeReach: number = 0.5;
  private readonly maxCartReach: number = 1.1;
  private readonly minSoleY: number = 0;
  private readonly maxBodyX: number = 0.33;
  private readonly maxBodyZ: number = 0.15;
  private readonly maxBodyY: number = 1.72;
  private readonly maxAnimZ: number = 0.47;
  private readonly maxCartX: number = 0.40;
  private readonly maxCartZ: number = 0.58;
  private readonly maxCartY: number = 1.40;
  /** Passerella street segments spatially hashed into 80 m cells so flooded 60x CPU frames stay < 4 ms (F32, R22). */
  private readonly passerellaSegs: {
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dx: number;
    dy: number;
    len: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }[] = [];
  private readonly passerellaGrid = new Map<number, typeof this.passerellaSegs>();
  private readonly passerellaCornerGrid = new Map<number, PasserellaCorner[]>();
  private readonly passerellaRampGrid = new Map<number, PasserellaRamp[]>();
  /** Exact deduplicated local-space XYZ triples `[lx0, minLy0, lz0, ...]` of every low shoe & wheel vertex (F32). */
  private readonly shoeVerts: number[] = [];
  private readonly soleVerts: number[] = [];
  private readonly bodyVerts: number[] = [];
  private readonly cartVerts: number[] = [];
  private readonly wheelVerts: number[] = [];
  private readonly cartBodyVerts: number[] = [];
  /** Exact pose cache keyed by person id so stationary/same-tick frames skip polygon queries (R22). */
  private readonly poseCache = new Map<number, CachedPose>();
  private lastPasserelleDeployed = false;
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
        cellSize = GRID_CELL,
      ): void => {
        const gx0 = Math.floor(b.minX / cellSize);
        const gx1 = Math.floor(b.maxX / cellSize);
        const gy0 = Math.floor(b.minY / cellSize);
        const gy1 = Math.floor(b.maxY / cellSize);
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
      let landMinX = Infinity;
      let landMaxX = -Infinity;
      let landMinY = Infinity;
      let landMaxY = -Infinity;
      for (const isl of layout.land.islands) {
        const box = toBox(isl.poly);
        addBoxToGrid(this.islandGrid, box, GRID_CELL);
        if (box.minX < landMinX) landMinX = box.minX;
        if (box.maxX > landMaxX) landMaxX = box.maxX;
        if (box.minY < landMinY) landMinY = box.minY;
        if (box.maxY > landMaxY) landMaxY = box.maxY;
      }
      for (const cut of layout.land.canalCutouts) addBoxToGrid(this.cutoutGrid, toBox(cut), GRID_CELL);
      if (Number.isFinite(landMinX) && Number.isFinite(landMaxX)) {
        const ox = Math.floor((landMinX - 8) / SOLID_CELL) * SOLID_CELL;
        const oy = Math.floor((landMinY - 8) / SOLID_CELL) * SOLID_CELL;
        const cols = Math.ceil((landMaxX + 8 - ox) / SOLID_CELL) + 1;
        const rows = Math.ceil((landMaxY + 8 - oy) / SOLID_CELL) + 1;
        const grid = new Uint8Array(cols * rows);
        const eps = 0.002;
        const markRing = (ring: readonly number[]): void => {
          const n = ring.length;
          if (n < 6) return;
          for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
            const ax = ring[j];
            const ay = ring[j + 1];
            const bx = ring[i];
            const by = ring[i + 1];
            const dx = bx - ax;
            const dy = by - ay;
            if (Math.abs(dx) >= Math.abs(dy)) {
              const gx0 = Math.max(0, Math.floor((Math.min(ax, bx) - eps - ox) / SOLID_CELL));
              const gx1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + eps - ox) / SOLID_CELL));
              for (let gx = gx0; gx <= gx1; gx += 1) {
                let t0 = 0;
                let t1 = 1;
                if (Math.abs(dx) > 1e-9) {
                  const ta = (ox + gx * SOLID_CELL - eps - ax) / dx;
                  const tb = (ox + (gx + 1) * SOLID_CELL + eps - ax) / dx;
                  t0 = Math.max(0, Math.min(ta, tb));
                  t1 = Math.min(1, Math.max(ta, tb));
                }
                const ya = ay + dy * t0;
                const yb = ay + dy * t1;
                const gy0 = Math.max(0, Math.floor((Math.min(ya, yb) - eps - oy) / SOLID_CELL));
                const gy1 = Math.min(rows - 1, Math.floor((Math.max(ya, yb) + eps - oy) / SOLID_CELL));
                for (let gy = gy0; gy <= gy1; gy += 1) grid[gy * cols + gx] = 1;
              }
            } else {
              const gy0 = Math.max(0, Math.floor((Math.min(ay, by) - eps - oy) / SOLID_CELL));
              const gy1 = Math.min(rows - 1, Math.floor((Math.max(ay, by) + eps - oy) / SOLID_CELL));
              for (let gy = gy0; gy <= gy1; gy += 1) {
                let t0 = 0;
                let t1 = 1;
                if (Math.abs(dy) > 1e-9) {
                  const ta = (oy + gy * SOLID_CELL - eps - ay) / dy;
                  const tb = (oy + (gy + 1) * SOLID_CELL + eps - ay) / dy;
                  t0 = Math.max(0, Math.min(ta, tb));
                  t1 = Math.min(1, Math.max(ta, tb));
                }
                const xa = ax + dx * t0;
                const xb = ax + dx * t1;
                const gx0 = Math.max(0, Math.floor((Math.min(xa, xb) - eps - ox) / SOLID_CELL));
                const gx1 = Math.min(cols - 1, Math.floor((Math.max(xa, xb) + eps - ox) / SOLID_CELL));
                for (let gx = gx0; gx <= gx1; gx += 1) grid[gy * cols + gx] = 1;
              }
            }
          }
        };
        for (const isl of layout.land.islands) {
          markRing(isl.poly.outer);
          for (const h of isl.poly.holes ?? []) markRing(h);
        }
        for (const cut of layout.land.canalCutouts) {
          markRing(cut.outer);
          for (const h of cut.holes ?? []) markRing(h);
        }
        this.solidGrid = grid;
        this.solidOriginX = ox;
        this.solidOriginY = oy;
        this.solidCols = cols;
        this.solidRows = rows;
        const sox = Math.floor((landMinX - 32) / STRUCT_CELL) * STRUCT_CELL;
        const soy = Math.floor((landMinY - 32) / STRUCT_CELL) * STRUCT_CELL;
        const sCols = Math.ceil((landMaxX + 32 - sox) / STRUCT_CELL) + 1;
        const sRows = Math.ceil((landMaxY + 32 - soy) / STRUCT_CELL) + 1;
        this.structMask = new Uint8Array(sCols * sRows);
        this.structOriginX = sox;
        this.structOriginY = soy;
        this.structCols = sCols;
        this.structRows = sRows;
      }
      const markStructMask = (b: { minX: number; maxX: number; minY: number; maxY: number }, bit: number): void => {
        if (this.structCols === 0) return;
        const gx0 = Math.max(0, Math.floor((b.minX - this.structOriginX) / STRUCT_CELL));
        const gx1 = Math.min(this.structCols - 1, Math.floor((b.maxX - this.structOriginX) / STRUCT_CELL));
        const gy0 = Math.max(0, Math.floor((b.minY - this.structOriginY) / STRUCT_CELL));
        const gy1 = Math.min(this.structRows - 1, Math.floor((b.maxY - this.structOriginY) / STRUCT_CELL));
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const row = gy * this.structCols;
          for (let gx = gx0; gx <= gx1; gx += 1) this.structMask[row + gx] |= bit;
        }
      };
      for (const br of layout.streets.bridges) {
        const dx = br.x1 - br.x0;
        const dy = br.y1 - br.y0;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        const halfW = br.width * 0.5;
        const paraW = br.style === 'rialto' ? 0.34 : br.style === 'accademia' ? 0.32 : 0.24;
        const outerHW = br.style === 'accademia' ? halfW + 0.04 : halfW;
        const innerHW = Math.max(0.25, halfW - paraW);
        const paraH = br.style === 'rialto' ? 1.25 : br.style === 'accademia' ? 1.26 : 0.94;
        const deckThick = br.style === 'rialto' ? 1.05 : 0.44;
        const baseZ = elevationAt((br.x0 + br.x1) * 0.5, (br.y0 + br.y1) * 0.5);
        // Exact rendered segment count matching src/render/static/bridges.ts:323-328 (F32)
        const segs =
          br.style === 'rialto'
            ? 16
            : br.style === 'accademia' || br.style === 'scalzi' || br.style === 'costituzione'
              ? 12
              : 6;
        const brBox = {
          x0: br.x0,
          y0: br.y0,
          dx,
          dy,
          len,
          halfW,
          innerHW,
          outerHW,
          paraH,
          deckThick,
          baseZ,
          arch: br.arch,
          segs,
          minX: Math.min(br.x0, br.x1) - outerHW - 3.5,
          maxX: Math.max(br.x0, br.x1) + outerHW + 3.5,
          minY: Math.min(br.y0, br.y1) - outerHW - 3.5,
          maxY: Math.max(br.y0, br.y1) + outerHW + 3.5,
        };
        addBoxToGrid(this.bridgeGrid, brBox, STRUCT_CELL);
        markStructMask(brBox, 1);
      }
      // Exact rendered Acqua Alta timber passerelle polylines matching src/render/static/ground.ts:327 (1.85 m wide, +1.48 m deck)
      for (const line of layout.land.passerelle) {
        for (let k = 0; k < line.length - 2; k += 2) {
          const ax = line[k];
          const ay = line[k + 1];
          const bx = line[k + 2];
          const by = line[k + 3];
          const dx = bx - ax;
          const dy = by - ay;
          const len = Math.hypot(dx, dy);
          if (len < 0.05) continue;
          const seg = {
            ax,
            ay,
            bx,
            by,
            dx,
            dy,
            len,
            minX: Math.min(ax, bx) - 3.8,
            maxX: Math.max(ax, bx) + 3.8,
            minY: Math.min(ay, by) - 3.8,
            maxY: Math.max(ay, by) + 3.8,
          };
          this.passerellaSegs.push(seg);
          addBoxToGrid(this.passerellaGrid, seg, STRUCT_CELL);
          markStructMask(seg, 2);
        }
      }
      for (const c of buildPasserellaCorners(layout.land.passerelle)) {
        const cBox = { ...c, minX: c.minX - 3.8, maxX: c.maxX + 3.8, minY: c.minY - 3.8, maxY: c.maxY + 3.8 };
        addBoxToGrid(this.passerellaCornerGrid, cBox, STRUCT_CELL);
        markStructMask(cBox, 2);
      }
      for (const r of buildPasserellaRamps(layout.streets)) {
        const rBox = { ...r, minX: r.minX - 3.8, maxX: r.maxX + 3.8, minY: r.minY - 3.8, maxY: r.maxY + 3.8 };
        addBoxToGrid(this.passerellaRampGrid, rBox, STRUCT_CELL);
        markStructMask(rBox, 2);
      }
    }
    const personModel = models.get('venice-person');
    if (personModel) {
      const pPos = personModel.geometry.getAttribute('position');
      if (pPos && pPos.count > 0) {
        let minSoleY = Infinity;
        let maxBX = 0;
        let maxBZ = 0;
        let maxBY = 0;
        let maxAZ = 0;
        const cLMax = Math.cos(0.44);
        const sLMax = Math.sin(0.44);
        const cAMax = Math.cos(0.44 * 0.72);
        const sAMax = Math.sin(0.44 * 0.72);
        const seenBody = new Set<string>();
        for (let i = 0; i < pPos.count; i += 1) {
          const vx = pPos.getX(i);
          const vy = pPos.getY(i);
          const vz = pPos.getZ(i);
          const bk = `${Math.round(vx * 100)},${Math.round(vy * 100)},${Math.round(vz * 100)}`;
          if (!seenBody.has(bk)) {
            seenBody.add(bk);
            this.bodyVerts.push(vx, vy, vz);
          }
          if (vy < minSoleY) minSoleY = vy;
          if (Math.abs(vx) > maxBX) maxBX = Math.abs(vx);
          if (Math.abs(vz) > maxBZ) maxBZ = Math.abs(vz);
          if (vy > maxBY) maxBY = vy;
          let az = Math.abs(vz);
          if (vy < 0.80 && Math.abs(vx) > 0.02) {
            const dy = vy - 0.80;
            az = Math.max(Math.abs(dy * sLMax + vz * cLMax), Math.abs(-dy * sLMax + vz * cLMax));
          } else if (vy >= 0.74 && vy <= 1.32 && Math.abs(vx) > 0.20) {
            const dy = vy - 1.30;
            az = Math.max(Math.abs(dy * sAMax + vz * cAMax), Math.abs(-dy * sAMax + vz * cAMax));
          }
          if (az > maxAZ) maxAZ = az;
        }
        if (maxBX > 0) this.maxBodyX = maxBX;
        if (maxBZ > 0) this.maxBodyZ = maxBZ;
        if (maxBY > 0) this.maxBodyY = maxBY;
        if (maxAZ > 0) this.maxAnimZ = Math.max(maxBZ, maxAZ);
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
        let maxR = 0;
        for (const [vx, vy, vz] of minYByXZ.values()) {
          this.shoeVerts.push(vx, vy, vz);
          if (vy <= minSoleY + 0.04) this.soleVerts.push(vx, vy, vz);
          const r = Math.hypot(vx, vy, vz);
          if (r > maxR) maxR = r;
        }
        this.maxShoeReach = maxR + 0.05;
        this.minSoleY = Number.isFinite(minSoleY) ? minSoleY : 0;
      }
      const personGeom = personModel.geometry.clone();
      const strideAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.maxPeople * 2), 2);
      strideAttr.setUsage(THREE.DynamicDrawUsage);
      personGeom.setAttribute('aStride', strideAttr);
      this.strideAttr = strideAttr;
      const mesh = new THREE.InstancedMesh(personGeom, paintedSlotMaterial(2, true), this.maxPeople);
      mesh.name = 'venice-crowd';
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.renderOrder = 6;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.personIds = [] as number[];
      // Initialize instanceColor buffer
      for (let i = 0; i < this.maxPeople; i += 1) mesh.setColorAt(i, OUTFIT_COLORS[i % OUTFIT_COLORS.length]);
      if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.peopleMesh = mesh;
      this.group.add(mesh);

      // Soft ground contact-shadow discs beneath every pedestrian so crowds visually anchor onto stone & sloped bridges
      const shGeom = new THREE.PlaneGeometry(0.60, 0.60);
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
        let minWheelY = Infinity;
        let maxCX = 0;
        let maxCZ = 0;
        let maxCY = 0;
        const seenCart = new Set<string>();
        for (let i = 0; i < cPos.count; i += 1) {
          const vx = cPos.getX(i);
          const vy = cPos.getY(i);
          const vz = cPos.getZ(i);
          const ck = `${Math.round(vx * 100)},${Math.round(vy * 100)},${Math.round(vz * 100)}`;
          if (!seenCart.has(ck)) {
            seenCart.add(ck);
            this.cartBodyVerts.push(vx, vy, vz);
          }
          if (vy < minWheelY) minWheelY = vy;
          if (Math.abs(vx) > maxCX) maxCX = Math.abs(vx);
          if (Math.abs(vz) > maxCZ) maxCZ = Math.abs(vz);
          if (vy > maxCY) maxCY = vy;
        }
        if (maxCX > 0) this.maxCartX = maxCX;
        if (maxCZ > 0) this.maxCartZ = maxCZ;
        if (maxCY > 0) this.maxCartY = maxCY;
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
        let maxCR = 0;
        for (const [vx, vy, vz] of minYByXZ.values()) {
          this.cartVerts.push(vx, vy, vz);
          if (vy <= minWheelY + 0.04) this.wheelVerts.push(vx, vy, vz);
          const r = Math.hypot(vx, vy, vz);
          if (r > maxCR) maxCR = r;
        }
        this.maxCartReach = maxCR + 0.05;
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

  /** Snapshot current resolved world poses right before a sim step so 60 FPS sub-tick interpolation glides smoothly. */
  capturePrev(): void {
    for (const entry of this.poseCache.values()) {
      entry.hasPrev = true;
      entry.prevPz = entry.pz;
      entry.prevRx = entry.rx;
      entry.prevRy = entry.ry;
      entry.prevRz = entry.rz;
      entry.prevShZ = entry.shZ;
      entry.prevShNx = entry.shNx;
      entry.prevShNy = entry.shNy;
      entry.prevShNz = entry.shNz;
      entry.prevShScale = entry.shScale;
      entry.prevH = entry.ph;
      entry.prevHasCart = entry.hasCart;
      entry.prevCx = entry.cx;
      entry.prevCy = entry.cy;
      entry.prevCz = entry.cz;
      entry.prevCh = entry.ch;
      entry.prevCPitch = entry.cPitch;
      entry.prevOnElevated = entry.onElevated;
      entry.prevTargetZ = entry.targetZ;
      entry.prevGaitScale = entry.gaitScale;
    }
  }

  /** Clear interpolation history after a clock jump or fast-forward so pedestrians never smear across Venice. */
  resetInterpolation(): void {
    for (const entry of this.poseCache.values()) {
      entry.hasPrev = false;
    }
  }

  /** Return the latest smoothly interpolated world position of `personId` for 60 FPS camera follow. */
  renderedPositionOf(personId: number): { x: number; y: number; h: number } | null {
    const entry = this.poseCache.get(personId);
    return entry ? { x: entry.lastX, y: entry.lastY, h: entry.lastZ + 1.2 } : null;
  }

  private hasStructBit(x: number, y: number, bit: number): boolean {
    if (this.structCols === 0) return true;
    const gx = Math.floor((x - this.structOriginX) / STRUCT_CELL);
    const gy = Math.floor((y - this.structOriginY) / STRUCT_CELL);
    if (gx < 0 || gx >= this.structCols || gy < 0 || gy >= this.structRows) return false;
    return (this.structMask[gy * this.structCols + gx] & bit) !== 0;
  }

  /** Return true iff `(x, y)` sits strictly inside solid stone pavement or a bridge clear carriageway (inside solid parapets, F32/R17). */
  private isSupportedPoint(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    if (this.hasStructBit(x, y, 1)) {
      const key = cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL));
      const bList = this.bridgeGrid.get(key);
      if (bList) {
        for (let i = 0; i < bList.length; i += 1) {
          const br = bList[i];
          if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
          const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
          if (proj < 0.02 || proj > br.len - 0.02) continue;
          const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
          if (perp <= br.innerHW - 0.02) return true;
        }
      }
    }
    return this.isOnSolidLand(x, y);
  }

  private bridgeDeckAtProj(br: BridgeRect, proj: number): number {
    const u = Math.max(0, Math.min(1, proj / br.len));
    const segF = u * br.segs;
    const i0 = Math.min(br.segs - 1, Math.floor(segF));
    const frac = segF - i0;
    const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
    const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
    return z0 + (z1 - z0) * frac;
  }

  /** True iff any decoded (and optionally gait-swung) 3D vertex of an actor intersects a solid bridge parapet wall
   *  `[innerHW, outerHW] x [dz - deckThick, dz + paraH]` at deck/abutment level (`rz >= dz - 0.45`, R17). */
  private hitsBridgeParapet(
    rx: number,
    ry: number,
    rz: number,
    heading: number,
    s: number,
    isPerson: boolean,
    gAmp = 0,
    margin = 0.015,
  ): boolean {
    if (!this.hasSupportIndex || !this.hasStructBit(rx, ry, 1)) return false;
    const bList = this.bridgeGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
    if (!bList) return false;
    const halfLat = isPerson ? this.maxBodyX : this.maxCartX;
    const halfFwd = isPerson ? this.maxBodyZ + (this.maxAnimZ - this.maxBodyZ) * gAmp : this.maxCartZ;
    const height = isPerson ? this.maxBodyY : this.maxCartY;
    const hx = Math.cos(heading);
    const hy = Math.sin(heading);
    const lat = halfLat * s;
    const fwd = halfFwd * s;
    const topZ = rz + height * s;
    const th = heading + Math.PI * 0.5;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const verts = isPerson ? this.bodyVerts : this.cartBodyVerts;
    const gSins = isPerson && gAmp > 0.01 ? [-1, 0, 1] : [0];
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
      const invL = 1 / br.len;
      const ux = br.dx * invL;
      const uy = br.dy * invL;
      const cosA = Math.abs(hx * ux + hy * uy);
      const sinA = Math.abs(-hx * uy + hy * ux);
      const alongR = fwd * cosA + lat * sinA + margin;
      const projC = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
      if (projC + alongR <= 0 || projC - alongR >= br.len) continue;
      const perpR = lat * cosA + fwd * sinA + margin;
      const perpC = Math.abs(-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
      if (perpC - perpR >= br.outerHW || perpC + perpR <= br.innerHW) continue;
      const dzC = this.bridgeDeckAtProj(br, projC);
      if (rz < dzC - 0.55) continue;
      if (rz >= dzC + br.paraH + 0.35 || topZ <= dzC - br.deckThick - 0.35) continue;
      // Exact vertex check against the parapet masonry volume (eliminates empty OBB-corner false positives!)
      if (verts.length === 0) return true;
      for (let gi = 0; gi < gSins.length; gi += 1) {
        const gSin = gSins[gi];
        const gSwing = gSin * 0.44 * gAmp;
        const cL = Math.cos(gSwing);
        const sPos = Math.sin(gSwing);
        const armA = gSwing * 0.72;
        const cA = Math.cos(armA);
        const sAPos = Math.sin(armA);
        for (let k = 0; k < verts.length; k += 3) {
          const vx = verts[k];
          let ty = verts[k + 1];
          let tz = verts[k + 2];
          if (isPerson && gAmp > 0.01 && gSin !== 0) {
            if (ty < 0.80 && Math.abs(vx) > 0.02) {
              const sL = vx < 0 ? sPos : -sPos;
              const dy = ty - 0.80;
              ty = Math.max(0, 0.80 + dy * cL - tz * sL);
              tz = dy * sL + tz * cL;
            } else if (ty >= 0.74 && ty <= 1.32 && Math.abs(vx) > 0.20) {
              const sA = vx < 0 ? -sAPos : sAPos;
              const dy = ty - 1.30;
              ty = 1.30 + dy * cA - tz * sA;
              tz = dy * sA + tz * cA;
            }
            if (ty >= 0.78) ty += Math.abs(gSin) * 0.032 * gAmp;
          }
          const wx = rx + (cs * vx + sn * tz) * s;
          const wy = ry + (sn * vx - cs * tz) * s;
          const proj = ((wx - br.x0) * br.dx + (wy - br.y0) * br.dy) * invL;
          if (proj <= -margin || proj >= br.len + margin) continue;
          const perp = Math.abs(-(wx - br.x0) * br.dy + (wy - br.y0) * br.dx) * invL;
          if (perp <= br.innerHW - margin || perp >= br.outerHW + margin) continue;
          const dz = this.bridgeDeckAtProj(br, proj);
          if (rz < dz - 0.45) continue;
          const wz = rz + ty * s;
          if (wz >= dz - br.deckThick - 0.01 && wz <= dz + br.paraH + 0.01) return true;
        }
      }
    }
    return false;
  }

  private classifySolidCell(gx: number, gy: number): number {
    if (gx < 0 || gx >= this.solidCols || gy < 0 || gy >= this.solidRows) return 3;
    const idx = gy * this.solidCols + gx;
    const state = this.solidGrid[idx];
    if (state !== 0) return state;
    const inside = this.isOnSolidLandExact(
      this.solidOriginX + (gx + 0.5) * SOLID_CELL,
      this.solidOriginY + (gy + 0.5) * SOLID_CELL,
    );
    const next = inside ? 2 : 3;
    this.solidGrid[idx] = next;
    return next;
  }

  /** True iff the ENTIRE square `[x - r, x + r] × [y - r, y + r]` sits strictly inside non-boundary solid land (exact O(1), R22). */
  private isSolidDisk(x: number, y: number, r: number): boolean {
    if (!this.hasSupportIndex) return true;
    const gx0 = Math.floor((x - r - this.solidOriginX) / SOLID_CELL);
    const gx1 = Math.floor((x + r - this.solidOriginX) / SOLID_CELL);
    const gy0 = Math.floor((y - r - this.solidOriginY) / SOLID_CELL);
    const gy1 = Math.floor((y + r - this.solidOriginY) / SOLID_CELL);
    for (let gy = gy0; gy <= gy1; gy += 1) {
      for (let gx = gx0; gx <= gx1; gx += 1) {
        if (this.classifySolidCell(gx, gy) !== 2) return false;
      }
    }
    return true;
  }

  /** True iff `(x, y)` sits on solid island stone outside every canal cutout (ignores overhead bridges). */
  private isOnSolidLand(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    if (this.solidCols > 0) {
      const state = this.classifySolidCell(
        Math.floor((x - this.solidOriginX) / SOLID_CELL),
        Math.floor((y - this.solidOriginY) / SOLID_CELL),
      );
      if (state === 2) return true;
      if (state === 3) return false;
    }
    return this.isOnSolidLandExact(x, y);
  }

  private isOnSolidLandExact(x: number, y: number): boolean {
    if (!this.hasSupportIndex) return true;
    const key = cellKey(Math.floor(x / GRID_CELL), Math.floor(y / GRID_CELL));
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

  /** Exact rendered walkable elevation at `(x, y)`: piecewise-linear bridge deck -> deployed passerella -> stone (F32).
   *  When `maxDeckZ` is supplied and solid stone exists beneath `(x, y)`, overhead bridge overpasses above `maxDeckZ`
   *  are ignored so ground-level fondamenta walkers pass smoothly UNDER high bridges without 4+ m vertical teleports! */
  private surfaceAt(x: number, y: number, passerelleDeployed: boolean, maxDeckZ = Infinity): number {
    const d = this.deckZAt(x, y, maxDeckZ);
    const pz = passerelleDeployed ? this.passerellaZAt(x, y) : -Infinity;
    if (d > -Infinity && pz > -Infinity) {
      if (pz >= d) return pz;
      if (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(pz - maxDeckZ) < Math.abs(d - maxDeckZ)) {
        return pz;
      }
      return d;
    }
    if (d > -Infinity) return d;
    if (pz > -Infinity) return pz;
    return elevationAt(x, y);
  }

  /** Verify center AND every single decoded low shoe/wheel vertex sits strictly on solid stone or a rendered bridge deck
   *  with tight vertical coherence across all low vertices (<= maxSpread m, never straddling a bridge-end cliff, F32). */
  private isModelSupported(
    rx: number,
    ry: number,
    heading: number,
    s: number,
    verts: readonly number[],
    contactVerts: readonly number[],
    passerelleDeployed: boolean,
    maxSpread = 0.11,
    pitch = 0,
    maxDeckZ = Infinity,
  ): boolean {
    if (!this.hasSupportIndex) return true;
    const theta = heading + Math.PI / 2;
    const cT = Math.cos(theta);
    const sT = Math.sin(theta);
    const cP = Math.cos(pitch);
    const sP = Math.sin(pitch);
    const nearBridge = this.isNearBridge(rx, ry, 1.0);
    const nearPass = passerelleDeployed && this.isNearPasserella(rx, ry, 0.85);
    // Exact O(1) solid-interior fast path when far from bridges, passerelle and shorelines (R22)
    if (!nearBridge && !nearPass) {
      const reach = (verts === this.shoeVerts ? this.maxShoeReach : this.maxCartReach) * s;
      if (this.isSolidDisk(rx, ry, reach)) return true;
    }
    // 1. Verify EVERY low model vertex sits horizontally on solid stone or bridge clear carriageway
    //    AND full 3D body clears every solid stone/timber bridge parapet wall at deck/abutment level (R17).
    if (nearBridge) {
      if (!this.isSupportedPoint(rx, ry)) return false;
      const isPerson = verts === this.shoeVerts;
      const estZ = this.surfaceAt(rx, ry, passerelleDeployed, maxDeckZ);
      if (this.hitsBridgeParapet(rx, ry, estZ, heading, s, isPerson, 0, 0.015)) {
        return false;
      }
      for (let i = 0; i < verts.length; i += 3) {
        const lx0 = verts[i] * s;
        const ly0 = verts[i + 1] * s;
        const lz0 = verts[i + 2] * s;
        const lz = ly0 * sP + lz0 * cP;
        const vx = rx + lx0 * cT + lz * sT;
        const vy = ry + lx0 * sT - lz * cT;
        if (!this.isSupportedPoint(vx, vy)) return false;
      }
    } else {
      if (!this.isOnSolidLand(rx, ry)) return false;
      for (let i = 0; i < verts.length; i += 3) {
        const lx0 = verts[i] * s;
        const ly0 = verts[i + 1] * s;
        const lz0 = verts[i + 2] * s;
        const lz = ly0 * sP + lz0 * cP;
        const vx = rx + lx0 * cT + lz * sT;
        const vy = ry + lx0 * sT - lz * cT;
        if (!this.isOnSolidLand(vx, vy)) return false;
      }
    }
    // Fast path for flat paving far from bridges and passerelle (stone gradient < 0.005 m across a 0.35 m shoe, R22!)
    if (!nearBridge && !nearPass) {
      return true;
    }
    // Continuous sloped bridge-deck path: when center and every low vertex sit on the SAME sloped bridge deck,
    // verify vertical coherence against the deck's exact tangent plane (<= 0.08 m) instead of a flat horizontal
    // 0.10 m cap, which rejected 25-deg arched Venetian footbridges and hurled walkers 3.6 m off the bridge (F32, R17)!
    const rawDeck = nearBridge ? this.deckInfoAt(rx, ry, maxDeckZ) : null;
    const rawPass = nearPass ? this.passerellaInfoAt(rx, ry) : null;
    const usePass =
      rawPass !== null &&
      (rawDeck === null ||
        rawPass.z >= rawDeck.z ||
        (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(rawPass.z - maxDeckZ) < Math.abs(rawDeck.z - maxDeckZ)));
    const centerDeck = usePass ? null : rawDeck;
    const centerPass = usePass ? rawPass : null;
    const centerPlane = centerDeck ?? centerPass;
    if (centerPlane) {
      let allOnDeck = true;
      for (let i = 0; i < verts.length; i += 3) {
        const lx0 = verts[i] * s;
        const ly0 = verts[i + 1] * s;
        const lz0 = verts[i + 2] * s;
        const lz = ly0 * sP + lz0 * cP;
        const vx = rx + lx0 * cT + lz * sT;
        const vy = ry + lx0 * sT - lz * cT;
        const vDeck = centerDeck ? this.deckInfoAt(vx, vy, maxDeckZ) : this.passerellaInfoAt(vx, vy);
        if (!vDeck) {
          allOnDeck = false;
          break;
        }
        const planeZ = centerPlane.z - (centerPlane.nx * (vx - rx) - centerPlane.nz * (vy - ry)) / Math.max(0.2, centerPlane.ny);
        if (Math.abs(vDeck.z - planeZ) > 0.12) {
          allOnDeck = false;
          break;
        }
      }
      if (allOnDeck) return true;
    }
    // 2. Verify vertical coherence strictly across bottom-most sole/wheel contact vertices (never mixing shins/handles!)
    const check = contactVerts.length > 0 ? contactVerts : verts;
    let minReq = Infinity;
    let maxReq = -Infinity;
    for (let i = 0; i < check.length; i += 3) {
      const lx0 = check[i] * s;
      const ly0 = check[i + 1] * s;
      const lz0 = check[i + 2] * s;
      const ly = ly0 * cP - lz0 * sP;
      const lz = ly0 * sP + lz0 * cP;
      const vx = rx + lx0 * cT + lz * sT;
      const vy = ry + lx0 * sT - lz * cT;
      const surf = this.surfaceAt(vx, vy, passerelleDeployed, maxDeckZ);
      const req = surf - ly;
      if (req < minReq) minReq = req;
      if (req > maxReq) maxReq = req;
    }
    if (maxReq - minReq > maxSpread) return false;
    // 3. Also ensure NO higher low-body vertex (e.g. shin/ankle/chassis) penetrates a higher bridge/passerella step
    //    above the grounded sole/wheel plane (prevents a shin clipping a bridge abutment and levitating soles, F32!).
    for (let i = 0; i < verts.length; i += 3) {
      const lx0 = verts[i] * s;
      const ly0 = verts[i + 1] * s;
      const lz0 = verts[i + 2] * s;
      const ly = ly0 * cP - lz0 * sP;
      const lz = ly0 * sP + lz0 * cP;
      const vx = rx + lx0 * cT + lz * sT;
      const vy = ry + lx0 * sT - lz * cT;
      const surf = this.surfaceAt(vx, vy, passerelleDeployed, maxDeckZ);
      if (maxReq + ly < surf - 0.008) return false;
    }
    return true;
  }

  /** Exact piecewise-linear rendered bridge deck top elevation & Three.js unit upward normal at `(x, y)` (F32).
   *  `targetZ`: `Infinity` = highest deck; `-1e9` = ground-only mode (never grab overhead bridges above ground paving);
   *  finite bridge elevation = pick the deck closest to `targetZ` (within `±0.65 m` when on land, or closest overall over water)
   *  so overlapping Venetian bridges (e.g. Ponte del Prefetto beside Ponte Papadopoli) NEVER cross-snap walkers! */
  private deckInfoAt(x: number, y: number, targetZ = Infinity): { z: number; nx: number; ny: number; nz: number } | null {
    if (!this.hasSupportIndex || !this.hasStructBit(x, y, 1)) return null;
    const key = cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL));
    const bList = this.bridgeGrid.get(key);
    if (!bList) return null;
    const groundOnly = targetZ < -1e6;
    const useTarget = Number.isFinite(targetZ) && !groundOnly;
    let bestMatch: { z: number; nx: number; ny: number; nz: number } | null = null;
    let bestMatchErr = Infinity;
    let bestFallback: { z: number; nx: number; ny: number; nz: number } | null = null;
    let bestFallbackScore = Infinity;
    const makeInfo = (br: (typeof bList)[number], z: number, z0: number, z1: number) => {
      const segLen = br.len / br.segs;
      const slope = segLen > 1e-4 ? (z1 - z0) / segLen : 0;
      const ux = br.dx / br.len;
      const uy = br.dy / br.len;
      const inv = 1 / Math.hypot(-slope * ux, 1, slope * uy);
      return { z, nx: -slope * ux * inv, ny: inv, nz: slope * uy * inv };
    };
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
      if (proj < 0 || proj > br.len) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
      if (perp <= br.halfW) {
        const u = Math.max(0, Math.min(1, proj / br.len));
        const segF = u * br.segs;
        const i0 = Math.min(br.segs - 1, Math.floor(segF));
        const frac = segF - i0;
        const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
        const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
        const z = z0 + (z1 - z0) * frac;
        if (groundOnly) {
          const gErr = Math.abs(z - elevationAt(x, y));
          if (gErr <= 0.35 && gErr < bestFallbackScore) {
            bestFallbackScore = gErr;
            bestFallback = makeInfo(br, z, z0, z1);
          }
        } else if (useTarget) {
          const err = Math.abs(z - targetZ);
          if (err <= 0.65 && err < bestMatchErr) {
            bestMatchErr = err;
            bestMatch = makeInfo(br, z, z0, z1);
          }
          if (err < bestFallbackScore) {
            bestFallbackScore = err;
            bestFallback = makeInfo(br, z, z0, z1);
          }
        } else if (!bestMatch || z > bestMatch.z) {
          bestMatch = makeInfo(br, z, z0, z1);
        }
      }
    }
    if (groundOnly) return bestFallback && !this.isOnSolidLand(x, y) ? bestFallback : null;
    if (bestMatch) return bestMatch;
    if (!bestFallback) return null;
    if (useTarget && this.isOnSolidLand(x, y)) return null;
    return bestFallback;
  }

  /** Zero-allocation exact piecewise-linear rendered bridge deck top elevation at `(x, y)` matching bridges.ts triangles (F32, R22). */
  private deckZAt(x: number, y: number, targetZ = Infinity): number {
    if (!this.hasSupportIndex || !this.hasStructBit(x, y, 1)) return -Infinity;
    const bList = this.bridgeGrid.get(cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL)));
    if (!bList) return -Infinity;
    const groundOnly = targetZ < -1e6;
    const useTarget = Number.isFinite(targetZ) && !groundOnly;
    let bestMatch = -Infinity;
    let bestMatchErr = Infinity;
    let bestFallback = -Infinity;
    let bestFallbackScore = Infinity;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
      if (proj < 0 || proj > br.len) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
      if (perp <= br.halfW) {
        const u = Math.max(0, Math.min(1, proj / br.len));
        const segF = u * br.segs;
        const i0 = Math.min(br.segs - 1, Math.floor(segF));
        const frac = segF - i0;
        const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
        const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
        const z = z0 + (z1 - z0) * frac;
        if (groundOnly) {
          const gErr = Math.abs(z - elevationAt(x, y));
          if (gErr <= 0.35 && gErr < bestFallbackScore) {
            bestFallbackScore = gErr;
            bestFallback = z;
          }
        } else if (useTarget) {
          const err = Math.abs(z - targetZ);
          if (err <= 0.65 && err < bestMatchErr) {
            bestMatchErr = err;
            bestMatch = z;
          }
          if (err < bestFallbackScore) {
            bestFallbackScore = err;
            bestFallback = z;
          }
        } else if (z > bestMatch) {
          bestMatch = z;
        }
      }
    }
    if (groundOnly) return bestFallback > -Infinity && !this.isOnSolidLand(x, y) ? bestFallback : -Infinity;
    if (bestMatch > -Infinity) return bestMatch;
    if (bestFallback === -Infinity) return -Infinity;
    if (useTarget && this.isOnSolidLand(x, y)) return -Infinity;
    return bestFallback;
  }

  /** Exact local upward unit normal in Three.js `(X, Y_up, Z = -mapY)` space so contact shadows hug sloped bridges & ramps (F32). */
  private surfaceNormalAt(x: number, y: number, passerelleDeployed: boolean, maxDeckZ = Infinity): [number, number, number] {
    const info = this.deckInfoAt(x, y, maxDeckZ);
    const pInfo = passerelleDeployed ? this.passerellaInfoAt(x, y) : null;
    if (info && pInfo) {
      if (pInfo.z >= info.z) return [pInfo.nx, pInfo.ny, pInfo.nz];
      if (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(pInfo.z - maxDeckZ) < Math.abs(info.z - maxDeckZ)) {
        return [pInfo.nx, pInfo.ny, pInfo.nz];
      }
      return [info.nx, info.ny, info.nz];
    }
    if (info) return [info.nx, info.ny, info.nz];
    if (pInfo) return [pInfo.nx, pInfo.ny, pInfo.nz];
    return [0, 1, 0];
  }

  /** Exact rendered Acqua Alta timber passerella height & unit upward normal at `(x, y)` (flat deck, corner disk, or sloped ramp). */
  private passerellaInfoAt(x: number, y: number, pad = 0.005): { z: number; nx: number; ny: number; nz: number } | null {
    if (!this.hasStructBit(x, y, 2)) return null;
    const key = cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL));
    const endTol = pad < 0 ? -pad : 0;
    const pList = this.passerellaGrid.get(key);
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX - endTol || x > seg.maxX + endTol || y < seg.minY - endTol || y > seg.maxY + endTol) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj < -endTol || proj > seg.len + endTol) continue;
        const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
        if (perp <= PASSERELLA_HALF_W - pad) return { z: PASSERELLA_DECK_H, nx: 0, ny: 1, nz: 0 };
      }
    }
    const cList = this.passerellaCornerGrid.get(key);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        // Inscribed radius of 16-gon = r * cos(pi/16) ~= 0.98078 * r
        const effR = c.r * 0.9807 - pad;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= effR * effR) return { z: PASSERELLA_DECK_H, nx: 0, ny: 1, nz: 0 };
      }
    }
    const rList = this.passerellaRampGrid.get(key);
    if (rList) {
      let best: { z: number; nx: number; ny: number; nz: number } | null = null;
      for (let i = 0; i < rList.length; i += 1) {
        const r = rList[i];
        if (x < r.minX - endTol || x > r.maxX + endTol || y < r.minY - endTol || y > r.maxY + endTol) continue;
        const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
        if (proj < -endTol || proj > r.len + endTol) continue;
        const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
        if (perp <= PASSERELLA_HALF_W - pad) {
          const u = Math.max(0, Math.min(1, proj / r.len));
          const z = rampZAtU(r, u);
          if (!best || z > best.z) {
            if (u <= r.flatFrac) {
              best = { z, nx: 0, ny: 1, nz: 0 };
            } else {
              const slopeLen = Math.max(0.1, r.len * (1 - r.flatFrac));
              const slope = (r.zB - r.zA) / slopeLen;
              const ux = r.dx / r.len;
              const uy = r.dy / r.len;
              const inv = 1 / Math.hypot(-slope * ux, 1, slope * uy);
              best = { z, nx: -slope * ux * inv, ny: inv, nz: slope * uy * inv };
            }
          }
        }
      }
      if (best) return best;
    }
    return null;
  }

  /** Zero-allocation rendered Acqua Alta timber passerella elevation at `(x, y)` (R22). */
  private passerellaZAt(x: number, y: number, pad = 0.005): number {
    if (!this.hasStructBit(x, y, 2)) return -Infinity;
    const key = cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL));
    const endTol = pad < 0 ? -pad : 0;
    const pList = this.passerellaGrid.get(key);
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX - endTol || x > seg.maxX + endTol || y < seg.minY - endTol || y > seg.maxY + endTol) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj < -endTol || proj > seg.len + endTol) continue;
        const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
        if (perp <= PASSERELLA_HALF_W - pad) return PASSERELLA_DECK_H;
      }
    }
    const cList = this.passerellaCornerGrid.get(key);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        const effR = c.r * 0.9807 - pad;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= effR * effR) return PASSERELLA_DECK_H;
      }
    }
    const rList = this.passerellaRampGrid.get(key);
    if (rList) {
      let best = -Infinity;
      for (let i = 0; i < rList.length; i += 1) {
        const r = rList[i];
        if (x < r.minX - endTol || x > r.maxX + endTol || y < r.minY - endTol || y > r.maxY + endTol) continue;
        const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
        if (proj < -endTol || proj > r.len + endTol) continue;
        const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
        if (perp <= PASSERELLA_HALF_W - pad) {
          const u = Math.max(0, Math.min(1, proj / r.len));
          const z = rampZAtU(r, u);
          if (z > best) best = z;
        }
      }
      if (best > -Infinity) return best;
    }
    return -Infinity;
  }

  private isOnPasserella(x: number, y: number, pad = 0.005): boolean {
    return this.passerellaZAt(x, y, pad) > -Infinity;
  }

  private isOnPasserellaRamp(x: number, y: number): boolean {
    if (!this.hasStructBit(x, y, 2)) return false;
    const rList = this.passerellaRampGrid.get(cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL)));
    if (!rList) return false;
    for (let i = 0; i < rList.length; i += 1) {
      const r = rList[i];
      if (x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) continue;
      const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
      if (proj < -0.5 || proj > r.len + 0.5) continue;
      const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
      if (perp <= PASSERELLA_HALF_W + 0.15) return true;
    }
    return false;
  }

  /** True iff a point AND a 5-point cross of radius `r` sit inside the union of passerella segments (guards open ends & V-wedge bends!). */
  private isSafelyOnPasserella(x: number, y: number, r = 0.03): boolean {
    // Fast convex interior check: if inside any single segment or corner disk with full margin r+0.005, all 5 cross pts are guaranteed inside!
    const key = cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL));
    const margin = r + 0.005;
    const pList = this.passerellaGrid.get(key);
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX || x > seg.maxX || y < seg.minY || y > seg.maxY) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj >= margin && proj <= seg.len - margin) {
          const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
          if (perp <= PASSERELLA_HALF_W - margin) return true;
        }
      }
    }
    const cList = this.passerellaCornerGrid.get(key);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        const effR = c.r * 0.9807 - margin;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= effR * effR) return true;
      }
    }
    return (
      this.isOnPasserella(x, y) &&
      this.isOnPasserella(x + r, y) &&
      this.isOnPasserella(x - r, y) &&
      this.isOnPasserella(x, y + r) &&
      this.isOnPasserella(x, y - r)
    );
  }

  private isNearPasserella(x: number, y: number, pad = 2.5): boolean {
    if (!this.hasStructBit(x, y, 2)) return false;
    const key = cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL));
    const pList = this.passerellaGrid.get(key);
    if (pList) {
      for (let i = 0; i < pList.length; i += 1) {
        const seg = pList[i];
        if (x < seg.minX - pad || x > seg.maxX + pad || y < seg.minY - pad || y > seg.maxY + pad) continue;
        const proj = ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / seg.len;
        if (proj < -pad || proj > seg.len + pad) continue;
        const perp = Math.abs(-(x - seg.ax) * seg.dy + (y - seg.ay) * seg.dx) / seg.len;
        if (perp <= PASSERELLA_HALF_W + pad) return true;
      }
    }
    const cList = this.passerellaCornerGrid.get(key);
    if (cList) {
      for (let i = 0; i < cList.length; i += 1) {
        const c = cList[i];
        const rPad = c.r + pad;
        const dx = x - c.x;
        const dy = y - c.y;
        if (dx * dx + dy * dy <= rPad * rPad) return true;
      }
    }
    const rList = this.passerellaRampGrid.get(key);
    if (rList) {
      for (let i = 0; i < rList.length; i += 1) {
        const r = rList[i];
        if (x < r.minX - pad || x > r.maxX + pad || y < r.minY - pad || y > r.maxY + pad) continue;
        const proj = ((x - r.ax) * r.dx + (y - r.ay) * r.dy) / r.len;
        if (proj < -pad || proj > r.len + pad) continue;
        const perp = Math.abs(-(x - r.ax) * r.dy + (y - r.ay) * r.dx) / r.len;
        if (perp <= PASSERELLA_HALF_W + pad) return true;
      }
    }
    return false;
  }

  private isNearBridge(x: number, y: number, pad = 2.5): boolean {
    if (!this.hasStructBit(x, y, 1)) return false;
    const bList = this.bridgeGrid.get(cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL)));
    if (!bList) return false;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX - pad || x > br.maxX + pad || y < br.minY - pad || y > br.maxY + pad) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
      if (proj < -pad || proj > br.len + pad) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
      if (perp <= br.halfW + pad) return true;
    }
    return false;
  }

  /** True iff ANY physical bridge deck or deployed passerella slab intersects `[wz - 0.002, wz + 0.72]` at `(x, y)`
   *  (catches lower bridge abutments even when a higher overlapping bridge sits 2 m overhead!). */
  private hasLowObstacleAt(x: number, y: number, wz: number, passerelleDeployed: boolean): boolean {
    if (passerelleDeployed) {
      const pz = this.passerellaZAt(x, y, -0.025);
      if (pz > wz - 0.002 && pz - wz <= 0.78) return true;
    }
    const bList = this.bridgeGrid.get(cellKey(Math.floor(x / STRUCT_CELL), Math.floor(y / STRUCT_CELL)));
    if (!bList) return false;
    for (let i = 0; i < bList.length; i += 1) {
      const br = bList[i];
      if (x < br.minX || x > br.maxX || y < br.minY || y > br.maxY) continue;
      const proj = ((x - br.x0) * br.dx + (y - br.y0) * br.dy) / br.len;
      if (proj < -0.02 || proj > br.len + 0.02) continue;
      const perp = Math.abs(-(x - br.x0) * br.dy + (y - br.y0) * br.dx) / br.len;
      if (perp > br.halfW + 0.02) continue;
      const u = Math.max(0, Math.min(1, proj / br.len));
      const segF = u * br.segs;
      const i0 = Math.min(br.segs - 1, Math.floor(segF));
      const frac = segF - i0;
      const z0 = br.baseZ + 0.25 + bridgeArchOffset(i0 / br.segs, br.arch);
      const z1 = br.baseZ + 0.25 + bridgeArchOffset((i0 + 1) / br.segs, br.arch);
      const z = z0 + (z1 - z0) * frac;
      if (z > wz - 0.006 && z - wz <= 0.72) return true;
    }
    return false;
  }

  private isNearGroundStep(x: number, y: number, z: number): boolean {
    const r = 0.65;
    return (
      Math.abs(elevationAt(x + r, y) - z) > 0.005 ||
      Math.abs(elevationAt(x - r, y) - z) > 0.005 ||
      Math.abs(elevationAt(x, y + r) - z) > 0.005 ||
      Math.abs(elevationAt(x, y - r) - z) > 0.005 ||
      Math.abs(elevationAt(x + r, y + r) - z) > 0.005 ||
      Math.abs(elevationAt(x - r, y + r) - z) > 0.005 ||
      Math.abs(elevationAt(x + r, y - r) - z) > 0.005 ||
      Math.abs(elevationAt(x - r, y - r) - z) > 0.005
    );
  }

  /** Map a person's simulation height `simZ` to a `deckInfoAt` target: ground walkers get `-1e9` (ground-only,
   *  never grabbing overhead bridges), while bridge walkers pass `simZ` to lock onto their exact bridge deck. */
  private bridgeTargetFor(x: number, y: number, simZ: number, passerelleDeployed: boolean): number {
    const g = elevationAt(x, y);
    if (simZ <= g + 0.08) return -1e9;
    if (passerelleDeployed && Math.abs(simZ - 1.48) < 0.04 && this.isOnPasserella(x, y) && !this.isNearBridge(x, y, 0.5)) {
      return -1e9;
    }
    return simZ;
  }

  /** Fit a ground contact shadow scale strictly onto the local surface (all 8 perimeter samples) so zero shadow edges float or clip (F32). */
  private fitShadowPose(
    rx: number,
    ry: number,
    shZ: number,
    shNx: number,
    shNy: number,
    shNz: number,
    s: number,
    passerelleDeployed: boolean,
    maxDeckZ = Infinity,
  ): { shScale: number; shNx: number; shNy: number; shNz: number } {
    if (!this.hasSupportIndex) return { shScale: s, shNx, shNy, shNz };
    const nearBridge = this.isNearBridge(rx, ry, 1.0);
    const nearPass = passerelleDeployed && this.isNearPasserella(rx, ry, 1.0);
    if (!nearBridge && !nearPass && !this.isNearGroundStep(rx, ry, shZ)) {
      return { shScale: s, shNx: 0, shNy: 1, shNz: 0 };
    }
    const shMaxDeckZ = maxDeckZ;
    shNormal.set(shNx, shNy, shNz);
    quat.setFromUnitVectors(yAxis, shNormal);
    for (const mult of [1.0, 0.72, 0.50, 0.34, 0.22, 0.12]) {
      const trySc = s * mult;
      const half = 0.30 * trySc;
      let ok = true;
      for (const sx of [-half, 0, half]) {
        for (const sz of [-half, 0, half]) {
          pos.set(sx, 0, sz).applyQuaternion(quat);
          const wx = rx + pos.x;
          const wy = ry - pos.z;
          const wz = shZ + 0.028 + pos.y;
          if (shMaxDeckZ < -1e6 ? !this.isOnSolidLand(wx, wy) : !this.isSupportedPoint(wx, wy)) {
            ok = false;
            break;
          }
          const surf = this.surfaceAt(wx, wy, passerelleDeployed, shMaxDeckZ);
          if (wz - surf < 0.002 || wz - surf > 0.068) {
            ok = false;
            break;
          }
          // Also ensure the shadow disc never penetrates ANY adjacent low bridge abutment or timber passerella step!
          if (this.hasLowObstacleAt(wx, wy, wz, passerelleDeployed)) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (ok) return { shScale: trySc, shNx, shNy, shNz };
    }
    return { shScale: 0, shNx: 0, shNy: 1, shNz: 0 };
  }

  /** Compute the maximum GPU gait amplitude scale `[0..1]` whose exact GPU-swung sole vertices stay supported
   *  and flush with the same timber passerella, sloped bridge deck, or canal-edge paving (F32). */
  private maxGaitScaleAt(
    rx: number,
    ry: number,
    heading: number,
    s: number,
    baseZ: number,
    passerelleDeployed: boolean,
    maxDeckZ = Infinity,
  ): number {
    if (!this.hasSupportIndex) return 1.0;
    const verts = this.soleVerts.length > 0 ? this.soleVerts : this.shoeVerts;
    if (verts.length === 0) return 1.0;
    const th = heading + Math.PI * 0.5;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const nearBridge = this.isNearBridge(rx, ry, 1.0);
    const nearPass = passerelleDeployed && this.isNearPasserella(rx, ry, 1.0);
    // Exact O(1) flat-stone interior fast path when far from bridges, passerelle, shorelines and sestiere steps (R22)
    if (!nearBridge && !nearPass && this.isSolidDisk(rx, ry, 0.72 * Math.max(1, s)) && !this.isNearGroundStep(rx, ry, baseZ)) {
      return 1.0;
    }
    const rawDeck = nearBridge ? this.deckInfoAt(rx, ry, maxDeckZ) : null;
    const rawPass = nearPass ? this.passerellaInfoAt(rx, ry) : null;
    const usePass =
      rawPass !== null &&
      (rawDeck === null ||
        rawPass.z >= rawDeck.z ||
        (Number.isFinite(maxDeckZ) && maxDeckZ > -1e6 && Math.abs(rawPass.z - maxDeckZ) < Math.abs(rawDeck.z - maxDeckZ)));
    const baseDeck = usePass ? null : rawDeck;
    const basePass = usePass ? rawPass : null;
    // Exact O(1) oriented bridge-deck interior fast path: when centered strictly inside a single gentle bridge span
    // away from both abutments and both parapets (and away from passerelle), every swung sole stays flush on the deck (R22)!
    if (baseDeck !== null && !nearPass) {
      const bList = this.bridgeGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
      if (bList) {
        const sc = Math.max(1, s);
        const rFwd = Math.max(0.56, this.maxAnimZ) * sc;
        const rLat = Math.max(0.22, this.maxBodyX) * sc;
        const hx = Math.cos(heading);
        const hy = Math.sin(heading);
        for (let i = 0; i < bList.length; i += 1) {
          const br = bList[i];
          if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
          if (1.69 * br.arch >= 0.12 * br.len * br.len) continue;
          const invL = 1 / br.len;
          const ux = br.dx * invL;
          const uy = br.dy * invL;
          const cosA = Math.abs(hx * ux + hy * uy);
          const sinA = Math.abs(-hx * uy + hy * ux);
          const alongR = rFwd * cosA + rLat * sinA + 0.05;
          const perpR = rFwd * sinA + rLat * cosA + 0.05;
          const proj = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
          if (proj >= alongR && proj <= br.len - alongR) {
            const perp = Math.abs(-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
            if (perp <= br.innerHW - perpR) return 1.0;
          }
        }
      }
    }
    const elevatedOnTimber = nearPass && baseDeck === null && (basePass !== null || baseZ >= 1.40);
    // O(1) oriented flat-plank interior fast path: project the actual forward gait reach (0.56*s) and
    // lateral shoe width (0.22*s) onto the plank's tangent/normal axes so lane-offset walkers along the
    // 1.85 m plank skip the 17-phase x 8-vertex x 5-point sweep with 100% mathematical exactness (R22)!
    if (
      elevatedOnTimber &&
      !nearBridge &&
      basePass !== null &&
      basePass.ny > 0.999 &&
      Math.abs(baseZ - PASSERELLA_DECK_H) < 0.04 &&
      !this.isOnPasserellaRamp(rx, ry)
    ) {
      const pList = this.passerellaGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
      if (pList) {
        const sc = Math.max(1, s);
        const rFwd = 0.56 * sc;
        const rLat = 0.22 * sc;
        const hx = Math.cos(heading);
        const hy = Math.sin(heading);
        for (let i = 0; i < pList.length; i += 1) {
          const seg = pList[i];
          if (rx < seg.minX || rx > seg.maxX || ry < seg.minY || ry > seg.maxY) continue;
          const invL = 1 / seg.len;
          const ux = seg.dx * invL;
          const uy = seg.dy * invL;
          const cosA = Math.abs(hx * ux + hy * uy);
          const sinA = Math.abs(-hx * uy + hy * ux);
          const alongR = rFwd * cosA + rLat * sinA;
          const perpR = rFwd * sinA + rLat * cosA;
          const proj = ((rx - seg.ax) * seg.dx + (ry - seg.ay) * seg.dy) * invL;
          if (proj >= alongR && proj <= seg.len - alongR) {
            const perp = Math.abs(-(rx - seg.ax) * seg.dy + (ry - seg.ay) * seg.dx) * invL;
            if (perp <= PASSERELLA_HALF_W - perpR) return 1.0;
          }
        }
      }
    }
    const basePlane = baseDeck ?? basePass;
    const nearComplex = baseDeck !== null || elevatedOnTimber || nearBridge || nearPass;
    // On timber passerelle, check a dense 17-step phase sweep + 30 mm cross margin so V-wedge polyline joints
    // and open plank ends NEVER allow any intermediate gait phase to overhang by even 1 mm (Round 12)!
    const gSins = elevatedOnTimber
      ? [-1, -0.875, -0.75, -0.625, -0.5, -0.375, -0.25, -0.125, 0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1]
      : nearComplex
        ? [-1, -0.75, -0.5, -0.25, 0.25, 0.5, 0.75, 1]
        : [-1, 1];
    const fits = (ampFrac: number): boolean => {
      if (nearBridge && this.hitsBridgeParapet(rx, ry, baseZ, heading, s, true, ampFrac, 0.012)) {
        return false;
      }
      for (const gSin of gSins) {
        const gSwing = gSin * 0.44 * ampFrac;
        const cL = Math.cos(gSwing);
        const sPos = Math.sin(gSwing);
        for (let i = 0; i < verts.length; i += 3) {
          const vx = verts[i];
          const vy = verts[i + 1];
          const vz = verts[i + 2];
          let ty = vy;
          let tz = vz;
          if (vy < 0.80 && Math.abs(vx) > 0.02) {
            const sL = vx < 0 ? sPos : -sPos;
            ty = Math.max(0, 0.80 + (vy - 0.80) * cL - vz * sL);
            tz = (vy - 0.80) * sL + vz * cL;
          }
          const wx = rx + (cs * vx + sn * tz) * s;
          const wy = ry + (sn * vx - cs * tz) * s;
          if (!nearComplex) {
            if (!this.isOnSolidLand(wx, wy)) return false;
            if (Math.abs(elevationAt(wx, wy) - baseZ) > 0.16) return false;
            continue;
          }
          if (elevatedOnTimber && baseZ >= 1.05) {
            if (!this.isSafelyOnPasserella(wx, wy, 0.03)) return false;
          } else {
            if (!this.isSupportedPoint(wx, wy)) return false;
            if (passerelleDeployed && baseZ < 1.42 && this.isOnPasserella(wx, wy, -0.02)) return false;
          }
          let fz: number;
          if (nearBridge) {
            fz = this.surfaceAt(wx, wy, nearPass, maxDeckZ);
          } else if (nearPass) {
            const pz = this.passerellaZAt(wx, wy);
            fz = pz > -Infinity ? pz : elevationAt(wx, wy);
          } else {
            fz = elevationAt(wx, wy);
          }
          if (nearPass && baseZ + ty * s - fz > 0.135) return false;
          if (basePass && basePass.ny < 0.999 && fz - baseZ > 0.04) return false;
          const expZ = basePlane
            ? basePlane.z - (basePlane.nx * (wx - rx) - basePlane.nz * (wy - ry)) / Math.max(0.25, basePlane.ny)
            : baseZ;
          if (Math.abs(fz - expZ) > 0.16) return false;
        }
      }
      return true;
    };
    for (const ampFrac of [1.0, 0.65, 0.35, 0.15]) {
      if (fits(ampFrac)) return ampFrac;
    }
    return 0.0;
  }

  /** Compute exact non-penetrating base elevation across ALL decoded low shoe/wheel vertices on the rendered
   *  piecewise-linear bridge deck, deployed Acqua Alta passerella, or bare stone (F32). */
  private surfaceZForModel(
    wx: number,
    wy: number,
    heading: number,
    s: number,
    verts: readonly number[],
    fallbackZ: number,
    passerelleDeployed: boolean,
    pitch = 0,
    maxDeckZ = Infinity,
  ): number {
    if (!this.hasSupportIndex) return fallbackZ;
    const flatStone = !this.isNearBridge(wx, wy, 0.9) && !(passerelleDeployed && this.isNearPasserella(wx, wy, 0.9));
    if (flatStone && pitch === 0 && verts === this.soleVerts) {
      const z0 = elevationAt(wx, wy);
      if (!this.isNearGroundStep(wx, wy, z0)) return z0 - this.minSoleY * s;
    }
    let bestBase = -Infinity;
    const theta = heading + Math.PI / 2;
    const cT = Math.cos(theta);
    const sT = Math.sin(theta);
    const cP = Math.cos(pitch);
    const sP = Math.sin(pitch);
    for (let i = 0; i < verts.length; i += 3) {
      const lx0 = verts[i] * s;
      const ly0 = verts[i + 1] * s;
      const lz0 = verts[i + 2] * s;
      const ly = ly0 * cP - lz0 * sP;
      const lz = ly0 * sP + lz0 * cP;
      const vx = wx + lx0 * cT + lz * sT;
      const vy = wy + lx0 * sT - lz * cT;
      const reqBase = (flatStone ? elevationAt(vx, vy) : this.surfaceAt(vx, vy, passerelleDeployed, maxDeckZ)) - ly;
      if (reqBase > bestBase) bestBase = reqBase;
    }
    return bestBase > -Infinity ? bestBase : flatStone ? elevationAt(wx, wy) : this.surfaceAt(wx, wy, passerelleDeployed, maxDeckZ);
  }

  /** Estimate longitudinal slope pitch (rad) so a pushed handcart hugs sloped Venetian bridge decks cleanly (F32). */
  private cartPitchAt(cx: number, cy: number, heading: number, passerelleDeployed: boolean): number {
    const fdx = Math.cos(heading) * 0.55;
    const fdy = Math.sin(heading) * 0.55;
    const zF = this.surfaceAt(cx + fdx, cy + fdy, passerelleDeployed);
    const zB = this.surfaceAt(cx - fdx, cy - fdy, passerelleDeployed);
    const dz = zF - zB;
    if (Math.abs(dz) < 0.015) return 0;
    // In local space after Y rotation by heading + pi/2, +Z is forward (+cos h, +sin h); X rotation lifts +Z when pitch < 0!
    return Math.max(-0.58, Math.min(0.58, -Math.atan2(dz, 1.1)));
  }

  update(people: readonly Person[], animSeconds: number, passerelleDeployed = false, alpha = 1): void {
    if (!this.peopleMesh) return;
    if (passerelleDeployed !== this.lastPasserelleDeployed) {
      this.poseCache.clear();
      this.lastPasserelleDeployed = passerelleDeployed;
    }
    const clampedAlpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    this.frameTick += 1;
    const tick = this.frameTick;
    let pCount = 0;
    let shCount = 0;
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
      let shZ = p.z;
      let shNx = 0;
      let shNy = 1;
      let shNz = 0;
      let shScale = s;
      let cx = 0;
      let cy = 0;
      let cz = p.z;
      let ch = p.heading;
      let cPitch = 0;

      let entry = this.poseCache.get(p.id);
      if (
        entry &&
        entry.px === p.x &&
        entry.py === p.y &&
        entry.pz === p.z &&
        entry.ph === p.heading &&
        entry.s === s &&
        entry.moving === moving &&
        entry.hasCart === wantsCart
      ) {
        rx = entry.rx;
        ry = entry.ry;
        rz = entry.rz;
        shZ = entry.shZ;
        shNx = entry.shNx;
        shNy = entry.shNy;
        shNz = entry.shNz;
        shScale = entry.shScale;
        cx = entry.cx;
        cy = entry.cy;
        cz = entry.cz;
        ch = entry.ch;
        cPitch = entry.cPitch;
        entry.seenTick = tick;
      } else {
        // Continuity anchor from previous resolved pose so nudging near bridge rims never snaps side-to-side
        const anchorX = entry ? entry.rx : p.x;
        const anchorY = entry ? entry.ry : p.y;
        const hasAnchor = entry !== undefined;
        // Subtle lateral lane offset so walking crowds spread across calle width without hanging over water (F32)
        // NEVER lane-offset off a bridge parapet or from ground paving up onto an overhead bridge deck!
        let maxDeckZ = this.bridgeTargetFor(p.x, p.y, p.z, passerelleDeployed);
        const simDeck = this.hasSupportIndex ? this.deckInfoAt(p.x, p.y, maxDeckZ) : null;
        const simSurfZ = this.hasSupportIndex ? this.surfaceAt(p.x, p.y, passerelleDeployed, maxDeckZ) : p.z;
        // Ground-only walkers NOT on a sloped passerella boarding ramp stay cleanly outside adjacent elevated plank flanks
        const onPassRamp = passerelleDeployed && simDeck === null && this.isOnPasserellaRamp(p.x, p.y);
        const isGroundOnlyPasserella = passerelleDeployed && p.z < 1.35 && simDeck === null && !onPassRamp;
        let supported = !this.hasSupportIndex;
        // Never hoist a non-passerella ground walker (p.z < 1.35) sideways onto a 1.48 m elevated passerella!
        if (this.hasSupportIndex && isGroundOnlyPasserella && this.isOnPasserella(rx, ry, -0.26)) {
          let bestNx = rx;
          let bestNy = ry;
          let bestScore = Infinity;
          const anchorGround = hasAnchor && entry !== undefined && entry.prevRz < 1.35;
          for (const r of [0.25, 0.50, 0.80, 1.15, 1.50, 1.90]) {
            for (let a = 0; a < 16; a += 1) {
              const ang = (a / 16) * Math.PI * 2;
              const nx = p.x + Math.cos(ang) * r;
              const ny = p.y + Math.sin(ang) * r;
              if (this.isOnPasserella(nx, ny, -0.28)) continue;
              if (this.deckInfoAt(nx, ny, maxDeckZ) !== null) continue;
              if (!this.isModelSupported(nx, ny, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, maxDeckZ)) continue;
              const crossPen =
                anchorGround &&
                (this.isOnPasserella((anchorX + nx) * 0.5, (anchorY + ny) * 0.5, -0.24) ||
                  this.isOnPasserella(anchorX + (nx - anchorX) * 0.25, anchorY + (ny - anchorY) * 0.25, -0.24) ||
                  this.isOnPasserella(anchorX + (nx - anchorX) * 0.75, anchorY + (ny - anchorY) * 0.75, -0.24))
                  ? 100
                  : 0;
              const sc = (hasAnchor ? Math.hypot(nx - anchorX, ny - anchorY) : r) + r * 0.35 + crossPen;
              if (sc < bestScore) {
                bestScore = sc;
                bestNx = nx;
                bestNy = ny;
              }
            }
          }
          if (bestScore < Infinity) {
            rx = bestNx;
            ry = bestNy;
            supported = true;
          } else {
            supported = false;
          }
        }
        if (!supported && moving && simDeck === null) {
          const laneOff = ((p.id % 5) - 2) * 0.34;
          const candX = p.x + Math.sin(p.heading) * laneOff;
          const candY = p.y - Math.cos(p.heading) * laneOff;
          const groundWalkerPushedOntoPasserella = isGroundOnlyPasserella && this.isOnPasserella(candX, candY, -0.28);
          const laneNearBridge = this.isNearBridge(p.x, p.y, 1.5) || this.isNearBridge(candX, candY, 1.5);
          if (
            !laneNearBridge &&
            !groundWalkerPushedOntoPasserella &&
            this.deckInfoAt(candX, candY, maxDeckZ) === null &&
            Math.abs(this.surfaceAt(candX, candY, passerelleDeployed, maxDeckZ) - simSurfZ) <= 0.25 &&
            this.isModelSupported(candX, candY, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, maxDeckZ)
          ) {
            rx = candX;
            ry = candY;
            supported = true;
          }
        }
        const chordHitsParapet = (ax: number, ay: number, bx: number, by: number): boolean => {
          if (!this.isNearBridge(ax, ay, 1.4) && !this.isNearBridge(bx, by, 1.4)) return false;
          const az = entry ? entry.prevRz : simSurfZ;
          const ah = entry ? entry.prevH : p.heading;
          for (const t of [0.25, 0.5, 0.75]) {
            const qx = ax + (bx - ax) * t;
            const qy = ay + (by - ay) * t;
            const qz = az + (simSurfZ - az) * t;
            const qh = lerpAngle(ah, p.heading, t);
            if (this.hitsBridgeParapet(qx, qy, qz, qh, s, true, 0, 0.012)) return true;
          }
          return false;
        };
        if (!supported && !this.isModelSupported(rx, ry, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.10, 0, maxDeckZ)) {
          // Nudge bridge-end/rim-edge/parapet-adjacent walkers onto the closest coherent clear deck/stone point
          // staying in the same elevation regime (NEVER entering solid parapets or jumping across abutments, R17!).
          const simCloseToAnchor = hasAnchor && Math.hypot(p.x - anchorX, p.y - anchorY) <= 2.0;
          let resolved = false;
          if (this.isNearBridge(rx, ry, 1.0)) {
            const bList = this.bridgeGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
            if (bList) {
              const hx = Math.cos(p.heading);
              const hy = Math.sin(p.heading);
              let bestNx = rx;
              let bestNy = ry;
              let bestScore = Infinity;
              const tryCand = (cx0: number, cy0: number): void => {
                if (Math.hypot(cx0 - p.x, cy0 - p.y) > 1.65) return;
                if (simCloseToAnchor && Math.hypot(cx0 - anchorX, cy0 - anchorY) > 2.2) return;
                if (simDeck === null && this.deckInfoAt(cx0, cy0, maxDeckZ) !== null) return;
                if (Math.abs(this.surfaceAt(cx0, cy0, passerelleDeployed, maxDeckZ) - simSurfZ) > 0.65) return;
                if (!this.isModelSupported(cx0, cy0, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.14, 0, maxDeckZ)) return;
                const crossPen = hasAnchor && chordHitsParapet(anchorX, anchorY, cx0, cy0) ? 100 : 0;
                const sc = (hasAnchor ? Math.hypot(cx0 - anchorX, cy0 - anchorY) : Math.hypot(cx0 - p.x, cy0 - p.y)) + crossPen;
                if (sc < bestScore) {
                  bestScore = sc;
                  bestNx = cx0;
                  bestNy = cy0;
                }
              };
              for (let i = 0; i < bList.length; i += 1) {
                const br = bList[i];
                if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
                const invL = 1 / br.len;
                const ux = br.dx * invL;
                const uy = br.dy * invL;
                const nx = -uy;
                const ny = ux;
                const cosA = Math.abs(hx * ux + hy * uy);
                const sinA = Math.abs(-hx * uy + hy * ux);
                const perpR = (this.maxBodyX * cosA + this.maxBodyZ * sinA) * s + 0.03;
                const alongR = (this.maxBodyZ * cosA + this.maxBodyX * sinA) * s + 0.03;
                const proj = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
                const sPerp = (-(rx - br.x0) * br.dy + (ry - br.y0) * br.dx) * invL;
                const sgn = sPerp >= 0 ? 1 : -1;
                const targetIn = Math.max(0, br.innerHW - perpR);
                const deltaIn = sgn * targetIn - sPerp;
                tryCand(rx + nx * deltaIn, ry + ny * deltaIn);
                if (simDeck === null) {
                  const targetOut = br.outerHW + perpR;
                  const deltaOut = sgn * targetOut - sPerp;
                  tryCand(rx + nx * deltaOut, ry + ny * deltaOut);
                  // Prefer lateral deflection out of parapet line over backing straight in front of the parapet end post
                  if (bestScore === Infinity) {
                    if (proj < 1.8) {
                      const shift = -alongR - proj;
                      tryCand(rx + ux * shift, ry + uy * shift);
                    }
                    if (proj > br.len - 1.8) {
                      const shift = br.len + alongR - proj;
                      tryCand(rx + ux * shift, ry + uy * shift);
                    }
                  }
                }
              }
              if (bestScore < Infinity) {
                rx = bestNx;
                ry = bestNy;
                resolved = true;
              }
            }
          }
          if (!resolved) {
            outer: for (const spread of [0.10, 0.18]) {
              for (const r of [0.16, 0.32, 0.50, 0.72, 1.0, 1.35]) {
                let bestNx = rx;
                let bestNy = ry;
                let bestScore = Infinity;
                for (let a = 0; a < 16; a += 1) {
                  const ang = (a / 16) * Math.PI * 2;
                  const nx = p.x + Math.cos(ang) * r;
                  const ny = p.y + Math.sin(ang) * r;
                  if (simCloseToAnchor && Math.hypot(nx - anchorX, ny - anchorY) > 2.2) continue;
                  if (simDeck === null && this.deckInfoAt(nx, ny, maxDeckZ) !== null) continue;
                  if (Math.abs(this.surfaceAt(nx, ny, passerelleDeployed, maxDeckZ) - simSurfZ) > 0.65) continue;
                  if (this.isModelSupported(nx, ny, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, spread, 0, maxDeckZ)) {
                    const crossPen = hasAnchor && chordHitsParapet(anchorX, anchorY, nx, ny) ? 100 : 0;
                    const sc = (hasAnchor ? Math.hypot(nx - anchorX, ny - anchorY) : a) + crossPen;
                    if (sc < bestScore) {
                      bestScore = sc;
                      bestNx = nx;
                      bestNy = ny;
                    }
                  }
                }
                if (bestScore < Infinity) {
                  rx = bestNx;
                  ry = bestNy;
                  break outer;
                }
              }
            }
          }
        }
        // If a pedestrian's step chord from `anchor` cuts diagonally across a bridge parapet end post
        // (e.g. a fondamenta walker grazing `proj in [0, 0.5]`), step cleanly past the bridge end if dry stone is within <= 1.25 m.
        if (hasAnchor && chordHitsParapet(anchorX, anchorY, rx, ry) && Math.hypot(rx - anchorX, ry - anchorY) <= 2.2) {
          const bList = this.bridgeGrid.get(cellKey(Math.floor(rx / STRUCT_CELL), Math.floor(ry / STRUCT_CELL)));
          if (bList) {
            const hx = Math.cos(p.heading);
            const hy = Math.sin(p.heading);
            let bestNx = rx;
            let bestNy = ry;
            let bestScore = Infinity;
            for (let i = 0; i < bList.length; i += 1) {
              const br = bList[i];
              if (rx < br.minX || rx > br.maxX || ry < br.minY || ry > br.maxY) continue;
              const invL = 1 / br.len;
              const ux = br.dx * invL;
              const uy = br.dy * invL;
              const cosA = Math.abs(hx * ux + hy * uy);
              const sinA = Math.abs(-hx * uy + hy * ux);
              const alongR = (this.maxBodyZ * cosA + this.maxBodyX * sinA) * s + 0.04;
              const proj = ((rx - br.x0) * br.dx + (ry - br.y0) * br.dy) * invL;
              const shifts: number[] = [];
              if (proj < 0.85) shifts.push(-alongR - proj, -alongR - 0.18 - proj, -alongR - 0.36 - proj);
              if (proj > br.len - 0.85) shifts.push(br.len + alongR - proj, br.len + alongR + 0.18 - proj, br.len + alongR + 0.36 - proj);
              for (const sh of shifts) {
                if (Math.abs(sh) > 1.25) continue;
                const cx0 = rx + ux * sh;
                const cy0 = ry + uy * sh;
                if (Math.hypot(cx0 - anchorX, cy0 - anchorY) > 2.2) continue;
                if (Math.abs(this.surfaceAt(cx0, cy0, passerelleDeployed, -1e9) - entry!.prevRz) > 0.65) continue;
                if (!this.isModelSupported(cx0, cy0, p.heading, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.14, 0, -1e9)) continue;
                const sc = Math.hypot(cx0 - p.x, cy0 - p.y) + (chordHitsParapet(anchorX, anchorY, cx0, cy0) ? 0.4 : 0);
                if (sc < bestScore) {
                  bestScore = sc;
                  bestNx = cx0;
                  bestNy = cy0;
                }
              }
            }
            if (bestScore < Infinity) {
              rx = bestNx;
              ry = bestNy;
              maxDeckZ = -1e9;
            }
          }
        }
        // Ground height STRICTLY from bottom-most sole vertices (never shin vertices!) so soles sit 0.000 m on rendered surface (F32)
        rz = this.surfaceZForModel(rx, ry, p.heading, s, this.soleVerts.length > 0 ? this.soleVerts : this.shoeVerts, p.z, passerelleDeployed, 0, maxDeckZ);
        shZ = this.surfaceAt(rx, ry, passerelleDeployed, maxDeckZ);
        const norm = this.surfaceNormalAt(rx, ry, passerelleDeployed, maxDeckZ);
        const fitted = this.fitShadowPose(rx, ry, shZ, norm[0], norm[1], norm[2], s, passerelleDeployed, maxDeckZ);
        shScale = fitted.shScale;
        shNx = fitted.shNx;
        shNy = fitted.shNy;
        shNz = fitted.shNz;
        cz = rz;
        if (wantsCart) {
          const cs = 1.2;
          cx = rx + Math.cos(p.heading) * 1.15;
          cy = ry + Math.sin(p.heading) * 1.15;
          ch = p.heading;
          cPitch = 0;
          const tryCartPose = (tx: number, ty: number, th: number, spread: number): { ok: boolean; pitch: number } => {
            if (this.isModelSupported(tx, ty, th, cs, this.cartVerts, this.wheelVerts, passerelleDeployed, spread, 0)) {
              return { ok: true, pitch: 0 };
            }
            const pt = this.cartPitchAt(tx, ty, th, passerelleDeployed);
            if (Math.abs(pt) > 0.01 && this.isModelSupported(tx, ty, th, cs, this.cartVerts, this.wheelVerts, passerelleDeployed, spread, pt)) {
              return { ok: true, pitch: pt };
            }
            return { ok: false, pitch: 0 };
          };
          const initTry = this.hasSupportIndex ? tryCartPose(cx, cy, ch, 0.10) : { ok: true, pitch: 0 };
          if (initTry.ok) {
            cPitch = initTry.pitch;
          } else {
            let placed = false;
            const headCands = [p.heading, p.heading + Math.PI * 0.5, p.heading + Math.PI * 0.25, p.heading - Math.PI * 0.25];
            for (const spread of [0.10, 0.16]) {
              for (const ahead of [1.45, 0.85, 1.85, 0.55, 0.25, 0, -0.55, -1.15]) {
                const tx = rx + Math.cos(p.heading) * ahead;
                const ty = ry + Math.sin(p.heading) * ahead;
                for (const hCand of headCands) {
                  const res = tryCartPose(tx, ty, hCand, spread);
                  if (res.ok) {
                    cx = tx;
                    cy = ty;
                    ch = hCand;
                    cPitch = res.pitch;
                    placed = true;
                    break;
                  }
                }
                if (placed) break;
              }
              if (placed) break;
              cartSearch: for (const r of [0.35, 0.75, 1.2, 1.75, 2.35, 3.1, 4.0]) {
                for (let a = 0; a < 16; a += 1) {
                  const ang = (a / 16) * Math.PI * 2;
                  const tx = rx + Math.cos(ang) * r;
                  const ty = ry + Math.sin(ang) * r;
                  for (const hCand of headCands) {
                    const res = tryCartPose(tx, ty, hCand, spread);
                    if (res.ok) {
                      cx = tx;
                      cy = ty;
                      ch = hCand;
                      cPitch = res.pitch;
                      placed = true;
                      break cartSearch;
                    }
                  }
                }
              }
              if (placed) break;
            }
          }
          cz = this.surfaceZForModel(cx, cy, ch, cs, this.wheelVerts.length > 0 ? this.wheelVerts : this.cartVerts, rz, passerelleDeployed, cPitch);
        }
        const onElevated =
          this.hasSupportIndex &&
          (this.deckInfoAt(rx, ry, maxDeckZ) !== null ||
            fitted.shScale < s * 0.99 ||
            this.isNearBridge(rx, ry, 1.6) ||
            this.isNearGroundStep(rx, ry, shZ) ||
            (passerelleDeployed && this.isNearPasserella(rx, ry, 1.6)));
        // Verify EVERY actual GPU-swung sole vertex stays flush on the same timber passerella, sloped bridge,
        // or canal-edge paving using actual grounded height `rz` (never center `shZ`!) so soles NEVER overhang (F32)!
        const gaitScale = moving ? this.maxGaitScaleAt(rx, ry, p.heading, s, rz, passerelleDeployed, maxDeckZ) : 1.0;
        let interpMode: 'linear' | 'surface' | 'ramp' | 'curve' | 'hold' = 'linear';
        let curveMidX = rx;
        let curveMidY = ry;
        let zK1 = rz;
        let zK2 = rz;
        let zK3 = rz;
        const tryCornerCurve = (
          ax: number,
          ay: number,
          bx: number,
          by: number,
          avoidPass = false,
          zA = rz,
          zB = rz,
          hA = p.heading,
          hB = p.heading,
        ): boolean => {
          const dx = bx - ax;
          const dy = by - ay;
          const len = Math.hypot(dx, dy);
          if (len < 0.05 || len > 3.0) return false;
          const nx = -dy / len;
          const ny = dx / len;
          const mx0 = (ax + bx) * 0.5;
          const my0 = (ay + by) * 0.5;
          const okPt = (qx: number, qy: number, t: number): boolean => {
            if (!this.isSupportedPoint(qx, qy)) return false;
            if (avoidPass && this.isOnPasserella(qx, qy, -0.22)) return false;
            if (this.isNearBridge(qx, qy, 1.0)) {
              const qz = zA + (zB - zA) * t;
              const qh = lerpAngle(hA, hB, t);
              if (this.hitsBridgeParapet(qx, qy, qz, qh, s, true, 0, 0.008)) {
                return false;
              }
            }
            return true;
          };
          let bestCmx = 0;
          let bestCmy = 0;
          let bestMax4 = Infinity;
          const testControl = (cxM: number, cyM: number, checkQuad = true): boolean => {
            // Ensure no 0.1 s sub-step exceeds smooth walking pace (<= 0.46 m), and pick the smallest quarter-step!
            let px = ax;
            let py = ay;
            const maxStep10 = 0.46;
            for (let q = 1; q <= 10; q += 1) {
              const t = q * 0.1;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              if (Math.hypot(qx - px, qy - py) > maxStep10) return false;
              px = qx;
              py = qy;
            }
            px = ax;
            py = ay;
            let max4 = 0;
            const maxStep4 = len * 0.45 + 0.095;
            for (let q = 1; q <= 4; q += 1) {
              const t = q * 0.25;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              const d4 = Math.hypot(qx - px, qy - py);
              if (d4 > max4) max4 = d4;
              px = qx;
              py = qy;
            }
            if (checkQuad && max4 > maxStep4) return false;
            if (max4 >= bestMax4) return false;
            // Validate dense points strictly along the actual quadratic Bezier path q(t)
            for (let k = 1; k <= 15; k += 1) {
              const t = k / 16;
              const u1 = 1 - t;
              const qx = u1 * u1 * ax + 2 * u1 * t * cxM + t * t * bx;
              const qy = u1 * u1 * ay + 2 * u1 * t * cyM + t * t * by;
              if (!okPt(qx, qy, t)) return false;
            }
            bestMax4 = max4;
            bestCmx = cxM;
            bestCmy = cyM;
            return true;
          };
          for (const checkQuad of [true, false]) {
            for (const off of [0.22, -0.22, 0.45, -0.45, 0.72, -0.72, 1.05, -1.05, 1.45, -1.45, 1.85, -1.85]) {
              if (testControl(mx0 + nx * off, my0 + ny * off, checkQuad) && checkQuad) {
                curveMidX = bestCmx;
                curveMidY = bestCmy;
                return true;
              }
            }
            // Explicitly try asymmetric L-corner control points around a nearby bridge abutment end post
            // (handles walkers entering/exiting beside `proj = 0` or `len` where the post sits near A or B, R17!)
            if (this.isNearBridge(mx0, my0, 1.8)) {
              const bList = this.bridgeGrid.get(cellKey(Math.floor(mx0 / STRUCT_CELL), Math.floor(my0 / STRUCT_CELL)));
              if (bList) {
                for (let i = 0; i < bList.length; i += 1) {
                  const br = bList[i];
                  if (mx0 < br.minX || mx0 > br.maxX || my0 < br.minY || my0 > br.maxY) continue;
                  const invL = 1 / br.len;
                  const ux = br.dx * invL;
                  const uy = br.dy * invL;
                  const bnx = -uy;
                  const bny = ux;
                  const prA = ((ax - br.x0) * br.dx + (ay - br.y0) * br.dy) * invL;
                  const prB = ((bx - br.x0) * br.dx + (by - br.y0) * br.dy) * invL;
                  const prM = (prA + prB) * 0.5;
                  const peM = (-(mx0 - br.x0) * br.dy + (my0 - br.y0) * br.dx) * invL;
                  const sgn = peM >= 0 ? 1 : -1;
                  const nearZero = prM < br.len * 0.5;
                  const prOut = nearZero ? Math.min(prA, prB, -0.20) : Math.max(prA, prB, br.len + 0.20);
                  const pTargets = [
                    prM,
                    prA * 0.75 + prB * 0.25,
                    prA * 0.25 + prB * 0.75,
                    prA * 0.88 + prB * 0.12,
                    prA * 0.12 + prB * 0.88,
                    prA,
                    prB,
                    prOut,
                    nearZero ? prOut - 0.35 : prOut + 0.35,
                  ];
                  const peTargets = [
                    sgn * Math.max(0, br.innerHW - 0.55),
                    sgn * Math.max(0, br.innerHW - 0.95),
                    sgn * Math.max(0, br.innerHW - 1.15),
                    sgn * Math.max(0, br.innerHW - 1.32),
                    sgn * (br.outerHW + 0.45),
                    sgn * (br.outerHW + 0.95),
                    sgn * (br.outerHW + 1.15),
                    sgn * (br.outerHW + 1.40),
                    0,
                  ];
                  for (const pTarget of pTargets) {
                    for (const peTarget of peTargets) {
                      const wx = br.x0 + ux * pTarget + bnx * peTarget;
                      const wy = br.y0 + uy * pTarget + bny * peTarget;
                      if (testControl(wx, wy, checkQuad) && checkQuad) {
                        curveMidX = bestCmx;
                        curveMidY = bestCmy;
                        return true;
                      }
                    }
                  }
                }
              }
            }
            if (bestMax4 < Infinity) {
              curveMidX = bestCmx;
              curveMidY = bestCmy;
              return true;
            }
          }
          return false;
        };
        if (entry && entry.hasPrev) {
          const sd = Math.hypot(rx - entry.prevRx, ry - entry.prevRy);
          if (!onElevated && !entry.prevOnElevated) {
            const midX = (entry.prevRx + rx) * 0.5;
            const midY = (entry.prevRy + ry) * 0.5;
            const midClear =
              !this.hasSupportIndex ||
              (this.isSupportedPoint(midX, midY) &&
                !this.hitsBridgeParapet(midX, midY, (entry.prevRz + rz) * 0.5, lerpAngle(entry.prevH, p.heading, 0.5), s, true, 0, 0.012));
            if (midClear) {
              interpMode = 'linear';
            } else if (tryCornerCurve(entry.prevRx, entry.prevRy, rx, ry, false, entry.prevRz, rz, entry.prevH, p.heading)) {
              interpMode = 'curve';
            } else {
              interpMode = 'hold';
            }
          } else if (sd > 0.005 && sd <= 4.5) {
            // Precompute exact 5-knot piecewise-linear height spline (t = 0, 0.25, 0.50, 0.75, 1.0) once per 1 Hz tick!
            // Guarantees Lipschitz continuity down to microsecond sub-frame spacing with zero threshold jumps (Round 13)!
            const sameRegime = (entry.prevTargetZ < -1e6) === (maxDeckZ < -1e6);
            const soleList = this.soleVerts.length > 0 ? this.soleVerts : this.shoeVerts;
            let allSup = true;
            let smoothSurf = sameRegime;
            let prevSampleZ = entry.prevRz;
            const knotZ = [entry.prevRz, entry.prevRz, entry.prevRz, entry.prevRz];
            for (let k = 1; k <= 7; k += 1) {
              const t = k / 8;
              const sx = entry.prevRx + (rx - entry.prevRx) * t;
              const sy = entry.prevRy + (ry - entry.prevRy) * t;
              const sh = lerpAngle(entry.prevH, p.heading, t);
              const chordZ = entry.prevRz + (rz - entry.prevRz) * t;
              if (this.hasSupportIndex && !this.isSupportedPoint(sx, sy)) {
                allSup = false;
                smoothSurf = false;
                break;
              }
              if (
                this.hasSupportIndex &&
                this.isNearBridge(sx, sy, 1.0) &&
                this.hitsBridgeParapet(sx, sy, chordZ, sh, s, true, 0, 0.012)
              ) {
                allSup = false;
                smoothSurf = false;
                break;
              }
              if (smoothSurf) {
                const iSimZ = entry.prevPz + (p.z - entry.prevPz) * t;
                const iMaxDeckZ = this.bridgeTargetFor(sx, sy, iSimZ, passerelleDeployed);
                if ((iMaxDeckZ < -1e6) !== (maxDeckZ < -1e6)) {
                  smoothSurf = false;
                } else {
                  const passOk =
                    !(passerelleDeployed && this.isNearPasserella(sx, sy, 1.5) && this.deckInfoAt(sx, sy, iMaxDeckZ) === null) ||
                    this.isModelSupported(sx, sy, sh, s, this.shoeVerts, this.soleVerts, passerelleDeployed, 0.14, 0, iMaxDeckZ);
                  if (!passOk) {
                    smoothSurf = false;
                  } else {
                    const sz = this.surfaceZForModel(sx, sy, sh, s, soleList, chordZ, passerelleDeployed, 0, iMaxDeckZ);
                    if (
                      this.isNearBridge(sx, sy, 1.0) &&
                      this.hitsBridgeParapet(sx, sy, sz, sh, s, true, 0, 0.012)
                    ) {
                      allSup = false;
                      smoothSurf = false;
                      break;
                    }
                    const onRamp = passerelleDeployed && this.isOnPasserellaRamp(sx, sy);
                    if (Math.abs(sz - prevSampleZ) > (onRamp ? 0.18 : 0.14) || (!onRamp && Math.abs(sz - chordZ) > 0.12)) {
                      smoothSurf = false;
                    }
                    prevSampleZ = sz;
                    if (k === 2) knotZ[1] = sz;
                    else if (k === 4) knotZ[2] = sz;
                    else if (k === 6) knotZ[3] = sz;
                  }
                }
              }
            }
            if (smoothSurf && Math.abs(rz - prevSampleZ) > 0.14) smoothSurf = false;
            if (smoothSurf) {
              zK1 = knotZ[1];
              zK2 = knotZ[2];
              zK3 = knotZ[3];
              interpMode = 'surface';
            } else {
              zK1 = entry.prevRz + (rz - entry.prevRz) * 0.25;
              zK2 = entry.prevRz + (rz - entry.prevRz) * 0.50;
              zK3 = entry.prevRz + (rz - entry.prevRz) * 0.75;
              const bothGroundNearPass = passerelleDeployed && entry.prevRz < 1.35 && rz < 1.35 && isGroundOnlyPasserella;
              if (bothGroundNearPass && tryCornerCurve(entry.prevRx, entry.prevRy, rx, ry, true, entry.prevRz, rz, entry.prevH, p.heading)) {
                interpMode = 'curve';
              } else if (bothGroundNearPass && this.isOnPasserella((entry.prevRx + rx) * 0.5, (entry.prevRy + ry) * 0.5, -0.24)) {
                interpMode = 'hold';
              } else {
                interpMode = allSup
                  ? 'ramp'
                  : tryCornerCurve(entry.prevRx, entry.prevRy, rx, ry, false, entry.prevRz, rz, entry.prevH, p.heading)
                    ? 'curve'
                    : 'hold';
              }
            }
          } else {
            interpMode = 'hold';
          }
        } else {
          interpMode = onElevated ? 'surface' : 'linear';
        }
        if (entry) {
          entry.px = p.x;
          entry.py = p.y;
          entry.pz = p.z;
          entry.ph = p.heading;
          entry.s = s;
          entry.moving = moving;
          entry.hasCart = wantsCart;
          entry.rx = rx;
          entry.ry = ry;
          entry.rz = rz;
          entry.shZ = shZ;
          entry.shNx = shNx;
          entry.shNy = shNy;
          entry.shNz = shNz;
          entry.shScale = shScale;
          entry.cx = cx;
          entry.cy = cy;
          entry.cz = cz;
          entry.ch = ch;
          entry.cPitch = cPitch;
          entry.onElevated = onElevated;
          entry.targetZ = maxDeckZ;
          entry.interpMode = interpMode;
          entry.curveMidX = curveMidX;
          entry.curveMidY = curveMidY;
          entry.zK1 = zK1;
          entry.zK2 = zK2;
          entry.zK3 = zK3;
          entry.gaitScale = gaitScale;
          entry.seenTick = tick;
        } else {
          entry = {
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
            shZ,
            shNx,
            shNy,
            shNz,
            shScale,
            cx,
            cy,
            cz,
            ch,
            cPitch,
            hasPrev: false,
            prevPz: p.z,
            prevRx: rx,
            prevRy: ry,
            prevRz: rz,
            prevShZ: shZ,
            prevShNx: shNx,
            prevShNy: shNy,
            prevShNz: shNz,
            prevShScale: shScale,
            prevH: p.heading,
            prevHasCart: wantsCart,
            prevCx: cx,
            prevCy: cy,
            prevCz: cz,
            prevCh: ch,
            prevCPitch: cPitch,
            onElevated,
            prevOnElevated: onElevated,
            targetZ: maxDeckZ,
            prevTargetZ: maxDeckZ,
            interpMode,
            curveMidX,
            curveMidY,
            zK1,
            zK2,
            zK3,
            gaitScale,
            prevGaitScale: gaitScale,
            lastX: rx,
            lastY: ry,
            lastZ: rz,
            seenTick: tick,
          };
          this.poseCache.set(p.id, entry);
        }
      }

      // Smooth 60 FPS sub-tick interpolation between 1 Hz simulation ticks so pedestrians walk naturally
      // rather than freezing and teleporting once per second, while keeping soles flush with bridges/stone!
      let drawX = rx;
      let drawY = ry;
      let drawZ = rz;
      let drawH = p.heading;
      let drawShZ = shZ;
      let drawShNx = shNx;
      let drawShNy = shNy;
      let drawShNz = shNz;
      let drawShScale = shScale;
      let drawCx = cx;
      let drawCy = cy;
      let drawCz = cz;
      let drawCh = ch;
      let drawCPitch = cPitch;

      let drawGaitScale = entry.gaitScale;

      const stepDist = entry.hasPrev ? Math.hypot(rx - entry.prevRx, ry - entry.prevRy) : 0;
      const zDist = entry.hasPrev ? Math.abs(rz - entry.prevRz) : 0;
      const canInterp = entry.hasPrev && clampedAlpha < 1 && ((stepDist > 0.005 && stepDist <= 4.5) || (stepDist <= 0.005 && zDist > 0.05));
      if (canInterp) {
        const ix = entry.prevRx + (rx - entry.prevRx) * clampedAlpha;
        const iy = entry.prevRy + (ry - entry.prevRy) * clampedAlpha;
        const ih = lerpAngle(entry.prevH, p.heading, clampedAlpha);
        if (entry.interpMode === 'linear') {
          // Fast path for ~95% of pedestrians walking on flat stone paving (zero per-frame polygon/bridge queries, R22!)
          // Always linearly interpolate drawZ/drawShZ (matching the linear island triangle slope and avoiding elevationAt cm rounding steps!).
          drawX = ix;
          drawY = iy;
          drawH = ih;
          drawZ = entry.prevRz + (rz - entry.prevRz) * clampedAlpha;
          drawShZ = entry.prevShZ + (shZ - entry.prevShZ) * clampedAlpha;
          drawShScale = Math.min(entry.shScale, entry.prevShScale);
          drawGaitScale = Math.min(entry.gaitScale, entry.prevGaitScale);
          if (wantsCart && entry.prevHasCart) {
            const cartDist = Math.hypot(cx - entry.prevCx, cy - entry.prevCy);
            if (cartDist <= 4.5) {
              drawCx = entry.prevCx + (cx - entry.prevCx) * clampedAlpha;
              drawCy = entry.prevCy + (cy - entry.prevCy) * clampedAlpha;
              drawCh = lerpAngle(entry.prevCh, ch, clampedAlpha);
              drawCPitch = entry.prevCPitch + (cPitch - entry.prevCPitch) * clampedAlpha;
              drawCz = entry.prevCz + (cz - entry.prevCz) * clampedAlpha;
            }
          }
        } else if (entry.interpMode === 'surface') {
          drawX = ix;
          drawY = iy;
          drawH = ih;
          // Evaluate precomputed 5-knot piecewise-linear bridge/passerella spline: strictly Lipschitz-continuous
          // at every alpha in [0, 1] (zero microsecond threshold switches, hugs arched bridges within < 2 mm!).
          const segF = clampedAlpha * 4;
          if (segF <= 1) drawZ = entry.prevRz + (entry.zK1 - entry.prevRz) * segF;
          else if (segF <= 2) drawZ = entry.zK1 + (entry.zK2 - entry.zK1) * (segF - 1);
          else if (segF <= 3) drawZ = entry.zK2 + (entry.zK3 - entry.zK2) * (segF - 2);
          else drawZ = entry.zK3 + (rz - entry.zK3) * (segF - 3);
          const iSimZ = entry.prevPz + (p.z - entry.prevPz) * clampedAlpha;
          const iMaxDeckZ = this.bridgeTargetFor(ix, iy, iSimZ, passerelleDeployed);
          drawShZ = this.surfaceAt(drawX, drawY, passerelleDeployed, iMaxDeckZ);
          const iNorm = this.surfaceNormalAt(drawX, drawY, passerelleDeployed, iMaxDeckZ);
          const iFit = this.fitShadowPose(drawX, drawY, drawShZ, iNorm[0], iNorm[1], iNorm[2], s, passerelleDeployed, iMaxDeckZ);
          drawShScale = iFit.shScale;
          drawShNx = iFit.shNx;
          drawShNy = iFit.shNy;
          drawShNz = iFit.shNz;
          if (moving) drawGaitScale = this.maxGaitScaleAt(drawX, drawY, drawH, s, drawZ, passerelleDeployed, iMaxDeckZ);
        } else if (entry.interpMode === 'ramp') {
          // Smooth elevation ramp across a ground<->bridge or passerella step transition (zero 60 Hz jumps, Round 12!)
          drawX = ix;
          drawY = iy;
          drawH = ih;
          drawZ = entry.prevRz + (rz - entry.prevRz) * clampedAlpha;
          drawShScale = 0;
          drawGaitScale = 0;
        } else if (entry.interpMode === 'curve') {
          // Smooth concave canal-corner Bezier path staying 100% on solid support with zero mid-tick snap!
          const u1 = 1 - clampedAlpha;
          drawX = u1 * u1 * entry.prevRx + 2 * u1 * clampedAlpha * entry.curveMidX + clampedAlpha * clampedAlpha * rx;
          drawY = u1 * u1 * entry.prevRy + 2 * u1 * clampedAlpha * entry.curveMidY + clampedAlpha * clampedAlpha * ry;
          drawH = ih;
          drawZ = entry.prevRz + (rz - entry.prevRz) * clampedAlpha;
          drawShScale = 0;
          drawGaitScale = 0;
        } else {
          // Unsupported chord corner hold: preserve vertical continuity without crossing open water
          if (clampedAlpha < 0.5) {
            drawX = entry.prevRx;
            drawY = entry.prevRy;
            drawZ = entry.prevRz;
            drawH = entry.prevH;
            drawShZ = entry.prevShZ;
            drawShNx = entry.prevShNx;
            drawShNy = entry.prevShNy;
            drawShNz = entry.prevShNz;
            drawShScale = entry.prevShScale;
            drawGaitScale = entry.prevGaitScale;
          }
          if (Math.abs(rz - entry.prevRz) > 0.05) {
            drawZ = entry.prevRz + (rz - entry.prevRz) * clampedAlpha;
            drawShScale = 0;
            drawGaitScale = 0;
          }
        }
        if (entry.interpMode !== 'linear' && wantsCart && entry.prevHasCart) {
          const cartDist = Math.hypot(cx - entry.prevCx, cy - entry.prevCy);
          if (cartDist <= 4.5) {
            const icx = entry.prevCx + (cx - entry.prevCx) * clampedAlpha;
            const icy = entry.prevCy + (cy - entry.prevCy) * clampedAlpha;
            if (!this.hasSupportIndex || this.isSupportedPoint(icx, icy)) {
              drawCx = icx;
              drawCy = icy;
              drawCh = lerpAngle(entry.prevCh, ch, clampedAlpha);
              drawCPitch = entry.prevCPitch + (cPitch - entry.prevCPitch) * clampedAlpha;
              drawCz = this.surfaceZForModel(
                drawCx,
                drawCy,
                drawCh,
                1.2,
                this.wheelVerts.length > 0 ? this.wheelVerts : this.cartVerts,
                drawZ,
                passerelleDeployed,
                drawCPitch,
              );
            }
          }
        }
      }

      entry.lastX = drawX;
      entry.lastY = drawY;
      entry.lastZ = drawZ;

      // Drive GPU leg-and-arm walking gait only while genuinely walking (scaled cleanly near narrow plank edges!)
      if (this.strideAttr) {
        const gaitAmp = moving && (!entry.hasPrev || stepDist > 0.02) ? Math.min(1, p.speedMs / 1.25) * drawGaitScale : 0;
        const gaitPhase = gaitAmp > 0 ? animSeconds * (3.8 + p.speedMs * 2.4) + p.id * 1.37 : 0;
        this.strideAttr.setXY(pCount, gaitPhase, gaitAmp);
      }

      // Direct column-major Y-rotation + uniform scale matrix write (zero Quaternion/Matrix4 overhead at 60 FPS, R22)
      const th = drawH + Math.PI * 0.5;
      const csY = Math.cos(th) * s;
      const snY = Math.sin(th) * s;
      const pArr = this.peopleMesh.instanceMatrix.array as Float32Array;
      const pOff = pCount * 16;
      pArr[pOff] = csY;
      pArr[pOff + 1] = 0;
      pArr[pOff + 2] = -snY;
      pArr[pOff + 3] = 0;
      pArr[pOff + 4] = 0;
      pArr[pOff + 5] = s;
      pArr[pOff + 6] = 0;
      pArr[pOff + 7] = 0;
      pArr[pOff + 8] = snY;
      pArr[pOff + 9] = 0;
      pArr[pOff + 10] = csY;
      pArr[pOff + 11] = 0;
      pArr[pOff + 12] = drawX;
      pArr[pOff + 13] = drawZ;
      pArr[pOff + 14] = -drawY;
      pArr[pOff + 15] = 1;
      this.peopleMesh.setColorAt(pCount, OUTFIT_COLORS[p.outfit % OUTFIT_COLORS.length]);
      (this.peopleMesh.userData.personIds as number[])[pCount] = p.id;
      if (this.shadowMesh && drawShScale > 0.01) {
        if (drawShNy > 0.999999) {
          const sArr = this.shadowMesh.instanceMatrix.array as Float32Array;
          const sOff = shCount * 16;
          sArr[sOff] = drawShScale;
          sArr[sOff + 1] = 0;
          sArr[sOff + 2] = 0;
          sArr[sOff + 3] = 0;
          sArr[sOff + 4] = 0;
          sArr[sOff + 5] = 1;
          sArr[sOff + 6] = 0;
          sArr[sOff + 7] = 0;
          sArr[sOff + 8] = 0;
          sArr[sOff + 9] = 0;
          sArr[sOff + 10] = drawShScale;
          sArr[sOff + 11] = 0;
          sArr[sOff + 12] = drawX;
          sArr[sOff + 13] = drawShZ + 0.028;
          sArr[sOff + 14] = -drawY;
          sArr[sOff + 15] = 1;
        } else {
          scale.set(drawShScale, 1, drawShScale);
          shNormal.set(drawShNx, drawShNy, drawShNz);
          quat.setFromUnitVectors(yAxis, shNormal);
          pos.set(drawX, drawShZ + 0.028, -drawY);
          mat4.compose(pos, quat, scale);
          this.shadowMesh.setMatrixAt(shCount, mat4);
        }
        shCount += 1;
      }
      pCount += 1;

      // Draw a loaded Venetian handcart (carrello) rolled ahead of active porters with EVERY decoded wheel/chassis
      // vertex verified both horizontally and vertically on solid stone or rendered bridge decks (F32)!
      if (wantsCart && this.cartMesh && cCount < this.maxCarts) {
        const cs = 1.2;
        scale.set(cs, cs, cs);
        quat.setFromAxisAngle(yAxis, drawCh + Math.PI / 2);
        if (Math.abs(drawCPitch) > 0.001) {
          pitchQuat.setFromAxisAngle(xAxis, drawCPitch);
          quat.multiply(pitchQuat);
        }
        pos.set(drawCx, drawCz, -drawCy);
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
    if (this.strideAttr) this.strideAttr.needsUpdate = true;
    if (this.shadowMesh) {
      this.shadowMesh.count = shCount;
      this.shadowMesh.instanceMatrix.needsUpdate = true;
    }

    if (this.cartMesh) {
      this.cartMesh.count = cCount;
      (this.cartMesh.userData.personIds as number[]).length = cCount;
      this.cartMesh.instanceMatrix.needsUpdate = true;
    }
  }
}
