# Review 20: integration

## Target

- Reviewed revision: `1b05513c7c19e00ddffb4e7ec08895112c61f865917fc393dae37ff68059528e` (venice)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6.2-astra` · effort=max

## Reports

### codex (KEEP)

**Stage 0 remains blocked.** The cross-tick gait and porter repairs pass. The opening replay still produces a pedestrian teleport, seven previously walkable bridges have lost their crossings, and rendered vessels collide between simulation ticks. Local `main`, `origin/main`, and GitHub all resolve to the requested revision. [Local main:1](/Users/yanfengliu/github/venice/.git/refs/heads/main:1) · [origin/main:1](/Users/yanfengliu/github/venice/.git/refs/remotes/origin/main:1) · [GitHub revision](https://github.com/yanfengliu/venice/commit/1b05513c7c19e00ddffb4e7ec08895112c61f865917fc393dae37ff68059528e)

### Round 19 repairs

1. **Bridge clearance passes. Floating and teleporting block closure.** The seed-7 11:30 replay found zero parapet or slab penetrations across all 2,700 frames, 500 bridges and 216 decoded body vertices, including the soles. Flooded `peopleLayer.update` took **12.405 ms** median in isolation and **28.291 ms** under concurrent load. At **35.817091 s**, pedestrian **822** rose **215.261 mm in 1.017 µs** at bridge 425 with unchanged horizontal position. A hypothetical stride crossed the bridge end while the displayed shoes were still 169 mm away, triggering a whole-body lift. At **37.350 s**, pedestrian **299** had both soles at least **643.422 mm above the paving** at Ponte de le Sechere. The vertical-jump test ends at 15 seconds. [geometry.test.ts:2805](/Users/yanfengliu/github/venice/test/geometry.test.ts:2805) · [geometry.test.ts:2291](/Users/yanfengliu/github/venice/test/geometry.test.ts:2291) · [people-layer.ts:1057](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:1057) · [people-layer.ts:3317](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:3317) · [people-layer.ts:2795](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:2795) · [geometry.test.ts:2032](/Users/yanfengliu/github/venice/test/geometry.test.ts:2032)

2. **Cross-tick gait and rolling slides pass.** Across 54,851 pedestrian tick transitions from `alpha=0.999999` through `capturePrev()` and `sim.step()` to `alpha=0.000001`, the largest decoded vertex displacement was **0.24910 mm**. Of **2,018,918** consecutive 60-frame walking windows covering more than 0.8 m, zero had maximum gait amplitude below 0.05. The lowest was 0.137088. [people-layer.ts:724](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:724) · [people-layer.ts:3008](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:3008) · [geometry.test.ts:2895](/Users/yanfengliu/github/venice/test/geometry.test.ts:2895)

3. **Guglie and slab clearance pass. Seven bridge crossings regress.** Santa Lucia reaches Guglie in 87 edges and reaches all 25 Centro Storico piers and 243 businesses. Continuous checks of all 9,532 non-bridge edges against all 500 final slabs found zero penetrations. But the generator deletes the only crossing at bridges **136, 333, 348, 437, 438, 439 and 440** when it cannot find a dry reroute. At Ferrovia, `WalkNet.findPath(7235, 7236)` returns `null`. All seven crossed in one edge at `513ebb5`. [layout.test.ts:647](/Users/yanfengliu/github/venice/test/layout.test.ts:647) · [bridges.ts:50](/Users/yanfengliu/github/venice/src/render/static/bridges.ts:50) · [streets.ts:2006](/Users/yanfengliu/github/venice/tools/osm/streets.ts:2006) · [streets.ts:2046](/Users/yanfengliu/github/venice/tools/osm/streets.ts:2046) · [walk-net.ts:319](/Users/yanfengliu/github/venice/src/sim/city/walk-net.ts:319)

   All seven regenerated JSON files matched the committed bytes. **8,833 nodes and 9,994 edges** are the intermediate street-builder counts. The canal builder adds 13 quay connections, yielding **8,846 nodes, 10,007 edges and 500 bridges** in the published file. It is the largest at **991,190 bytes (968.0 KiB)**. [streets.ts:2096](/Users/yanfengliu/github/venice/tools/osm/streets.ts:2096) · [canals.ts:1700](/Users/yanfengliu/github/venice/tools/osm/canals.ts:1700) · [build-layout.ts:65](/Users/yanfengliu/github/venice/tools/osm/build-layout.ts:65) · [streets.json:1](/Users/yanfengliu/github/venice/public/data/streets.json:1)

4. **Gondola 10 recovers. Hull collisions and launch waits block marine closure.** At **11:34:48** in the default opening, Taxi 08 **#60** intersects docked Traghetto 5 **#51** on frames **47–51** of the 60 Hz tick. I reproduced **11 intersecting mesh-triangle pairs** on frame 50 and zero at both whole-second endpoints. The renderer interpolates position and heading between the poses the collision audit checks. Separately, Veritas 2 **#76** had a legal departure rejected **111 times over 331 seconds**. Its wait, yield and stall counters stayed at zero because the non-vaporetto retry clears the route and the soak excludes docked craft. [vessel-layer.ts:175](/Users/yanfengliu/github/venice/src/render/dynamic/vessel-layer.ts:175) · [marine.ts:7208](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7208) · [marine.ts:6013](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:6013) · [marine.test.ts:1260](/Users/yanfengliu/github/venice/test/marine.test.ts:1260)

All five 24-hour runs finished without permanently stranded craft or recorded berth-capacity or edge-entry clearance violations. Every ACTV line exceeded 95%. One in-transit clearance check on seed 19 found **144.731 mm** of headroom for Gondola 02 on Rio Menuo at **20:27:23**, below the configured **150 mm** buffer. [marine.test.ts:342](/Users/yanfengliu/github/venice/test/marine.test.ts:342) · [marine.test.ts:1165](/Users/yanfengliu/github/venice/test/marine.test.ts:1165) · [marine.test.ts:1273](/Users/yanfengliu/github/venice/test/marine.test.ts:1273) · [net.ts:44](/Users/yanfengliu/github/venice/src/sim/marine/net.ts:44) · [marine.ts:6546](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:6546)

| Start / seed | Reported max wait / yield / stall (s) | Longest blocked launch (s) | Lowest ACTV line completion |
|---|---:|---:|---:|
| 11:30 / 7 | 155 / 26 / 155 | 331 | 99.164% |
| 05:00 / 7 | 150 / 30 / 150 | 289 | 98.880% |
| 05:00 / 19 | 147 / 26 / 142 | 202 | 99.157% |
| 05:00 / 42 | 141 / 26 / 137 | 211 | 98.876% |
| 05:00 / 53 | 153 / 26 / 153 | 298 | 99.160% |

**Porter close-up passes.** The selector reproduced porter **#8** in `porter-to-wharf`, and the capture clearly shows the loaded handcart. I inspected the bridge, timber-pier, market and vessel close-ups. A foreground roof obscures the hull in the designated vaporetto shot. [closeups.mjs:131](/Users/yanfengliu/github/venice/tools/visual/closeups.mjs:131) · [closeups.mjs:165](/Users/yanfengliu/github/venice/tools/visual/closeups.mjs:165) · [Porter capture](/Users/yanfengliu/github/venice/artifacts/visual/closeups-2026-12-07T02-23-39/07-people-and-porter.png) · [Vaporetto capture](/Users/yanfengliu/github/venice/artifacts/visual/closeups-2026-12-07T02-23-39/08-vaporetto-and-water.png)

### Stage 0 acceptance

| Criterion | Result |
|---|---|
| 1. Runs immediately | **Pass on the supplied browser run.** Load took 2.665 s. The opening replay moved 21 vaporetti, 19 gondolas, 10 cargo craft and 913 people in one second. I used installed dependencies and a write-disabled build. A fresh preview bind returned `EPERM`. [main.ts:99](/Users/yanfengliu/github/venice/src/app/main.ts:99) · [manifest.json:8](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-07T02-13-17/manifest.json:8) · [controls-report.json:16](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-07T02-17-11/controls-report.json:16) |
| 2. Real Venice geometry | **Pass for the specified inventory and attribution.** 16 islands, 500 bridge spans, 29 named piers, 6,219 buildings and 270 businesses. ODbL attribution remains visible with the HUD hidden. The seven walking-route regressions are detailed above. [layout.test.ts:23](/Users/yanfengliu/github/venice/test/layout.test.ts:23) · [layout.test.ts:96](/Users/yanfengliu/github/venice/test/layout.test.ts:96) · [controls-report.json:128](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-07T02-17-11/controls-report.json:128) |
| 3. Water, tide and Acqua Alta | **Pass.** Acqua Alta peaked at 1.573 m with MOSE lowered and 0.880 m on automatic. High tide blocked over-height entry. The browser showed a flooded Piazza and deployed passerelle at +122 cm. [tide.test.ts:41](/Users/yanfengliu/github/venice/test/tide.test.ts:41) · [marine.test.ts:517](/Users/yanfengliu/github/venice/test/marine.test.ts:517) · [controls-report.json:64](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-07T02-17-11/controls-report.json:64) |
| 4. Marine traffic and hydrodynamics | **Block.** Cargo deliveries, passenger rides and wake-erosion checks passed. The rendered collision and over-limit departures violate the flow criteria. [marine.test.ts:1098](/Users/yanfengliu/github/venice/test/marine.test.ts:1098) · [marine.test.ts:1276](/Users/yanfengliu/github/venice/test/marine.test.ts:1276) · [vessel-layer.ts:190](/Users/yanfengliu/github/venice/src/render/dynamic/vessel-layer.ts:190) |
| 5. People, logistics and economics | **Pass.** The 24-hour soak accounted for all 2,311 people and 1,001 crates. Waste balanced and ledger debits equaled credits at 203,062,375 cents. Raising the access fee from €0 to €20 reduced arrivals from 2,261 to 1,851. [soak.test.ts:78](/Users/yanfengliu/github/venice/test/soak.test.ts:78) · [soak.test.ts:103](/Users/yanfengliu/github/venice/test/soak.test.ts:103) · [economy.test.ts:339](/Users/yanfengliu/github/venice/test/economy.test.ts:339) |
| 6. Visual craft | **Block.** The 39 fixed and random day, dusk and night captures show recognizable landmarks, water reflections, wakes and lit windows on Metal with zero browser errors. The motion replay exposes floating pedestrians and intersecting vessels. [manifest.json:7](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-07T02-13-17/manifest.json:7) · [manifest.json:100](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-07T02-13-17/manifest.json:100) · [people-layer.ts:3317](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:3317) |
| 7. Controls and performance | **Pass.** All **21/21** real-input checks passed. Across four peak-load views at 1920×1080, the minima were **56.2 FPS at 1×** and **25.5 FPS at 60×**. [controls-report.json:3](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-07T02-17-11/controls-report.json:3) · [manifest.json:36](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-07T02-13-17/manifest.json:36) · [manifest.json:47](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-07T02-13-17/manifest.json:47) |
| 8. Determinism | **Pass.** Paired six-hour replays produced identical checksums for seed 29 (`3475691131`) and seed 42 (`2355639554`). [economy.test.ts:350](/Users/yanfengliu/github/venice/test/economy.test.ts:350) · [marine.test.ts:581](/Users/yanfengliu/github/venice/test/marine.test.ts:581) |
| 9. Gates, review and records | **Block.** Typecheck, all 56 test callbacks with native Vitest assertions, and `work-docs` passed. The write-disabled production build matched `dist` byte-for-byte. Fresh `npm run audit` stopped at registry DNS `ENOTFOUND`. The repair run recorded zero vulnerabilities. All five defect-register entries name valid ancestors containing their stated repairs. Whole-class closure for walking and bridges remains unsupported by the replay. [package.json:11](/Users/yanfengliu/github/venice/package.json:11) · [19_integration.md:72](/Users/yanfengliu/github/venice/docs/work/0_venice-simulation/reviews/19_integration.md:72) · [defect-register.md:7](/Users/yanfengliu/github/venice/docs/learning/defect-register.md:7) · [defect-register.md:10](/Users/yanfengliu/github/venice/docs/learning/defect-register.md:10) |

All 126 tracked files matched their Git blobs before and after review. An untracked `docs/work/0_venice-simulation/reviews/20_integration.md` was already present when the review began. I made no file changes.

**Block `1b05513c7c19e00ddffb4e7ec08895112c61f865917fc393dae37ff68059528e`**

## Findings and disposition

1. **Pedestrian bridge 1-µs vertical jump (`#822`), mid-air float (`#299`), and over-water bridge-end spawn (`#464`)** — **Fixed.** Updated `src/render/dynamic/people-layer.ts` so `bridgeDeckFloorZ` tests only the displayed gait phase (`exactSin`) at render time, guards against overhead underpasses (`refZ`), disables abutment ramps on stationary rest poses, and uses a 3-phase continuous abutment step (`bridgeStep: ±2`) with 16-segment minimax time allocation and dual `onAnyU`/`onShoeU` detection; also clamped off-land bridge-end spawns inward along their bridge span. Extended `test/geometry.test.ts` to assert full 45-second (2,700-frame) `full45sVertJumps === 0`, 14-step 1-µs bisection `full45sMax1us < 0.001 m`, `full45sFloaters === 0` (`<= 350 mm`), and `overWaterPeople === 0`.

2. **Seven deleted bridge crossings (`136, 333, 348, 437, 438, 439, 440`)** — **Fixed.** Preserved `e.kind === 'bridge'` in `tools/osm/streets.ts` during the bridge-solid post-pass, rebuilt `public/data/streets.json` (`968.5 KiB`) and `public/data/places.json` deterministically (`data:build` byte-identical SHA-256), and added a permanent direct-crossing gate across all 478 originally walkable bridges (including `WalkNet.findPath(7235, 7236)`) in `test/layout.test.ts`.

3. **Marine 60 Hz sub-tick hull overlaps, non-vaporetto launch starvation, and rising-tide in-transit bridge clearance** — **Fixed.** Added `TideSim.riseRateMPerS` in `src/sim/water/tide.ts` and unified `clearanceLevelFor(tide)` across route planning and edge-entry `canPass` in `src/sim/marine/marine.ts`; added `sweptHullsOverlap` matching `VesselLayer` shortest-arc sub-tick interpolation (`steps <= 24`, `subMargin >= 0.08 m`) inside `findYieldBlocker`, `stepIdleGlide`, and `tryBackAstern`; unified `junctionWaiters` FIFO, `mergeWaypoints` retention, and truthful `waitSeconds` across all vessel classes with a valid legal `depPlan`; and resolved the underlying junction-box/docked-craft deadlocks exposed by the stricter checks (gradual-turn heading fallback, dead-end spur U-turn sweep continuation, wide-canal docked-vessel sidestep, wide-canal astern junction release, off-node centerline departure return, and `waiting-rio` `canStartMerge` search). Added permanent whole-class gates in `test/marine.test.ts` for 60 Hz sub-tick OBB overlaps (`=== 0`), every-tick in-transit bridge clearance (`>= airDraftM + 0.15 m`, `=== 0`), and `maxBlockedLaunchS < 180 s` across all five 24-hour runs.

4. **Vaporetto close-up foreground roof occlusion** — **Fixed.** Applied `clearBearingFor(vapPos.x, vapPos.y, 34, 24)` in `tools/visual/closeups.mjs` and verified unobstructed framing in `artifacts/visual/closeups-2026-12-07T05-56-25/08-vaporetto-and-water.png`.

## Verification

- `npm run data:build` determinism: byte-identical SHA-256 across all 7 `public/data/*.json` files (`streets.json = 968.5 KiB`).
- `npm run typecheck`: PASS (`0` errors).
- `npm run build`: PASS (`147 ms`).
- `npm run audit`: PASS (`0` vulnerabilities).
- `npm test`: PASS (**7/7 test files, 56/56 tests**, `376.02 s` — including all 17/17 marine tests across seeds 7, 19, 42, 53, and default 11:30 opening, 10/10 layout tests, 8/8 geometry tests with full 45 s pedestrian continuity/floating gates, and 24-hour integrated city soak).
- `npm run visual`: PASS on Apple M5 Metal GPU (`59.5–60.3 fps` @ `1×`, `38.7–43.5 fps` @ `60×`, `21/21` real-input controls, `0` errors, `39` captures in `artifacts/visual/2026-12-07T05-53-23`).
- `npm run visual:closeups`: PASS (`13` close-ups in `artifacts/visual/closeups-2026-12-07T05-56-25`, directly inspected `08-vaporetto-and-water.png`, `07-people-and-porter.png`, `01-bridge-paglia.png`, `day-fixed-san-marco.png`, and `day-fixed-rialto.png`).
- `node ../fleet/scripts/work-docs.mjs check --repo .`: PASS (`{"units":2}`).

## Round outcome

All four Round 20 findings fixed and verified across every deterministic and visual gate; ready for bounded Round 21 verification review.
