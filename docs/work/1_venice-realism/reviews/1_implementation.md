# Review 1: implementation

## Target

- Reviewed revision: `3b35736e9ee23bc51b7c46fc04af09e7f61fc972d1551032c8168aaa9f2a9c89` (`venice`)
- Scope: bounded R10 repair check of Review 0 findings M1, M2, proving parity test, and Minor 1/2 (no scope widening)

## Reviewers and coverage

- Tree mutation audit: PASS (read-only subagent check; `git status` clean)
- **independent read-only research reviewer (`bf17a00b`)**: COMPLETE · bounded repair verification on `3b35736` · verdict: `APPROVE`

## Reports

### independent read-only research reviewer (`bf17a00b`)

Verified `HEAD = 3b35736e9ee23bc51b7c46fc04af09e7f61fc972d1551032c8168aaa9f2a9c89` read-only against the 4 targeted repair items:
1. **M1 (`src/sim/marine/marine.ts:461,1021-1086,1217-1219,7582-7583,7708-7709`) — RESOLVED:** `midSubstepActive` toggles cleanly across `prepareSubsteps()` and `stepMove(finalSub)`; `withEndOfSecondPoses()` wraps `requestTrackedWaterTaxi()` and `boardGondolaAtStazio()`, presents `sp.end*` vessel poses during dispatch checks, locks newly dispatched boats to `sp.mode = 0`, and restores all other vessels in `finally`. Independent 7-seed check (`1, 2, 3, 7, 11, 19, 42`, `1,800 s` each = `126,000` sub-steps, `53` gondola rides, `44` water-taxi rides) confirmed zero `marine`, `people`, `economy`, or full checksum divergence.
2. **M2 (`src/sim/people/people.ts:1409-1428`) — RESOLVED:** Newly boarded `'riding-taxi'` / `'riding-gondola'` passengers fall through cleanly into the vessel pose sync on `sub === 9`, matching `stepFullSecond()` Pass 3 bit-for-bit across all previously diverging seeds (`7`, `11`, `42`).
3. **Proving test & gates (`test/marine.test.ts:1475-1504,1534,1542`) — RESOLVED:** `test/marine.test.ts` now gates `400 s` of `10 × stepMove()` vs `step()` parity across seeds `7` and `19` (`marine`, `people`, `economy`, and full checksums every `20 s` and at `s = 400`) plus tightens the sub-step speed bound with live tidal current. Verified directly passing (`decouples 10 Hz` 1/1, `typecheck`, `test/repo.test.ts` 8/8).
4. **Minor 1 & Minor 2 (`src/app/main.ts:114-123`, `docs/design/architecture-and-realism.md:36,55-56`, `docs/work/1_venice-realism/plan.md:38`) — RESOLVED:** Startup warm-up aligns frame 0 interpolation span with `lastStepDt = CONFIG.dtMove`, and docs accurately match `public/models/index.json` / `CREDITS.md` (32 `3d-maker` MIT + 4 original MIT, 0 PolyFork).

Non-blocking minor note: `MarineSim.withEndOfSecondPoses()` does not temporarily swap `v.groundSpeedMs` to `sp.endGroundSpd`; zero divergences occurred across 126,000 sub-steps on 7 seeds, noted for future edits without opening another round.

Verdict: **APPROVE**.

## Findings and disposition

- **Minor note (`groundSpeedMs` in `withEndOfSecondPoses`) — Noted (non-blocking per R10):** Zero divergences across 126,000 sub-steps on 7 seeds; logged for future maintenance without widening scope.

## Verification

- `npm run typecheck`: PASS (`0` errors)
- `npm test`: PASS (`7/7` files, `58/58` tests in `477.1 s`, 24-hour soak `33.5 s`)
- `npm run build`: PASS (`181 ms`)
- `npm run audit`: PASS (`0` vulnerabilities)
- `npm run visual`: PASS (`59.2–60.1 fps @ 1×`, `46.6–57.9 fps @ 60×`, `21/21` controls, `39/39` captures)
- Reviewer independent 7-seed × `1,800 s` (`126,000` sub-steps) parity probe: PASS (`0` divergences)

## Round outcome

**APPROVED** — Work Unit 1 ready to close on `main`.
