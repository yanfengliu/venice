# Review 1: implementation

## Target

- Reviewed revision: `886787f50bc0918dacdb1002cf610e0f97d99b60aa33c94af1eb264aca07e2e1` (venice-life)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### codex (KEEP)

REQUEST_CHANGES

**Material — overlapping footprints can bypass both the join check and its regression test.** The depth lookups return the first containing building’s depth ([streets.ts:1221](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:1221), [walk-buildings.ts:71](/Users/yanfengliu/worktrees/venice-life/test/helpers/walk-buildings.ts:71)). If a point is 0.4 m inside one footprint and 3 m inside an overlapping footprint, the reported depth is 0.4 m. The join can treat that segment as clear at its 1 m threshold, and the test helper can miss the deeper penetration at its 1.5 m threshold. Since pairs are tried in distance order, a falsely clear nearer pair could be chosen before a genuinely clear one ([streets.ts:1967](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:1967), [streets.ts:1983](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:1983)). The building generator checks overlap among courtyard holes, then emits footprints without a general outer-footprint overlap check ([buildings.ts:342](/Users/yanfengliu/worktrees/venice-life/tools/osm/buildings.ts:342), [buildings.ts:389](/Users/yanfengliu/worktrees/venice-life/tools/osm/buildings.ts:389)). This leaves a route through a building possible and lets the measure undercount it.

The grid covers each footprint’s bounding-box cells, and the containment check excludes courtyard holes ([streets.ts:1191](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:1191), [streets.ts:102](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:102)). The two-pass control otherwise behaves as intended: it shares `bankOk`, adds elbow nodes only after success, and stops before the fallback pass when the first pass succeeds ([streets.ts:1968](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:1968), [streets.ts:1997](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:1997), [streets.ts:2010](/Users/yanfengliu/worktrees/venice-life/tools/osm/streets.ts:2010)).

The sweep change looks fair. The app steps the simulation, updates the people layer, and draws synchronously in its animation-frame callback ([main.ts:564](/Users/yanfengliu/worktrees/venice-life/src/app/main.ts:564), [main.ts:610](/Users/yanfengliu/worktrees/venice-life/src/app/main.ts:610)); the sweep reads both counts together in its own callback. I see no callback interleaving that would make the equality flaky. The added `peopleOnStreet` count is read-only; `isOnStreet` only checks person state and flags ([main.ts:390](/Users/yanfengliu/worktrees/venice-life/src/app/main.ts:390), [people.ts:128](/Users/yanfengliu/worktrees/venice-life/src/sim/people/people.ts:128)). The 900 floor is 17% below the recorded 1,085 midday crowd, compared with the old floor’s 29% gap; the active-person, per-view draw, and boat workload floors remain ([sweep.mjs:175](/Users/yanfengliu/worktrees/venice-life/tools/visual/sweep.mjs:175), [sweep.mjs:193](/Users/yanfengliu/worktrees/venice-life/tools/visual/sweep.mjs:193), [sweep.mjs:274](/Users/yanfengliu/worktrees/venice-life/tools/visual/sweep.mjs:274)).

I could not verify whether the committed geometry has an overlapping footprint at a current bridge-join candidate. I did not run tests, a build, the browser, or the visual sweep, as requested.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F1 | Codex, material: the join's depth lookup and the test helper's copy of it take the first footprint that contains a point. A point 0.4 m inside one footprint and 3 m inside an overlapping one passes as nearly outside, so a link through a building can be taken as clear, and the measure can undercount it. | **Accepted.** True of both copies, and the builder does not prevent overlapping footprints. | Repaired in `f5facfd407b94cdbccd3636bd1b51dea23daa0067223204a78dc80885aaadf9a`.<br>**The fix.** One function, `tools/osm/lib/footprint-depth.ts`, takes the deepest of every footprint containing the point. `test/footprint-depth.test.ts` covers overlap in both orders, courtyards and footprints spanning several grid cells.<br>**Red proof.** With the first-hit rule put back, the overlap case fails (0.4 against 3).<br>**Effect on the data.** None: the regenerated data was byte for byte the same, since no join candidate lay where footprints overlap. On the same data the corrected measure counts 3.5 m more, and the pin moved with it.<br>**Later.** The builder stopped using the function when the join repair was held back (below). The measure in `test/helpers/walk-buildings.ts` still uses it. |

The report's other conclusions:
- The join's two passes behave as intended.
- The grid covers each footprint's cells.
- The sweep's new equality cannot flake: the app and the sweep each read in one animation-frame callback.
- `peopleOnStreet` only reads.
- The floor of 900 with the other workload floors is a fair replacement for 1,200.

These need no action.

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

**Checks on the repair.** `npm run typecheck` passed, as did the walking-network, depth and repo tests. `npm run data:build` reproduced the committed data.

**The full suite failed on the reviewed revision.** The reviewed revision was `886787f`, whose data carries the F0 repair, and four checks failed:
- **The 24-hour marine test locks up on seed 53 for 8,288 s.** The lock-up scanner finds the gondola wedge already recorded for R2: gondolas v32 and v40 docked at the rio mouth by node 230 (zone 256), from 10:30 to 12:50. That is the same site and hours as seeds 23 and 27 in R1's boat study.
- **R17 finds one lurching walker.** Its single tick catches a walker coming down a bridge's steps whose drawn figure lurches 0.76 m in a quarter of the tick. Over 120 ticks from the same start, such walker-ticks number:
  - 163 on `main`;
  - 21 on the revision round 0 reviewed;
  - 32 on the repair.
- **F24's expected person is wrong at one Rialto pixel.** The check expects the frontmost person by the rest-pose mesh. The picker poses the figures as the GPU does. Person 1108's swinging limb is drawn in front of person 153's hip, and the rest-pose ray never touches 1108.
- **The soak timed out at 240 s** against its 180 s limit, with the machine at a load of 24 to 68 from other sessions.

Each is a class `main` already has, which the repair's regenerated walks moved into one of the sampled checks.

## Round outcome

One material finding, F1, accepted and closed by a shared measure with a unit test. The reviewer judged the sweep's crowd check a fair replacement for the old floor.

After the round, the F0 repair was held back to R2 in `40ba17546e01e920955645a7de6e8dce6de5e2ca8bec31f4ecf4620c257b707f`. It cannot land until those classes are gone: the boat lock-ups first, then R17's single-tick sample and F24's rest-pose expectation. So R1 keeps the reviewed builder and data (round 0's F0 stays open), and gains:
- the corrected comment on the join;
- the measure;
- the ratchet, pinned on the reviewed data: 17,952 m on 1,476 edges. Duplicating the walkable edge that runs deepest inside a building fails it.

R2 lands the repair after its lock-up fix. Round 1's check of the two-pass join applies to that repair, which is unchanged except for the deepest-footprint measure.
