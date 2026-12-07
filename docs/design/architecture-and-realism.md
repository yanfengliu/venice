# Venice Game Design, Simulation Architecture & Visual Realism Spec

Live-edited canonical design document for `venice` (R24). Edit or delete sections in place when superseded; never append chronologically.

## 1. Concrete game design

Venice is a live, desktop 3D city-scale civic and logistics simulation set on real OpenStreetMap geometry of historic Venice (`Centro Storico`, `Giudecca`, `San Giorgio Maggiore`, `Tronchetto`, `Santa Lucia` and the surrounding lagoon). Opening the app drops the player directly onto living Venice at midday with zero splash screens or modal walls.

**Core player loop.** Observe real urban rhythms from sweeping Canaletto viewpoints down to 18 m street-level close-ups, inspect or follow any individual vessel, pedestrian, porter, or business, and intervene with municipal levers: weather & Adriatic tide surges, MOSE flood barriers (`auto` / `raised` / `lowered`), day-tripper Access Fee (`€0–€20`), ACTV vaporetto headway (`peak` / `normal` / `reduced`), Polizia Locale wake-speed enforcement (`standard` / `strict`), and Grand Canal Regatta closures. Every lever feeds back measurably through physical hydrodynamics, crowd discrete choice, cargo handcart supply chains, business P&L, and the municipal treasury.

**Visual identity pillars.** Not photorealism and not blocky toy plastic: warm Canaletto painterly realism with crisp architectural silhouettes, real shimmering canal reflections of palazzi and lanterns, weathered Istrian stone and terracotta plaster with lagoon waterline patina, varied human crowds with real articulated silhouettes and walk cycles, and distinct Venetian vessels and street furniture authored to one cohesive craft standard in `../3d-maker`.

**Strict scope exclusions (preventing fluff).** No live ACTV/tide APIs, no trademarked logos, no building interiors, no save/load slots, no multiplayer, no mobile layout, no deployment pipeline, and no speculative features outside the active milestone in `docs/work/`.

## 2. Simulation architecture & multi-rate lesson

**Why `1 Hz` movement simulation was a design mistake (tried dead end).** Stage 0 simulated all systems at one shared fixed step (`CONFIG.dt = 1 s`) so five 24-hour soak tests (`86,400` ticks each) finished in ~3 minutes. At `1 Hz`, a pedestrian moves `1.8 m` horizontally and climbs `1.7 m` vertically onto a steep Venetian arch in one tick, and a water taxi moves `7 m` while turning `34°` in one tick. Reconstructing clean 60 Hz motion from `1 Hz` endpoints forced thousands of lines of brittle render-time patches (`PeopleLayer` 5-knot splines, horizontal abutment freezes, `bridgeDeckFloorZ` clamps, and `VesselLayer` linear-chord overlap workarounds) where fixing one invariant repeatedly broke another.

**Target multi-rate architecture (Work Unit 1 M4 & all future simulations).** Decouple movement physics from strategic decision/economy ticks inside `Sim.step()` while keeping 100% determinism and zero Three.js/DOM imports in `src/sim/`:

- **Fast movement sub-step (`dtMove = 0.1 s`, `10 Hz`):** marine hull advancement, steering, swept OBB avoidance, berth/docking glides, pedestrian path progression along calli/bridges/passerelle, and bridge-step elevation. At `10 Hz`, maximum pedestrian step is `0.15 m` (smaller than a single bridge step) and maximum taxi turn is `3.4°` (`0.7 m`), eliminating knot-spline reconstruction and mid-tick hull clipping by construction.
- **Slow strategic/economic step (`dtSlow = 1.0 s`, `1 Hz`):** harmonic tide & MOSE hydraulics, discrete-choice destination/mode selection (`src/sim/behaviour/`), business pricing/inventory/P&L, municipal treasury, and cargo order dispatch.
- **Fast soak execution:** 24-hour conservation/economy tests keep deterministic replay speed by profiling spatial grids and skipping per-substep string/map allocations so full `npm test` remains fast.

## 3. Four-point Three.js realism overhaul

Each major point lands independently in order, followed by full gates (`typecheck`, `test`, `build`, `audit`), full 2560×1440 Metal GPU sweeps (`npm run visual`), 18–58 m street-level close-ups (`npm run visual:closeups`), direct visual inspection via `read_file`, and a before/after visual update for owner comparison before moving to the next point.

**Performance budget & honest frame counter.** Peak midday workload (`~2,100` people, `81` vessels at `1920×1080` on Apple Metal GPU) must hold `>= 45 fps` at `1×` and `>= 20 fps` at `60×`, with zero software rendering and zero console errors. Multi-pass rendering increments `renderer.info.render.frame` multiple times per frame; `window.__venice.renderInfo().frame` must report a true 1-per-`requestAnimationFrame` counter so `sweep.mjs` FPS numbers are never inflated.

| Point | Target files | Concrete visual upgrades | Verification & budget |
|---|---|---|---|
| **Point 1: Water & Planar Reflections** | `src/render/static/water.ts`, `src/render/world.ts`, `src/app/main.ts` | Half-resolution (`0.5×`) reflected planar render target mirroring palazzi, landmarks, bridges, lanterns, sky and vessels onto the lagoon water plane (`y = tide.lagoonLevelM`), perturbed by dual-scale FBM capillary wave normals, physical Schlick Fresnel grazing blend, canal-depth absorption + shore contact foam, and true 1-per-frame `renderedFrames` counter. | Real inverted reflections visible on Grand Canal, Bacino and rii in day/dusk/night captures and `08-vaporetto-and-water` / `10-palazzo-waterline` close-ups; `>= 45 fps @ 1×`. |
| **Point 2: Full PBR Architecture & Relief** | `src/render/textures.ts`, `src/render/static/buildings.ts`, `src/render/static/ground.ts`, `src/render/static/bridges.ts` | Upgrade matte architectural materials from `MeshLambertMaterial` to PBR (`MeshStandardMaterial` with `normalMap`, `roughnessMap`, subtle `envMap` via baked Venetian PMREM), per-building world-space weathering shader injection (waterline algae/tide-mark band, eaves/under-cornice AO, stucco mottling, wet-stone darkening near tide), recessed window/shutter specular contrast, and crisp roof-eave overhang + cornice trim relief so 18 m close-ups read as masonry rather than flat wallpaper. | Inspected at 18–46 m (`10-palazzo-waterline`, `01-bridge-paglia`, `05-cafe-san-marco`, `06-market-rialto`) and 2560×1440 day/dusk/night; zero Z-fighting, `>= 45 fps @ 1×`. |
| **Point 3: Lighting, CSM, SSAO, AgX & Bloom** | `src/render/stage.ts`, `src/app/main.ts` | Replace single 2048 shadow frustum with 3-cascade directional shadows (`CSM`) for crisp street-level shadows alongside wide lagoon coverage; switch `ACESFilmicToneMapping` to `AgXToneMapping` for richer sunlit ochre/terracotta without blown highlights; add stencil-safe depth-buffer SSAO for palazzo-to-paving and bridge-arch contact darkening; add physically grounded aerial haze + subtle thresholded nocturnal bloom on warm Venetian lanterns and palazzo windows. | Crisp contact shadows under bridges/cafés/people at 18 m, zero shadow acne or water-stencil corruption, warm lantern halation at night without daytime glare; `>= 45 fps @ 1×`. |
| **Point 4: `3d-maker` + PolyFork People & Venetian Models** | `../3d-maker` (`../../worktrees/3d-maker-venice`), `tools/models/`, `public/models/`, `src/render/models/library.ts`, `src/render/dynamic/people-layer.ts`, `src/render/dynamic/vessel-layer.ts`, `src/render/static/street-life.ts`, `src/render/static/props.ts` | Replace the single placeholder block pedestrian and flat props with 12+ distinct civilian silhouettes (`3d-maker` authored characters + free PolyFork CC BY 4.0 characters) animated via `3d-maker/dist/motions/humanoid-motions.bin` (85 CC0 motions: varied walk/stroll/hurry/idle/push-cart cycles); reuse existing Venetian/market/café/marine models from `3d-maker`; author the 8 missing Venice-specific models into `../3d-maker` meeting its full craft/verification bar; compile compact quantized assets under `public/models/` (`< 512 KiB` per binary, `< 1 MiB` per file) with full MIT / CC0 / CC BY 4.0 attribution in `public/models/CREDITS.md`. | `07-people-and-porter`, `05-cafe-san-marco`, `06-market-rialto`, `08-vaporetto-and-water`, `09-gondola-and-rio`, `12-wellhead-campo`, `13-trains-santa-lucia` all show varied, grounded `3d-maker` models; `test/repo.test.ts` size/license gates pass; `>= 45 fps @ 1×`. |

## 4. `3d-maker` & PolyFork asset reuse and authoring map

Every asset reuses `/Users/yanfengliu/github/3d-maker` (`901` catalog models, `85` CC0 humanoid motions, `3,815` PolyFork CC BY 4.0 free assets) before authoring anything new. Never fetch or commit PolyFork `.mjs` source modules.

**Reused directly from `3d-maker/dist/catalog.json` (MIT) + `dist/motions/humanoid-motions.bin` (CC0 1.0):**
- **Vessels & rail:** `venetian-rowing-gondola`, `cargo-river-barge`, `jetfoil-rescue-boat`, `commuter-bullet-train`, `harbor-mooring-bollard`.
- **Rialto Market & Piazza cafés:** `fishmonger-ice-table`, `tiered-flower-stall`, `tiered-spice-stall`, `gelato-umbrella-cart`, `oak-wine-barrel-rack`, `wrought-iron-bistro-table`, `folding-teak-bistro-chair`, `rattan-bistro-table-set`, `cantilever-patio-umbrella`.
- **Campo & street furniture:** `mediterranean-olive-urn`, `terracotta-tiered-planter`, `curved-stone-garden-bench`, `slatted-teak-garden-bench`.
- **Civilian & worker crowd (12+ distinct silhouettes by role):** `vacation-tourist`, `backpacker-traveller`, `photographer-traveller`, `senior-traveller`, `family-parent-traveller`, `summer-resort-vacationer`, `luxury-first-class-guest` (tourists); `business-flyer`, `commuter-student`, `studio-painter`, `archivist-librarian`, `bicycle-florist` (residents & commuters); `hotel-bellhop-porter`, `ramp-baggage-handler` (porters); `cafe-barista`, `formal-dining-waiter`, `artisan-chef`, `maritime-harbor-captain`, `railway-conductor` (workers).

**Reused selectively from `3d-maker/dataset/polyfork/free-assets.json` (CC BY 4.0, `.glb` meshes only, credited in `public/models/CREDITS.md`):**
- Additional varied civilian silhouettes (`older-woman-with-a-basket-base`, `taverna-waiter-base`, `family-traveller-9af47e`, `traveller-92f20c`, `human-vest-shorts-base`) and `plane-tree-01be2e` for Venetian park foliage diversity.

**8 missing Venetian models to author into `/Users/yanfengliu/github/3d-maker` (via linked worktree `../../worktrees/3d-maker-venice`, following `author-3d-model/SKILL.md` and `docs/design/model-craft.md`):**
1. `venetian-vaporetto` — ACTV low-profile glazed Venetian waterbus with bow boarding deck and yellow/white livery band.
2. `venetian-water-taxi` — varnished mahogany Riva-style *motoscafo* with swept windshield and aft passenger cabin.
3. `venetian-refuse-barge` — Veritas municipal lagoon collection barge with twin waste skips and deck crane.
4. `venetian-handcart-porter` — 2-wheel aluminum/timber Venetian stair-climbing *carrello* handcart loaded with strapped produce/linen crates.
5. `venetian-street-lantern` — wrought-iron hexagonal Venetian *ferale* street lamp on cast-iron fluted post.
6. `venetian-gondolier` — rigged character in classic striped *maglia* shirt, dark trousers and ribboned straw *paglietta* boater.
7. `venetian-wellhead` — carved octagonal Istrian marble *vera da pozzo* campo wellhead with iron dome cover.
8. `venetian-bricola` — 3-pile lashed oak Venetian lagoon navigation marker cluster with top daymark.

## 5. Mandatory visual & close-up inspection discipline

Passing unit tests never proves pixels look good (R16). Every visual milestone MUST run and directly inspect via `read_file`:
1. Full 2560×1440 Metal GPU sweep across day, dusk and night (`npm run visual` — checking fixed landmarks, random angles, peak 1×/60× FPS, and 21/21 real controls).
2. All 13 street-level close-ups at 18–58 m (`npm run visual:closeups` — bridges, timber piers, San Marco cafés, Rialto market, cart-bearing porter & diverse pedestrians, vaporetto & wakes, gondola & rio, palazzo waterline, trees, wellhead, Santa Lucia trains).
3. Before/after side-by-side presentation in `venice-visual-update.md` for owner review after each major point, with rolling 100-image retention (prune strictly oldest 100 only once `>= 200` accumulate).
