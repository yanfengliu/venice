# Review 2: implementation

## Target

- Reviewed revision: `9364cca0cfd14493a7e64db2841f6d5abd54136a82bfafbf1f409dcbabe7cd50` (venice-fast-real)
- Scope: three realism changes made after the revision round 0 read, which rounds 0 and 1 do not cover, each read by the reviewer from the repository with `git show <commit>` (the generated `public/data/*.json` left out): `ab6552c` (the outline of reflections in the water), `6ac4a45` (domes only where the map marks a cupola) and `2681017` (churches as halls of bare brick with tall windows). One question: do these changes do what they say without side effects or regressions?

## Reviewers and coverage

- Tree mutation audit: PASS (git status and git diff HEAD unchanged)
- **codex** (KEEP): model `gpt-6-luna` · effort=max
- One lane: the Claude lane was unavailable, as in round 0 (the CLI is not logged in). Codex read the repository and, as asked, ran no tests, build or browser; it could not judge pixels.
- The report below is as written, except that the absolute paths of the reviewed checkout in its links were shortened to paths relative to this record.

## Reports

### codex (KEEP)

APPROVE

- **Minor** — The church test does not hold the full stated window style: it checks pane placement and height ([churches.test.ts:99](../../../../test/churches.test.ts:99)), but not the arched outline or brick color. Flat topped panes and ordinary wall pigment could pass. The current renderer does emit the round fan and brick tint ([buildings.ts:626](../../../../src/render/static/buildings.ts:626), [buildings.ts:850](../../../../src/render/static/buildings.ts:850)); this is a test gap, not an implementation defect I found.

The water change uses the stricter wall weight for daylight and blends back to the prior `arch` weight at full night. The shared water shader’s `uDay` uniform is updated in the same material ([water.ts:332](../../../../src/render/static/water.ts:332), [water.ts:750](../../../../src/render/static/water.ts:750)).

Cupola selection sorts by radius and coordinates before deduplication, then attaches cupolas only when their centers are inside the building and outside its courtyards ([buildings.ts:59](../../../../tools/osm/buildings.ts:59), [buildings.ts:81](../../../../tools/osm/buildings.ts:81)). `widestSpot` uses an inside-checked radius and bounded grid passes. A summary of the generated building records showed no mapped dome center inside multiple church footprints.

I found no simulation or UI consumer of `BuildingData.roof`. The layout assembler passes building records through ([layout-from.ts:7](../../../../src/shared/layout-from.ts:7)); the existing roof mesh gate requires actual slope geometry for buildings marked `pitched`, `hip`, or `dome` ([roof-mesh.test.ts:298](../../../../test/roof-mesh.test.ts:298)).

I could not check GPU output or pixels. I did not run tests, a build, or a browser.

## Findings and disposition

| ID | Finding | Disposition and reason | Repair or follow-up |
|---|---|---|---|
| F2 | Codex, minor: the church test holds where the windows are and how high, not that their heads are round or that the walls are brick; a flat-topped pane or ordinary wall pigment could pass. | Accepted. A test gap, not a defect in what is drawn. | Closed in `14c30d22c41fc38e9b17658f73de0445d59a3b0ff094c380492d758f83dbcac8`: `test/churches.test.ts` now requires the glass to step in through at least three heights above the springing line with only a sliver at the crown, and every wall vertex under the eaves to be red-brown. A flat-topped window and cream walls, put back on purpose, each fail it. Test only, so no further round. |

## Verification

Pre/post `git --no-optional-locks status --porcelain` and `git diff HEAD` matched with zero mutations.

On the reviewed revision: `npm run typecheck`, `npm test` (20 files, 230 tests), `npm run build` and `npm run audit` pass. On the test repair: `test/churches.test.ts` passes (3 tests) and eleven deliberate breakages of the church walls each fail it. The pixels of all three changes were inspected in captures. Not run: the load gate and the frame-rate gate.

## Round outcome

Approved, with one minor finding accepted and closed. No material finding is open from the three rounds. The timing criteria of the work unit remain to be measured on a quiet machine.
