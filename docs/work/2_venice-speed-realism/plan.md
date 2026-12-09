# Venice load time, frame rate at Retina resolution, and visual realism

Status: complete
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

- [x] **Load.** On the production bundle at 2560×1440 CSS pixels and device pixel ratio 2, the first frame of living Venice is drawn within 3.0 s of navigation (baseline 9.2–10.2 s), no main-thread task exceeds 1.0 s (baseline 4.6 s), and no frame in the following five seconds takes longer than 250 ms. Checked by a load gate in `tools/visual/`.
- [x] **Frame rate.** At peak load on the same window, and on a 1470×956 window at device pixel ratio 2, the four performance views hold at least 55 fps at 1× with the camera still and while it orbits, and at least 30 fps at 60× (baseline 11.7–15.6 fps). Checked by the performance gate in `tools/visual/sweep.mjs`, which must run at device pixel ratio 2.
- [x] **Realism.** At least 90% of ordinary buildings carry a pitched roof whose faces rise from their eaves (structural test), and full-resolution day, dusk and night captures plus the street-level close-ups show pitched pantile roofs, lead-grey domes, believable lagoon water and sunlit masonry with no broken geometry. Checked by `test/roof-mesh.test.ts` (where the structural test landed; this line first named `test/geometry.test.ts`) and by inspecting `npm run visual` and `npm run visual:closeups` output against the baseline captures.
- [x] **Nothing else regresses.** `npm run typecheck`, `npm test` (soaks, conservation, determinism checksums unchanged), `npm run build`, `npm run audit`, `npm run visual` (all controls) pass on the merged tree.
- [x] **Records.** The three owner-reported defects are in `docs/learning/defect-register.md` with their class tests; the design document and README describe the new pipeline and the real measurement configuration; bounded independent review of the merged change is recorded under `reviews/`.

## Implementation steps

- [x] **M1 Fast start-up.** Simulation start-up with identical checksums (delegated, `src/sim/` only); static geometry build cost; asynchronous shader warm-up and staged start-up; load gate. Merge to main.
- [x] **M2 Fast rendering.** Resolution management and dynamic resolution; water and shadow shading cost; tiled static city with culling (not built: see Outcome); crowd render CPU (delegated, `src/render/dynamic/people-layer.ts` only); performance gate at device pixel ratio 2 with a moving camera. Merge to main.
- [x] **M3 Realism.** Straight-skeleton pitched roofs with eaves and chimneys; water, lighting and atmosphere regrade; domes, landmarks and trees; structural roof test; capture inspection. Merge to main.
- [x] **Close.** Defect register, design document, README, bounded independent review, final gates, push.

## Outcome

Complete. Every criterion holds on `84266893e270e15b015d306e95f0250482a6aefeb73999ca46c1ade720b4ce1c`, the last revision with code in it; the commit that records this changes documents only, and `main` moves to it.

Measured on 2026-12-09 on the owner's MacBook Air (Apple M5): production bundle, headless Chromium on Metal, device pixel ratio 2, after three minutes' rest, load per core 0.15 to 0.17 during the load gate.

- Load, 2560×1440 window, worst of three runs: the first living frame at 1,695 ms (baseline 9.2 to 10.2 s), longest main-thread task 364 ms (baseline 4.6 s), longest frame in the five seconds after it 19 ms. 64 of the 67 shader programs were built before the first frame and all 67 by the time the loading card lifts.
- Frame rate at peak load (about 2,110 people, 81 vessels drawn), four views with the camera still, orbiting and at 60×, on both windows: all 24 measurements at 60.1 to 60.2 fps, no frame over 19 ms (baseline 11.7 to 15.6 fps). On the 2560×1440 window the 3D view settled at ratio 1.25 to 1.75 (floor 1.25), mean GPU frame 8.8 to 13.0 ms; on the 1470×956 window at ratio 2 (floor 1.5; lowest 1.75, once), 6.4 to 11.2 ms.
- Nothing else regresses: `npm run typecheck`, `npm test` (24 files, 251 tests, determinism checksums unchanged), `npm run build`, `npm run audit`, the controls gate (25 of 25) and the 13 close-ups pass. Inspected at full resolution in this run: San Marco by day and by night (the Piazza flooded by the 21:30 tide), a random dusk view over the Giudecca and the crowd close-up. The other captures and close-ups were inspected on earlier revisions of this work; since then the shadow lookup and the weld changed no pixel, and the mirror's clipping plane changed single texels at the waterline only.

What changed:

- Start-up: a staged build, a warm-up in slices, every shader program compiled on the GPU's own threads during the warm-up, a simulation start-up about 2.5 times cheaper with bit-identical results, and a failed step said on the loading card.
- Rendering: the 3D view's own pixel ratio, held by a governor that times the GPU; water from one wave tile and a wake map; one sun with two fitted cascades, its lookup written out (on ANGLE Metal the loop cost about half of every frame); the mirror clipped by a plane instead of an oblique near plane; a static city of 28-byte vertices drawn through an index; a crowd posed and drawn only in view, its per-frame update free of closures, after closures in its people loop held San Marco at 60× at 100 to 145 ms a frame for a second.
- Realism: straight-skeleton roofs on 94.5 % of buildings, shed bays, lead domes only where the map marks a cupola (22, down from 81), churches as halls of bare brick with tall windows, regraded water and light, greenery, the two columns on the Molo.
- Gates: the load gate, and the frame-rate gate at device pixel ratio 2 on two windows with a moving camera, a sharpness floor per window and a 50 ms limit on any frame of a settled view. Both count a machine that was busy in the last five minutes as busy, so a failure there says to rerun.
- Review: rounds 0 to 4 under `reviews/`, one reviewer (Codex) each time; the Claude lane could not run (its CLI was not logged in, or returned no model). Four material findings and two minor, all accepted (the last in part) and closed. The fix for the 60× stall came after round 4 and was not reviewed; it was checked deterministically instead: undoing the move of the pose solve on the new file gives the old file byte for byte, each new governor rule has a test that fails without it, `test/people-layer-jit.test.ts` fails on the old update, and V8's own trace shows 34 deoptimisations in the phase that had 16,094.
- Records: the design document and the README describe the new pipeline and how it is measured; the defect register closes the three defects.

Not done as planned: the static city is not split into tiles that cull; once the water, the shadow lookup, the mirror and the vertex weld were fixed, the frame rate held without it. M1 to M3 reached `main` together at the close, not one by one, because the timing gates, which must pass before a change to what is drawn reaches `main`, were blocked on the shared machine until then.

Known limits this work does not change: Piazza San Marco holds about twenty people at midday, which is the size of the simulated population; raising it changes the economy's results and the frame budget, so it waits for the owner's decision (Work Unit 3 excludes it for that reason). `AGENTS.md`'s paragraph on gates does not name the load gate; that file changes only through the fleet's own process.
