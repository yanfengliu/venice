# Defect register

Defects reported by the owner, the test added for their whole class, and the revision that closed them.

| Defect | Root cause | Whole-class test | Closing revision |
|---|---|---|---|
| People teleport instead of walking naturally | `Sim` advances at 1 Hz (`CONFIG.dt = 1 s`), while `PeopleLayer` and `VesselLayer` rendered raw tick positions without sub-tick `alpha` interpolation, GPU limb walking gait, or continuity-preserving rim nudging, causing 1.3 m discrete jumps every second at 60 FPS. | `test/geometry.test.ts` — `interpolates walking pedestrians & boats smoothly across 60 FPS sub-frames with zero teleports...` (sim-level zero-teleport check across 300 ticks + render-level `alpha = 0..1` monotonic sub-frame progression + GPU `aStride` walking gait check). | `7ffe3fac3402226b87b81f911d73430574d1a2a2f3c8b214981264dd7bc7c590` |
| Diagonal red-and-white blocks cutting across Piazza San Marco | Caffè Florian & Caffè Quadri outdoor café tables (`venice-cafe-set`) were built as flat white-and-red slabs over 4 solid dark cubes and placed in east-west rows (`rot = 0.07 rad`) instead of parallel to the real OSM Procuratie Vecchie (`0.5416 rad`) and Procuratie Nuove (`0.3765 rad`) arcades. | `test/geometry.test.ts` — `...aligns Piazza San Marco cafes along the Procuratie arcades (R17)` (asserts every Piazza café sits tucked beside the north/south colonnade with `\|v\| >= 16 m` and aligns within 5° of its Procuratie facade). | `7ffe3fac3402226b87b81f911d73430574d1a2a2f3c8b214981264dd7bc7c590` |
