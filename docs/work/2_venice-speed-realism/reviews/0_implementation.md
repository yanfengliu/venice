# Review 0: implementation

## Target

- Reviewed revision: `7ff584ab431f4a001a84cb94595e46dc8a28c6e8b1cdeeffdc14f908ad09c131` (venice-fast-real)
- Scope: the changes of work unit 2 from `main` (`107b3ceabb53d218258738c2995fce51dcfb82755e11e4218fc91cb4f7db9bce`) to that revision, read by the reviewers from the repository with `git diff main..HEAD` (the generated `public/data/*.json` left out), with the whole tree to read around them. One question: does the change solve its intended problem (slow loading, slow rendering, not realistic enough) without side effects or regressions?

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **claude** (ABSTAIN): effort=max · cost=$0.0000 · notes: result is_error=true (success); expected 1 model in modelUsage, got 0 (none)
- **codex** (KEEP): model `gpt-6-luna` · effort=max
- Why the Claude lane abstained: the CLI answered `Not logged in · Please run /login` before any model call. Renewing that login is the owner's to do, so the lane is missing from this round and, as the review runbook says for an expired login, the round stands on the remaining reviewer.
- Codex read the repository. As the prompt asked, it ran no tests, builds, browser checks or GPU gates, so the timing, frame-rate and sharpness criteria are outside what it could confirm.
- An earlier attempt at this round produced no report and is not a round of its own: with the diff attached to the prompt (3.78 MB, two generated data files being single lines of about 650 KB), both CLIs refused the input (Claude: `Prompt is too long`; Codex: `Input exceeds the maximum length of 1048576 characters`). This run left the diff out and told the reviewers how to read it from the repository.

## Reports

### claude (ABSTAIN)

Abstained: result is_error=true (success); expected 1 model in modelUsage, got 0 (none).

### codex (KEEP)

REQUEST_CHANGES

- **Material — `src/app/main.ts:115-118`, `src/app/main.ts:622` (unchanged):** If a staged world build rejects, `start()` has no catch at its launch point. The same applies to later warm-up and GPU awaits at `src/app/main.ts:525-536`. The loading card stays on its previous progress message, `ready` remains false, and no failure message appears. Only asset loading has an error handler (`src/app/main.ts:101-107`).

- **Material — `tools/visual/load.mjs:198-208`:** The gate compares medians across runs for first-frame time, longest task, and longest frame. With the default three runs, one run containing a 1,200 ms task and two runs below 100 ms produces a passing median despite the plan’s “no task exceeds 1.0 s” criterion. A single run exceeding the first-frame or frame limit can be hidden the same way.

The revised performance workload floor appears consistent with the culling change: it checks at least 1,200 people accounted for and a drawn-people floor for each view (`tools/visual/sweep.mjs:166-168,263-268`).

I did not run tests, builds, browser checks, or GPU gates. The commit history records the full test suite passing, but no load or frame-rate gate result is recorded. I therefore could not verify the timing, FPS, resolution-floor, or visual acceptance criteria.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F0 | Codex, first bullet: a start-up that fails after the assets are in leaves the loading card on its last progress line, with no message. | Accepted. The staged start-up of this work unit added several awaited steps and none of them reported a failure; a frozen card reads as a slow load. | Repaired in `2eb2d8c630f567b6222d8b7d09aceb974adb296eb7e87b07287c82800ce67faa`: `start()` has a catch that puts the reason on the card. `tools/visual/controls.mjs` opens the page three more times with one step made to fail from outside and reads the card. The third case found a second defect of the same class in the old asset path (late progress wrote over the failure message), repaired in the same revision. Checked in round 1. |
| F1 | Codex, second bullet: the load gate compared medians with its limits, so one run over a limit passed beside two clean ones. | Accepted. The criterion is that no task and no frame exceeds its limit, and a load that is slow one time in three is a slow load. | Repaired in the same revision: the verdict is in `tools/visual/load-verdict.ts`, every run must meet every limit and a run that measured nothing fails; `test/load-gate.test.ts` holds it. Checked in round 1. |

Codex's last paragraph is not a finding against the change: no load or frame-rate gate result is recorded because none has been taken on the final code. Another session was rendering on the machine during this work and the owner asked that timings wait for a quiet machine; the plan carries those criteria as open.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

On the repair `2eb2d8c630f567b6222d8b7d09aceb974adb296eb7e87b07287c82800ce67faa`: `npm run typecheck` passes; `test/load-gate.test.ts` passes (5 tests); the controls gate passes 25 of 25 on the production build. Proved red: with the catch taken off `start()` again the two new start-up cases fail the gate, and before the progress guard was added the asset case failed it. Not run on the repair: the full test suite (run on the merged tree before it reaches main), the load gate and the frame-rate gate.

## Round outcome

One reviewer reported, one lane was unavailable. Two material findings, both accepted and repaired; the repairs change behaviour, so one lane checks them in round 1. Open after this round: the timing criteria of the work unit, which no reviewer could check and which wait for a quiet machine.
