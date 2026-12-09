# Review 4: implementation

## Target

- Reviewed revision: `0ae96ffeac9950cec80fda476cf43f0635557911012f866e75986633fac9ce84` (venice-fast-real)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **claude** (ABSTAIN): effort=max · cost=$0.0000 · notes: result is_error=true (success); expected 1 model in modelUsage, got 0 (none)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### claude (ABSTAIN)

Abstained: result is_error=true (success); expected 1 model in modelUsage, got 0 (none).

### codex (KEEP)

REQUEST_CHANGES

Findings

- **Material** — In a WebGL context without `KHR_parallel_shader_compile`, Three.js 0.187 marks `isReady()` true immediately, while warning that first use may still stall ([WebGLProgram.js:951](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/renderers/webgl/WebGLProgram.js:951), [WebGLProgram.js:954](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/renderers/webgl/WebGLProgram.js:954)). `compileAhead` then removes that program from its pending list and can resolve ([compile.ts:29](/Users/yanfengliu/worktrees/venice-fast-real/src/render/compile.ts:29), [compile.ts:31](/Users/yanfengliu/worktrees/venice-fast-real/src/render/compile.ts:31)). The warm draws start after that promise resolves ([main.ts:543](/Users/yanfengliu/worktrees/venice-fast-real/src/app/main.ts:543), [main.ts:548](/Users/yanfengliu/worktrees/venice-fast-real/src/app/main.ts:548)), so this path does not guarantee those programs have finished linking.

The mirror compile matches the reflection target, clipping plane, and hidden-object list. The indexed geometry path also appears compatible with picking: Three.js’s mesh raycast reads indexed geometry ([Mesh.js:299](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/objects/Mesh.js:299)); the test helper expands indexed geometry through `toNonIndexed`, which handles interleaved attributes ([BufferGeometry.js:1129](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/core/BufferGeometry.js:1129)).

I could not check GPU timings or pixels. I did not run tests, a build, or a browser.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F5 | Codex, material: in a browser without `KHR_parallel_shader_compile`, three reports every program ready at once, so `compileAhead` resolves before the programs have linked, and the warm-up draws start after it. | Accepted in part. True of such a browser, and the helper's comment promised a readiness it cannot see there. Nothing reaches the screen: there, nothing can learn when a program has linked without blocking on it, and the first draw that blocks is one of the two warm-up frames drawn behind the loading card, which lifts only once the GPU has finished them. The app's target, Chrome on the owner's Mac, has the extension (the load gate counts 64 of 67 programs built ahead and no frame on screen stalls on one). | Closed in `84266893e270e15b015d306e95f0250482a6aefeb73999ca46c1ade720b4ce1c`: the comment on `compileAhead` says what it can and cannot wait for, and `test/compile-ahead.test.ts` holds both halves: the wait ends at once when every program says it is ready, and `main.ts` draws the warm-up frames after the wait and lifts the card only after the GPU has finished them. |

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

On the repair: `npm run typecheck`, `npm test` (24 files, 251 tests) and the changed test files again (21 tests, the compile test added after that run), `npm run build` and `npm run audit` pass.

The same commit carries a fix made after this round, for a stall the frame-rate gate found on the reviewed revision: over San Marco at 60× on the 5K window, `PeopleLayer.update` fell into a loop of deoptimisations for about a second (frames of 100 to 145 ms), and the resolution governor took the GPU clocking down during those frames for the cost of the picture and stayed a step softer. That fix was not reviewed; it was checked deterministically instead: undoing the move of the pose solve on the new file gives the old file byte for byte; each new governor rule has a test that fails without it; `test/people-layer-jit.test.ts` fails on the old `update`; V8's own trace shows 34 deoptimisations in the phase that had 16,094; three traced runs of the sweep's sequence hold every frame at 60× within 19 ms.

## Round outcome

One material finding, accepted in part and closed with a corrected comment and a test; no behaviour needed to change. The round's check of round 3's repairs (the compile wait, the mirror's compile) and of the weld found nothing else: the reviewer confirmed that the mirror's compile matches its target, clipping plane and hidden objects, and that picking and the test helper read the indexed geometry correctly. The Claude lane abstained again (its CLI returned no model), so this round had one reviewer.
