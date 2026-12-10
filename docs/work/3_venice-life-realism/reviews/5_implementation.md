# Review 5: implementation

## Target

- Reviewed revision: `c962d84003e589fd7b96aad83d33280c5d7b68651d1ad737154c4eb9cbff6ab3` (venice-climb)
- Scope: diff against `94879ff`

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### codex (KEEP)

REQUEST_CHANGES

- **Material — lone windows can clear the limit and reset retry backoff.** The new history records every cost and can call `forgetLimits()` before checking whether a window is “lone” ([resolution.ts:307](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:307), [resolution.ts:311](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:311)). The unchanged lone-window path then returns while saying it “decides nothing” and “teaches nothing” ([resolution.ts:345](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:345)). Alternating lone over-ceiling windows and on-time windows that differ by more than 5% can flip the 25-window median, repeatedly clearing `limitIndex` and resetting `climbFails`. Below a previously held step, that can replace the long capped wait with the shorter held-step wait ([resolution.ts:274](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:274), [resolution.ts:418](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:418)). A single spike cannot shift the median by itself, and steady variation below the threshold should not trigger it; repeated lone windows can. Exclude lone windows from this history and add a regression case for the alternating pattern.

The two new tests encode the reported F1 cases: recovery after gradual load and recovery from an at-limit step after the scene gets lighter ([resolution.test.ts:538](/Users/yanfengliu/worktrees/venice-climb/test/resolution.test.ts:538), [resolution.test.ts:575](/Users/yanfengliu/worktrees/venice-climb/test/resolution.test.ts:575)). Their assertions check both reaching the starting ratio and the recovery deadline. Per the evidence supplied, both fail on `94879ff`, so they would catch the original defect; they do not cover the lone-window regression above.

F2’s disposition is sound: a predicted step up requires three calm windows, clears the cap as it moves, and a failed move is blocked before later forced tries build backoff ([resolution.ts:398](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:398), [resolution.ts:406](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:406), [resolution.ts:364](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:364)). The wait logic also keeps the step at its limit on the long wait while allowing previously held steps below it to use the shorter wait ([resolution.ts:274](/Users/yanfengliu/worktrees/venice-climb/src/render/resolution.ts:274)).

I did not run tests, builds, renders, browser checks, or GPU checks as requested, so I could not independently verify the supplied pass, mutation, timing, or prior-revision failure evidence.

## Findings and disposition

- **F1 (material): lone windows can forget a step's limit and the failed tries.** Accepted and repaired in `76b6f276b70f03164d29b7545632a3a9b063d101bce2f5bde77533bffea6cbac`.
  - **The defect.** What a step typically costs, the sign that a slowdown has passed, counted every window. A lone window decides and teaches nothing, yet windows that went lone every other window moved that median back and forth by more than `LIMIT_SPREAD`, and each time the limit and the failed tries were forgotten.
  - **The repair.** Lone windows are left out of that history (`stepCosts`).
  - **The test.** A new test feeds that pattern window by window below a step that fell at its limit. It expects the step tried no sooner than the long wait, and at most twice in 2000 windows.
- Round 5 found F2's disposition sound, and the two tests of round 4's repair encoding its class.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

## Round outcome

REQUEST_CHANGES: one material finding in round 4's repair, repaired in `76b6f276b70f03164d29b7545632a3a9b063d101bce2f5bde77533bffea6cbac` with a test. Round 6 checks that repair once.
