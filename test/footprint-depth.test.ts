// The depth of a point inside building footprints, as the street builder's bridge-landing join and the test of how far
// walkable streets run inside buildings both measure it (tools/osm/lib/footprint-depth.ts). Review round 1 of Work Unit
// 3 found both taking the first footprint that contains the point, so a point barely inside one footprint and deep
// inside an overlapping one passed as nearly outside.
import { describe, expect, it } from 'vitest';
import { footprintDepth } from '../tools/osm/lib/footprint-depth.ts';

/** A square ring, flat [x, y, ...], from (x0, y0) to (x1, y1). */
const square = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x1, y0, x1, y1, x0, y1];

describe('footprint depth', () => {
  it('is the deepest of overlapping footprints, whatever their order', () => {
    // (9.6, 5) lies 0.4 m inside a (its east side is x = 10) and 3 m inside b (its west side is x = 6.6).
    const a = { poly: square(0, 0, 10, 10) };
    const b = { poly: square(6.6, -20, 40, 30) };
    for (const order of [[a, b], [b, a]]) expect(footprintDepth(order)(9.6, 5)).toBeCloseTo(3, 9);
    // Inside a alone: a's depth.
    expect(footprintDepth([a, b])(2, 5)).toBeCloseTo(2, 9);
  });

  it('is 0 outside every footprint and in a courtyard, and measures to the courtyard ring', () => {
    const depth = footprintDepth([{ poly: square(0, 0, 30, 30), holes: [square(10, 10, 20, 20)] }]);
    expect(depth(-1, 5)).toBe(0);
    expect(depth(15, 15)).toBe(0);
    expect(depth(5, 15)).toBeCloseTo(5, 9);
    expect(depth(8, 15)).toBeCloseTo(2, 9);
  });

  it('finds a footprint from every grid cell it spans', () => {
    const depth = footprintDepth([{ poly: square(-50, 0, 150, 4) }], 20);
    for (const x of [-45, 0, 37, 99, 145]) expect(depth(x, 2), `x ${x}`).toBeCloseTo(2, 9);
  });
});
