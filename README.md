# venice

A realistic 3D browser simulation of historic Venice (*Centro Storico*, Giudecca, San Giorgio Maggiore, Tronchetto, Santa Lucia and the surrounding lagoon). Real islands, canals, footbridges, ACTV piers, palazzi, landmarks and businesses come from OpenStreetMap, and one deterministic simulation runs lagoon tides and Acqua Alta, MOSE flood barriers, vessel hydrodynamics and *moto ondoso* wakes, marine traffic, pedestrian crowds, discrete-choice human behavior, last-mile handcart logistics, business inventory/pricing and the Venetian municipal economy.

## Running it

Node 24 or later.

```bash
npm ci
npm run dev
```

Open the local address Vite prints. For the production bundle, run `npm run build && npm run preview`.

URL query parameters: `t=11:30` sets clock time, `seed=7` selects the deterministic day seed, `view=san-marco` sets the initial camera preset, `speed=15` sets time acceleration, `weather=acqua-alta` sets weather (`clear`, `bora`, `scirocco`, `caigo`, `acqua-alta`), `mose=lowered` sets MOSE barriers (`auto`, `raised`, `lowered`), and `ops=0` opens with the Operations drawer closed.

## Controls

- **Camera:** Left-drag pans; right-drag (or Shift+drag) orbits and tilts; mouse wheel zooms. Keys `1`–`9` glide to Venetian camera presets (Overview, San Marco, Rialto, Salute & Bacino, Accademia, Santa Lucia, Rialto Market, Giudecca, Arsenale). `W/A/S/D` pan, `Q/E` turn, `R/V` tilt, `Z/X` zoom.
- **Time:** `Space` pauses/resumes; `[` and `]` step speed (`1×`, `5×`, `15×`, `60×`); top bar buttons jump to Dawn, Day, Dusk or Night while preserving operator policy settings.
- **Operations & Policy (`O`):** Monitor live lagoon tide height, tidal current, MOSE gate elevation, city GDP, municipal treasury, wake erosion and cargo logistics. Intervene live in weather (Venetian Sun, Bora, Scirocco, Lagoon *Caigo* Fog, Acqua Alta Surge), raise/lower MOSE flood barriers, adjust the Day-Tripper Access Fee (*Contributo di Accesso* €0–€20), change ACTV vaporetto frequency, toggle strict Polizia Locale anti-wake speed enforcement, or close Rialto for a Grand Canal Regatta.
- **Boards (`B`):** Live ACTV/marine fleet list, top Venetian businesses (stock, dynamic price, revenue) and sestiere economic breakdown. Click any vessel or business row to inspect and frame or follow it.
- **Sestiere & Tide Map (`M`):** Real-time minimap showing islands, canals, live Acqua Alta flooded areas, moving vessels and crowd distribution with clickable sestiere jumps.
- **Inspect & Follow:** Click any vessel, pedestrian, handcart porter or business in 3D to open its Inspector card. Press `F` to follow a moving boat or person, `Esc` to close, and `H` to hide HUD chrome while keeping the OpenStreetMap credit visible.

## What is simulated

- **Lagoon Tides, Acqua Alta & MOSE (`src/sim/water/`):** Semi-diurnal and diurnal Adriatic harmonics ($M_2, S_2, K_1$) plus Scirocco/Bora meteorological surge, forecast-ahead MOSE flood barriers that cap internal lagoon height at +88 cm while incurring operating cost, directional tidal currents, dynamic bridge air-draft clearance, physical Acqua Alta flooding of Piazza San Marco (Venice's lowest bowl at +82 cm ZMPS) and automatic deployment of raised timber *passerelle*.
- **Marine Traffic & Hydrodynamics (`src/sim/marine/`):** 81 craft across 7 Venetian vessel classes — 22 ACTV vaporetti (Lines 1, 2, 4.1, 4.2 calling at 29 real *imbarcaderi*), 24 gondolas from 8 *stazi*, 6 Grand Canal traghetti from 3 *traghetto* stations, 12 mahogany water taxis, 10 *motozattera* cargo barges, 4 Veritas refuse barges and 3 Polizia/118 emergency launches. Keep-right lanes on wide canals, deadlock-free single-direction reservation tokens on narrow internal *rii*, thrust/drag + tidal current advection, buoyancy heave/roll and directional Kelvin V-wakes rendered directly in the GLSL water shader.
- **Pedestrians & Human Behavior (`src/sim/behaviour/`, `src/sim/people/`):** Pure discrete-choice multinomial logit library choosing travel mode (walk, ACTV vaporetto, water taxi or gondola), time-of-day activities and venues from budget, hunger, fatigue, queues, stock availability, weather and flooding. Symmetric pedestrian density-speed crowding across narrow *calli* and 711 arched bridges.
- **Closed-Loop Logistics & Municipal Economics (`src/sim/economy/`):** 271 real OSM Venetian hotels, restaurants, *bacari*, cafés, Rialto Market stalls, artisan shops, groceries, museums and hospitals with finite inventory, staffing shifts, dynamic pricing and P&L. End-to-end crate conservation from Tronchetto/Rialto wholesale onto cargo barges to *rive di carico* wharves onto 48 handcart porters (*facchini*) climbing stepped bridges to business doors, plus Veritas waste collection and an exact double-entry municipal treasury.

## Verification & Gates

- `npm run typecheck` · `npm test` · `npm run build` · `npm run audit` — strict erasable TypeScript, repository/boundary/size gates, tide/MOSE tests, 24-hour marine soak, economy/crate/treasury/person conservation tests, 6-hour determinism and 24-hour full-city soak.
- `npm run build && npm run visual` — builds the production bundle into `dist/`, then runs the 2560×1440 Metal GPU visual sweep + peak 1920×1080 FPS gate (`tools/visual/sweep.mjs`) followed by the full Playwright real-controls test suite (`tools/visual/controls.mjs`).

## Data, Models & Licence

- City geometry is derived from [OpenStreetMap](https://www.openstreetmap.org/copyright), © OpenStreetMap contributors, under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/). Raw Overpass extracts stay in ignored `artifacts/osm-raw/`; committed sections under `public/data/` are built by `npm run data:build` with full provenance in `public/data/provenance.json`.
- Compact quantized `.bin` 3D Venetian craft, handcart, café, market and character models live in `public/models/` (generated by `npm run models:build` from `tools/models/original/vessels.ts`, credited in `public/models/CREDITS.md`).
- Code is under the MIT licence; see [LICENSE](LICENSE).
