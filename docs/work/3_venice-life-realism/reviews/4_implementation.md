# Review 4: implementation

## Target

- Reviewed revision: `94879ff0361f985ab7597884b8c5ed0fcbdc870482f2c3125d98c0ce0800dc4c` (venice-climb)
- Scope: diff against `main`

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### codex (KEEP)

REQUEST_CHANGES

- **Material — an at-limit fall can leave the governor stuck below the fresh-page ratio after the scene gets lighter.** A non-try fall within 5% of the recent median sets `limitIndex` to the step it left ([resolution.ts:336](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:336), [resolution.ts:340](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:340)). That cap is cleared on resize or a later non-try knockdown ([resolution.ts:202](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:202), [resolution.ts:332](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:332)). If the load then clears, a clocked-down GPU may show no cheaper cost at the lower ratio and no predicted room above it. The forced-climb path remains capped by `limitIndex` ([resolution.ts:373](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:373)); a failed climb also takes the earlier `trying` branch, which does not clear the cap ([resolution.ts:329](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:329)). The recovery test covers knockdowns, while the at-limit test keeps the scene fixed ([resolution.test.ts:410](/Users/yanfengliu/worktrees/venice-climb/test/resolution.test.ts:410), [resolution.test.ts:503](/Users/yanfengliu/worktrees/venice-climb/test/resolution.test.ts:503)). Add a scene-transition case and define how that cap should be invalidated without reintroducing repeated probes in a fixed scene. The 5% threshold has support in the cited samples, but a false at-limit classification can strand sharpness; a false knockdown instead makes retries more frequent.

- **Minor — the limit is not a hard bound on every upward move.** The ordinary prediction path can step up before `home` is computed and does not check `limitIndex` ([resolution.ts:361](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:361), [resolution.ts:373](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:373)). If “nothing above” the at-limit step is intended to cover predicted moves too, that invariant needs a check. The static at-limit test does not exercise changing predictions.

The unchanged caller feeds GPU results into this path at [stage.ts:459](/Users/yanfengliu/worktrees/venice-climb/src/render/stage.ts:459), and calls the governor’s resize reset at [stage.ts:253](/Users/yanfengliu/worktrees/venice-climb/src/render/stage.ts:253). The test diff adds cases without removing or editing the earlier assertions.

I did not run the GPU comparison, `npm test`, or `npm run visual`, as requested.

## Findings and disposition

- **F1 (material): an at-limit fall can leave the view capped below where a fresh page holds.** Accepted and repaired in `8feb7b6a52feb3aa06de1111f57fe2faa16fb8e90f2ab6247f036e17d6cc98ad`.
  - **Confirmed before the repair.** A simulated load that rose over a minute, every frame on time, took the view down a step at a time, each fall judged at its limit. Once the load had gone, the view stayed capped at 1.25 for the rest of a 40-minute run, in 5 of 6 runs of one shape and most runs of two others, on both windows. An at-limit scene (random scene 308) that turned lighter left the 1530x956 view at 1.5 or 1.75, never 2. On the owner's M5, a page opened while the GPU was still slow from the run before judged its falls from 1.5 and 1.25 at their limit.
  - **The repair.** A step stays at its limit until one of three things happens:
    - what the step the view is on typically costs, every window counted, falls more than `LIMIT_SPREAD` below the most it has cost there, the sign that whatever slowed the view has passed;
    - the view holds at that step again;
    - the prediction measures room and steps the view up.
    The first and the last also forget the failed tries. A fall at the limit no longer lowers what has held: the limit itself makes that step wait the long wait. In a scene that does not change, the step's cost does not move, so a fixed scene still sees no extra tries.
  - **Tests.** Two new tests fail on the reviewed code (`94879ff0361f985ab7597884b8c5ed0fcbdc870482f2c3125d98c0ce0800dc4c`) and pass on the repair. A gradual load of three shapes on both windows must be gone within 30 s of its end; before the repair the view was still away at the end of the run. An at-limit scene that turns lighter must reach 2 within the wait for a start never held (a cost that follows the pixels) or two capped waits (the same cost at every ratio); before the repair it never did. Each of the repair's four parts, taken out alone, fails at least one test, as do the ten earlier parts of the rule.
- **F2 (minor): the cap does not bound a step up on the prediction.** Accepted as intended, and made explicit. The cap bounds the tries, which measure nothing beforehand. A step up the prediction shows room for has measured that room, and since `8feb7b6a52feb3aa06de1111f57fe2faa16fb8e90f2ab6247f036e17d6cc98ad` it lifts the cap (the code's comment at the try says so).

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

## Round outcome

REQUEST_CHANGES: one material finding, repaired in `8feb7b6a52feb3aa06de1111f57fe2faa16fb8e90f2ab6247f036e17d6cc98ad` with two tests, and one minor finding made explicit. Round 5 checks the repair.
