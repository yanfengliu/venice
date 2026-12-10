# Review 3: implementation

## Target

- Reviewed revision: `eff536bdec2485a92542d6dbe655af8ae3e86b356969526ee7ff554db953548a` (venice-fast-real)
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

- **Material** — The loading path starts two compiles for the same scene and materials together: the main target compile in [post.ts:541](/Users/yanfengliu/worktrees/venice-fast-real/src/render/post.ts:541) and the clipped mirror compile in [water.ts:593](/Users/yanfengliu/worktrees/venice-fast-real/src/render/static/water.ts:593), launched together in [main.ts:148](/Users/yanfengliu/worktrees/venice-fast-real/src/app/main.ts:148). Three 0.187’s readiness poll reads each material’s mutable `currentProgram` ([WebGLRenderer.js:1530](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/renderers/WebGLRenderer.js:1530)); compiling the second variant replaces that pointer ([WebGLRenderer.js:2327](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/renderers/WebGLRenderer.js:2327)). If the main variant is still pending and the mirror variant becomes ready first, `programsReady` can resolve without confirming the main variant is ready. The warm main render at [main.ts:547](/Users/yanfengliu/worktrees/venice-fast-real/src/app/main.ts:547) could then wait on it during loading. Ensure readiness is tracked separately for both variants, or avoid overlapping these compiles.
- **Minor** — The mirror compile covers the full scene, including objects omitted from reflections in [main.ts:152](/Users/yanfengliu/worktrees/venice-fast-real/src/app/main.ts:152). Three traverses the scene without filtering invisible objects during compilation ([WebGLRenderer.js:1464](/Users/yanfengliu/worktrees/venice-fast-real/node_modules/three/src/renderers/WebGLRenderer.js:1464)), so it builds unused clipped variants for reflection-hidden materials. That adds startup compilation and cached programs; I could not measure its effect on the load budget.

The cascade rewrite preserves the loop’s order and body. The plane’s sign cuts the below-water side; normal-path rendering restores the prior plane before wakes and the main pass, and Three suspends global clipping during shadow rendering. The settling counter only affects GPU-timed `frame()` calls; the fallback `interval()` path is unchanged.

I could not verify the reported pixel equivalence, visual output, or GPU timings. I did not run tests, a build, or a browser.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F3 | Codex, material: the view's compile and the mirror's clipped compile run together over the same materials, and three's `compileAsync` waits on each material's latest program, so loading could end while the view's own programs were still building. | Accepted. Real: the second compile replaces the program each material reports, and three's wait reads only that one. | Closed in `642ccaf69a59c4c57350f38ec56ff289a9b9331cc95835fc3aacae2412d28164`: `src/render/compile.ts` runs three's synchronous compile and waits on exactly the programs that call created (`renderer.info.programs` before and after), dropping any released meanwhile; the view (`post.ts`) and the water (`water.ts`) compile through it, and a static check keeps three's `compileAsync` out of `src/`. `test/compile-ahead.test.ts` and `test/water-mirror.test.ts`; six reintroduced defects each fail them. The load gate on the fix, 3 of 3 runs: programs at ready equal programs after the first frame (67), the first frame within 1.57 to 1.65 s, no frame after loading longer than 19 ms. |
| F4 | Codex, minor: the mirror's compile also builds clipped programs for what the mirror never draws. | Accepted. | Closed in the same commit: the mirror's compile leaves out the water and everything the mirror is told to hide, taking them out of the scene graph for the synchronous call and putting each back in its place (`withoutObjects`), held by `test/water-mirror.test.ts`. |

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

On the repair: `npm run typecheck`, the compile, mirror, shadow, governor and load-verdict tests, `npm run build`, the load gate and the controls gate (25 of 25) pass. The repair is checked once in round 4 with the changes made after it.

## Round outcome

One material and one minor finding, both accepted and closed. The Claude lane abstained (its CLI returned no model), so this round had one reviewer.
