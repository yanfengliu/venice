# Venice life realism: crowds, water and boats, the city's look, people at work

Status: active
Owner: Claude Code session (main agent)
Created: 2026-12-09
Updated: 2026-12-11

## Problem and outcome

On 2026-12-08 the owner reported that the project "doesn't look realistic enough", and on 2026-12-09 asked to look for other things that would make it more realistic, "including simulation details, graphics, etc.", and to check how the airport project does it. Work Unit 2 fixed the look of roofs, domes, churches, water and light; this unit makes the life of the city believable to someone who knows Venice.

Measured at the app's opening (seed 7, 11:30) with `tools/studies/crowd.ts` before this work: 54 % of walkers moved at exactly the same speed; 437 standing people were within 0.35 m of someone else, most of them heaped on street nodes; heads swung round at up to 1,800° a second; visitors inside shops, cafés and museums were drawn standing in the street; a visitor going to see a campo picked any of the twelve alike; and at 03:00 all 48 porters stood in the street.

Outcome: each such thing is found by a study, fixed in the simulation or the renderer, and held by a deterministic test that is shown to fail when the fix is undone.

## Scope

Included, in milestones each merged to `main`:

- **R1 Crowds, bridges and water.** Walking pace and height per person; standing places for anyone who stops (visiting a campo, waiting for a boat, a porter between jobs), kept apart across neighbouring nodes and off bridges; people indoors not drawn; a turn rate; keeping to one side of the street, on the paving, and to the middle of bridges; campi drawing visitors and residents as they really do; porters indoors at night. Delegated within R1: every bridge joined to the streets at both ends (`tools/osm/`, regenerated data); tide, boat wakes and gondola speed (`src/sim/water/`, `src/sim/marine/`).
- **R2 Boats.** Chosen from a boat study in the same way (boarding over the pontoon, riders aboard, how boats turn, gondola routes, the night vaporetto service, moored boats). Carried over from R1: gondolas rowing at 1.0 to 1.4 m/s (below); boats that turn in place within a second and swing into a moored gondola.
  - **Boat traffic that locks up.** Found in R1, and the first item of R2.
    - On `main`, 15 of 44 held-out days (seeds 1 to 13 and 20 to 51, without 42) lock up somewhere, by the measure in section 8 of the design document. With R1 it is also 15 of 44.
    - The sites:
      - the Vallaresso approach;
      - the Canale di Cannaregio by Fondamente Nove;
      - several Grand Canal piers;
      - the Bacino junction (zone 65), which serves about one movement at a time, including two water taxis yielding to each other inside it;
      - an emergency launch relaunching from a side slot;
      - two gondolas wedged at the foot of the Rio de la Veste (node 230) while the tide closes it. One has stopped 0.65 m into the rio, where no first merge step is in open water. R1's hand-over frees that pair on the test days but on neither of two other days where it acted.
    - The 24-hour test cannot see this. Its maxima are per episode and reset when a craft creeps. A gondola that falls back to docked after 90 s at a rio mouth drops its wait uncounted. And three seeds is too few at this rate.
    - R2 starts with a gate that counts lock-ups by merged span over a fixed set of days (the R1 probe, its results and the search log are in the ignored `artifacts/wu3-r1-boat-liveness/` of the primary checkout), shown red on a known deadlock, then fixes the sites.
    - A lead: gondolas that wait for fares at their stand, as real ones do. Keeping gondola tours local cleared two lock-ups in R1 but deadlocked two gondolas leaving one stand.
  - **Gondolas rowing at 1.0 to 1.4 m/s, held back from R1.**
    - **The change.** A gondola's top speed (`maxSpeedMs` in `src/sim/config.ts`) goes from 2.05 to 1.4 m/s, and the separate 1.55 m/s cap on gondolas in a rio, in the cruising-speed step of `src/sim/marine/marine.ts`, goes with it, since 1.4 is under it. A new test checks the class speed and an hour of rowing on the Grand Canal, main canals and rii: top speed, median and 98 % of steady rowing within 1.0 to 1.4 m/s, and no wake. On the tree of 2026-12-09 it cut the 24-hour soak's wake energy from 2,350,555 to 592,807 and its wake erosion from EUR 32,039 to 7,687.
    - **Where it is.** Only here. It was commit `57fe33d` on branch `water-realism`, which was deleted on 2026-12-11 at the owner's request (only `main` is kept), so redo it from this description.
    - **Why it is held back.** Merged with `main` at `28a521f` and retested on 2026-12-11, it fails seven checks besides the 27 pinned checksums and digests that any change to the day moves: at the 11:30 opening a boat waits 71,566 s against the 180 s limit; a docked launch is blocked 17,374 s at seed 7 and 199 s at seed 42; seed 53 has 10 collisions and seed 19 one sub-tick hull overlap; the node 230 gondola turned back at the rio mouth is never freed; and in the 24-hour soak a boat holds a berth 61 m from its pontoon against 8.5 m. By the lessons' rule these may be classes `main` already has on other days, moved onto the test days, so census them before blaming the change.
    - **When it lands.** After the lock-up fix, with the pinned checksums re-pinned once.
  - **The bridge join's building repair, held back from R1** (review finding F0, `reviews/0_implementation.md` and `reviews/1_implementation.md`).
    - **The defect.** R1's join adds 75 walkable links that cut through drawn buildings; one runs 42 m inside a single building.
    - **The repair.** It makes the join prefer links clear of buildings: `8d9158b`, with the measure corrected in `f5facfd`. 36 links still pass through a building, where no clear one exists within 45 m.
    - **Why it is held back.** It was held back in `40ba175`. Its regenerated walks move the city's whole day, and on the moved day three sampled checks catch classes `main` already has: seed 53 locks up (the node 230 gondola wedge above), plus the two below.
    - **When it lands.** After the lock-up fix, with the two fixes below. `test/walk-net.test.ts` stops the class from growing meanwhile.
  - **R17's motion check samples one tick.**
    - It checks that no walker's drawn motion lurches, but on a single tick.
    - Over 120 ticks from its start, 163 walker-ticks lurch on `main` and 21 with R1. Most are walkers coming down a bridge's steps, whom the simulation moves about 0.77 m down in one tick.
    - R2 makes the check count over many ticks, and fixes what it then finds.
  - **F24's expected pick ignores animation.**
    - It expects the frontmost person by the rest-pose mesh. The picker, like the GPU, poses the figures, so a neighbour's swinging limb can rightly win: person 1108 over person 153 at a Rialto pixel.
    - R2 poses the expectation too, or keeps to pixels no other figure can reach.
- **R3 The city's look.** Chosen from full-resolution captures and close-ups (facades, bridges, churches, night lighting, Piazza San Marco, the horizon and San Michele).
- **R4 People at work.** Chosen from a study (shop and café staff, seating, gondoliers rowing, groups walking together, luggage, distant figures). Found in R1:
  - Walkers pass through one another where they share the middle line (persons 140 and 1352 were drawn 7 cm apart at a bridge's foot), since nobody overtakes or waits behind a slower walker.
  - On `main`, walkable streets run 17.1 km more than 1.5 m inside drawn buildings, on 1,412 edges. Most of it is simplified street lines across blocks; one edge runs 102 m inside a building. `test/walk-net.test.ts` stops the class from growing.

Excluded: Work Unit 2's timing gates (that unit's own work); the size of the simulated population, which leaves Piazza San Marco with about twenty people at midday (raising it changes the economy's results and the frame budget, so it needs the owner's decision); new runtime dependencies; save files; mobile.

Dependencies: R1 is built on Work Unit 2's branch `fast-real` (its start-up code), so it reaches `main` after Work Unit 2 does. Boundaries: `src/sim/` and `src/shared/` stay free of three.js and the DOM, take every random number from the seeded source, and keep `stepFullSecond` bit-identical to ten `stepMove` calls; `src/sim/behaviour/` loads nothing outside itself; `public/data/*.json` changes only through `tools/osm/`.

## Approach

Airport's method: a study script in `tools/studies/` measures, from the app's own start (`src/sim/start.ts`), what someone who knows the place would see wrong; the fix follows; a test in the same measures holds the whole class; and a mutation proof (undo the fix, watch the test fail) shows the test can fail. Per-person traits come from one seeded draw per person, hashed, so adding a trait does not move any other random draw. Pinned results (`test/startup-equivalence.test.ts`, `test/people-layer-equivalence.test.ts`) change on purpose once per milestone, re-derived by their documented procedures, with the reason written in each test's header. Lasting choices go to [architecture-and-realism.md](../../design/architecture-and-realism.md).

## Acceptance criteria

- [x] **R1 crowds.** `test/crowd.test.ts` and the height check in `test/people-layer-view.test.ts` pass, and each fails under its mutation (list in Implementation steps). The crowd study at seed 7, 11:30 shows no two standing people within 0.35 m at any second of ten minutes, no turn faster than 270° a second and no step over 0.20 m. On the final tree: 0 such pairs in 601 checks, the fastest turn exactly 270° a second (the cap) and the longest step 0.189 m.
- [x] **R1 bridges and water.** The helpers' tests pass on the merged tree and fail under their mutations; captures show no bridge ending in mid-air or water. On R1's final tree, each mutation applied alone in a scratch worktree: main's data fails all three bridge tests in `test/walk-net.test.ts` (204 landings not joined to their bank, the Rialto's far landing reaching 3 nodes, 5 classic walks over their bound); main's three-constituent tide fails all three tide checks in `test/tide.test.ts` (all 126 official extremes missed, a spring high water of 0.957 m against at most 0.80 m, and a clear year reaching 0.957 m against the lowest street's 0.82 m); main's speed-only wake law and its renderer fail four of the six tests in `test/wake.test.ts` (wakes behind gondolas, 0.369 behind a vaporetto at the Grand Canal limit against a ripple's 0.1, and a drawn wake behind a gondola), while its two guards pass. In the sweep's captures and the close-ups every bridge in view stands on its quays at both ends, the Rialto, Accademia, Paglia, Scalzi and Costituzione among them.
- [x] **Each milestone.** `npm run typecheck`, `npm test`, `npm run build`, `npm run audit` and `npm run visual` pass on the merged tree (the timing gates as Work Unit 2 leaves them); captures and close-ups inspected at full resolution; bounded independent review recorded under `reviews/`. R1 met it on its final code (`6df34ce`): typecheck, build and audit pass, and `npm test` passes (31 files, 302 tests). `npm run visual` passed on its second run, after a first run during a macOS XProtect scan failed the load gate's sharpness floor (see Implementation steps, Frame rates). Review rounds 0 to 3 are under `reviews/`.
- [x] **Records.** Each owner-visible defect class in `docs/learning/defect-register.md` with its test; the design document describes standing places, lanes in the simulation and per-person traits (section 7) and, for R1's boat rules, how boat traffic is kept moving (section 8).

## Implementation steps

- [x] Study tooling: `tools/studies/study.ts`, `tools/studies/crowd.ts`, and `src/sim/start.ts` (the app's start sequence, shared by the app, tests and studies).
- [x] R1 crowd fixes in `src/sim/people/` (traits, standing places, movement) and `src/render/dynamic/people-layer.ts` (stature; lane offset now from the simulation).
- [x] R1 crowd tests and mutation proofs. Each mutation was applied alone, `test/crowd.test.ts` run, and the file restored: pace spread 0 fails the pace check; stature spread 0 the height check; a turn rate of 100 rad/s the turn check; walking to a standing place at three times the pace, or a lane shift of 5 m/s, the step check; no lane offset, a lane that ignores walls, or no lookahead before bridges the lane check; drawing people indoors the stacking, indoors and night checks; ignoring campo appeal the San Marco check; residents ignoring distance the near-home check; no places around a node the stacking and standing-place checks; places beside bridges the standing-place check; porters out all night the night check; no standing places, or places shared between nodes, the stacking check; no second look at a full node the full-place check; and drawing everyone at one height the height check in `test/people-layer-view.test.ts`.
- [x] R1 helpers' work verified and merged into `life-realism`: bridges joined (`ac08200`), tide and wakes (`f2777af`). Gondola speed is held for R2 (see Scope).
- [x] R1 crowd fixes, second pass (`c268545`): lanes keep to the middle line beside a bridge's foot and down a deployed passerella's boarding ramp; walkers slow on steep steps; handcarts stand on their wheels; a walker's gait follows their own pace; the height spline is lifted over deck edges by deployed passerelle only. Mutation proofs, each applied alone with its test file run and the code restored: bridge-foot zones off fails both crowd bridge checks (427 and 680 steps); ramp zones off fails the ramp check (154 steps); carts seated on the old outline fails `test/handcarts.test.ts` (38 carts, one wheel 0.197 m into a deck); the old jog rule (moment's speed over 1.55 m/s) fails `test/gait.test.ts` (1,583 walkers drawn jogging) and the geometry test's tick-boundary check (11 walkers); no spline lift sinks walkers 1170 and 489 by 3.2 to 3.3 cm into a passerella deck (the geometry flood check allows 2 cm).
- [x] R1 boats under the new tide.
  - **The problem.** The tide reshuffled traffic, and the 24-hour marine test's longest wait at seed 53 went to 193 s, over its 180 s limit, at the Bacino junction.
  - **The fixes.**
    - `ecf78ef`: every 0.1 s sub-step is held to the hull's top speed on straight edges too.
    - `5f8d559`: vaporetti bound for San Zaccaria take their berth on the approach spur, not inside the junction zone. At a one-way rio's mouth, a craft that holds what a parked craft beside it needs hands it over (design document, section 8).
  - **Test seeds** (19, 42, 53): maxima 151, 144 and 149 s.
  - **44 held-out days**, against `main` and the unchanged tree:
    - lock-up days: 15 with the fixes, 15 on `main` and 19 on the unchanged tree;
    - median maxWait on the days that lock up on neither: 155 s with the fixes, 150 s on `main`.
  - **Clusters.** Four clusters met the touched set, written from the diff before the results were seen. An independent reviewer read the raw snapshots and an instrumented run that only logs, and ruled that none is a deadlock the fixes created.
  - **Rejected.** Queue priority at the junction, inner stop lines, and local gondola tours (design document, section 8).
  - **Mutation proof.** The rio-mouth test in `test/marine.test.ts` fails with only the San Zaccaria change applied.
- [x] R1 review, rounds 0 to 3 (`reviews/`).
  - **F0 (round 0).** The bridge join's links through buildings. Accepted in part; repaired, then held back to R2 (see Scope).
  - **F1 (round 1).** The depth measure took the first of overlapping footprints. Accepted and fixed, with a unit test.
  - **F2 (round 2, the resolution governor's fix).** A lone window just over the ceiling, read as the first window after a step up, still taught the governor a wrong share of the cost that follows the pixels, and the view stayed a step soft. Accepted and repaired (`6df34ce`), with a test; round 3 checked the repair and approved it.
  - **F3 (round 2).** Minor: after a resize that keeps the ratio, up to 2 of the first window's 24 frames can be timer results from the old size. Noted, not repaired.
  - **What R1 keeps.** The measure (`tools/osm/lib/footprint-depth.ts`) and the ratchet in `test/walk-net.test.ts`. Red proof: one more link through a building fails it.
  - **The sweep's crowd check** (`tools/visual/sweep.mjs`).
    - The old floor of 1,200 people on foot at 13:30 counted people drawn in the street while they were indoors, 1,694 in all.
    - With them indoors, 1,085 remain. So the crowd layer must now account for exactly the simulation's count of people out of doors (`peopleOnStreet` in the page's state), and the floor is 900.
- [ ] Owner's question, not blocking: the tide's mean sea level is the 1999-2008 mean (+0.26 m); the 2023 tables' +0.33 m would also be defensible and would flood the Piazza on some clear spring days.
- [x] R1 pinned results re-derived, gates, captures, review; merged after Work Unit 2.
  - **Pins.** `test/startup-equivalence.test.ts` and `test/people-layer-equivalence.test.ts` are re-derived on R1's data by their documented procedures.
  - **Frame rates.** The gate failed at random on R1's tree and on `main` alike. The cause was Work Unit 2's resolution governor, not the machine's load, as first thought.
    - **A/B.** `main`, R1 before the new cargo boat and R1 ran the gate's frame-rate flow in turn, twice each. Five of the six runs failed, `main` once, and runs failed with nothing else running. The two R1 builds were the same bundle.
    - **Pinned ratios.** On the 1470×956 window a fresh page held 60 fps at ratio 2, and read 10 to 12 ms of GPU a frame at ratio 1, 1.5 and 2 alike: the GPU clocks down while lightly loaded. On the 2560×1440 window ratio 2 is too heavy (48 fps, 17 ms a frame) and 1.5 holds 60 fps.
    - **Trace.** Every governor judgement through the gate's flow was logged. 3 of 316 windows of 24 frames read 14.5 to 15 ms, never two in a row, and each stepped the view down. At the lower ratio the frames read the same, so no step up looked affordable. The 1470×956 pass, which runs on the same page after the 2560×1440 one, kept the softest ratio.
    - **The fix** (`7bb6ea2`, and `6df34ce` after review 2). A new view size starts the governor again. A window between the 14.5 ms ceiling and 16.2 ms steps down only when the one before it was over too, and teaches the governor nothing. Three tests in `test/resolution.test.ts` hold it, each failing with its part of the fix taken out. Traced on `7bb6ea2`, the 2560×1440 window held 1.5 and the 1470×956 window held 2 throughout.
    - **The gate.**
      - On `7bb6ea2`, on a quiet machine, `npm run visual` passed. Every peak-load view held 60 fps with no frame over 19 ms: the 2560×1440 window at 1.5 (1.25 to 1.75), the 1470×956 window at 2 in every view. Every load held 1.5.
      - On the final code (`6df34ce`) the first run met a macOS XProtect scan, its remediators at 80 to 98 % of a core for two minutes. In each of its three loads the 2560×1440 view dropped to ratio 1, under the 1.25 floor, and stayed there.
      - The next run passed: every view at 60 fps with no frame over 19 ms, the 2560×1440 window at 1.25 to 1.5, the 1470×956 window at 2 in every view. Every load held 1.5.
    - **Climbing back** (after R1 landed, at the owner's request on 2026-12-10). Once a stretch that really was slow stepped the view down, a GPU that clocks down read the same at the lower ratio, so the governor never climbed back while the page stayed open. `main` had this too.
      - **The rule** (design document, section 4). Below where the view started or the highest step it has held, the governor tries the step above whatever its prediction says. It waits about 10 s on time for a step it was knocked down from, and about 3 minutes for a step it never held or one that fell at its limit. Each failed try doubles the wait, up to about 11 minutes, and no try goes above a step at its limit. A step stays at its limit until the view holds there again, the prediction shows room, or what the view's step typically costs falls more than 5 % below the most it has cost there. A lone window neither counts towards a wait nor starts it again, and it does not count in what a step typically costs.
      - **No test promise changed.** The 18 earlier governor tests pass unchanged. Seven new ones in `test/resolution.test.ts` hold the climb back, what the tries cost, and the lifting of a limit. Each of fifteen parts of the rule, taken out alone, fails at least one of them.
      - **On the GPU.** On the owner's M5 (headless Chromium on Metal, 60 fps), with a 10-s stretch faked by adding 10 ms to every frame the governor reads, the view went down to 1 and was back at 1.5 11.5 s after the stretch ended on a 2560x1440 window, and at 2 14.0 s after on a 1470x956 window (twice); `main`'s build stayed at 1. After a load that rose over 60 s, held for 20 s and then went at once, the 1470x956 view was back at 2 10.1 s after it ended, where `main`'s build was at 1.75 a minute later. Right after another session's heavy GPU run the GPU read slower: at ratio 1 up to a quarter of windows went over the ceiling, and a try's first window came in just late (16.4 to 16.5 ms), so the view stayed at 1 for the minute watched, the wait doubling after each try. A page knocked down within seconds of opening, before its start had held, waits about 3 minutes before trying it.
      - **Gates** on `5a99179`: `npm run typecheck`, `npm test` (309 pass: `main`'s 302 and the 7 new), `npm run build` and `npm run audit` pass, and so does `npm run visual` on its second run (every view at 60 fps at peak load, at 1.5 on the 5K window but for one view at 1.25, and at 2 on the 1470x956 window; all three loads held 1.5, first frame at most 2.6 s; controls 25/25). Its first run failed: within 5 s of loading the view fell below its floor of 1.25. `main`'s build failed the same way on the same quiet machine minutes later (all three loads at 1) after passing minutes before, so this is the machine.
      - **Found on the way.**
        - On the M5 one window in 100 to 200 at peak load is lone, which the tests' fake GPU never produced. Letting such a window break the run of windows on time would have stretched the 3-minute wait to about an hour (`6097739`).
        - A fall judged at its limit capped the tries until the view was knocked down, so after a load that came on gradually the view stayed at 1.25 for good (review 4, and a page opened while the GPU was still slow from the run before). Repaired in `8feb7b6`.
        - Windows that went lone every other window kept forgetting a step's limit while they were counted in what the step typically costs (review 5). Repaired in `76b6f27`.
      - **Review.** Codex, rounds 4 to 6 (`reviews/4_implementation.md` to `6_implementation.md`). Round 4 asked for changes: the cap a fall at its limit set, repaired in `8feb7b6`. Round 5 found that repair counting lone windows, repaired in `76b6f27`, and round 6 approved. The Claude lane could not run: its CLI is not logged in on this machine.
  - **Load.** R1 draws its first frame at 2.5 to 2.6 s, against 1.6 to 1.8 s on `main` (the gate's limit is 3.0 s). Its longest start-up task is 0.5 s, against 0.28 to 0.37 s.
    - All of the difference is the crowd's warm-up.
    - The first simulated second lays out standing places wherever someone stops (0.37 s under Node).
    - Walkers changing lanes, near a bridge's foot or walking to a standing place take each second in ten sub-steps. The crowd's movement over the warm-up costs 0.55 s under Node, where `main`'s cost 0.07 s.
    - Making these cheaper without changing what the simulation computes is not started; it is the owner's call.
  - **Close-ups.** `tools/visual/closeups.mjs` hid the HUD before clicking pause, so the click waited 30 s on a hidden button and its failure was swallowed: the city ran on, and the gondola sailed out of its shot. It now pauses first and fails if the city still moves.
- [x] The owner's report during R1's landing, of the cargo boat in the people-and-porter close-up: "That boat is ugly".
  - **The defect.** `makeCargoBarge` (`tools/models/original/vessels.ts`) built the boat as a box: one width for 12 of its 14.4 m, a bow that 5 % of its length behind the stem was still 86 % as wide as amidships, a sheer that rose 0.16 m, a white wheelhouse box and four bare blocks for cargo. No test measured a boat model's form, only its bounds, deck and draft.
  - **The fix.** A mototopo, the motor cargo boat of Venice's deliveries: a flared hull rising to a raked, pointed bow, bulwarks, tyre fenders, a helm under a canvas canopy, a crane with its jib stowed, and a load of cartons, bottled water, kegs and crates on pallets (1,688 triangles, 34.8 KiB).
  - **The test.** `test/vessel-form.test.ts` cuts every shipped vessel model across at 97 stations (`test/helpers/vessel-form.ts`) and holds its bow fineness and sheer to the boat it stands for, and fails if a vessel ships without a pinned form. The old model fails it (bow 0.86 against at most 0.40); the new one has 0.32 and a 0.67 m sheer.
  - **Tools.** `tools/models/build-models.ts` takes `VENICE_MAKER_ROOT` for a worktree with no 3d-maker checkout beside it; a rebuild from that root reproduced every committed model byte for byte before the change. `tools/visual/closeups.mjs` adds close-up 14, a cargo boat over its bow quarter, and its clear-sight check now looks along the camera's own line (it looked along the line's east-west mirror, at the asked distance rather than the 35 m the camera keeps to at least). The fix is `fb5b795`.
- [ ] R2, R3, R4, each from its study.

## Outcome

- **R1, crowds, bridges and water** (merged 2026-12-10).
  - At the app's opening (seed 7, 11:30): 0 standing pairs within 0.35 m in 601 checks (437 before); the fastest turn 270° a second (1,800° before); the longest step 0.189 m. Each person walks at their own pace and height, nobody indoors is drawn, campi draw by their appeal, and porters go home at night.
  - Every bridge landing is joined to its bank. 60 of 492 bridge edges stay dead ends, each with its reason, where 259 of 482 led into small pieces before; eight classic walks stay within 1.6 times the straight line.
  - The tide follows Venice's eight harmonic constituents: the 126 official extremes of 25 September to 28 October 2023 within 0.75 cm and 3 minutes, and no clear day floods the street (18 of 30 did). Wakes follow the hull's Froude number.
  - The 24-hour marine test's three days peak at 151, 144 and 149 s. 15 of 44 held-out days still lock up somewhere, as on `main`: R2 takes that first, with the bridge join's building repair and gondola rowing speed held back from R1.
  - The cargo boat the owner called ugly is a Venetian mototopo, and every boat model's hull is held to the boat it stands for.
  - The frame-rate gate no longer fails at random. On a GPU that clocks down, a lone slow window neither softens the view nor teaches the governor a wrong share, and a new window size starts the governor afresh. The 1470×956 window holds full density at peak load. After R1 landed, the view also climbs back once a slow stretch has stepped it down (Frame rates, Climbing back).
  - Start-up costs about 0.9 s more than on `main` (2.5 to 2.6 s to the first frame, limit 3.0 s), all of it the crowd's warm-up (Load).
- **R2, R3, R4:** pending.
