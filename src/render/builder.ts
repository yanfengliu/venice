// Lightweight merged BufferGeometry builder for Venice's static 3D world.
// Coordinates use map (x east, y north, h up) mapped to Three.js (x, h, -y).

import * as THREE from 'three';
import { pointInFlatRing } from '../shared/geo.ts';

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

export class MeshBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly uv: number[] = [];
  private readonly col: number[] = [];

  get count(): number {
    return this.pos.length / 3;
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
    const p0x = ax;
    const p0y = az;
    const p0z = -ay;
    const p1x = bx;
    const p1y = bz;
    const p1z = -by;
    const p2x = cx;
    const p2y = cz;
    const p2z = -cy;

    const e1x = p1x - p0x;
    const e1y = p1y - p0y;
    const e1z = p1z - p0z;
    const e2x = p2x - p0x;
    const e2y = p2y - p0y;
    const e2z = p2z - p0z;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    this.pos.push(p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z);
    this.nor.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.uv.push(u0, v0, u1, v1, u2, v2);
    this.col.push(color[0], color[1], color[2], cB[0], cB[1], cB[2], cC[0], cC[1], cC[2]);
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

  /** Axis-aligned or heading-rotated box standing from z0 to z1 centred at (x, y). */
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
  ): void {
    const c = Math.cos(headingRad);
    const s = Math.sin(headingRad);
    const hx = lenX / 2;
    const hy = lenY / 2;
    const pt = (lx: number, ly: number): [number, number] => [x + lx * c - ly * s, y + lx * s + ly * c];
    const [x0, y0] = pt(-hx, -hy);
    const [x1, y1] = pt(hx, -hy);
    const [x2, y2] = pt(hx, hy);
    const [x3, y3] = pt(-hx, hy);
    const h = z1 - z0;
    const uX = lenX * uvScale;
    const uY = lenY * uvScale;
    const vH = h * uvScale;
    this.quad(x0, y0, z0, x1, y1, z0, x1, y1, z1, x0, y0, z1, wallColor, 0, 0, uX, vH);
    this.quad(x1, y1, z0, x2, y2, z0, x2, y2, z1, x1, y1, z1, tint(wallColor, 0.94), 0, 0, uY, vH);
    this.quad(x2, y2, z0, x3, y3, z0, x3, y3, z1, x2, y2, z1, wallColor, 0, 0, uX, vH);
    this.quad(x3, y3, z0, x0, y0, z0, x0, y0, z1, x3, y3, z1, tint(wallColor, 0.94), 0, 0, uY, vH);
    this.quad(x0, y0, z1, x1, y1, z1, x2, y2, z1, x3, y3, z1, topColor, 0, 0, uX, uY);
  }

  /** Cylinder or tapered frustum standing from z0 to z1 at map (x, y). */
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
  ): void {
    const step = (Math.PI * 2) / segments;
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
      if (rTop > 0.001) {
        this.quad(bx0, by0, z0, bx1, by1, z0, tx1, ty1, z1, tx0, ty0, z1, col, i / segments, 0, (i + 1) / segments, 1);
        this.tri(x, y, z1, tx0, ty0, z1, tx1, ty1, z1, capColor);
      } else {
        this.tri(bx0, by0, z0, bx1, by1, z0, x, y, z1, col);
      }
    }
  }

  /** Smoothly shaded hemisphere / Byzantine-Baroque onion dome with spherical UVs standing on zBase. */
  dome(x: number, y: number, zBase: number, r: number, h: number, segs: number, rings: number, color: RGB): void {
    const pushSmoothTri = (
      ax: number, ay: number, az: number, nax: number, nay: number, naz: number, ua: number, va: number, cA: RGB,
      bx: number, by: number, bz: number, nbx: number, nby: number, nbz: number, ub: number, vb: number, cB: RGB,
      cx: number, cy: number, cz: number, ncx: number, ncy: number, ncz: number, uc: number, vc: number, cC: RGB,
    ): void => {
      // Map (x, y, h) -> Three (x, h, -y) with exact smooth spherical outward normals
      this.pos.push(ax, az, -ay, bx, bz, -by, cx, cz, -cy);
      this.nor.push(nax, naz, -nay, nbx, nbz, -nby, ncx, ncz, -ncy);
      this.uv.push(ua, va, ub, vb, uc, vc);
      this.col.push(cA[0], cA[1], cA[2], cB[0], cB[1], cB[2], cC[0], cC[1], cC[2]);
    };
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
          pushSmoothTri(
            x00, y00, z0, n00x, n00y, n00z, u0, t0, col0,
            x10, y10, z0, n10x, n10y, n10z, u1, t0, col0,
            x, y, zBase + h, 0, 0, 1, (u0 + u1) * 0.5, 1, col1,
          );
        } else {
          const [n01x, n01y, n01z] = surfNorm(a0, phi1);
          const [n11x, n11y, n11z] = surfNorm(a1, phi1);
          pushSmoothTri(
            x00, y00, z0, n00x, n00y, n00z, u0, t0, col0,
            x10, y10, z0, n10x, n10y, n10z, u1, t0, col0,
            x11, y11, z1, n11x, n11y, n11z, u1, t1, col1,
          );
          pushSmoothTri(
            x00, y00, z0, n00x, n00y, n00z, u0, t0, col0,
            x11, y11, z1, n11x, n11y, n11z, u1, t1, col1,
            x01, y01, z1, n01x, n01y, n01z, u0, t1, col1,
          );
        }
      }
    }
  }

  build(withTangents = false): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    if (withTangents) {
      const vCount = this.pos.length / 3;
      const tan = new Float32Array(vCount * 4);
      const pos = this.pos;
      const nor = this.nor;
      const uv = this.uv;
      for (let v = 0; v < vCount; v += 3) {
        const p0 = v * 3;
        const p1 = p0 + 3;
        const p2 = p0 + 6;
        const e1x = pos[p1] - pos[p0];
        const e1y = pos[p1 + 1] - pos[p0 + 1];
        const e1z = pos[p1 + 2] - pos[p0 + 2];
        const e2x = pos[p2] - pos[p0];
        const e2y = pos[p2 + 1] - pos[p0 + 1];
        const e2z = pos[p2 + 2] - pos[p0 + 2];
        const u0 = v * 2;
        const du1 = uv[u0 + 2] - uv[u0];
        const dv1 = uv[u0 + 3] - uv[u0 + 1];
        const du2 = uv[u0 + 4] - uv[u0];
        const dv2 = uv[u0 + 5] - uv[u0 + 1];
        const det = du1 * dv2 - du2 * dv1;
        let tx = 1;
        let ty = 0;
        let tz = 0;
        let bx = 0;
        let by = 1;
        let bz = 0;
        const valid = Math.abs(det) > 1e-10;
        if (valid) {
          const inv = 1 / det;
          tx = (e1x * dv2 - e2x * dv1) * inv;
          ty = (e1y * dv2 - e2y * dv1) * inv;
          tz = (e1z * dv2 - e2z * dv1) * inv;
          bx = (e2x * du1 - e1x * du2) * inv;
          by = (e2y * du1 - e1y * du2) * inv;
          bz = (e2z * du1 - e1z * du2) * inv;
        }
        for (let k = 0; k < 3; k += 1) {
          const vi = v + k;
          const ni = vi * 3;
          const nx = nor[ni];
          const ny = nor[ni + 1];
          const nz = nor[ni + 2];
          let otx: number;
          let oty: number;
          let otz: number;
          let w = 1;
          if (valid) {
            const ndt = nx * tx + ny * ty + nz * tz;
            otx = tx - nx * ndt;
            oty = ty - ny * ndt;
            otz = tz - nz * ndt;
            const tl = Math.hypot(otx, oty, otz);
            if (tl > 1e-8) {
              otx /= tl;
              oty /= tl;
              otz /= tl;
              const cx = ny * otz - nz * oty;
              const cy = nz * otx - nx * otz;
              const cz = nx * oty - ny * otx;
              w = cx * bx + cy * by + cz * bz < 0 ? -1 : 1;
            } else {
              otx = Math.abs(ny) < 0.9 ? 0 : 1;
              oty = Math.abs(ny) < 0.9 ? 1 : 0;
              otz = 0;
            }
          } else {
            // Orthogonal fallback when triangle UVs are degenerate
            const rx = Math.abs(ny) < 0.9 ? 0 : 1;
            const ry = Math.abs(ny) < 0.9 ? 1 : 0;
            otx = ny * 0 - nz * ry;
            oty = nz * rx - nx * 0;
            otz = nx * ry - ny * rx;
            const tl = Math.hypot(otx, oty, otz) || 1;
            otx /= tl;
            oty /= tl;
            otz /= tl;
          }
          const ti = vi * 4;
          tan[ti] = otx;
          tan[ti + 1] = oty;
          tan[ti + 2] = otz;
          tan[ti + 3] = w;
        }
      }
      geom.setAttribute('tangent', new THREE.Float32BufferAttribute(tan, 4));
    }
    geom.computeBoundingSphere();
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

  const emitTri = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    cx: number,
    cy: number,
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
      const inLowZone =
        Math.hypot(mx - 468, my + 367) < 260 ||
        heightFn(mx, my) < 0.96 ||
        heightFn(ax, ay) < 0.92 ||
        heightFn(bx, by) < 0.92 ||
        heightFn(cx, cy) < 0.92;
      const limit = inLowZone ? Math.min(maxEdgeM, 8) : maxEdgeM;
      if (longest > limit) {
        const mabx = (ax + bx) * 0.5;
        const maby = (ay + by) * 0.5;
        const mbcx = (bx + cx) * 0.5;
        const mbcy = (by + cy) * 0.5;
        const mcax = (cx + ax) * 0.5;
        const mcay = (cy + ay) * 0.5;
        emitTri(ax, ay, mabx, maby, mcax, mcay, depth + 1);
        emitTri(mabx, maby, bx, by, mbcx, mbcy, depth + 1);
        emitTri(mcax, mcay, mbcx, mbcy, cx, cy, depth + 1);
        emitTri(mabx, maby, mbcx, mbcy, mcax, mcay, depth + 1);
        return;
      }
    }
    builder.tri(
      ax,
      ay,
      heightFn(ax, ay),
      bx,
      by,
      heightFn(bx, by),
      cx,
      cy,
      heightFn(cx, cy),
      color,
      uvU(ax, ay),
      uvV(ax, ay),
      uvU(bx, by),
      uvV(bx, by),
      uvU(cx, cy),
      uvV(cx, cy),
    );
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
      if (!pointInFlatRing(mx, my, outer)) continue;
      // Reject any earcut triangle whose edges cross outside a concave reflex corner or overhang the footprint (F21).
      const segCrosses = (
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        x3: number,
        y3: number,
        x4: number,
        y4: number,
      ): boolean => {
        const d1 = (x4 - x3) * (y1 - y3) - (y4 - y3) * (x1 - x3);
        const d2 = (x4 - x3) * (y2 - y3) - (y4 - y3) * (x2 - x3);
        const d3 = (x2 - x1) * (y3 - y1) - (y2 - y1) * (x3 - x1);
        const d4 = (x2 - x1) * (y4 - y1) - (y2 - y1) * (x4 - x1);
        return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
      };
      const triEdges: [number, number, number, number][] = [
        [a.x, a.y, b.x, b.y],
        [b.x, b.y, c.x, c.y],
        [c.x, c.y, a.x, a.y],
      ];
      const fmx = (Math.fround(a.x) + Math.fround(b.x) + Math.fround(c.x)) / 3;
      const fmy = (Math.fround(a.y) + Math.fround(b.y) + Math.fround(c.y)) / 3;
      if (!pointInFlatRing(fmx, fmy, outer)) continue;
      let inside = true;
      for (const [x1, y1, x2, y2] of triEdges) {
        for (let k = 0, p = outer.length - 2; k < outer.length && inside; p = k, k += 2) {
          if (segCrosses(x1, y1, x2, y2, outer[p], outer[p + 1], outer[k], outer[k + 1])) inside = false;
        }
        if (!inside) break;
        const fx1 = Math.fround(x1);
        const fy1 = Math.fround(y1);
        const fx2 = Math.fround(x2);
        const fy2 = Math.fround(y2);
        // Sample 5 points along each Float32 triangle edge nudged strictly 0.5% toward centroid so zero overhang survives
        for (const t of [0.05, 0.25, 0.5, 0.75, 0.95]) {
          const ex = fx1 + (fx2 - fx1) * t;
          const ey = fy1 + (fy2 - fy1) * t;
          if (!pointInFlatRing(ex * 0.995 + fmx * 0.005, ey * 0.995 + fmy * 0.005, outer)) {
            inside = false;
            break;
          }
        }
        if (!inside) break;
      }
      if (!inside) continue;
    }
    emitTri(a.x, a.y, b.x, b.y, c.x, c.y, 0);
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
