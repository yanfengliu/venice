# Venice load time, frame rate at Retina resolution, and visual realism

Status: active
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
- [ ] **Realism.** At least 90% of ordinary buildings carry a pitched roof whose faces rise from their eaves (structural test), and full-resolution day, dusk and night captures plus the street-level close-ups show pitched pantile roofs, lead-grey domes, believable lagoon water and sunlit masonry with no broken geometry. Checked by `test/geometry.test.ts` and by inspecting `npm run visual` and `npm run visual:closeups` output against the baseline captures.
- [ ] **Nothing else regresses.** `npm run typecheck`, `npm test` (soaks, conservation, determinism checksums unchanged), `npm run build`, `npm run audit`, `npm run visual` (all controls) pass on the merged tree.
- [ ] **Records.** The three owner-reported defects are in `docs/learning/defect-register.md` with their class tests; the design document and README describe the new pipeline and the real measurement configuration; bounded independent review of the merged change is recorded under `reviews/`.

## Implementation steps

- [ ] **M1 Fast start-up.** Simulation start-up with identical checksums (delegated, `src/sim/` only); static geometry build cost; asynchronous shader warm-up and staged start-up; load gate. Merge to main.
- [ ] **M2 Fast rendering.** Resolution management and dynamic resolution; water and shadow shading cost; tiled static city with culling; crowd render CPU (delegated, `src/render/dynamic/people-layer.ts` only); performance gate at device pixel ratio 2 with a moving camera. Merge to main.
- [ ] **M3 Realism.** Straight-skeleton pitched roofs with eaves and chimneys; water, lighting and atmosphere regrade; domes, landmarks and trees; structural roof test; capture inspection. Merge to main.
- [ ] **Close.** Defect register, design document, README, bounded independent review, final gates, push.

## Outcome

Pending.
