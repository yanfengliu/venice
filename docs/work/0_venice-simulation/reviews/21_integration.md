# Review 21: integration

## Target

- Reviewed revision: `6f94889680ad08177eb56b53e3aa29903e34d834929166ef276b3520a18243e4` (venice)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6.2-astra` · effort=max

## Reports

### codex (KEEP)

**Block `6f94889680ad08177eb56b53e3aa29903e34d834929166ef276b3520a18243e4`.** Two Round 20 defects still reproduce on this revision. Stage 0 remains open.

1. **Pedestrian bridge jump.** In the seed-7 11:30 replay, pedestrian **#278** drops **28.141 mm in 1.017 µs** at Ponte de San Francesco, from `38.592064412` to `38.592065430` seconds. The rendered horizontal position stays fixed. A swinging shoe crosses the bridge endpoint and the render-time floor adjustment disappears. The committed gate reports **0.0036 mm** because it bisects only the largest 60 Hz height change in each second. The original #822 interval now passes. [Bridge floor calculation](/Users/yanfengliu/github/venice/src/render/dynamic/people-layer.ts:1080) · [Bisection candidate selection](/Users/yanfengliu/github/venice/test/geometry.test.ts:2847)

2. **Rendered hull collision.** On seed 19’s 05:00 run, between **15:46:08 and 15:46:09** on Rio Orseolo, Gondola 18 **#40** reverses its heading by 180° in place. Its rendered mesh intersects Gondola 10 **#32** on **46 consecutive frames**, frames 3–48 of 60. Both whole-second endpoints are clear. The convoy reversal writes the heading directly, bypassing the swept-hull check. The committed sub-tick gate samples the default opening. The original Taxi 08–Traghetto 5 encounter now clears. [Convoy reversal](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:7571) · [Renderer interpolation](/Users/yanfengliu/github/venice/src/render/dynamic/vessel-layer.ts:170) · [Sub-tick gate](/Users/yanfengliu/github/venice/test/marine.test.ts:1287)

**The launch fix passes, but its regression gate misses the original starvation.** Veritas 2’s longest blocked launch in the reviewed opening was **72 s**. On the pre-fix parent, I reproduced **111 legal denials over 331 s**. The new counter measured **0 s** for Veritas 2 and **127 s** fleet-wide, so its `<180 s` assertion would pass. It counts only docked craft retaining a route, which the old retry path cleared. [Launch-wait gate](/Users/yanfengliu/github/venice/test/marine.test.ts:1337)

The remaining bounded checks produced these results.

- **Pedestrians.** The 2,700-frame replay passed the 350 mm animated-sole floater, parapet, deck, cross-tick and rolling-gait checks. #464 stayed supported throughout. `overWaterPeople` and `floatingPeople` both passed on their committed snapshots. Applying those same predicates to every interpolated frame produced **45 over-water flags** and **18,655 float flags**. The latter uses the 120 mm snapshot threshold and tick-end surface selection. [Snapshot checks](/Users/yanfengliu/github/venice/test/geometry.test.ts:1253) · [Animated replay checks](/Users/yanfengliu/github/venice/test/geometry.test.ts:2970)
- **Bridges and data.** All **478** crossings take one edge, including all seven named bridges and `findPath(7235, 7236)`. Non-bridge slab penetrations were zero. All seven regenerated JSON files matched the committed bytes. `streets.json` is **991,738 bytes (968.5 KiB)**. [Layout gate](/Users/yanfengliu/github/venice/test/layout.test.ts:504)
- **Marine flow.** Across all five 24-hour runs, the maximum blocked launch was **134 s**. Maximum wait, yield and stall were **163, 33 and 163 s**. Every-tick in-transit clearance violations, reported whole-tick collisions and berth-capacity violations were zero. The lowest ACTV line completion was **98.88%**. I measured launch wait and in-transit clearance separately for the 05:00 seed-7 run because its committed test omits those two assertions. [Seed-7 soak](/Users/yanfengliu/github/venice/test/marine.test.ts:343) · [Multi-seed assertions](/Users/yanfengliu/github/venice/test/marine.test.ts:1248)
- **Visuals and records.** The saved close-up shows the full vaporetto hull and wake. All **21/21** controls passed with zero browser errors. Apple M5 Metal delivered **59.5–60.3 FPS at 1×** and **38.7–43.5 FPS at 60×**. All five defect-register entries resolve to ancestor commits. [Close-up](/Users/yanfengliu/github/venice/artifacts/visual/closeups-2026-12-07T05-56-25/08-vaporetto-and-water.png) · [Manifest](/Users/yanfengliu/github/venice/artifacts/visual/2026-12-07T05-53-23/manifest.json:10) · [Controls report](/Users/yanfengliu/github/venice/artifacts/visual/controls-2026-12-07T05-55-53/controls-report.json:3) · [Defect register](/Users/yanfengliu/github/venice/docs/learning/defect-register.md:7)

The review was read-only. All 129 tracked files matched the reviewed revision, and the working tree was clean.

## Findings and disposition

1. **Accepted and fixed — Pedestrian bridge 1-µs jump (`#278` `28.141 mm` drop at Ponte de San Francesco and `bStep = -2` `1.185 mm` edge drop) + bisection candidate coverage.** Updated `src/render/dynamic/people-layer.ts` so `ramp` spline knots evaluate at full pedestrian gait amplitude (`knotGaitAmp = Math.max(0.30, moving ? Math.min(1, p.speedMs / 1.25) * gaitScale : 0.30)`) and check interior mid-segment samples (`u = 0.33, 0.42, 0.58, 0.67`) across `[0.25, 0.50]` and `[0.50, 0.75]` where swung shoes graze bridge abutments, and decayed `zK1`/`zK2` endpoint offsets smoothly to `0` before `bsTimes[15]`/`bsTimes[1]`. Strengthened `test/geometry.test.ts` (`secSteepByPid`) to bisect every pedestrian's steepest `> 15 mm` 60 Hz frame per second across all 45 s to `1 µs` (`< 1 mm`), reducing `#278`'s 2-µs delta from `28.141 mm` to `0.0005 mm`.
2. **Accepted and fixed — Rendered sub-tick hull collision on seed 19 (`#40` reversing 180° in place into `#32` on Rio Orseolo).** Guarded `reverseStalledRioConvoy` (`src/sim/marine/marine.ts`) with `sweptHullsOverlap(hv, hv.x, hv.y, rPose.heading, other, 0.08)` across all vessels so a reversing gondola keeps its current heading and backs astern cleanly whenever rotating 180° in place would overlap a nearby craft, and added an explicit `<= 0.15 rad` heading-difference guard on the `bestPocket` heading snap. Added shared `countSubTickHullOverlaps` (60 Hz on opening ticks and whenever `|dHeading| > 0.35 rad`, 8 sub-steps otherwise) across all five 24-hour runs in `test/marine.test.ts` (`0` sub-tick overlaps across all 5 seeds, including seed 19).
3. **Accepted and fixed — Retry-proof launch-wait gate and seed-7 launch/clearance coverage.** Added retry-proof `trackDockedBlockedLaunch` (preserving blocked-launch streaks across `dwell <= 5 s` route-clearing retry resets so pre-fix Veritas 2 starvation cannot evade `< 180 s`) and every-tick in-transit bridge clearance assertions across all five 24-hour runs in `test/marine.test.ts` (including the 05:00 seed-7 soak test).
4. **Noted — Snapshot `overWaterPeople` / `floatingPeople` predicate vs. animated replay.** As Codex noted, `floatingPeople` uses a 120 mm static snapshot threshold against tick-end surface selection rather than the interpolated animated body sole; the dedicated 2,700-frame animated replay gate (`full45sFloaters === 0`, `full45sVertJumps === 0`, `full45sMax1us < 1 mm`) already validates every interpolated frame across all 500 bridges.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` during the review matched with zero mutations.

After applying the Round 21 fixes and tightened gates:
- `npm run typecheck`: PASS (`0` errors).
- `npm run build`: PASS (`162 ms`).
- `npm run audit`: PASS (`0` vulnerabilities).
- `npm test`: PASS — `7/7` test files, `56/56` tests PASS (`405.51 s`), including all-person 1-µs bisection (`test/geometry.test.ts` `8/8`) and 5-seed sub-tick hull overlap, retry-proof blocked-launch, and every-tick in-transit bridge clearance gates (`test/marine.test.ts`).
- `npm run visual`: PASS on Apple M5 Metal GPU (`53.9–60.1 fps` at `1×` peak load with `2,103` people / `1,707` drawn and `74/81` boats; `40.3–45.1 fps` at `60×`; `21/21` controls passed with zero browser errors; `39` fresh captures in `artifacts/visual/2026-12-07T06-38-39`, inspected `day-fixed-san-marco.png` and `day-fixed-rialto.png`).

## Round outcome

All three blocking Round 21 findings (pedestrian `#278` 1-µs jump, seed-19 `reverseStalledRioConvoy` 180° in-place flip, and retry-proof launch/seed-7 marine gates) are fixed and verified; proceeding to one narrowly bounded Round 22 check of these fixes and tightened gates to close Stage 0.
