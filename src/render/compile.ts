// Shader programs built before the first frame that needs them, on the GPU's own threads, and waited for exactly.

import type * as THREE from 'three';

/** What three's program objects offer beyond their declared type: whether the GPU has finished building them. */
interface BuildingProgram {
  isReady(): boolean;
}

/**
 * Runs `compile` (one or more of three's synchronous `renderer.compile` calls) and resolves when every shader
 * program those calls created is ready on the GPU, as far as the browser can tell without blocking. Draws nothing
 * and blocks nothing. A program the calls reused was created by an earlier call: wait for that one too.
 *
 * A browser without KHR_parallel_shader_compile cannot say when a program is ready: three then reports each one
 * ready at once, this resolves at once, and a program finishes linking, blocking, on its first draw. In the app
 * that draw is one of the two warm-up frames drawn behind the loading card (main.ts), never a frame on screen.
 *
 * three's own `compileAsync` waits on the program each material had last. A material drawn by two passes that
 * need different programs, as the view and the water's mirror with its clipping plane are, is compiled twice, and
 * the second compile replaces what the first one waits on: the wait could end with the view's programs still
 * building, and the first frame would stall on them. Waiting on the programs each call created leaves no gap.
 */
export function compileAhead(renderer: THREE.WebGLRenderer, compile: () => void): Promise<void> {
  const before = new Set<unknown>(renderer.info.programs ?? []);
  compile();
  const pending = (renderer.info.programs ?? []).filter((program) => !before.has(program)) as unknown as BuildingProgram[];
  return new Promise((resolve) => {
    const check = (): void => {
      const live = new Set<unknown>(renderer.info.programs ?? []);
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        // A program released meanwhile will never say it is ready
        if (!live.has(pending[i]) || pending[i].isReady()) pending.splice(i, 1);
      }
      if (pending.length === 0) resolve();
      else setTimeout(check, 10);
    };
    check();
  });
}

/**
 * Runs `run` with each object of `leaveOut` taken out of its parent's children, so that a compile of the scene
 * inside `run` builds what a pass that hides them draws: their materials are not compiled and lights under them do
 * not count. Every object goes back where it was, in the same order, before this returns, also if `run` throws.
 * Nothing else may touch the scene graph meanwhile, which holds for anything `run` does synchronously.
 */
export function withoutObjects(leaveOut: readonly THREE.Object3D[], run: () => void): void {
  const taken: { parent: THREE.Object3D; child: THREE.Object3D; at: number }[] = [];
  try {
    for (const child of leaveOut) {
      const parent = child.parent;
      const at = parent ? parent.children.indexOf(child) : -1;
      if (!parent || at < 0) continue;
      parent.children.splice(at, 1);
      taken.push({ parent, child, at });
    }
    run();
  } finally {
    // Put back last-taken first, so every index is the one it was taken from
    for (let i = taken.length - 1; i >= 0; i -= 1) taken[i].parent.children.splice(taken[i].at, 0, taken[i].child);
  }
}
