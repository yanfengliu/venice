# Review 2: implementation

## Target

- Reviewed revision: `6f476870671a6ef348e7f807c1411a8600ba7a9c7b18180f15b73cfb837ab66f` (venice-life)
- Scope: diff against `83a88d7`

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### codex (KEEP)

REQUEST_CHANGES

Findings

- **Material — one clock-lag window can still leave the view too soft through bad share learning.** The first judgment after a ratio change consumes `moved` and records a learned share before reaching the new confirmation guard ([resolution.ts:211](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:211), [resolution.ts:215](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:215), [resolution.ts:232](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:232)). A valid same-ratio GPU result reaches that logic under the existing frame guard ([resolution.ts:192](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:192), outside the diff hunk). For example, a steady GPU with `fixed=11.2` and `perPixel=0.1` costs 11.425 ms at 1.5; the prior share predicts about 14.31 ms at 1.75, allowing a step up. A single first judged window at 1.75 costing 14.706 ms is over the ceiling but under `LATE_MS`; the share calculation accepts an estimate around 0.84. When normal timing returns, the predicted cost at ratio 2 is about 14.46 ms, above the 12 ms learned headroom target, so the governor can remain at 1.75 indefinitely even though ratio 2 would cost about 11.6 ms ([resolution.ts:212](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:212), [resolution.ts:261](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:261)). The new cases start at ratio 2 or use a 1.5 case that does not deliberately put a lone lag window in the first post-step-up measurement ([resolution.test.ts:329](/Users/yanfengliu/worktrees/venice-life/test/resolution.test.ts:329), [resolution.test.ts:334](/Users/yanfengliu/worktrees/venice-life/test/resolution.test.ts:334)). Defer or discard that share measurement when the over-ceiling window is unconfirmed, and add a test that steps up, gets one such window, then verifies recovery to ratio 2.

- **Minor — same-ratio timer results can cross a resize.** The governor resets its settling count to six ([resolution.ts:157](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:157)), but the timer can hold eight pending queries ([resolution.ts:338](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:338)) and tags them by pixel ratio ([stage.ts:446](/Users/yanfengliu/worktrees/venice-life/src/render/stage.ts:446)). After a resize that keeps the same ratio, the frame guard accepts those old-size results; up to two can enter the first new-size sample window ([resolution.ts:192](/Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:192)). This is bounded, but the resize test runs the post-resize simulation with a fresh in-flight queue ([resolution.test.ts:360](/Users/yanfengliu/worktrees/venice-life/test/resolution.test.ts:360)). Tagging measurements by size or discarding pending results would make the “as if opened at this size” reset exact.

The immediate step-down above 16.2 ms is intact. Alternating windows above 14.5 but below 16.2 and windows at or below 14.5 will not step down, because a window at or below the ceiling clears the confirmation; under the supplied M5 measurements, those windows are on time. The resize state reset, pinned-ratio override, interval probe reset, and records match the described behavior.

I did not run tests, typechecking, builds, or visual gates, and did not verify the reported GPU measurements; those results remain unconfirmed in this review.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F2 | Codex, material: a lone window just over the ceiling, read as the first window after a change of ratio, still taught the governor its share of the cost that follows the pixels. After a step up from 1.5 to 1.75 on a GPU whose cost hardly follows them, it learned about 0.84 to 0.86 where 0.03 holds, so ratio 2 (11.6 ms) was predicted at about 14.5 ms and the view stayed at 1.75. The new tests did not put such a window after a step. | Accepted. It is the same class as the defect being fixed (a lone window that is on time softening the view for good), by a second path. The code before this change did worse in that case: it stepped down to 1.5 and blocked the step up. | `6df34ceae4608535ed17214c0795263b1edc67ab63a31c2a76e8ee7da6b2763d`: a lone window teaches nothing, and the share is measured from the next window. The new test in `test/resolution.test.ts` slides five slow frames, every one on time, across the three windows after a step up and expects ratio 2 at every offset. It failed at offset 4 before the repair, and fails again if a lone window is learned from. |
| F3 | Codex, minor: a resize that keeps the ratio can let up to two timer results from the old size into the first window at the new size. The timer holds up to eight results in flight and tags them by ratio only; the governor leaves six unjudged. | Noted, not repaired. It is at most 2 of the 24 frames a window judges, only after a resize that keeps the ratio, where the old size's cost is close to the new one's. The governor judges the window's slowest tenth, so two stray frames move the judgement only when they are among its three slowest. | None. Tagging results with the size, or dropping those in flight at a resize, would make the restart exact. |

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

## Round outcome

REQUEST_CHANGES for F2, which is repaired in `6df34ce`; F3 is recorded above. The repair is checked by one lane in round 3.
