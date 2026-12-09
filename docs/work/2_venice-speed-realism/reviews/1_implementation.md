# Review 1: implementation

## Target

- Reviewed revision: `3da070469b21ca56014513f00ffa6188e6b8d4c911c450db13736202b8afc5a1` (venice-fast-real)
- Scope: the repairs of round 0's findings F0 and F1, as the diff from the revision round 0 reviewed (`7ff584ab431f4a001a84cb94595e46dc8a28c6e8b1cdeeffdc14f908ad09c131`) to this one: the repair commit `2eb2d8c630f567b6222d8b7d09aceb974adb296eb7e87b07287c82800ce67faa` and the commit that completed the round 0 record. One question: do the repairs resolve F0 and F1 without side effects, and do the added checks hold the two defect classes?

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max
- One lane by design: a repair check takes one reviewer, and the Claude lane was unavailable in round 0 (the CLI is not logged in). Codex read the diff and the repository and, as asked, ran nothing.
- The report below is as written, except that the absolute paths of the reviewed checkout in its links were shortened to paths relative to this record.

## Reports

### codex (KEEP)

APPROVE

Findings: None. The startup catch covers failures along `start()` and keeps the reason on the loading card; late asset progress cannot overwrite it ([main.ts:49](../../../../src/app/main.ts:49), [main.ts:636](../../../../src/app/main.ts:636)). The controls check injects failures at two startup stages and aborts a layout asset, then checks the visible card and failure text ([controls.mjs:405](../../../../tools/visual/controls.mjs:405)). The load verdict fails any run that exceeds any limit or lacks a measurement, and the tests cover the median-hiding case and missing values ([load-verdict.ts:45](../../../../tools/visual/load-verdict.ts:45), [load-gate.test.ts:22](../../../../test/load-gate.test.ts:22)). The repair commit records red checks for the startup regressions; I did not rerun them.

I could not independently verify runtime behavior: as requested, I did not run tests, a build, a browser, or the load gate.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F0 | Round 0's finding (a failed start-up was never shown): Codex reports it resolved. | Closed. | None. |
| F1 | Round 0's finding (the load gate hid a failing run behind a median): Codex reports it resolved. | Closed. | None. |

No new finding.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

Nothing further was run for this round: the checks on the repair are listed in round 0's record. The reviewer ran nothing, as asked.

## Round outcome

Approved. No material finding remains from the review of this work unit's code. Later commits (domes that follow the map, the reflection outline, church walls) were made after the revision reviewed in round 0 and are not covered by either round: each carries its own whole-class test, and they were inspected in captures. The timing criteria remain to be measured on a quiet machine.
