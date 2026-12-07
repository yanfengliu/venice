# Review 22: integration

## Target

- Reviewed revision: `7159d1df45bf5c2d50ad0f5c5afecc3123ef70083e62908e036f52a193350dc1` (venice)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6.2-astra` · effort=max

## Reports

### codex (KEEP)

**Block** `7159d1df45bf5c2d50ad0f5c5afecc3123ef70083e62908e036f52a193350dc1` for Stage 0 closure.

1. **Pedestrians.** At Ponte de San Francesco, #278 moved **0.000119 mm** in the reported 1.017 µs. The `bStep = -2` drop for #300 was **0 mm**. All 2,700 frames passed the parapet, deck, floater, rolling-gait and cross-tick checks. The per-person bisection maximum was **0.003576 mm** and rose to **24.351 mm** with the renderer reverted. The gate still skips `59/60 → 1`, which was the pedestrian’s steepest frame above 15 mm in **23 person-seconds**. Independently bisecting those intervals found a maximum of **0.002384 mm**. [Frame selection](/Users/yanfengliu/github/venice/test/geometry.test.ts:2834)

2. **Hull overlap.** On seed 19 at 15:46:08–09, #40 retained its heading and overlapped #32 on **0/60 frames**. All five 24-hour gates used the requested 60/8 sampling and reported **0** overlaps. In the same seed-19 run at **11:24:38–39**, the sweep and gate evaluated Taxi #58’s `bestPocket` glide using `+π` while the renderer used `−π`. Its hull box overlapped Gondola #34 on **32/60 frames**, with rendered mesh triangles intersecting on **22/60**. [Swept turn](/Users/yanfengliu/github/venice/src/sim/marine/marine.ts:5645) · [Overlap gate](/Users/yanfengliu/github/venice/test/marine.test.ts:164) · [Renderer](/Users/yanfengliu/github/venice/src/render/dynamic/vessel-layer.ts:43)

3. **Launch wait, clearance and SHA.** The tracker recorded **0 s** for pre-fix Veritas 2 across **111 legal denials spanning 331 s**. Each denial cleared the route before the tracker could start its streak. Current recorded maxima were **115, 110, 134 and 110 s** for the 05:00 runs on seeds 7, 19, 42 and 53, respectively, and **92 s** for seed 7 at 11:30. All five runs recorded **0** every-tick in-transit clearance violations. Row 1’s `04df843` resolves to the reviewed commit’s direct parent. [Launch tracker](/Users/yanfengliu/github/venice/test/marine.test.ts:207) · [Defect register](/Users/yanfengliu/github/venice/docs/learning/defect-register.md:7)

## Findings and disposition

1. **Accepted and fixed — `59/60 -> 1.0` interval in pedestrian per-person bisection (`test/geometry.test.ts`).** Added explicit evaluation of `alpha = 1.0` (`sub = 60`) after the `0..59` sub-frame loop so any steepest `> 15 mm` tick-end frame enters `secSteepByPid` and gets bisected to `1 µs` (`< 1 mm`); passes with `full45sVertJumps === 0` and `full45sMax1us < 0.001 m`.
2. **Accepted and fixed — Exact `±π` heading-interpolation sign mismatch between `VesselLayer` and `MarineSim.sweptHullsOverlap` (Taxi `#58` vs Gondola `#34` on seed 19 at `11:24:38–39`).** Exported a single shared `lerpAngle(a, b, t) { return a + angleDiff(b, a) * t; }` helper from `src/sim/behaviour/geometry.ts`, removed the divergent local `lerpAngle` from `src/render/dynamic/vessel-layer.ts` (`while (d < -Math.PI)` kept `-π` while `angleDiff` mapped `-π -> +π`), and wired the shared `lerpAngle` into `test/marine.test.ts`. Verified directly on seed 19 at `11:24:38–39` (`dh = -3.141592653589793`, `0/60` overlaps) and added a live `VesselLayer` `0 -> -Math.PI` matrix test in `test/geometry.test.ts` plus unit assertions in `test/marine.test.ts`.
3. **Accepted and fixed — `trackDockedBlockedLaunch` missed same-tick route-clearing retry-backoff loops (pre-fix Veritas 2 `#76` `331 s` denial loop).** Upgraded `trackDockedBlockedLaunch` in `test/marine.test.ts` to track `{ streak, prevDwell, prevStops, prevNodeId }` and trigger on `retryBackoffReset` (`prevDwell <= 1 && v.dwellRemainingS > prevDwell && v.dwellRemainingS <= 5 && v.stopsCompleted === prev.prevStops`) as well as route-retaining waits. Added a direct negative-control test replaying the exact 111-denial / 331 s `route = [], dwell = 3` sequence (`peak >= 331 s`, tripping `< 180 s`), while all five 24-hour runs pass `< 180 s`.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` during the review matched with zero mutations.

After applying the three surgical Round 22 fixes and deterministic regression gates:
- `npm run typecheck`: PASS (`0` errors).
- `npm run build`: PASS (`141 ms`).
- `npm run audit`: PASS (`0` vulnerabilities).
- `npm test`: PASS — `7/7` test files, `57/57` tests PASS (`367.15 s`), including `59/60 -> 1.0` bisection, live `VesselLayer` `-π` parity check, pre-fix Veritas 2 331 s negative-control proof, and all five 24-hour marine soaks (`0` collisions, `0` sub-tick overlaps, `0` every-tick in-transit bridge clearance violations, `< 180 s` launch wait).
- Direct seed-19 `11:24:38–39` reproduction: Taxi `#58` (`dh = -Math.PI`) vs Gondola `#34` = `0/60` overlaps under shared `lerpAngle`.
- `npm run visual`: PASS on Apple M5 Metal GPU (`59.1–59.8 fps` at `1×` peak load with `2,103` people / `1,706` drawn and `72/81` boats; `52.3–60.3 fps` at `60×`; `21/21` controls passed with zero console/page errors; `39` fresh captures in `artifacts/visual/2026-12-07T07-03-04`, inspected `dusk-fixed-salute.png` and `night-fixed-san-marco.png`).

## Round outcome

Bounded independent review and fix-verification pass complete per fleet `[R10]`; all material findings resolved with deterministic whole-class gates and verified end-to-end. Stage 0 (`docs/work/0_venice-simulation/plan.md`) is ready to close.
