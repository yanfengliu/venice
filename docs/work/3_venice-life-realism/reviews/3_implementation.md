# Review 3: implementation

## Target

- Reviewed revision: `7d0122e9602db93e67d98160cd8747808293fbc607a8375e50275387102a6f9f` (venice-life)
- Scope: diff against `6f47687`

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### codex (KEEP)

APPROVE

**Findings: none.**

`moveTo` saves the pre-change ratio and cost and carries the existing share forward; the frame guard skips stale results and settling frames. After a lone window, the next complete valid judgement can therefore learn from the pre-change cost and a post-change cost. `overCeiling` makes a second consecutive window above the ceiling non-lone, so `moved` is deferred for at most one judged window, though it can remain pending longer if no valid window arrives. ([resolution.ts:174-182](</Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:174>), [resolution.ts:192-203](</Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:192>), outside the changed hunks.)

The repair leaves the step-up trial and failure-block path intact: lone windows still age `up` as before, and a confirmed step-down still sets `block`. The earlier retry test is unchanged. ([resolution.ts:224-256](</Users/yanfengliu/worktrees/venice-life/src/render/resolution.ts:224>), [resolution.test.ts:187-205](</Users/yanfengliu/worktrees/venice-life/test/resolution.test.ts:187>))

The new test slides five 14.8 ms frames across three window periods after the step to 1.75 and requires recovery to ratio 2. Its offset 4 case puts three lagged frames in the first judged sample window after settling, reproducing F2’s bad-share path; the old behavior would not satisfy the final ratio assertion. ([resolution.test.ts:352-370](</Users/yanfengliu/worktrees/venice-life/test/resolution.test.ts:352>))

I did not run tests, typechecking, builds, renders, or mutations, as requested. The reported test and mutation results, and any gates still running, remain unverified by this review.

## Findings and disposition

No findings. This round checked only the repair of round 2's F2 (`6df34ceae4608535ed17214c0795263b1edc67ab63a31c2a76e8ee7da6b2763d`) and its test. Round 2's F3 stays noted, as recorded there.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

## Round outcome

APPROVE: F2 is resolved without side effects, and the new test reproduces its path (offset 4).
