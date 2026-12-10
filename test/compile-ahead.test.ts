// Shader programs built during loading (src/render/compile.ts) must be waited for exactly: the loading card lifts
// when they are ready, and a program still building when the first frame needs it freezes that frame. three's own
// compileAsync waits on each material's last program, so compiling the same materials for a second pass (the
// water's mirror, with its clipping plane) hid the first pass's programs from the wait.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { compileAhead, withoutObjects } from '../src/render/compile.ts';

interface FakeProgram {
  ready: boolean;
  isReady(): boolean;
}

function program(): FakeProgram {
  const p = { ready: false, isReady: () => p.ready };
  return p;
}

/** A renderer that knows only its list of programs, as three keeps it in `info.programs`. */
function rendererWith(programs: FakeProgram[]): THREE.WebGLRenderer {
  return { info: { programs } } as unknown as THREE.WebGLRenderer;
}

/** Whether `promise` has settled within `ms` (the helper looks again every 10 ms). */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((r) => setTimeout(r, ms));
  return done;
}

describe('programs compiled ahead', () => {
  it('waits for every program a compile created, also when a later compile builds others for the same materials', async () => {
    const programs: FakeProgram[] = [];
    const renderer = rendererWith(programs);
    // The view's programs, then the mirror's for the same materials: the second compile is what three's
    // compileAsync would have waited on for both
    const view = [program(), program()];
    const mirror = [program(), program()];
    const viewReady = compileAhead(renderer, () => programs.push(...view));
    const mirrorReady = compileAhead(renderer, () => programs.push(...mirror));
    for (const p of mirror) p.ready = true;
    view[0].ready = true;
    expect(await settledWithin(mirrorReady, 40)).toBe(true);
    expect(await settledWithin(viewReady, 40), 'one of the view programs is still building').toBe(false);
    view[1].ready = true;
    expect(await settledWithin(viewReady, 40)).toBe(true);
  });

  it('does not wait for programs that were there before, and stops waiting for one released meanwhile', async () => {
    const earlier = program();
    const programs: FakeProgram[] = [earlier];
    const renderer = rendererWith(programs);
    const built = program();
    const released = program();
    const ready = compileAhead(renderer, () => programs.push(built, released));
    built.ready = true;
    expect(await settledWithin(ready, 40), 'the released program can never say it is ready').toBe(false);
    programs.splice(programs.indexOf(released), 1);
    expect(await settledWithin(ready, 40)).toBe(true);
    expect(earlier.ready, 'an earlier program is not waited for').toBe(false);
  });

  it('leaves objects out of the scene for one call and puts each back where it was, also when the call throws', () => {
    const scene = new THREE.Scene();
    const a = new THREE.Group();
    const b = new THREE.Group();
    const c = new THREE.Group();
    const inner = new THREE.Group();
    const leaf = new THREE.Group();
    b.add(inner, leaf);
    scene.add(a, b, c);
    const names = (o: THREE.Object3D): THREE.Object3D[] => {
      const out: THREE.Object3D[] = [];
      o.traverse((x) => out.push(x));
      return out;
    };
    const whole = names(scene);
    let during: THREE.Object3D[] = [];
    // Siblings, a nested pair (b and its child inner), an object listed twice and one with no parent
    withoutObjects([c, inner, b, a, c, new THREE.Group()], () => (during = names(scene)));
    expect(during).toEqual([scene]);
    expect(names(scene)).toEqual(whole);
    for (const [kid, parent] of [[a, scene], [b, scene], [c, scene], [inner, b], [leaf, b]] as const) expect(kid.parent).toBe(parent);

    expect(() =>
      withoutObjects([leaf, a], () => {
        throw new Error('compile failed');
      }),
    ).toThrow('compile failed');
    expect(names(scene)).toEqual(whole);
  });

  it("is how every compile in the app is waited for: nothing calls three's own compileAsync", () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts')) files.push(path);
      }
    };
    walk(join(import.meta.dirname, '../src'));
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.filter((f) => /\brenderer\s*\.\s*compileAsync\s*\(/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('leaves a browser without parallel compile to link on the warm-up frames, behind the loading card', async () => {
    // Without KHR_parallel_shader_compile three reports every program ready at once, so the wait ends at once
    const programs: FakeProgram[] = [];
    const ready = { ready: true, isReady: () => true };
    expect(await settledWithin(compileAhead(rendererWith(programs), () => programs.push(ready)), 5)).toBe(true);
    // and each program links on its first draw. The app draws the warm-up frames after that wait and lifts the
    // card only once the GPU has finished them, so that first draw is never a frame on screen.
    const main = readFileSync(join(import.meta.dirname, '../src/app/main.ts'), 'utf8');
    const order = ['await programsReady;', 'stage.render(warmBloom);', 'await stage.whenGpuDone();', "loading.classList.add('is-hidden');"];
    const at = order.map((line) => main.indexOf(line));
    expect(at.every((i) => i > 0), `each of ${order.join(' / ')} is in main.ts`).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
});
