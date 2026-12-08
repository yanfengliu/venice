# Venice visual realism, 3d-maker integration and multi-rate movement

Status: active
Owner: Antigravity session
Created: 2026-12-06
Updated: 2026-12-07

## Problem and outcome

Stage 0 (`docs/work/0_venice-simulation/plan.md`) proved the real-OSM Venice world, tide/MOSE physics, marine traffic, pedestrian logistics, and closed-loop economy, but close-up inspection exposed three structural gaps: matte non-reflective canals and Lambert buildings that look flat at 18–50 m, a single uniform placeholder block pedestrian and basic hand-authored props instead of the rich `../3d-maker` + PolyFork asset library, and a `1 Hz` physical movement tick that forced complex render-time interpolation patches to reconstruct 60 Hz motion.

Outcome: a visibly transformed, Canaletto-grade 3D Venice with real planar canal reflections, full PBR masonry and weathering, 3-cascade shadows + SSAO + AgX lighting + subtle night bloom, 12+ diverse articulated civilian silhouettes and authentic Venetian vessels/props powered by `../3d-maker` (with 8 missing Venetian models authored back into `3d-maker` to its full craft bar), and clean multi-rate (`10 Hz` movement / `1 Hz` strategy) simulation physics — holding `>= 45 fps` at `1×` and `>= 20 fps` at `60×` on Apple Metal GPU.

## Scope

Included:
- Four sequential visual realism upgrades presented one point at a time with before/after 2560×1440 and 18–58 m close-up comparisons for owner review:
  1. Planar canal reflections + enhanced water optics + honest 1-per-frame `renderInfo().frame` counter.
  2. Full PBR facades, roofs, ground paving, and bridges with fragment weathering and architectural relief.
  3. 3-cascade `CSM` shadows, stencil-safe depth-buffer SSAO, `AgXToneMapping`, aerial haze, and subtle night lantern/window bloom.
  4. Full `3d-maker` + PolyFork CC BY 4.0 integration (12+ diverse civilian silhouettes + 85 CC0 motions + Venetian vessels/cafés/market/campo props) plus authoring 8 missing Venetian models into `/Users/yanfengliu/github/3d-maker` via linked worktree `../../worktrees/3d-maker-venice`.
- Multi-rate simulation refactor (`10 Hz` physical movement & collision sub-steps decoupled from `1 Hz` discrete-choice/economy/tide steps) so smooth motion and zero mid-tick clipping hold by construction without brittle 1-second render reconstruction.
- Reusable rendering realism learnings recorded in [architecture-and-realism.md](../../design/architecture-and-realism.md) and a fleet-wide proposal with measured Venice evidence appended to `../fleet/canon-candidates.md`.

Exclusions: live ACTV/tide telemetry, trademarked brand logos, photorealistic photogrammetry or interiors, save files, multiplayer, mobile layout, deployment, new npm runtime dependencies in `venice`, or touching `/Users/yanfengliu/github/airport`.

Dependencies & boundaries: Work Unit 0 (`docs/work/0_venice-simulation/plan.md`) closes first (`Status: complete`). Edits in `venice` happen on `main`; edits in `../3d-maker` happen strictly in linked worktree `../../worktrees/3d-maker-venice` following `3d-maker/AGENTS.md` and `author-3d-model/SKILL.md`. `src/sim/` and `src/shared/` never import `three` or DOM; tracked binaries stay `< 512 KiB` and tracked files `< 1 MiB`; PolyFork `.mjs` sources are never fetched or committed.

## Approach

Execute strictly one milestone at a time in the order below so the owner can inspect real pixels after every major point and approve or adjust before the next point starts. Full architecture, shader pipeline, `3d-maker` reuse table, 8-model authoring list, and multi-rate simulation design live in [architecture-and-realism.md](../../design/architecture-and-realism.md).

## Acceptance criteria

- [x] **Point 1 — Water & real planar reflections.** Half-res planar reflection target mirrors palazzi, landmarks, bridges, lanterns and boats onto lagoon water with wave-normal perturbation, Schlick Fresnel, shore foam and true 1-per-frame `renderInfo().frame`; verified at 2560×1440 (day/dusk/night) and `08-vaporetto-and-water` / `10-palazzo-waterline` close-ups at `>= 45 fps @ 1×` and `>= 20 fps @ 60×`.
- [x] **Point 2 — Full PBR architecture & weathering.** Facades, roofs, paving and bridges render with PBR normal/roughness maps, world-space waterline patina/eaves AO weathering, and cornice/eave relief with zero Z-fighting; verified at 18–46 m close-ups and 2560×1440 overviews at `>= 45 fps @ 1×`.
- [x] **Point 3 — Lighting, CSM, SSAO, AgX & subtle night bloom.** 3-cascade shadows, stencil-safe depth-buffer SSAO, `AgXToneMapping`, aerial haze and thresholded nocturnal lantern/window bloom pass day/dusk/night + close-up inspections with zero shadow acne or water corruption at `>= 45 fps @ 1×`.
- [x] **Point 4 — `3d-maker` assets & diverse animated people.** 8 missing Venetian models authored, verified (`verify`, `build`, `inspect:model`, fresh-session `research` judge, `check:studio`, independent review), merged and pushed in `../3d-maker`; 15 diverse civilian silhouettes with CC0 motions and `3d-maker` Venetian vessels/cafés/market/campo props integrated into `venice` (32 `3d-maker` MIT + 4 original MIT, 0 PolyFork shipped) under `< 512 KiB` binary limits with full `public/models/CREDITS.md` attribution; verified in all 13 close-ups.
- [x] **Multi-rate movement architecture.** Physical vessel & pedestrian movement runs at `10 Hz` (`dtMove = 0.1 s`) while strategic/economic/tide steps stay `1 Hz`, preserving 6-hour determinism, 24-hour conservation/marine soak passes, zero 60 Hz sub-tick hull collisions, and zero pedestrian bridge-slab/float/jump artifacts with simplified render layers.
- [ ] **Gates, learnings & independent review.** `npm run typecheck`, `npm test`, `npm run build`, `npm run audit`, `npm run visual` (`21/21` controls), `npm run visual:closeups`, `work-docs.mjs check`, independent multi-CLI review, live-updated [architecture-and-realism.md](../../design/architecture-and-realism.md), and evidence-backed proposal in `../fleet/canon-candidates.md` all complete and pushed on `main`.

## Implementation steps

- [x] **M0 — Point 1: Water & Real Planar Canal Reflections.** Implement half-res planar reflection pass in `water.ts`/`world.ts`/`main.ts` + true 1-per-frame `renderedFrames` counter; run gates + visual + close-ups, inspect pixels, present before/after update to owner. *Verified on Apple M5 Metal GPU at 48.6–59.6 fps @ 1× and 43.6–47.6 fps @ 60× with 21/21 controls, 39 2560×1440 captures and 13 close-ups; reflections mirrored cleanly across Grand Canal, Bacino, rii and flooded Piazza San Marco at day, dusk and night.*
- [x] **M1 — Point 2: Full PBR Facades/Roofs/Ground + Weathering + Relief.** Upgrade `textures.ts`, `buildings.ts`, `ground.ts`, `bridges.ts` to PBR + fragment weathering + architectural trim relief; run gates + visual + close-ups, inspect pixels, present before/after update to owner. *Verified with 57/57 Vitest checks (350.8 s), 21/21 controls, 45.0–54.0 fps @ 1× and 41.3–48.5 fps @ 60× on Apple M5 Metal GPU, and all 13 close-ups inspected; precomputed vertex tangents in `builder.ts`, 512px Palazzo Ducale PBR relief, per-pixel waterline algae patina, and dedicated non-shadow/non-reflection `venice-cornices` mesh.*
- [x] **M2 — Point 3: Lighting, 3-Cascade CSM, Stencil-Safe SSAO, AgX & Night Bloom.** Upgrade `stage.ts` and `main.ts` render pipeline; run gates + visual + close-ups, inspect pixels, present before/after update to owner. *Verified with 57/57 Vitest checks (346.8 s), 21/21 controls, locked 59.2–59.8 fps @ 1× and 60.2–60.3 fps @ 60× on Apple M5 Metal GPU (all 39 2560×1440 captures at 59.6–60.9 fps) and close-ups inspected; single-pass HalfFloat + DepthStencilFormat PostPipeline (depth-only half-res SSAO, quarter-res night bloom, 5-tap FXAA), 3-cascade 1536px CSM chained across all lit shaders, AgXToneMapping, and linear HDR canal water.*
- [x] **M3 — Point 4: Author 8 Missing Venetian Models in `3d-maker` & Integrate `3d-maker` + PolyFork Assets into `venice`.** Author and merge the 8 Venetian models in `../../worktrees/3d-maker-venice`, build compact assets + 12+ diverse rigged people + 85 CC0 motions into `venice`, update `public/models/CREDITS.md`, run gates + visual + close-ups, inspect pixels, present before/after update to owner. *Verified: 8 Venetian models merged & pushed in `../3d-maker` (`84d71c2b`, CI green `47923596220`); 36 compiled models (`615.2 KiB`, max `41.0 KiB < 512 KiB`) + `288 KiB` 19-bone CC0 motion atlas (`humanoid-motions.bin`) + 15 articulated civilian silhouettes + sculpted vessels/gondoliers/market/café/campo props in `venice`; 57/57 Vitest checks (`529.9 s`, `floodCpuMs[20] = 5.5 ms`), `typecheck`, `build`, `audit` (0 vulns), `51.2–58.6 fps @ 1×` and `21.7–26.8 fps @ 60×` on Apple M5 Metal GPU, `21/21` controls, `39/39` 2560×1440 captures and all `13/13` close-ups inspected.*
- [x] **M4 — Multi-Rate Movement (`10 Hz` Physics / `1 Hz` Strategy), Final Learnings & Acceptance.** Decouple `10 Hz` marine/pedestrian movement from `1 Hz` strategy/economy ticks, simplify render interpolation, finalize `docs/design/architecture-and-realism.md`, append fleet proposal to `../fleet/canon-candidates.md`, pass independent multi-CLI review and close Work Unit 1. *Verified implementation & gates: `dtMove = 0.1 s` (`10 Hz`) decoupled movement in `Sim`/`MarineSim`/`PeopleSim`/`main.ts`/`PeopleLayer` with bit-exact `10 × stepMove() === step()`, `prepareSubsteps()` ordering, 60 Hz sharp-turn swept-hull check, and zero-alloc stamped `WalkNet.findPath` (`1.70×` faster); `58/58` Vitest checks passed in `466.7 s` (`33.9 s` 24h soak), `typecheck`/`build`/`audit` (`0` vulns) green, Apple M5 Metal GPU `60.1–60.2 fps @ 1×` and `48.2–60.1 fps @ 60×`, `21/21` real controls, `39/39` 2560×1440 captures and `13/13` close-ups inspected; fleet proposal merged in `../fleet` (`0b4df70`). Pending final bounded independent review and Work Unit 1 closeout.*

## Outcome

Pending.
