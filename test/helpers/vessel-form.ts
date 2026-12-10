// The hull form of a vessel model, measured on its compiled mesh by cutting it across at stations along its length:
// how far its bow narrows and how high its sheer rises. A boat built as a box has neither, whatever sits on it.
// Model frame (tools/models/original/vessels.ts): +z bow, +y up, +x starboard, origin at the waterline amidships.

import type * as THREE from 'three';

export interface VesselForm {
  lengthM: number;
  /** Widest half-width of any cross-section (m). */
  maxHalfWidthM: number;
  /** Half-width of the cross-section 5 % of the length behind the bow, as a share of the widest half-width. */
  bowFineness: number;
  /** The gunwale's rise from its lowest point over the middle 40 % of the length to its highest over the bow's 15 % (m). */
  sheerRiseM: number;
}

/** Points where the triangles of `pos` cross the plane z = zc, as [x, y] pairs. */
function section(pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, index: ArrayLike<number>, zc: number): [number, number][] {
  const out: [number, number][] = [];
  for (let t = 0; t + 2 < index.length; t += 3) {
    const ids = [index[t], index[t + 1], index[t + 2]];
    for (let e = 0; e < 3; e += 1) {
      const a = ids[e];
      const b = ids[(e + 1) % 3];
      const za = pos.getZ(a) - zc;
      const zb = pos.getZ(b) - zc;
      if ((za < 0 && zb < 0) || (za > 0 && zb > 0) || za === zb) continue;
      const k = za / (za - zb);
      out.push([pos.getX(a) + (pos.getX(b) - pos.getX(a)) * k, pos.getY(a) + (pos.getY(b) - pos.getY(a)) * k]);
    }
  }
  return out;
}

/**
 * Measures `geometry` (indexed, in the model frame) at `stations` cross-sections. A section's half-width is its widest
 * point; its gunwale is the highest point within 15 % of that half-width of the outside, so cabins and cargo, which
 * stand inboard, do not count, and neither do fenders, which hang low.
 */
export function vesselForm(geometry: THREE.BufferGeometry, stations = 96): VesselForm {
  const pos = geometry.getAttribute('position');
  const index = geometry.getIndex()!.array;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < pos.count; i += 1) {
    zMin = Math.min(zMin, pos.getZ(i));
    zMax = Math.max(zMax, pos.getZ(i));
  }
  const length = zMax - zMin;
  const halfWidthAt = (zc: number): { half: number; gunwale: number } => {
    const pts = section(pos, index, zc);
    let half = 0;
    for (const [x] of pts) half = Math.max(half, Math.abs(x));
    let gunwale = -Infinity;
    for (const [x, y] of pts) if (Math.abs(x) >= half * 0.85) gunwale = Math.max(gunwale, y);
    return { half, gunwale };
  };
  let maxHalf = 0;
  let midLow = Infinity;
  let bowHigh = -Infinity;
  for (let s = 0; s <= stations; s += 1) {
    const f = 0.005 + (s / stations) * 0.99;
    const { half, gunwale } = halfWidthAt(zMin + f * length);
    maxHalf = Math.max(maxHalf, half);
    if (f >= 0.3 && f <= 0.7 && half > 0) midLow = Math.min(midLow, gunwale);
    if (f >= 0.85 && half > 0) bowHigh = Math.max(bowHigh, gunwale);
  }
  return {
    lengthM: length,
    maxHalfWidthM: maxHalf,
    bowFineness: halfWidthAt(zMax - 0.05 * length).half / maxHalf,
    sheerRiseM: bowHigh - midLow,
  };
}
