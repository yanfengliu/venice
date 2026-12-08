# Review 0: implementation

## Target

- Reviewed revision: `e1311b31f79aed2ba35111ac31a628620ee2b0ba1b7967c905ac129ccc39953c` (`venice`, commit range `42e5a21..e1311b3`)
- Scope: Work Unit 1 full implementation (M0 planar reflections, M1 PBR architecture & weathering, M2 3-cascade CSM + SSAO + AgX + night bloom, M3 `3d-maker` Venetian assets & 15 rigged civilians with CC0 motions, M4 decoupled `10 Hz` physical movement / `1 Hz` strategy and zero-alloc stamped A*)

## Reviewers and coverage

- Tree mutation audit: PASS (`git status --porcelain` and `git diff HEAD` unchanged across both `fleet/scripts/review.mjs` runs, `mutated=false`)
- **claude** (ABSTAIN): `claude-opus-5-5` · effort=max · notes: `Not logged in · Please run /login` (`authentication_failed`, `cost=$0.0000`)
- **codex** (ABSTAIN): model `gpt-6-luna` · effort=max · notes: `Codex -o report is missing or empty; timed out after 600s` (run 1) and `timed out after 900s` (run 2, targeted-read prompt)
- **independent read-only research reviewer (`bf17a00b`)**: COMPLETE · read-only codebase & live test audit on `e1311b3` · verdict: `REQUEST_CHANGES` (2 Material findings M1–M2, 2 Minor notes)

## Reports

### claude (ABSTAIN)

Abstained: `Not logged in · Please run /login` (`authentication_failed`, `result is_error=true`, `expected 1 model in modelUsage, got 0`).

### codex (ABSTAIN)

Abstained: `gpt-6-luna` (`effort=max`) read source files without mutating the tree (`mutated=false`) but timed out before emitting `-o codex-report.md` after 600 s (initial run) and 900 s (targeted-read retry).

### independent read-only research reviewer (`bf17a00b`)

Summary of checks:
- **Architecture & boundaries (PASS):** `test/repo.test.ts` (8/8) and `tsc --noEmit` pass cleanly; `src/sim/` and `src/shared/` import neither `three` nor DOM; `src/sim/behaviour/` is self-contained; `src/render/` and `src/ui/` never mutate `Sim` directly.
- **Zero-alloc stamped A* & 10 Hz vessel kinematics (PASS):** `WalkNet.findPath` (`src/sim/city/walk-net.ts:356-470`) handles stamp rollover, closed-set deduplication, and heap growth cleanly. `MarineSim.sweptHullsOverlap` (`src/sim/marine/marine.ts:5685-5688`) and `MarineSim.prepareSubsteps`/`stepMove` (`src/sim/marine/marine.ts:7508-7703`) held 0 hull overlaps and 0 sub-step speed excesses across 18,000 `10 Hz` sub-steps (6,000 each on seeds 7, 13, 19).
- **Rendering, post-processing & asset pipeline (PASS):** `PostPipeline` (`src/render/post.ts:302-315,453-458,517-530`) preserves `canal-stencil-mask` (`src/render/static/ground.ts:76-92`) via `DepthStencilFormat`, resets depth/stencil write masks, skips daylight bloom (`src/render/post.ts:480`), and disposes GPU targets/materials. `Stage.bindReflectiveMaterials` (`src/render/stage.ts:253-295`) safely chains `CSM.setupMaterial` with `onBeforeCompile` and `customProgramCacheKey`. `WaterLayer.renderReflection` (`src/render/static/water.ts:530-648,742-746`) restores renderer state and disposes resources. `motions.ts` (`src/render/models/motions.ts:106-195,395-468`) validates FMBP headers defensively and matches `library.ts:329-390` 1:1. All 36 models + `humanoid-motions.bin` (`288.2 KiB < 512 KiB`, max model `41.0 KiB`, zero PolyFork `.mjs`) are attributed in `public/models/CREDITS.md`.
- **Multi-rate `10 Hz` / `1 Hz` parity (FAIL — M1 & M2):**
  - **M1 (Material):** Mid-second `handleWalkArrival` calls to `marine.requestTrackedWaterTaxi` (`src/sim/people/people.ts:597`) and `marine.boardGondolaAtStazio` (`src/sim/people/people.ts:625`) evaluate canal clearance against intermediate sub-step vessel poses in `10 × sim.stepMove()` vs end-of-second poses in `sim.step()` (reproduced on seed 19 at `s = 325, sub = 3`), and a docked gondola boarded mid-glide during `sub < 9` could have its pose overwritten by remaining `subPlan` steps.
  - **M2 (Material):** Immediate boarding on `sub === 9` in `PeopleSim.stepMove` (`src/sim/people/people.ts:1409-1415`) hit `continue;` before the riding-passenger pose sync (`1417-1429`), whereas `PeopleSim.stepFullSecond` (`1218-1233`) synced riding passengers after all 10 sub-steps (reproduced on seeds 7, 11, 42).
  - **Minor 1:** `createSimAt` (`src/app/main.ts:114-122`) captured `prev` before a `1.0 s` `fresh.step()` while `lastStepDt` initialized to `0.1 s` (`src/app/main.ts:140`), creating a 6-frame startup stride burst.
  - **Minor 2:** `docs/design/architecture-and-realism.md` and `docs/work/1_venice-realism/plan.md` mentioned PolyFork CC BY 4.0 silhouettes while `public/models/index.json` ships 32 `3d-maker` (MIT) + 4 original (MIT) models and 0 PolyFork entries (accurately stated in `public/models/CREDITS.md`).

## Findings and disposition

- **M1 (Material) — Fixed:** Added `MarineSim.withEndOfSecondPoses` in `src/sim/marine/marine.ts`, wrapping `requestTrackedWaterTaxi` and `boardGondolaAtStazio` so mid-substep dispatches always evaluate against authoritative end-of-second vessel poses (`sp.end*`) and lock any newly dispatched boat's `subPlan` to its launch pose (`sp.mode = 0`), preserving `Sim.step()` bit-for-bit with zero side effects.
- **M2 (Material) — Fixed:** Removed the post-arrival `continue;` skip in `PeopleSim.stepMove` (`src/sim/people/people.ts`) so any walker who transitions immediately into `'riding-taxi'` or `'riding-gondola'` on `sub === 9` falls straight through into the vessel pose sync, matching `PeopleSim.stepFullSecond` Pass 3 bit-for-bit.
- **Minor 1 — Fixed:** Updated `createSimAt` (`src/app/main.ts`) to advance 9 silent `stepMove(false)` sub-steps, capture `prev` with `stepDt = CONFIG.dtMove`, and run the 10th `stepMove()` so frame 0 opens cleanly on a `1.0 s` boundary with exact `0.1 s` interpolation parity.
- **Minor 2 — Fixed:** Updated `docs/design/architecture-and-realism.md` and `docs/work/1_venice-realism/plan.md` to match `public/models/CREDITS.md` (32 `3d-maker` MIT + 4 original MIT models, 0 PolyFork shipped).
- **Deterministic parity gate strengthened:** Expanded `test/marine.test.ts` (`decouples 10 Hz...`) to assert exact `sim`, `marine`, `people`, and `economy` checksum parity across 400 s on both seeds `7` and `19` (covering both M1 and M2 reproducers), plus tightened the sub-step speed bound to `(spec.maxSpeedMs + |tide.currentSpeedMs|) * 0.1 + 0.005 m`.

## Verification

- 4-seed × 1,600 s bit-exact parity probe (64,000 `10 Hz` sub-steps across seeds `7`, `11`, `19`, `42`): **PASS** (`0` divergences).
- `npm run typecheck`: **PASS** (`0` errors).
- `npm test`: **PASS** (`7/7` test files, `58/58` tests in `477.1 s`, full 24-hour soak `33.5 s`).
- `npm run build`: **PASS** (`181 ms`).
- `npm run audit`: **PASS** (`0` vulnerabilities).
- `npm run visual`: **PASS** on Apple M5 Metal GPU (`59.2–60.1 fps @ 1×`, `46.6–57.9 fps @ 60×`, `21/21` real controls, `39/39` 2560×1440 captures, fresh captures inspected).
- `node ../fleet/scripts/work-docs.mjs check --repo .`: **PASS**.

## Round outcome

Both material findings (M1, M2) and both minor notes were fixed in `3b35736e9ee23bc51b7c46fc04af09e7f61fc972d1551032c8168aaa9f2a9c89`, verified across all deterministic and GPU visual gates, and confirmed `APPROVE` in [1_implementation.md](1_implementation.md).
