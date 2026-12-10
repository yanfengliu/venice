# Review 0: implementation

## Target

- Reviewed revision: `51cef13598fe6e2fc72fcc35b369b509df43531112afe32d10c89b9b09cc80cd` (venice-life)
- Scope: full tree

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **claude** (ABSTAIN): effort=max · cost=$0.0000 · notes: result is_error=true (success); expected 1 model in modelUsage, got 0 (none)
- **codex** (KEEP): model `gpt-6-luna` · effort=max

## Reports

### claude (ABSTAIN)

Abstained: result is_error=true (success); expected 1 model in modelUsage, got 0 (none).

### codex (KEEP)

REQUEST_CHANGES

**Material — `tools/osm/streets.ts:1921-1925`.** When a bridge landing reaches fewer than 60 nodes and a street candidate is within 45 m, the direct join can add a `calle` edge even if the segment crosses a building footprint. `clearLink` checks land and low bridge slabs (`:1870-1872`), but `segmentLeavesLand` checks island and cutout polygons, not buildings (`:631-653`). The elbow fallback checks only its waypoint, not the two connecting segments (`:1936-1941`). For example, a dry candidate segment that crosses a building can be accepted and become a usable pedestrian route: unchanged `WalkNet` adds every street edge to both directions (`src/sim/city/walk-net.ts:77-80`). The bridge tests check connectivity and route lengths, not building intersections (`test/walk-net.test.ts:220-255`).

I found no separate material issue in the tide and wake calculations, the boat changes, standing-place release paths, or the shared startup sequence by reading the code. I did not run tests, a build, or the audit. I could not inspect GPU captures; the plan still marks the bridge-and-water acceptance unchecked (`docs/work/3_venice-life-realism/plan.md:48`), so I make no claim about how the pixels look.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F0 | Codex, material: the bridge-landing join in `tools/osm/streets.ts` accepts a link that crosses a building, since its land test does not test buildings and the elbow fallback tests only its waypoint. | **Accepted in part.** The finding is true of the code and of the data, and the join's own comment promised "off any building". Against `main`, 75 joined links cut through drawn buildings, adding about 840 m of walkable street more than 1.5 m inside a footprint; one link ran 42 m inside a single building. A strict rule, joining no landing through a building, would leave 37 more bridge sides as dead ends (79 became 116). That reopens the detours the owner reported, which this join exists to remove. So the join now prefers clear links and falls back to the old rule only where no clear pair lies within 45 m: 36 of the 170 joined sides. | Repaired in `8d9158b9942e2e2fdfad2540815197ff95a9683f3300b1fdcce97a27043e2534`, checked in round 1 and corrected after it (F1). **Held back to R2** in `40ba17546e01e920955645a7de6e8dce6de5e2ca8bec31f4ecf4620c257b707f` (reasons in round 1), so the finding stays open in R1.<br>**How the repaired join chooses.** It takes a pair whose link, direct or by an elbow, has no point more than 1.0 m inside a footprint, and passes through a building only where no such pair exists.<br>**The test that stays.** `test/walk-net.test.ts` pins how far walkable streets run deep inside buildings. By the corrected measure:<ul><li>17,951 m on 1,476 edges on the reviewed data, which the test pins;</li><li>17,616 m on 1,452 with the repair;</li><li>17,104 m on 1,412 on `main`.</li></ul>One more link through a building fails it.<br>**Left for later.** R2 lands the repair after its lock-up fix. The 36 links that pass through a building even with the repair, and `main`'s own 17.1 km, go to the plan as a found defect for a later milestone. |

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

**What was measured.** The figures above come from `test/helpers/walk-buildings.ts`, run on the committed data of `main`, of the reviewed revision and of the repair. A scratch build compared three versions of the join:
- unchanged: 169 sides joined, 79 short;
- strict: 134 joined, 116 short;
- preferring clear links: 170 joined, 36 of them through a building, 79 short.

**Reproducibility.** `npm run data:build` reproduces the committed data byte for byte, on the unchanged tree and on the repaired one.

**The repaired data.** Every pier anchors the same place, so `canals.json` changes only by renumbering street nodes. One business anchor moves 9.7 m. The start-up and crowd-layer pins were re-derived, because every walk changed.

**A second change, not raised by this round.** The visual sweep was run on the reviewed revision and failed its people-on-foot floor. Hiding people who are indoors (this milestone's crowd fix) left 1,085 on foot at 13:30 against a floor of 1,200. `c03a8812623a310a18077905b63ea651b0814336d1ca6ca2c7b1f56948f9bdcb` now requires the crowd layer to account for exactly the simulation's count of people out of doors, and lowers the floor to 900. Round 1 checks this change too.

## Round outcome

One material finding, accepted in part. The repair makes the bridge join keep out of buildings wherever it can; where it cannot, 36 links still pass through a building rather than leave their bridges as dead ends. Round 1 checked it, and it was then held back to R2, because its regenerated walks move the city's day into failures that pre-date it (round 1 has the evidence). R1 ships the reviewed join with a test that stops the class from growing. The Claude lane abstained: the standalone `claude` CLI on this machine reported "Not logged in", so this round had one reviewer.
