// Lightweight merged BufferGeometry builder for Venice's static 3D world.
// Coordinates use map (x east, y north, h up) mapped to Three.js (x, h, -y).

import * as THREE from 'three';
import { pointInFlatRing } from '../shared/geo.ts';
import { indexRing, pointInIndexedRing } from './ring-index.ts';

export type RGB = readonly [number, number, number];

export function rgb(hex: number): RGB {
  return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
}

export function tint(c: RGB, factor: number): RGB {
  return [Math.min(1, c[0] * factor), Math.min(1, c[1] * factor), Math.min(1, c[2] * factor)];
}

export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Colour channel 0..1 to a rounded, clamped byte. */
function byteOf(c: number): number {
  const b = c * 255 + 0.5;
  return b >= 255 ? 255 : b > 0 ? b | 0 : 0;
}

/** The builder's vertices, three to a triangle in the order they were emitted. */
export interface VertexStream {
  count: number;
  pos: Float32Array;
  uv: Float32Array;
  nor: Int8Array;
  col: Uint8Array;
}

/** A vertex stream drawn from its distinct vertices: `index` names one of them for each emitted vertex. */
export interface WeldedStream extends VertexStream {
  index: Uint16Array | Uint32Array;
}

/**
 * Gives every set of bitwise-identical vertices one shared index, keeping each triangle and their order.
 *
 * The static city is emitted three vertices to a triangle, so the GPU shaded every corner shared by two
 * triangles twice or more, in the main view, the water's mirror and the sun's shadow alike. Drawn through
 * an index from its distinct vertices (49 % of the city's 4.5 million), the frame cost 1.5 to 2.6 ms less
 * at 2560x1440 and pixel ratio 1.25 on the owner's GPU, the most while the camera moves. Only vertices equal
 * in every stored bit are shared, so the expanded index gives back the emitted stream exactly and the GPU
 * draws the same triangles from the same values (test/weld.test.ts).
 */
export function weldVertices(stream: VertexStream): WeldedStream {
  const n = stream.count;
  // Compare and hash the stored bits, not the values, so -0 and 0 stay apart and nothing is rounded
  const posBits = new Uint32Array(stream.pos.buffer, stream.pos.byteOffset, n * 3);
  const uvBits = new Uint32Array(stream.uv.buffer, stream.uv.byteOffset, n * 2);
  const norBits = new Uint32Array(stream.nor.buffer, stream.nor.byteOffset, n);
  const colBits = new Uint32Array(stream.col.buffer, stream.col.byteOffset, n);
  let size = 16;
  while (size < n * 2) size *= 2;
  const mask = size - 1;
  // Open addressing: each slot holds a distinct vertex's number, or -1
  const slots = new Int32Array(size).fill(-1);
  const firstOf = new Int32Array(n);
  const index = new Uint32Array(n);
  let distinct = 0;
  for (let i = 0; i < n; i += 1) {
    const p = i * 3;
    const x = posBits[p];
    const y = posBits[p + 1];
    const z = posBits[p + 2];
    const normal = norBits[i];
    let h = Math.imul(x ^ 0x9e3779b9, 0xcc9e2d51);
    h = Math.imul(h ^ (h >>> 15) ^ y, 0x1b873593);
    h = Math.imul(h ^ (h >>> 13) ^ z, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 16) ^ normal, 0xc2b2ae35);
    h ^= h >>> 16;
    let slot = h & mask;
    for (;;) {
      const id = slots[slot];
      if (id < 0) {
        slots[slot] = distinct;
        firstOf[distinct] = i;
        index[i] = distinct;
        distinct += 1;
        break;
      }
      const j = firstOf[id];
      const q = j * 3;
      if (
        posBits[q] === x &&
        posBits[q + 1] === y &&
        posBits[q + 2] === z &&
        norBits[j] === normal &&
        colBits[j] === colBits[i] &&
        uvBits[j * 2] === uvBits[i * 2] &&
        uvBits[j * 2 + 1] === uvBits[i * 2 + 1]
      ) {
        index[i] = id;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  const pos = new Float32Array(distinct * 3);
  const uv = new Float32Array(distinct * 2);
  const nor = new Int8Array(distinct * 4);
  const col = new Uint8Array(distinct * 4);
  const posOut = new Uint32Array(pos.buffer);
  const uvOut = new Uint32Array(uv.buffer);
  const norOut = new Uint32Array(nor.buffer);
  const colOut = new Uint32Array(col.buffer);
  for (let k = 0; k < distinct; k += 1) {
    const j = firstOf[k];
    posOut[k * 3] = posBits[j * 3];
    posOut[k * 3 + 1] = posBits[j * 3 + 1];
    posOut[k * 3 + 2] = posBits[j * 3 + 2];
    uvOut[k * 2] = uvBits[j * 2];
    uvOut[k * 2 + 1] = uvBits[j * 2 + 1];
    norOut[k] = norBits[j];
    colOut[k] = colBits[j];
  }
  return { count: distinct, pos, uv, nor, col, index: distinct <= 65536 ? Uint16Array.from(index) : index };
}

/** Vertices are stored compactly for the GPU: Float32 position and UV, signed-byte normal and
 *  unsigned-byte colour (28 bytes per vertex). The normal and colour buffers are padded to four bytes
 *  per vertex because Metal wants vertex strides in multiples of four. No tangents are stored:
 *  three.js derives the normal-map frame from screen-space derivatives, which is exact for this
 *  flat-shaded geometry. `build` welds the identical vertices of neighbouring triangles (weldVertices). */
export class MeshBuilder {
  private pos: Float32Array;
  private uv: Float32Array;
  private nor: Int8Array;
  private col: Uint8Array;
  private n = 0;
  private cap: number;

  constructor(initialVertices = 3072) {
    this.cap = Math.max(96, initialVertices);
    this.pos = new Float32Array(this.cap * 3);
    this.uv = new Float32Array(this.cap * 2);
    this.nor = new Int8Array(this.cap * 4);
    this.col = new Uint8Array(this.cap * 4);
  }

  get count(): number {
    return this.n;
  }

  private grow(need: number): void {
    let cap = this.cap;
    while (cap < need) cap *= 2;
    const pos = new Float32Array(cap * 3);
    pos.set(this.pos.subarray(0, this.n * 3));
    const uv = new Float32Array(cap * 2);
    uv.set(this.uv.subarray(0, this.n * 2));
    const nor = new Int8Array(cap * 4);
    nor.set(this.nor.subarray(0, this.n * 4));
    const col = new Uint8Array(cap * 4);
    col.set(this.col.subarray(0, this.n * 4));
    this.pos = pos;
    this.uv = uv;
    this.nor = nor;
    this.col = col;
    this.cap = cap;
  }

  tri(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    color: RGB,
    u0 = 0,
    v0 = 0,
    u1 = 1,
    v1 = 0,
    u2 = 0,
    v2 = 1,
    cB: RGB = color,
    cC: RGB = color,
  ): void {
    // Map (x, y, h) -> Three (x, h, -y)
    const e1x = bx - ax;
    const e1y = bz - az;
    const e1z = ay - by;
    const e2x = cx - ax;
    const e2y = cz - az;
    const e2z = ay - cy;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx = Math.round((nx / len) * 127);
    ny = Math.round((ny / len) * 127);
    nz = Math.round((nz / len) * 127);

    const v = this.n;
    if (v + 3 > this.cap) this.grow(v + 3);
    const pos = this.pos;
    let i = v * 3;
    pos[i] = ax;
    pos[i + 1] = az;
    pos[i + 2] = -ay;
    pos[i + 3] = bx;
    pos[i + 4] = bz;
    pos[i + 5] = -by;
    pos[i + 6] = cx;
    pos[i + 7] = cz;
    pos[i + 8] = -cy;
    const uv = this.uv;
    i = v * 2;
    uv[i] = u0;
    uv[i + 1] = v0;
    uv[i + 2] = u1;
    uv[i + 3] = v1;
    uv[i + 4] = u2;
    uv[i + 5] = v2;
    const nor = this.nor;
    i = v * 4;
    nor[i] = nx;
    nor[i + 1] = ny;
    nor[i + 2] = nz;
    nor[i + 4] = nx;
    nor[i + 5] = ny;
    nor[i + 6] = nz;
    nor[i + 8] = nx;
    nor[i + 9] = ny;
    nor[i + 10] = nz;
    const col = this.col;
    col[i] = byteOf(color[0]);
    col[i + 1] = byteOf(color[1]);
    col[i + 2] = byteOf(color[2]);
    col[i + 3] = 255;
    col[i + 4] = byteOf(cB[0]);
    col[i + 5] = byteOf(cB[1]);
    col[i + 6] = byteOf(cB[2]);
    col[i + 7] = 255;
    col[i + 8] = byteOf(cC[0]);
    col[i + 9] = byteOf(cC[1]);
    col[i + 10] = byteOf(cC[2]);
    col[i + 11] = 255;
    this.n = v + 3;
  }

  /** One vertex with an explicit (smooth) normal, in map coordinates. Call in multiples of three. */
  private smoothVertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, c: RGB): void {
    const k = this.n;
    if (k + 1 > this.cap) this.grow(k + 1);
    let i = k * 3;
    this.pos[i] = x;
    this.pos[i + 1] = z;
    this.pos[i + 2] = -y;
    i = k * 2;
    this.uv[i] = u;
    this.uv[i + 1] = v;
    i = k * 4;
    this.nor[i] = Math.round(nx * 127);
    this.nor[i + 1] = Math.round(nz * 127);
    this.nor[i + 2] = Math.round(-ny * 127);
    this.col[i] = byteOf(c[0]);
    this.col[i + 1] = byteOf(c[1]);
    this.col[i + 2] = byteOf(c[2]);
    this.col[i + 3] = 255;
    this.n = k + 1;
  }

  quad(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    dx: number,
    dy: number,
    dz: number,
    color: RGB,
    u0 = 0,
    v0 = 0,
    u1 = 1,
    v1 = 1,
    topColor: RGB = color,
  ): void {
    this.tri(ax, ay, az, bx, by, bz, cx, cy, cz, color, u0, v0, u1, v0, u1, v1, color, topColor);
    this.tri(ax, ay, az, cx, cy, cz, dx, dy, dz, color, u0, v0, u1, v1, u0, v1, topColor, topColor);
  }

  /**
   * Axis-aligned or heading-rotated box standing from z0 to z1 centred at (x, y). Texture coordinates start at
   * (uvU0, uvV0): with a small `uvScale`, that places the whole box inside one patch of the texture (one block
   * of a masonry texture, for a thing carved from a single stone).
   */
  box(
    x: number,
    y: number,
    z0: number,
    z1: number,
    lenX: number,
    lenY: number,
    headingRad: number,
    wallColor: RGB,
    topColor: RGB = wallColor,
    uvScale = 0.12,
    uvU0 = 0,
    uvV0 = 0,
  ): void {
    const c = Math.cos(headingRad);
    const s = Math.sin(headingRad);
    const hx = lenX / 2;
    const hy = lenY / 2;
    const x0 = x + -hx * c - -hy * s;
    const y0 = y + -hx * s + -hy * c;
    const x1 = x + hx * c - -hy * s;
    const y1 = y + hx * s + -hy * c;
    const x2 = x + hx * c - hy * s;
    const y2 = y + hx * s + hy * c;
    const x3 = x + -hx * c - hy * s;
    const y3 = y + -hx * s + hy * c;
    const h = z1 - z0;
    const uX = lenX * uvScale;
    const uY = lenY * uvScale;
    const vH = h * uvScale;
    const shaded = tint(wallColor, 0.94);
    this.quad(x0, y0, z0, x1, y1, z0, x1, y1, z1, x0, y0, z1, wallColor, uvU0, uvV0, uvU0 + uX, uvV0 + vH);
    this.quad(x1, y1, z0, x2, y2, z0, x2, y2, z1, x1, y1, z1, shaded, uvU0, uvV0, uvU0 + uY, uvV0 + vH);
    this.quad(x2, y2, z0, x3, y3, z0, x3, y3, z1, x2, y2, z1, wallColor, uvU0, uvV0, uvU0 + uX, uvV0 + vH);
    this.quad(x3, y3, z0, x0, y0, z0, x0, y0, z1, x3, y3, z1, shaded, uvU0, uvV0, uvU0 + uY, uvV0 + vH);
    this.quad(x0, y0, z1, x1, y1, z1, x2, y2, z1, x3, y3, z1, topColor, uvU0, uvV0, uvU0 + uX, uvV0 + uY);
  }

  /** Cylinder or tapered frustum standing from z0 to z1 at map (x, y). Texture coordinates start at (uvU0, uvV0), as on boxes. */
  cylinder(
    x: number,
    y: number,
    z0: number,
    z1: number,
    rBottom: number,
    rTop: number,
    segments: number,
    sideColor: RGB,
    capColor: RGB = sideColor,
    uvScale = 0.12,
    uvU0 = 0,
    uvV0 = 0,
  ): void {
    const step = (Math.PI * 2) / segments;
    // Texture repeats per metre, as on boxes: one stretch of texture wrapped once round a 26 m spire
    // showed its stone courses as blocks the size of doors
    const around = Math.PI * 2 * Math.max(rBottom, rTop) * uvScale;
    const up = Math.hypot(z1 - z0, rBottom - rTop) * uvScale;
    for (let i = 0; i < segments; i += 1) {
      const a0 = i * step;
      const a1 = (i + 1) * step;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const bx0 = x + c0 * rBottom;
      const by0 = y + s0 * rBottom;
      const bx1 = x + c1 * rBottom;
      const by1 = y + s1 * rBottom;
      const tx0 = x + c0 * rTop;
      const ty0 = y + s0 * rTop;
      const tx1 = x + c1 * rTop;
      const ty1 = y + s1 * rTop;
      const shade = 0.88 + 0.14 * Math.sin(a0 + 0.7);
      const col = tint(sideColor, shade);
      const u0 = uvU0 + (i / segments) * around;
      const u1 = uvU0 + ((i + 1) / segments) * around;
      if (rTop > 0.001) {
        this.quad(bx0, by0, z0, bx1, by1, z0, tx1, ty1, z1, tx0, ty0, z1, col, u0, uvV0, u1, uvV0 + up);
        this.tri(x, y, z1, tx0, ty0, z1, tx1, ty1, z1, capColor);
      } else {
        this.tri(bx0, by0, z0, bx1, by1, z0, x, y, z1, col, u0, uvV0, u1, uvV0, (u0 + u1) * 0.5, uvV0 + up);
      }
    }
  }

  /** Smoothly shaded hemisphere / Byzantine-Baroque onion dome with spherical UVs standing on zBase. */
  dome(x: number, y: number, zBase: number, r: number, h: number, segs: number, rings: number, color: RGB): void {
    const surfNorm = (a: number, phi: number): [number, number, number] => {
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const nx = Math.cos(phi) * ca * h;
      const ny = Math.cos(phi) * sa * h;
      const nz = Math.sin(phi) * r;
      const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
      return [nx * inv, ny * inv, nz * inv];
    };
    for (let j = 0; j < rings; j += 1) {
      const t0 = j / rings;
      const t1 = (j + 1) / rings;
      const phi0 = t0 * (Math.PI / 2);
      const phi1 = t1 * (Math.PI / 2);
      // Slight Venetian baroque/Byzantine fullness
      const r0 = r * Math.cos(phi0) * (1 + 0.06 * Math.sin(phi0 * 2));
      const r1 = r * Math.cos(phi1) * (1 + 0.06 * Math.sin(phi1 * 2));
      const z0 = zBase + h * Math.sin(phi0);
      const z1 = zBase + h * Math.sin(phi1);
      const col0 = tint(color, 0.88 + 0.14 * t0);
      const col1 = tint(color, 0.88 + 0.14 * t1);
      for (let i = 0; i < segs; i += 1) {
        const u0 = i / segs;
        const u1 = (i + 1) / segs;
        const a0 = u0 * Math.PI * 2;
        const a1 = u1 * Math.PI * 2;
        const x00 = x + Math.cos(a0) * r0;
        const y00 = y + Math.sin(a0) * r0;
        const x10 = x + Math.cos(a1) * r0;
        const y10 = y + Math.sin(a1) * r0;
        const x01 = x + Math.cos(a0) * r1;
        const y01 = y + Math.sin(a0) * r1;
        const x11 = x + Math.cos(a1) * r1;
        const y11 = y + Math.sin(a1) * r1;
        const [n00x, n00y, n00z] = surfNorm(a0, phi0);
        const [n10x, n10y, n10z] = surfNorm(a1, phi0);
        if (j === rings - 1) {
          this.smoothVertex(x00, y00, z0, n00x, n00y, n00z, u0, t0, col0);
          this.smoothVertex(x10, y10, z0, n10x, n10y, n10z, u1, t0, col0);
          this.smoothVertex(x, y, zBase + h, 0, 0, 1, (u0 + u1) * 0.5, 1, col1);
        } else {
          const [n01x, n01y, n01z] = surfNorm(a0, phi1);
          const [n11x, n11y, n11z] = surfNorm(a1, phi1);
          this.smoothVertex(x00, y00, z0, n00x, n00y, n00z, u0, t0, col0);
          this.smoothVertex(x10, y10, z0, n10x, n10y, n10z, u1, t0, col0);
          this.smoothVertex(x11, y11, z1, n11x, n11y, n11z, u1, t1, col1);
          this.smoothVertex(x00, y00, z0, n00x, n00y, n00z, u0, t0, col0);
          this.smoothVertex(x11, y11, z1, n11x, n11y, n11z, u1, t1, col1);
          this.smoothVertex(x01, y01, z1, n01x, n01y, n01z, u0, t1, col1);
        }
      }
    }
  }

  build(): THREE.BufferGeometry {
    const n = this.n;
    const geom = new THREE.BufferGeometry();
    const welded = weldVertices({ count: n, pos: this.pos, uv: this.uv, nor: this.nor, col: this.col });
    const pos = welded.pos;
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(welded.uv, 2));
    geom.setAttribute('normal', new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(welded.nor, 4), 3, 0, true));
    geom.setAttribute('color', new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(welded.col, 4), 3, 0, true));
    geom.setIndex(new THREE.BufferAttribute(welded.index, 1));
    // Bounds from one tight pass; the sphere circumscribes the box (never smaller than the exact one).
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    if (n === 0) {
      geom.boundingBox = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3());
      geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0);
    } else {
      geom.boundingBox = new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ));
      const center = new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
      geom.boundingSphere = new THREE.Sphere(center, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2);
    }
    return geom;
  }
}

/** Triangulate flat CCW ring with optional holes into builder at per-vertex elevation heightFn(x, y).
 *  When `maxEdgeM > 0`, recursively 4-way subdivides large triangles so interior terrain bowls
 *  (such as Piazza San Marco at +0.82 m ZMPS) faithfully sample `heightFn(x, y)`. */
export function fillFlatPolygon(
  builder: MeshBuilder,
  outer: readonly number[],
  holes: readonly (readonly number[])[] | undefined,
  heightFn: (x: number, y: number) => number,
  color: RGB,
  uvScale = 0.05,
  maxEdgeM = 0,
  uvAngle = 0,
  uvOffU = 0,
  uvOffV = 0,
): void {
  const cosA = uvAngle !== 0 ? Math.cos(uvAngle) : 1;
  const sinA = uvAngle !== 0 ? Math.sin(uvAngle) : 0;
  const uvU = (x: number, y: number): number => (x * cosA + y * sinA) * uvScale + uvOffU;
  const uvV = (x: number, y: number): number => (-x * sinA + y * cosA) * uvScale + uvOffV;
  const contour: THREE.Vector2[] = [];
  for (let i = 0; i < outer.length; i += 2) contour.push(new THREE.Vector2(outer[i], outer[i + 1]));
  if (contour.length < 3) return;
  const holeVecs: THREE.Vector2[][] = (holes ?? []).map((h) => {
    const arr: THREE.Vector2[] = [];
    for (let i = 0; i < h.length; i += 2) arr.push(new THREE.Vector2(h[i], h[i + 1]));
    return arr;
  });
  const faces = THREE.ShapeUtils.triangulateShape(contour, holeVecs);
  const all = [...contour, ...holeVecs.flat()];

  // Vertex heights travel down the subdivision, so each point is sampled once instead of once per level.
  const emitTri = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    depth: number,
  ): void => {
    if (maxEdgeM > 0 && depth < 9) {
      const ab = Math.hypot(bx - ax, by - ay);
      const bc = Math.hypot(cx - bx, cy - by);
      const ca = Math.hypot(ax - cx, ay - cy);
      const longest = Math.max(ab, bc, ca);
      // Refine extra finely around Piazza San Marco's low flood bowl so Acqua Alta physically floods the piazza
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const inLowZone = Math.hypot(mx - 468, my + 367) < 260 || az < 0.92 || bz < 0.92 || cz < 0.92 || heightFn(mx, my) < 0.96;
      const limit = inLowZone ? Math.min(maxEdgeM, 8) : maxEdgeM;
      if (longest > limit) {
        const mabx = (ax + bx) * 0.5;
        const maby = (ay + by) * 0.5;
        const mbcx = (bx + cx) * 0.5;
        const mbcy = (by + cy) * 0.5;
        const mcax = (cx + ax) * 0.5;
        const mcay = (cy + ay) * 0.5;
        const mabz = heightFn(mabx, maby);
        const mbcz = heightFn(mbcx, mbcy);
        const mcaz = heightFn(mcax, mcay);
        emitTri(ax, ay, az, mabx, maby, mabz, mcax, mcay, mcaz, depth + 1);
        emitTri(mabx, maby, mabz, bx, by, bz, mbcx, mbcy, mbcz, depth + 1);
        emitTri(mcax, mcay, mcaz, mbcx, mbcy, mbcz, cx, cy, cz, depth + 1);
        emitTri(mabx, maby, mabz, mbcx, mbcy, mbcz, mcax, mcay, mcaz, depth + 1);
        return;
      }
    }
    builder.tri(ax, ay, az, bx, by, bz, cx, cy, cz, color, uvU(ax, ay), uvV(ax, ay), uvU(bx, by), uvV(bx, by), uvU(cx, cy), uvV(cx, cy));
  };

  // Large hole-free outlines get an exact slab index for the containment guards below.
  const outerIndex = (!holes || holes.length === 0) && outer.length > 96 ? indexRing(outer) : null;
  const inOuter = (x: number, y: number): boolean => (outerIndex ? pointInIndexedRing(x, y, outerIndex) : pointInFlatRing(x, y, outer));
  const segCrosses = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, x4: number, y4: number): boolean => {
    const d1 = (x4 - x3) * (y1 - y3) - (y4 - y3) * (x1 - x3);
    const d2 = (x4 - x3) * (y2 - y3) - (y4 - y3) * (x2 - x3);
    const d3 = (x2 - x1) * (y3 - y1) - (y2 - y1) * (x3 - x1);
    const d4 = (x2 - x1) * (y4 - y1) - (y2 - y1) * (x4 - x1);
    return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
  };
  const EDGE_SAMPLES = [0.05, 0.25, 0.5, 0.75, 0.95];
  /** True when the Float32 edge (x1, y1)-(x2, y2) neither crosses the outline nor leaves it (F21). */
  const edgeInside = (x1: number, y1: number, x2: number, y2: number, fmx: number, fmy: number): boolean => {
    const minX = x1 < x2 ? x1 : x2;
    const maxX = x1 < x2 ? x2 : x1;
    const minY = y1 < y2 ? y1 : y2;
    const maxY = y1 < y2 ? y2 : y1;
    for (let k = 0, p = outer.length - 2; k < outer.length; p = k, k += 2) {
      const x3 = outer[p];
      const y3 = outer[p + 1];
      const x4 = outer[k];
      const y4 = outer[k + 1];
      // An outline edge wholly to one side of this edge's bounding box cannot properly cross it.
      if ((x3 < minX && x4 < minX) || (x3 > maxX && x4 > maxX) || (y3 < minY && y4 < minY) || (y3 > maxY && y4 > maxY)) continue;
      if (segCrosses(x1, y1, x2, y2, x3, y3, x4, y4)) return false;
    }
    const fx1 = Math.fround(x1);
    const fy1 = Math.fround(y1);
    const fx2 = Math.fround(x2);
    const fy2 = Math.fround(y2);
    // Sample 5 points along each Float32 triangle edge nudged strictly 0.5% toward centroid so zero overhang survives
    for (let s = 0; s < EDGE_SAMPLES.length; s += 1) {
      const t = EDGE_SAMPLES[s];
      const ex = fx1 + (fx2 - fx1) * t;
      const ey = fy1 + (fy2 - fy1) * t;
      if (!inOuter(ex * 0.995 + fmx * 0.005, ey * 0.995 + fmy * 0.005)) return false;
    }
    return true;
  };

  for (const [ia, ib, ic] of faces) {
    const a = all[ia];
    const b = all[ib];
    const c = all[ic];
    // Reject degenerate/inverted earcut slivers and any concave bridge triangle crossing outside its footprint (F21)
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (cross <= 1e-5) continue;
    if (!holes || holes.length === 0) {
      const mx = (a.x + b.x + c.x) / 3;
      const my = (a.y + b.y + c.y) / 3;
      if (!inOuter(mx, my)) continue;
      // Reject any earcut triangle whose edges cross outside a concave reflex corner or overhang the footprint (F21).
      const fmx = (Math.fround(a.x) + Math.fround(b.x) + Math.fround(c.x)) / 3;
      const fmy = (Math.fround(a.y) + Math.fround(b.y) + Math.fround(c.y)) / 3;
      if (!inOuter(fmx, fmy)) continue;
      if (!edgeInside(a.x, a.y, b.x, b.y, fmx, fmy) || !edgeInside(b.x, b.y, c.x, c.y, fmx, fmy) || !edgeInside(c.x, c.y, a.x, a.y, fmx, fmy)) continue;
    }
    emitTri(a.x, a.y, heightFn(a.x, a.y), b.x, b.y, heightFn(b.x, b.y), c.x, c.y, heightFn(c.x, c.y), 0);
  }
}

/** Build vertical walls around a flat polygon ring from zBottom up to topHeightFn(x, y). */
export function wallFlatRing(
  builder: MeshBuilder,
  ring: readonly number[],
  zBottom: number,
  topHeightFn: (x: number, y: number) => number,
  bottomColor: RGB,
  topColor: RGB,
  flip = false,
  uvScale = 0.18,
): void {
  const n = ring.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    const ax = flip ? ring[j] : ring[i];
    const ay = flip ? ring[j + 1] : ring[i + 1];
    const bx = flip ? ring[i] : ring[j];
    const by = flip ? ring[i + 1] : ring[j + 1];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 0.05) continue;
    const ta = topHeightFn(ax, ay);
    const tb = topHeightFn(bx, by);
    builder.quad(ax, ay, zBottom, bx, by, zBottom, bx, by, tb, ax, ay, ta, bottomColor, 0, 0, len * uvScale, (ta - zBottom) * uvScale, topColor);
  }
}

/** Flat ribbon along polyline [x0, y0, x1, y1, ...] at elevation zFn(x, y). */
export function ribbonPolyline(
  builder: MeshBuilder,
  pts: readonly number[],
  width: number,
  zFn: (x: number, y: number) => number,
  color: RGB,
  uvScale = 0.25,
): void {
  const hw = width / 2;
  let acc = 0;
  for (let i = 2; i < pts.length; i += 2) {
    const ax = pts[i - 2];
    const ay = pts[i - 1];
    const bx = pts[i];
    const by = pts[i + 1];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 0.05) continue;
    const nx = (-(by - ay) / len) * hw;
    const ny = ((bx - ax) / len) * hw;
    const za = zFn(ax, ay);
    const zb = zFn(bx, by);
    builder.quad(
      ax - nx,
      ay - ny,
      za,
      bx - nx,
      by - ny,
      zb,
      bx + nx,
      by + ny,
      zb,
      ax + nx,
      ay + ny,
      za,
      color,
      0,
      acc * uvScale,
      1,
      (acc + len) * uvScale,
    );
    acc += len;
  }
}
