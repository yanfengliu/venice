# AGENTS.md — venice

## What this is

A browser simulation of historic Venice (Centro Storico, Giudecca, San Giorgio Maggiore, Tronchetto, Santa Lucia and the surrounding lagoon): real geometry from OpenStreetMap, and one deterministic simulation of lagoon tides and Acqua Alta, MOSE flood barriers, hydrodynamics and wake physics (moto ondoso), marine traffic (ACTV vaporetti, gondolas, traghetti, water taxis, cargo barges, refuse and emergency launches), pedestrian movement over calli, campi and bridges, human discrete-choice behavior, last-mile handcart logistics, businesses, pricing and the Venetian municipal economy, drawn in 3D. The plan, its scope and its acceptance criteria are in [the work unit](docs/work/0_venice-simulation/plan.md).

Non-goals: live ACTV timetables or live tide telemetry, trademarked brand logos, satellite imagery or photorealism, save files, multiplayer, a mobile layout, deployment.

Stack: Vite + TypeScript (strict, erasable syntax only) + three.js; Vitest for the simulation; Playwright driving headless Chromium on the GPU for anything visual. Desktop browser, one canvas, and the first screen is living Venice.

<!-- FLEET-CANON:BEGIN sha=242eea18212b generated from ../fleet/FLEET.md by `npm run sync-canon` — do not edit inside this block; this repo's own rules go in docs/policies/local-rules.md -->
## Fleet constitution

Shared rules for every repo under `github/`, kept in `../fleet/FLEET.md`; `../fleet/` is fleet's checkout beside this repo's primary checkout. Where a rule gives its reason, use the reason to judge cases the rule does not name; each `[Rn]`'s history is in `../fleet/docs/canon-rationale.md`. This repo's `docs/policies/local-rules.md` may add rules but cannot change these permissions or limits. [R13]

The main agent owns delivery and may implement directly. Use subagents when bounded, independent work or independent judgment materially improves speed or quality; keep small or tightly coupled work with one agent (owner directive, 2026-11-07). [R2, R3]

The designated coordinator reads `../fleet/docs/skills/coordinator.md` before planning and after each compaction, and any agent reads that file's "Delegate" section before delegating. Before these kinds of work, read the matching section of `../fleet/docs/work-rules.md`: standing loops and unattended runs; editing skills, agent instructions or rules; handing off or stopping mid-task.

### Permissions

- Commit and push directly to `main` without asking. Force-pushing and rewriting history (they destroy history), and deploying and publishing (they reach other people), need the owner's OK. [R14]
- Ask before a major architecture or product change, a new major dependency, a change to a persistent format or a security boundary, or any other consequential action outside this machine, such as posting or sending something. [R8]
- Change fleet rules (FLEET.md, fleet skills and runbooks, agent memory) or add a rule to a repo's `docs/policies/local-rules.md` only when the owner asks, because the owner sets policy. You may add a proposal with its evidence to `../fleet/canon-candidates.md`, but not edit its entries. [R8]

### Sharing the machine

- Do all work in every repo directly on `main` in the primary checkout, including delegated work (owner directive, 2026-12-11). Do not create or use side branches or linked worktrees. Claude, Codex and Antigravity sessions share this checkout. Check the branch, index and working tree before starting or resuming. Coordinate overlapping edits and commit only your changes. Never revert, overwrite or delete changes you did not make. [R7]
- Done means verified, committed on `main` and pushed. Check the result yourself and inspect outgoing commits before pushing so you do not publish another session's unfinished work. Report where any unpublished work remains. [R14]

### Doing the work

- Commit early and often in small, coherent, single-purpose units (owner directives, 2026-11-25 and 2026-12-14), after each step that works and at every stopping point, never batching multiple steps or features into one commit, so every commit is easy to review and bisect and work is not lost if a session ends without warning. Every code commit on `main` must keep the tree working and pass fast relevant checks (say in the message which heavy gates were skipped); the repo's full gates must pass on the tree you push or deliver. Docs-only changes need content checks and any gate the repo names for docs, not runtime tests or CI waits. [R14]
- Prefer deterministic verification over code review (owner directive, 2026-11-27): encode invariants in automated tests, types, round-trips and real-runtime gates so bad code cannot pass, rather than relying on reviewers to catch it by eye. Key checks on what is required so an empty or hand-maintained list cannot pass silently, and derive full commit SHAs with `git rev-parse`, never from memory. Check the thing that should have changed (the file, the page, the number), not just the exit code or a tool's report: both can pass over a defect. Retest a blocker you inherit before repeating it. Never weaken a test or hide a failure to get green. [R9]
- Support desktop only unless the owner or product requirements specify another platform. Inspect visual and interactive work at full resolution through real controls, from fixed and random views, because passing tests say nothing about pixels. Run headless unless a visible window is needed. [R16]
- Slowness on the critical path, such as a gate rendering on the CPU of a machine with a GPU, is a defect to fix. [R22]
- After pushing code, follow CI to the end; read a failed job's steps before blaming the code, since a billing limit fails jobs before any step runs. [R15]
- If a fix fails twice for one reason, rethink it. After five real repair attempts at one distinct root-cause defect, whatever the approach and counting earlier sessions, stop and report, unless the owner set another limit (docs-only record corrections do not count against the cap); for a problem that keeps winning, run the search in `../fleet/docs/skills/hard-problem.md`. Stop when the task's criteria are met; do not invent follow-up work. [R11]
- For substantial or high-risk changes, use independent review when available. Keep reviews bounded (owner directive, 2026-12-06): check whether the change solves its intended problem without side effects, catch architecture, risk and gate gaps, and ship when it does; never expand into unbounded review rounds. High-risk includes persistence and migrations, security and auth, concurrency, money, supply chain, and code changes in another repo. Review the exact revision against the task's criteria, and report if unavailable. Fix material findings, add a deterministic test for any real missed defect class, and check those fixes once without widening scope; note minor ones instead of another round. `../fleet/docs/skills/multi-cli-review.md` provides the review mechanics. [R10]
- A defect the owner reports gets a test for its whole class and an entry in `docs/learning/defect-register.md`, because a fix without a check tends to come back. [R17]
- Sessions run long: take new requests in the same session, and never hand off to a new session to shed context. Split work expected to need more than about 200k tokens of context into milestones, each landed as small commits on `main`. [R6]

### Records, sized to the work

- Read `docs/learning/lessons.md` at session start; it lists this repo's known traps, and its header says how to add one. [R18]
- No devlog (`docs/devlog/`; delete retired devlogs rather than keeping stale ones on disk, since Git retains their history); write outcome-first commit messages on main so `git log --first-parent` is the history (owner directive, 2026-11-28). Put local why in tests and code comments; keep cross-cutting architectural choices and tried dead ends in a live-edited section of `docs/design/` (edited or deleted in place when superseded, never append-only). Work spanning sessions, multiple writers, or independent review keeps its plan and reviews in `docs/work/` (`../fleet/docs/work-docs.md`); other work needs none. [R24]
- Raw output (logs, captures, screenshots) stays in ignored folders. Never commit a binary over 512 KiB or any file over 1 MiB; LFS needs the owner's OK. [R23]

### Style and environment

- Plain words; one line per paragraph, no hard wrapping. A report says what changed, how it was checked (including any check skipped or failed) and what is not done. [R25]
- Node 24 is the baseline. Products pin the model IDs they call in their own repo, and nowhere else. Reviewers never hardcode CLI versions or model IDs; use the latest flagship model at highest thinking effort with fallback per `../fleet/docs/skills/multi-cli-review.md` (owner directive, 2026-11-27). Runtime model calls are allowed and paid for; make per-item calls one-shot, not agent sessions. [R28, R29]
<!-- FLEET-CANON:END -->

## Gates

`npm run typecheck` · `npm test` · `npm run build` · `npm run audit` before pushing or delivering (on intermediate code commits, run `npm run typecheck` and affected tests, noting skipped soak and audit gates in the commit message); `npm test` includes the day-long marine, pedestrian and economic soak tests, conservation laws, determinism and the tracked-file size limits. After a change to anything drawn or clicked, `npm run visual` writes full-resolution captures under `artifacts/visual/` (inspect them), measures running GPU frame rates at peak load and drives every control through real input (`tools/visual/controls.mjs`). After a change to `docs/work/`, run `node ../fleet/scripts/work-docs.mjs check --repo .` from the primary checkout.

## Invariants & boundaries

- `src/sim/` and `src/shared/` import neither three.js nor anything from the DOM, and take every random number from the simulation's seeded source and every time from its clock. The same simulation runs identically in the browser and under Vitest.
- `src/sim/behaviour/` loads nothing outside itself so discrete-choice human behavior rules stay pure and reusable.
- `src/render/` and `src/ui/` read simulation state and never write it; viewer interventions go through explicit commands on `Sim`.
- One place assembles the layout: `layoutFrom` (`src/shared/layout-from.ts`); app, tests and tools all take the layout from there.
- `public/data/*.json` is generated: change `tools/osm/` and run `npm run data:build`, never hand-edit the files. Raw extracts live in ignored `artifacts/osm-raw/`. OpenStreetMap ODbL attribution stays in the app, the README and `public/data/provenance.json`.
- `public/models/` is generated by `tools/models/` (11 original MIT Venetian models in `tools/models/original/`); `public/models/CREDITS.md` keeps full attribution. Never fetch or commit Polyfork source `.mjs` modules.
- Relative imports carry explicit `.ts` extensions, and TypeScript uses erasable syntax only (no enums, namespaces or parameter properties) so Node 24 runs tools and simulation directly.
- Tunable simulation parameters live in `src/sim/config.ts`, not scattered across systems.

## Conventions

- `docs/work/0_venice-simulation/plan.md` is the status record; `git log --first-parent` is history; `docs/learning/lessons.md` is read at session start.
- Raw output (raw OSM extracts, captures, logs) stays under ignored `artifacts/`. Each visual run prunes older images to keep at most the newest 100 images while keeping the current run whole (`tools/visual/prune.ts`).
