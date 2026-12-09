# Venice load time, frame rate at Retina resolution, and visual realism

Status: blocked
Owner: Claude Code session (main agent)
Created: 2026-12-09
Updated: 2026-12-09

## Problem and outcome

The owner reported three defects on 2026-12-08: the project loads slowly, renders slowly, and does not look realistic enough. Work Unit 1 closed claiming `59–60 fps`, but its gate measured a 1920×1080 window at device pixel ratio 1, while the owner's displays are Retina (a 5120×2880 external display and the 2560×1664 MacBook Air panel), so the app really draws 4–7 times more pixels than the gate ever tested.

Measured baseline on `f6eb95e` (Apple M5, production bundle, headless Chromium on Metal, 2560×1440 CSS pixels at device pixel ratio 2, frame rate uncapped):

- Load: 9.2–10.2 s from navigation to the first drawn frame. The page is frozen for two tasks of 3.6 s and 4.6 s: about 1.9 s computing vaporetto berth slots in the `MarineSim` constructor, 2.1 s for the 12-minute simulation warm-up (0.9 s of it path-finding), 3.1 s building static city geometry, then about 1.8 s of shader compilation and buffer upload on the first frames.
- Frame rate at peak load (about 2,100 people, 81 vessels): 11.7–15.6 fps, 4.6 M triangles per frame. The frame is fill-bound: the water shader costs about 24 ms of a 49 ms frame (a per-pixel loop over up to 84 wakes plus seven octaves of procedural noise), cascaded shadows 13 ms, environment reflections 7 ms. `PeopleLayer.update` costs 6–10 ms of CPU per frame.
- Look: almost every building has a flat roof with a tile texture (only simple convex footprints get a pyramid), domes render as blue glass grids, the water is a dark blotchy teal, lighting is flat and low-contrast, and trees are lollipops.

Outcome: Venice appears within about three seconds without a long freeze, holds 60 fps on the owner's Retina displays at peak load, and reads as a real city from the air and at street level: pitched pantile roofs with ridges, hips, eaves and chimneys, a lagoon with believable colour, glitter and reflections, and sunlit masonry with real contrast.

## Scope

Included: simulation start-up cost with bit-identical results; static geometry build cost; shader warm-up and a start-up that never freezes for long; resolution management for high-density displays; water, shadow and material shading cost; culling of the merged static city; crowd render CPU cost; pitched roofs from a straight skeleton of each footprint; water, lighting, atmosphere, landmark, dome and tree look; gates that measure load time and frame rate at the owner's real display configuration; records (defect register, design document, README).

Excluded: new runtime dependencies, changes to simulation behaviour or its checksums, photorealism or satellite imagery, mobile layout, deployment, save files.

Dependencies and boundaries: `src/sim/` and `src/shared/` stay free of three.js and the DOM and keep their determinism checksums; `public/data/*.json` changes only through `tools/osm/`; tracked files stay under 1 MiB.

## Approach

Measure first, fix the largest measured cost, and gate each claim at the owner's real configuration. Start-up: make the berth-slot search and warm-up path planning cheap without changing a single output, build static geometry with typed arrays and spatial indexes, compile shaders asynchronously while the simulation warms up, and yield between stages. Rendering: decouple the 3D resolution from the display's pixel density and hold the frame budget with dynamic resolution; replace per-pixel wake loops and procedural noise with a wake map and tiled normal textures; replace three cascade lights with one sun and a lean cascade lookup; split the merged city into tiles so the main, shadow and reflection passes cull; cut the crowd layer's per-frame CPU. Look: generate hip roofs from a straight skeleton with a validated fallback, regrade water and lighting, and repair domes, landmarks and trees. Lasting choices and dead ends go to [architecture-and-realism.md](../../design/architecture-and-realism.md).

## Acceptance criteria

- [ ] **Load.** On the production bundle at 2560×1440 CSS pixels and device pixel ratio 2, the first frame of living Venice is drawn within 3.0 s of navigation (baseline 9.2–10.2 s), no main-thread task exceeds 1.0 s (baseline 4.6 s), and no frame in the following five seconds takes longer than 250 ms. Checked by a load gate in `tools/visual/`.
- [ ] **Frame rate.** At peak load on the same window, and on a 1470×956 window at device pixel ratio 2, the four performance views hold at least 55 fps at 1× with the camera still and while it orbits, and at least 30 fps at 60× (baseline 11.7–15.6 fps). Checked by the performance gate in `tools/visual/sweep.mjs`, which must run at device pixel ratio 2.
- [x] **Realism.** At least 90% of ordinary buildings carry a pitched roof whose faces rise from their eaves (structural test), and full-resolution day, dusk and night captures plus the street-level close-ups show pitched pantile roofs, lead-grey domes, believable lagoon water and sunlit masonry with no broken geometry. Checked by `test/roof-mesh.test.ts` (where the structural test landed; this line first named `test/geometry.test.ts`) and by inspecting `npm run visual` and `npm run visual:closeups` output against the baseline captures.
- [ ] **Nothing else regresses.** `npm run typecheck`, `npm test` (soaks, conservation, determinism checksums unchanged), `npm run build`, `npm run audit`, `npm run visual` (all controls) pass on the merged tree.
- [ ] **Records.** The three owner-reported defects are in `docs/learning/defect-register.md` with their class tests; the design document and README describe the new pipeline and the real measurement configuration; bounded independent review of the merged change is recorded under `reviews/`.

## Implementation steps

- [ ] **M1 Fast start-up.** Simulation start-up with identical checksums (delegated, `src/sim/` only); static geometry build cost; asynchronous shader warm-up and staged start-up; load gate. Merge to main.
- [ ] **M2 Fast rendering.** Resolution management and dynamic resolution; water and shadow shading cost; tiled static city with culling; crowd render CPU (delegated, `src/render/dynamic/people-layer.ts` only); performance gate at device pixel ratio 2 with a moving camera. Merge to main.
- [ ] **M3 Realism.** Straight-skeleton pitched roofs with eaves and chimneys; water, lighting and atmosphere regrade; domes, landmarks and trees; structural roof test; capture inspection. Merge to main.
- [ ] **Close.** Defect register, design document, README, bounded independent review, final gates, push.

## Outcome

Blocked, not complete: everything is built and checked except the two timing gates, which wait for a quiet machine.

Where the work is: branch `fast-real`, worktree `../../worktrees/venice-fast-real` beside the fleet root, 50 commits on top of `main` (`107b3ceabb53d218258738c2995fce51dcfb82755e11e4218fc91cb4f7db9bce`) when this was written. The code is as of `14c30d22c41fc38e9b17658f73de0445d59a3b0ff094c380492d758f83dbcac8`; later commits on the branch are records only. Nothing is merged to `main` or pushed, because a change to what is drawn may only reach `main` with `npm run visual` passing, and that includes the timing gates.

Why it is blocked: on 2026-12-08 the owner said that another session (airport) was rendering heavily on this machine and that measurements taken beside it might not be accurate, so every load, frame and GPU timing was paused. The gates are built so that other load can only make their times worse: a pass is valid whatever the load, a failure on a busy machine is inconclusive. The owner decides whether to run them beside the other session or wait for it.

What is done on the branch and how it was checked:

- Start-up: staged build, sliced warm-up, asynchronous shader compilation, a simulation start-up made cheaper with bit-identical results (about 2.5 times, by a before-and-after timing taken on the shared machine), and a failure of any step said on the loading card. Checked by `test/startup-equivalence.test.ts`, `test/warm-up.test.ts`, `test/load-gate.test.ts` and the controls gate. Not measured on the final code.
- Rendering: the 3D view's own governed pixel ratio, wave-tile water with a wake map, one sun with two fitted cascades, half-size static vertices, a crowd posed and drawn only in view. Checked by `test/resolution.test.ts`, `test/shadow.test.ts`, the two `test/people-layer-*.test.ts` and the controls gate. The last trusted timings were taken on a quiet machine early in the work, after the water rewrite alone: 21.5 to 26.8 ms a frame at the display's full density in three views, against 40.2 to 41.5 ms at baseline. Not measured on the final code.
- Realism: straight-skeleton roofs on 94.5 % of buildings, shed bays, lead domes only where the map marks a cupola (22, down from 81), churches as halls of bare brick with tall windows, regraded water and light, greenery, the two columns on the Molo. Checked by `test/roof.test.ts`, `test/roof-mesh.test.ts`, `test/domes.test.ts`, `test/churches.test.ts`, `test/greenery.test.ts`, `test/columns.test.ts` and by inspecting the 39 day, dusk and night captures and the 13 close-ups of the final code.
- On the final code: `npm run typecheck`, `npm test` (20 files, 230 tests), `npm run build` and `npm run audit` pass, and the controls gate passes 25 of 25.
- Review: rounds 0 to 2 under `reviews/`. One reviewer (Codex) each time; the Claude lane could not run because that CLI is not logged in. Two material findings and one minor, all accepted, repaired and closed.
- Records: the design document and the README describe the new pipeline; the defect register has the three defects, the realism one closed and the two timing ones open.

What is left, in order:

1. On a quiet machine: `npm run build`, then `node tools/visual/load.mjs` and `node tools/visual/sweep.mjs` (or `npm run visual` for both and the controls).
2. If the frame-rate gate fails: settle the shadow rig's cost, the governor's thresholds and the sharpness floors from those measurements, and decide whether the static city needs to be split into tiles that cull. If the load gate fails: the largest stages left are the static geometry build and the berth slots; computing them ahead in `tools/` comes first, and building geometry in a worker is an architecture change that needs the owner's OK.
3. Put the measured numbers in the design document, close the two open rows of the defect register, tick the remaining criteria, run every gate on the final tree, merge to `main` and push.
4. Remove the worktrees and branches of this work: `venice-fast-real` (`fast-real`), `venice-fast-next` (`fast-next`), `venice-sim-startup` (`sim-startup`), `venice-people-cpu` (`people-cpu`), `venice-roof-skeleton` (`roof-skeleton`), all merged into `fast-real`, and the scratch worktree `venice-pin-check`.

Known limits that this work does not change: Piazza San Marco holds only a handful of people at midday (a matter of the simulation's population, which is out of scope here), and `AGENTS.md`'s paragraph on gates does not yet name the load gate (that file is changed only through the fleet's own process).
