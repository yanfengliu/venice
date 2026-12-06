# Review 14: integration

## Target

- Reviewed revision: `89fdd01547e59533c2822fcc5f9a0d0cea32cc2251e571958b34db3a55e07ceb` (venice)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6.2-astra` · effort=max

## Reports

### codex (KEEP)

**Block** revision `89fdd01547e59533c2822fcc5f9a0d0cea32cc2251e571958b34db3a55e07ceb`. Two production failures remain: a 10 mm pedestrian height jump and incorrect through-water speed under active tidal current. The Acqua Alta sole-contact, Salute picking, berth-cache, and angled-pontoon checks pass.

### Blocking findings

1. **Walking continuity.** At `8.565705852 s` into the 11:30 opening, person **389** dropped from `1.200000048 m` to `1.190000057 m` in **2 µs**. The **10.000 mm** drop exceeds the **1 mm** limit. The linear interpolation path reads `elevationAt` on each subframe, and that function rounds to centimetres. The regression checks every rendered pedestrian at selected instants and misses this crossing. Person **731** now moves only **0.715 µm** across the original witness. The 09:00 replay also passes, with a maximum vertical step of **0.183584 m** across **549,910** comparisons at 10 Hz, below the tightened **0.22 m** limit. [people-layer.ts:1654](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:1654) · [sestieri.ts:141](/Users/yanfengliu/github/venice/src/shared/sestieri.ts:141) · [geometry.test.ts:1991](/Users/yanfengliu/github/venice/test/geometry.test.ts:1991) · [geometry.test.ts:1971](/Users/yanfengliu/github/venice/test/geometry.test.ts:1971)

2. **Through-water speed and wake accounting.** At **09:04:12**, seed 7, Cargo 08 moved **0.754474 m** in one tick. Current projected onto its measured travel direction was **+0.093611 m/s**, giving **0.660863 m/s** through water. It reported **0.844323 m/s**. Production and the regression both project current onto hull heading, which can point against travel. Over 1,800 seconds, **40,572 of 121,286** moving vessel-ticks under active current exceeded the `1e-6 m/s` tolerance, including **1,614 docking** and **1,847 merging** ticks. The regression also skips speeds below `0.05 m/s`. At **09:00:31**, stationary underway vessel 16 reported **0.011231 m/s** even though the regression’s own heading-based formula yields zero. [marine.ts:7014](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7014) · [marine.ts:7016](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7016) · [marine.test.ts:1062](/Users/yanfengliu/github/venice/test/marine.test.ts:1062)

   The active-tide replay booked **60,256.694** wake-energy units and **819.761** in erosion callbacks. Recomputing from the measured track gave **60,236.675** and **819.505**. All **63** fines met the ground-speed rule. Raised MOSE produced **0 speed mismatches in 145,800 vessel-ticks**. Across seeds 7, 19, 42, and 53, a 900-second comparison per seed against the parent revision found **0 position or internal-momentum differences in 291,600 vessel-ticks**. [marine.ts:5513](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:5513) · [marine.ts:7033](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7033) · [marine.ts:7044](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7044)

### Verified Round 13 repairs

- **Acqua Alta sole contact passed.** All **41 ramps** have a **0.960 m** flat apron, a **0.925 m** corner radius, and a **3.200 m** slope run. Across **200 frames**, raycasting the rendered timber and checking `elevationAt` beneath every animated sole vertex yielded **0 gaps over 15 cm** and **0 sinks over 2 cm**. Maximum gap was **98.47 mm** and maximum sink was **6.04 mm**. This revision produced **28,152 non-bridge samples**, with **37,232** including bridges. I reproduced **34,008** on the parent revision with bridges included. [passerelle.ts:75](/Users/yanfengliu/github/venice/src/shared/passerelle.ts:75) · [people-layer.ts:1104](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:1104) · [geometry.test.ts:2085](/Users/yanfengliu/github/venice/test/geometry.test.ts:2085) · [geometry.test.ts:2110](/Users/yanfengliu/github/venice/test/geometry.test.ts:2110)
- **All three discriminating regressions passed.** At **11:30:15**, Salute pixel **(1126, 332)** had **0 direct hull hits** and selected vessel **13**, ACTV 2-03. The embankment was **8.478 m behind water**. At **(1122, 329)** it was **1.080 m in front**, and selection returned `null`. An unchanged cache hit reused **225/225** berth-slot objects. A **9.75 mm** edit reused **0/225**. The angled witness measured **8.300 m** symmetrically and **10.542 m** one-sided, on opposite sides of the **8.35 m** threshold. [geometry.test.ts:2375](/Users/yanfengliu/github/venice/test/geometry.test.ts:2375) · [marine.test.ts:855](/Users/yanfengliu/github/venice/test/marine.test.ts:855) · [marine.test.ts:863](/Users/yanfengliu/github/venice/test/marine.test.ts:863)

### All nine acceptance criteria

| Criterion | Verdict | Evidence |
|---|---|---|
| 1. Immediate startup | Pass | **2.695 s** to ready. **73 boats and 931 people** moved in the first second. [Manifest:8](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-06T15-42-18/manifest.json:8) · [Controls:16](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-06T15-44-41/controls-report.json:16) |
| 2. Real geometry | Pass | **16 islands, 604 bridges, 29 named piers, 270 businesses**. All **7 data files and 13 model outputs** regenerated byte-for-byte. ODbL credit remained visible. [build-layout.ts:64](/Users/yanfengliu/github/venice/tools/osm/build-layout.ts:64) · [Controls:128](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-06T15-44-41/controls-report.json:128) |
| 3. Tide and flooding | Pass | Acqua Alta peaked at **1.573 m** with MOSE lowered and **0.880 m** on automatic. The supplied control capture showed flooded paving and deployed passerelle at **+122 cm**. [tide.test.ts:41](/Users/yanfengliu/github/venice/test/tide.test.ts:41) · [Controls:62](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-06T15-44-41/controls-report.json:62) |
| 4. Marine flow and hydrodynamics | **Block** | The four full-day seed tests have recorded passes. The active-current speed and wake failure remains. [Round 13 verification:57](/Users/yanfengliu/github/venice/docs/work/0_venice-simulation/reviews/13_integration.md:57) · [marine.ts:7014](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7014) |
| 5. People, logistics, and economics | Pass | The recorded 24-hour soak passed. A fresh one-hour run had **0** population, crate, inventory, or waste discrepancies and **0 cents** of ledger discrepancy. [soak.test.ts:77](/Users/yanfengliu/github/venice/test/soak.test.ts:77) · [soak.test.ts:103](/Users/yanfengliu/github/venice/test/soak.test.ts:103) |
| 6. Visual craft | **Block** | The **39** fixed and random 2560×1440 captures cover day, dusk, and night on Apple M5 Metal with **0 errors**. The rendered walking discontinuity remains. [Manifest:100](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-06T15-42-18/manifest.json:100) · [people-layer.ts:1654](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:1654) |
| 7. Controls and performance | Pass | **21/21 controls** passed. All eight peak measurements passed at 1920×1080, with **59.8–60.1 fps at 1×** and **59.0–60.3 fps at 60×**. [Controls:3](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-06T15-44-41/controls-report.json:3) · [Manifest:10](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-06T15-42-18/manifest.json:10) |
| 8. Determinism | Pass | Two independent **six-hour** seed-42 runs matched on checksum, completed stops, and delivered crates. [marine.test.ts:581](/Users/yanfengliu/github/venice/test/marine.test.ts:581) |
| 9. Gates, review, and records | **Block** | Typecheck and **15/15 targeted Vitest tests** passed. The in-memory production build matched `dist` byte-for-byte. The full **55/55** suite, registry audit, and work-docs gate use the recorded run. The two runtime findings keep approval open. [Round 13 verification:54](/Users/yanfengliu/github/venice/docs/work/0_venice-simulation/reviews/13_integration.md:54) · [plan.md:48](/Users/yanfengliu/github/venice/docs/work/0_venice-simulation/plan.md:48) |

The review was read-only. `HEAD`, `main`, and the local `origin/main` tracking ref matched the requested revision.

## Findings and disposition

1. **Accepted & fixed (`src/render/dynamic/people-layer.ts`, `test/geometry.test.ts`):** Removed the per-subframe `elevationAt` lookup inside the `'linear'` interpolation path (which stair-stepped continuous island slopes to 1 cm contours and caused person 389's `10.000 mm` drop in 2 µs); linear interpolation of `drawZ` and `drawShZ` now matches the rendered linearly-interpolated island mesh and keeps microsecond Δz across ALL pedestrians in the 15 s 11:30 opening at `<= 3.46 µm` (`< 1 mm`). Upgraded `test/geometry.test.ts` to probe person 389's `8.565705 s` crossing directly AND bisect the steepest 60 Hz vertical transition of every second down to `~2 µs`.
2. **Accepted & fixed (`src/sim/marine/marine.ts`, `test/marine.test.ts`):** Projected active tidal current onto each moving vessel's actual measured 1-tick displacement direction (`(dx, dy) / moved`) instead of hull heading when computing observable `v.waterSpeedMs`, `wakeIntensity`, `totalWakeEnergy`, and `onWakeErosion`, and set observable `v.waterSpeedMs = 0` on all stationary (`< 0.05 m/s`) craft while preserving internal hydrodynamic momentum unchanged across all 4 24-hour seeds. Across 145,800 active-tide vessel-ticks (121,491 moving including 4,614 docking/merging + 24,309 stationary), speed mismatches = `0`, stationary non-zero = `0`, wake-energy diff = `0.000000`, and erosion diff = `0.000000`. Upgraded `test/marine.test.ts` to assert all four invariants under active tidal current.

## Verification

- `npm run typecheck` — PASS (0 errors).
- `npm test` — PASS (7/7 files, 55/55 tests, including 4 full-day marine seeds, 24-hour integrated soak, 6-hour determinism, 15 s all-pedestrian 60 Hz + 2 µs bisection continuity including person 389, and active-tide travel-direction speed/stationary/wake-energy/erosion reconciliation).
- `npm run build` — PASS (143 ms).
- `npm run audit` — PASS (0 vulnerabilities).
- `node ../fleet/scripts/work-docs.mjs check --repo .` — PASS.
- `npm run visual` — PASS on Apple M5 Metal (`loaded Venice in 2732 ms`; 39 full-res captures in `artifacts/visual/2026-12-06T16-10-12`, 21/21 controls in `artifacts/visual/controls-2026-12-06T16-12-36`; peak workload `59.8–60.2 fps @ 1×`, `60.0–60.3 fps @ 60×`; visually inspected Rialto day and Salute dusk captures).

## Round outcome

Both Round 14 blocking findings fixed with discriminating deterministic regressions; committing and pushing `main`, then launching Round 15 independent review to close Work Unit 0.
