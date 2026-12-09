// PeopleLayer.update poses every person on every frame, so how V8 compiles it decides whether frames arrive on time.
// It must define no closure. A closure in its people loop gives every iteration a context of its own, and V8 then
// builds the loop as two nested ones. Once a pose path the optimised code had not met sent `update` back to the
// interpreter, the code V8 compiled to re-enter the inner loop deoptimised again at the end of every person: 1,600
// deoptimisations a frame, and frames of 100 to 145 ms for a second over San Marco at 60x (measured 2026-12-09).
// The full pose solve, which needs its closures, is a method of its own (`solveFull`), called for the few people
// drawn in detail. The visual sweep fails any settled view that holds a frame past 50 ms (tools/visual/sweep.mjs).

import { describe, expect, it } from 'vitest';
import { PeopleLayer } from '../src/render/dynamic/people-layer.ts';

/** A function's source without its comments and string contents. */
function codeOf(fn: (...args: never[]) => unknown): string {
  return fn
    .toString()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, "''");
}

describe('the crowd update run on every frame', () => {
  it('defines no closure, so its people loop compiles as one loop', () => {
    const update = codeOf(PeopleLayer.prototype.update);
    // The method itself, people loop and all
    expect(update).toMatch(/^update\(/);
    expect(update).toMatch(/for \(let i = 0; i < people\.length; i \+= 1\)/);
    expect(update).not.toMatch(/=>/);
    expect(update).not.toMatch(/\bfunction\b/);
  });
});
