// High-resolution procedural Venetian PBR textures (512x512 DataTextures: albedo + Sobel tangent
// normal + roughness + warm night emissive) plus a shared world-space anti-tiling, patina &
// Venetian ground-contact AO shader enhancer. Works identically in WebGL2 and Node Vitest.

import * as THREE from 'three';

export interface PbrTextureSet {
  map: THREE.DataTexture;
  normalMap?: THREE.DataTexture;
  roughnessMap?: THREE.DataTexture;
  specularMap?: THREE.DataTexture;
  emissiveMap?: THREE.DataTexture;
}

/** Fast deterministic integer hash in [0, 1). */
function hash2(x: number, y: number, seed = 0): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Seamless tileable 2D value noise on period (px, py). */
function tileNoise(u: number, v: number, px: number, py: number, seed: number): number {
  const fx = u * px;
  const fy = v * py;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const x0 = ((ix % px) + px) % px;
  const y0 = ((iy % py) + py) % py;
  const x1 = (x0 + 1) % px;
  const y1 = (y0 + 1) % py;
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** Seamless 3-octave tileable FBM in [0, 1]. */
function tileFbm(u: number, v: number, baseFreq: number, seed: number): number {
  return (
    tileNoise(u, v, baseFreq, baseFreq, seed) * 0.56 +
    tileNoise(u, v, baseFreq * 2, baseFreq * 2, seed + 17) * 0.29 +
    tileNoise(u, v, baseFreq * 4, baseFreq * 4, seed + 41) * 0.15
  );
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : v | 0;
}

function makeDataTexture(data: Uint8Array, size: number, srgb: boolean): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Derive a seamless tangent-space normal map from a tileable scalar heightfield using a 3x3 Sobel filter. */
function heightToNormal(height: Float32Array, size: number, strength: number): THREE.DataTexture {
  const out = new Uint8Array(size * size * 4);
  const mask = size - 1;
  for (let y = 0; y < size; y += 1) {
    const rowT = ((y - 1) & mask) * size;
    const rowM = y * size;
    const rowB = ((y + 1) & mask) * size;
    for (let x = 0; x < size; x += 1) {
      const xl = (x - 1) & mask;
      const xr = (x + 1) & mask;
      const tl = height[rowT + xl];
      const t = height[rowT + x];
      const tr = height[rowT + xr];
      const l = height[rowM + xl];
      const r = height[rowM + xr];
      const bl = height[rowB + xl];
      const b = height[rowB + x];
      const br = height[rowB + xr];
      const dX = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dY = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      let nx = -dX;
      let ny = -dY;
      let nz = 1.0;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv;
      ny *= inv;
      nz *= inv;
      const idx = (rowM + x) * 4;
      out[idx] = clampByte((nx * 0.5 + 0.5) * 255);
      out[idx + 1] = clampByte((ny * 0.5 + 0.5) * 255);
      out[idx + 2] = clampByte((nz * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }
  return makeDataTexture(out, size, false);
}

let cachedFacade: PbrTextureSet | null = null;
let cachedRoof: PbrTextureSet | null = null;
let cachedPaving: PbrTextureSet | null = null;
let cachedStone: PbrTextureSet | null = null;
let cachedEmbankment: PbrTextureSet | null = null;
let cachedPark: PbrTextureSet | null = null;
let cachedLeadDome: PbrTextureSet | null = null;
let cachedDucale: PbrTextureSet | null = null;
let cachedTimber: PbrTextureSet | null = null;

/**
 * Rich 512x512 Venetian architectural facade PBR atlas:
 * 4 storeys x 6 varied bays with Gothic pointed arches, Renaissance pediments, louvered wooden
 * shutters (varied open/half-closed/ajar), wrought-iron Juliette balconies, Istrian stone frames,
 * weathered Venetian lime plaster, subtle brick exposure, glossy sky-reflecting glass and warm night glow.
 */
export function venetianFacadeTextures(): PbrTextureSet {
  if (cachedFacade) return cachedFacade;
  const S = 512;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const emissive = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  const ROWS = 4;
  const COLS = 6;
  const rowH = S / ROWS; // 128 px per storey (~3.2 m)
  const colW = S / COLS; // ~85.33 px per bay (~2.7 m)

  // Pre-choose per-window variation deterministically (style, shutter color, shutter state, balcony, night glow)
  interface WinSpec {
    gothic: boolean;
    shutterStyle: number; // 0: open, 1: half-closed, 2: fully closed, 3: none (arched stone mullion)
    shutterRgb: [number, number, number];
    balcony: boolean;
    flowerBox: boolean;
    lit: boolean;
    warmth: number;
    blindLevel: number;
  }
  const shutterPalette: [number, number, number][] = [
    [46, 76, 61], // Classic Venetian dark green
    [60, 86, 72], // Faded sage shutter
    [94, 67, 48], // Aged walnut brown
    [52, 74, 84], // Weathered lagoon slate-teal
    [108, 62, 50], // Venetian oxblood timber
  ];
  const specs: WinSpec[] = [];
  for (let r = 0; r < ROWS; r += 1) {
    for (let c = 0; c < COLS; c += 1) {
      const h1 = hash2(c, r, 101);
      const h2 = hash2(c, r, 211);
      const h3 = hash2(c, r, 307);
      const h4 = hash2(c, r, 409);
      const isNoble = r === 1 || r === 2; // Piano nobile tends to have Gothic arches & balconies
      specs.push({
        gothic: isNoble ? h1 < 0.65 : h1 < 0.30,
        shutterStyle: h2 < 0.56 ? 0 : h2 < 0.72 ? 1 : h2 < 0.84 ? 2 : 3,
        shutterRgb: shutterPalette[Math.floor(h3 * shutterPalette.length) % shutterPalette.length],
        balcony: isNoble && h4 < 0.42,
        flowerBox: h4 > 0.62,
        lit: hash2(c, r, 521) < 0.42,
        warmth: hash2(c, r, 613),
        blindLevel: 0.15 + hash2(c, r, 709) * 0.45,
      });
    }
  }

  for (let py = 0; py < S; py += 1) {
    // Note: DataTexture y=0 is bottom in WebGL (v=0); map py=0..S-1 directly as v=py/S (bottom to top)
    const v = py / S;
    const row = Math.min(ROWS - 1, Math.floor(py / rowH));
    const ly = py - row * rowH; // 0 = storey floor, 127 = storey ceiling
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const col = Math.min(COLS - 1, Math.floor(px / colW));
      const lx = px - col * colW;
      const spec = specs[row * COLS + col];

      // 1. Aged Venetian lime plaster base (neutral near-white so vertex pigment shines richly)
      const plasterFbm = tileFbm(u, v, 8, 11);
      const fineGrain = tileNoise(u, v, 64, 64, 29);
      const microStain = tileNoise(u, v, 16, 4, 47); // vertical rain-streak anisotropy
      let R = 232 + (plasterFbm - 0.5) * 28 + (fineGrain - 0.5) * 14 - microStain * 10;
      let G = 225 + (plasterFbm - 0.5) * 26 + (fineGrain - 0.5) * 13 - microStain * 11;
      let B = 214 + (plasterFbm - 0.5) * 24 + (fineGrain - 0.5) * 12 - microStain * 12;
      let rg = 0.86 + (fineGrain - 0.5) * 0.12;
      let hVal = 0.52 + (plasterFbm - 0.5) * 0.10 + (fineGrain - 0.5) * 0.05;
      let eR = 0;
      let eG = 0;
      let eB = 0;

      // Subtle peeling plaster exposing warm ancient Venetian brickwork in occasional weathered patches
      const peelMask = tileFbm(u + 0.13, v + 0.27, 6, 73);
      if (peelMask > 0.74) {
        const brickRow = Math.floor(py / 7);
        const brickOff = (brickRow % 2) * 10;
        const bx = (px + brickOff) % 20;
        const by = py % 7;
        const mortar = bx < 2 || by < 2;
        const blend = Math.min(1, (peelMask - 0.74) * 10);
        const bTint = hash2(Math.floor((px + brickOff) / 20), brickRow, 89) * 22;
        const tr = mortar ? 186 : 168 + bTint;
        const tg = mortar ? 178 : 114 + bTint * 0.6;
        const tb = mortar ? 166 : 92 + bTint * 0.5;
        R = R * (1 - blend * 0.55) + tr * (blend * 0.55);
        G = G * (1 - blend * 0.55) + tg * (blend * 0.55);
        B = B * (1 - blend * 0.55) + tb * (blend * 0.55);
        hVal -= (mortar ? 0.12 : 0.04) * blend;
        rg = Math.min(0.96, rg + 0.06 * blend);
      }

      // 2. Istrian stone stringcourse molding at bottom of each storey (ly in 0..8) with shadow below
      if (ly < 8) {
        const bevel = ly < 2 ? 0.82 : ly > 6 ? 1.04 : 0.98;
        const stoneGrit = (fineGrain - 0.5) * 10;
        R = (232 + stoneGrit) * bevel;
        G = (227 + stoneGrit) * bevel;
        B = (216 + stoneGrit) * bevel;
        hVal = 0.78 - Math.abs(ly - 4) * 0.04;
        rg = 0.74;
      } else if (ly > 122) {
        // Subtle under-stringcourse cast shadow
        const sh = 0.84 + ((128 - ly) / 6) * 0.14;
        R *= sh;
        G *= sh;
        B *= sh;
      }

      // 3. Window bay geometry centered at cx = colW * 0.5, cy = 24..102
      const cx = colW * 0.5;
      const winHalfW = spec.gothic ? 16.5 : 15.0;
      const winBot = 26;
      const winRectTop = spec.gothic ? 82 : 96;
      const archRad = winHalfW;
      const dx = lx - cx;
      const adx = Math.abs(dx);

      // Subtle vertical rain stain streaking downward below the window sill
      if (adx < winHalfW + 5 && ly >= 8 && ly < winBot) {
        const streak = (1 - adx / (winHalfW + 6)) * (1 - (winBot - ly) / 22) * (0.4 + 0.6 * microStain);
        const dark = 1 - Math.max(0, streak) * 0.16;
        R *= dark;
        G *= dark;
        B *= dark;
      }

      // Check whether pixel falls inside the arched or rectangular window opening
      let inOpening = false;
      let inFrame = false;
      if (ly >= winBot && ly <= winRectTop && adx <= winHalfW) {
        inOpening = true;
      } else if (spec.gothic && ly > winRectTop) {
        // Pointed Venetian ogival arch (two offset circular arcs)
        const dy = ly - winRectTop;
        const off = 4.2;
        const rad = winHalfW + off;
        const distPt = Math.hypot(adx + off, dy);
        if (distPt <= rad) inOpening = true;
        else if (distPt <= rad + 5.0) inFrame = true;
      } else if (!spec.gothic && ly > winRectTop && ly <= winRectTop + 7 && adx <= winHalfW + 6.5) {
        // Renaissance cornice pediment lintel
        inFrame = true;
      }

      // Outer Istrian marble jambs & projecting stone sill
      if (!inOpening) {
        if (ly >= winBot - 6 && ly < winBot && adx <= winHalfW + 6.5) {
          // Projecting window sill
          const sillShade = ly < winBot - 4 ? 0.78 : 1.04;
          R = 235 * sillShade;
          G = 230 * sillShade;
          B = 220 * sillShade;
          hVal = 0.90;
          rg = 0.72;
        } else if (inFrame || (ly >= winBot && ly <= winRectTop + 1 && adx > winHalfW && adx <= winHalfW + 4.5)) {
          // Carved Istrian stone architrave
          const stoneVar = (fineGrain - 0.5) * 12;
          R = 234 + stoneVar;
          G = 229 + stoneVar;
          B = 219 + stoneVar;
          hVal = 0.76;
          rg = 0.72;
        }
      }

      // 4. Louvered Venetian wooden shutters flanking or covering the window
      const shutterW = 14.0;
      const shutterBot = winBot + 1;
      const shutterTop = winRectTop + (spec.gothic ? 3 : 0);
      const inLeftOpenShutter =
        spec.shutterStyle === 0 &&
        ly >= shutterBot &&
        ly <= shutterTop &&
        dx < -(winHalfW + 3.5) &&
        dx >= -(winHalfW + 3.5 + shutterW);
      const inRightOpenShutter =
        spec.shutterStyle <= 1 &&
        ly >= shutterBot &&
        ly <= shutterTop &&
        dx > winHalfW + 3.5 &&
        dx <= winHalfW + 3.5 + shutterW;
      const inClosedLeftShutter =
        (spec.shutterStyle === 1 || spec.shutterStyle === 2) && inOpening && dx <= 0 && ly <= shutterTop;
      const inClosedRightShutter = spec.shutterStyle === 2 && inOpening && dx > 0 && ly <= shutterTop;

      if (inLeftOpenShutter || inRightOpenShutter || inClosedLeftShutter || inClosedRightShutter) {
        const [sr, sg, sb] = spec.shutterRgb;
        // Horizontal wooden louver slats (every 4 px) with recessed slat shadows
        const slatPhase = (ly - shutterBot) % 4;
        const borderX =
          inLeftOpenShutter
            ? Math.abs(dx + (winHalfW + 3.5)) < 2.2 || Math.abs(dx + (winHalfW + 3.5 + shutterW)) < 2.2
            : inRightOpenShutter
              ? Math.abs(dx - (winHalfW + 3.5)) < 2.2 || Math.abs(dx - (winHalfW + 3.5 + shutterW)) < 2.2
              : Math.abs(dx) < 1.8;
        const borderY = ly - shutterBot < 3 || shutterTop - ly < 3;
        const slatLight = borderX || borderY ? 1.05 : slatPhase === 0 ? 0.62 : slatPhase === 1 ? 0.85 : 1.08;
        const woodGrain = (fineGrain - 0.5) * 14;
        R = sr * slatLight + woodGrain;
        G = sg * slatLight + woodGrain;
        B = sb * slatLight + woodGrain;
        hVal = borderX || borderY ? 0.74 : 0.66 + (slatPhase - 1.5) * 0.06;
        rg = 0.72;
      } else if (inOpening) {
        // 5. Recessed reflective Venetian window glass + mullions + subtle interior depth + warm night glow
        const relY = (ly - winBot) / Math.max(1, winRectTop + archRad - winBot);
        const relX = adx / winHalfW;
        const isMullion =
          adx < 1.6 ||
          Math.abs(ly - (winBot + 24)) < 1.5 ||
          Math.abs(ly - (winBot + 48)) < 1.5 ||
          (spec.gothic && Math.abs(ly - winRectTop) < 1.8);
        // Subtle architectural shadow reveal right inside the top and left jamb of the recessed window opening
        const revealShadow =
          ly > winRectTop - 3 || dx < -(winHalfW - 2.6) ? 0.62 : 1.0;
        if (isMullion) {
          R = 216 * revealShadow;
          G = 210 * revealShadow;
          B = 198 * revealShadow;
          hVal = 0.42;
          rg = 0.64;
        } else {
          // Subtle sky reflection gradient near top of pane + warm shadowed interior room below
          const topSky = Math.max(0, relY - 0.22) * 0.72;
          const roomDepth = (0.62 + 0.38 * (1 - relX * relX)) * revealShadow;
          const curtain = relX > 0.58 && relY > spec.blindLevel ? 0.38 : 0.0;
          R = (34 + topSky * 62 + curtain * 92) * roomDepth;
          G = (48 + topSky * 80 + curtain * 84) * roomDepth;
          B = (64 + topSky * 104 + curtain * 70) * roomDepth;
          hVal = 0.08;
          rg = 0.09; // Glossy glass catches real Venetian sky PMREM reflections!

          if (spec.lit) {
            // Soft warm incandescent gradient inside the room (never harsh flat yellow rectangles)
            const vig = Math.max(0.25, 1 - relX * relX * 0.45 - Math.abs(relY - 0.42) * 0.55);
            const warm = spec.warmth;
            eR = (242 + warm * 13) * vig;
            eG = (165 + warm * 46) * vig;
            eB = (78 + warm * 42) * vig;
          }
        }
      }

      // 6. Optional Venetian wrought-iron Juliette balcony railing + terracotta flower box with crimson geraniums
      if (spec.balcony && ly >= winBot - 1 && ly <= winBot + 16 && adx <= winHalfW + 5) {
        const railTop = ly >= winBot + 14;
        const bar = Math.abs(((lx + 2) % 6) - 3) < 0.9;
        if (railTop || bar) {
          R = 38;
          G = 42;
          B = 46;
          hVal = 0.94;
          rg = 0.42;
          eR *= 0.25;
          eG *= 0.25;
          eB *= 0.25;
        }
      }
      if (spec.flowerBox && ly >= winBot - 3 && ly <= winBot + 7 && adx <= 10.5) {
        if (ly <= winBot + 1) {
          // Terracotta planter box
          R = 178;
          G = 102;
          B = 72;
          hVal = 0.96;
          rg = 0.84;
        } else {
          // Leafy green stems + crimson/pink geranium blossoms
          const bloom = hash2(px >> 1, py >> 1, 919);
          if (bloom > 0.70) {
            R = 198;
            G = 56;
            B = 64;
          } else {
            R = 54;
            G = 94;
            B = 52;
          }
          hVal = 0.95;
          rg = 0.88;
        }
        eR = 0;
        eG = 0;
        eB = 0;
      }

      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R);
      albedo[idx + 1] = clampByte(G);
      albedo[idx + 2] = clampByte(B);
      albedo[idx + 3] = 255;

      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;

      emissive[idx] = clampByte(eR);
      emissive[idx + 1] = clampByte(eG);
      emissive[idx + 2] = clampByte(eB);
      emissive[idx + 3] = 255;

      height[py * S + px] = hVal;
    }
  }

  // Derive specularMap (inverted roughness) so Phong facades gleam crisply ONLY on glass panes while stucco stays matte
  const spec = new Uint8Array(S * S * 4);
  for (let i = 0; i < S * S * 4; i += 4) {
    const gloss = rough[i] < 90 ? 225 : 18;
    spec[i] = gloss;
    spec[i + 1] = gloss;
    spec[i + 2] = gloss;
    spec[i + 3] = 255;
  }

  cachedFacade = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 2.8),
    roughnessMap: makeDataTexture(rough, S, false),
    specularMap: makeDataTexture(spec, S, false),
    emissiveMap: makeDataTexture(emissive, S, true),
  };
  return cachedFacade;
}

/**
 * 512x512 authentic Venetian curved terracotta *coppi* barrel-pantile PBR texture set:
 * staggered curved clay barrels with individual per-tile age/terracotta/moss variation,
 * crisp overlapping shadow lips, and Sobel normal relief so sunlight rakes across every tile.
 */
export function roofTileTexture(): PbrTextureSet {
  if (cachedRoof) return cachedRoof;
  const S = 512;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  const COLS = 32; // ~0.26 m per barrel tile at 8 m UV tile
  const ROWS = 16; // ~0.50 m per tile course

  for (let py = 0; py < S; py += 1) {
    const v = py / S;
    const rowF = v * ROWS;
    const row = Math.floor(rowF);
    const rv = rowF - row; // 0 = bottom overhanging lip, 1 = upper tuck
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const colF = u * COLS + (row % 2) * 0.5;
      const col = Math.floor(colF);
      const cu = colF - col; // 0..1 across one curved coppo barrel

      const wrapCol = ((col % COLS) + COLS) % COLS;
      const tHashA = hash2(wrapCol, row, 311);
      const tHashB = hash2(wrapCol, row, 463);
      const tHashC = hash2(wrapCol, row, 619);

      // Barrel arch cross-section: raised convex crown in middle, dark water-channel valley at edges
      const arch = Math.sqrt(Math.max(0.02, 1 - Math.pow((cu - 0.5) * 2, 2)));
      // Overlapping course step: crisp drop shadow right below rv = 0
      const lapShadow = rv < 0.14 ? 0.56 + (rv / 0.14) * 0.44 : 1.0;
      const valleyAo = 0.64 + 0.36 * arch;

      // Rich organic per-tile terracotta mosaic (neutral-warm so vertex roof tint multiplies cleanly!)
      // Mix of sun-bleached buff clay, rich terracotta, aged sienna, and occasional lichen/soot tile
      const grit = tileFbm(u, v, 16, 53);
      const lichen = tHashC > 0.87 ? (tHashC - 0.87) * 5.0 * grit : 0;
      let R = (212 + (tHashA - 0.5) * 58 + (tHashB - 0.5) * 20) * valleyAo * lapShadow;
      let G = (188 + (tHashA - 0.5) * 46 + (tHashB - 0.5) * 26) * valleyAo * lapShadow;
      let B = (168 + (tHashA - 0.5) * 34 + (tHashB - 0.5) * 24) * valleyAo * lapShadow;
      // Subtle Mediterranean golden moss/lichen flecking on aged Venetian tiles
      if (lichen > 0.02) {
        R = R * (1 - lichen * 0.32) + 128 * (lichen * 0.32);
        G = G * (1 - lichen * 0.22) + 136 * (lichen * 0.22);
        B = B * (1 - lichen * 0.36) + 92 * (lichen * 0.36);
      }
      // Subtle clay surface mottling
      const mott = 0.90 + grit * 0.18;
      R *= mott;
      G *= mott;
      B *= mott;

      // Heightfield: curved barrel ridge + course overlap slope + fine clay grain
      const hVal = arch * 0.52 + (1 - rv) * 0.26 + grit * 0.10 + (tHashB - 0.5) * 0.06;
      const rg = 0.80 + (1 - arch) * 0.12 + (tHashA - 0.5) * 0.14;

      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R);
      albedo[idx + 1] = clampByte(G);
      albedo[idx + 2] = clampByte(B);
      albedo[idx + 3] = 255;

      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = hVal;
    }
  }

  cachedRoof = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 3.4),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedRoof;
}

/**
 * 512x512 Venetian *masegni* Euganean trachyte paving PBR texture:
 * irregular staggered stone flagstones, worn smoother glossy slab centers catching oblique light,
 * dark recessed mortar joints, and fine mineral speckle.
 */
export function pavingTexture(): PbrTextureSet {
  if (cachedPaving) return cachedPaving;
  const S = 512;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  const ROWS = 16;
  const COLS = 8;

  for (let py = 0; py < S; py += 1) {
    const v = py / S;
    const rowF = v * ROWS;
    const row = Math.floor(rowF);
    const rv = rowF - row;
    const rowOff = hash2(0, row, 177) * 0.85;
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const colF = u * COLS + rowOff;
      const col = Math.floor(colF);
      const cu = colF - col;
      const wCol = ((col % COLS) + COLS) % COLS;

      const sHue = hash2(wCol, row, 251);
      const sVal = hash2(wCol, row, 389);
      const stoneNoise = tileFbm(u, v, 16, 97);
      const micro = tileNoise(u, v, 64, 64, 131);

      // Slight organic wobble on mortar joint edges
      const edgeDistX = Math.min(cu, 1 - cu) * (S / COLS);
      const edgeDistY = Math.min(rv, 1 - rv) * (S / ROWS);
      const edgeDist = Math.min(edgeDistX, edgeDistY) + (stoneNoise - 0.5) * 1.4;
      const bevel = Math.min(1, Math.max(0, (edgeDist - 1.1) / 2.2));

      // Warm-cool Venetian trachyte mineral variation (grey-taupe with occasional buff/blue-slate stone)
      const base = 166 + (sVal - 0.5) * 34 + (stoneNoise - 0.5) * 20 + (micro - 0.5) * 12;
      const warmShift = (sHue - 0.5) * 14;
      const jointDark = 0.58 + 0.42 * bevel;
      const R = (base + 6 + warmShift) * jointDark;
      const G = (base + 1 + warmShift * 0.4) * jointDark;
      const B = (base - 6 - warmShift * 0.5) * jointDark;

      // Worn slab centers are smoother (0.48) so low sunlight catches real paving sheen; joints are rough (0.94)
      const centerWear = Math.min(1, edgeDist / 9);
      const rg = 0.94 - bevel * (0.34 + centerWear * 0.14) + (micro - 0.5) * 0.08;
      const hVal = 0.22 + bevel * 0.56 + (sVal - 0.5) * 0.08 + (stoneNoise - 0.5) * 0.10;

      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R);
      albedo[idx + 1] = clampByte(G);
      albedo[idx + 2] = clampByte(B);
      albedo[idx + 3] = 255;

      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = hVal;
    }
  }

  cachedPaving = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 2.8),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedPaving;
}

/**
 * 512x512 carved Istrian limestone ashlar & architectural masonry PBR texture
 * for landmarks (Salute, Basilica, Palazzo Ducale, Campanile, Ponte di Rialto) and bridges.
 */
export function istrianStoneTextures(): PbrTextureSet {
  if (cachedStone) return cachedStone;
  const S = 512;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  const ROWS = 16;
  const COLS = 8;

  for (let py = 0; py < S; py += 1) {
    const v = py / S;
    const rowF = v * ROWS;
    const row = Math.floor(rowF);
    const rv = rowF - row;
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const colF = u * COLS + (row % 2) * 0.5;
      const col = Math.floor(colF);
      const cu = colF - col;
      const wCol = ((col % COLS) + COLS) % COLS;

      const bShade = hash2(wCol, row, 503);
      const vein = tileFbm(u, v, 8, 521);
      const grain = tileNoise(u, v, 48, 48, 541);
      const ex = Math.min(cu, 1 - cu) * (S / COLS);
      const ey = Math.min(rv, 1 - rv) * (S / ROWS);
      const bevel = Math.min(1, Math.max(0, (Math.min(ex, ey) - 0.8) / 1.8));

      const tone = 224 + (bShade - 0.5) * 20 + (vein - 0.5) * 18 + (grain - 0.5) * 9;
      const seam = 0.78 + 0.22 * bevel;
      const R = (tone + 4) * seam;
      const G = (tone + 1) * seam;
      const B = (tone - 5) * seam;

      const rg = 0.78 - bevel * 0.16 + (grain - 0.5) * 0.08;
      const hVal = 0.30 + bevel * 0.54 + (vein - 0.5) * 0.10;

      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R);
      albedo[idx + 1] = clampByte(G);
      albedo[idx + 2] = clampByte(B);
      albedo[idx + 3] = 255;

      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = hVal;
    }
  }

  cachedStone = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 2.5),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedStone;
}

/**
 * 512x512 Venetian canal embankment PBR texture:
 * top white Istrian coping slab, weathered red-brick canal wall masonry, and slick wet dark-green
 * Adriatic waterline algae along the bottom edge.
 */
export function embankmentTextures(): PbrTextureSet {
  if (cachedEmbankment) return cachedEmbankment;
  const S = 512;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  for (let py = 0; py < S; py += 1) {
    const v = py / S; // 0 = underwater algae base, 1 = Istrian quay coping top
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const noise = tileFbm(u, v, 8, 601);
      const fine = tileNoise(u, v, 48, 48, 617);

      // Brick courses in the body
      const bRow = Math.floor(v * 28);
      const bColF = u * 14 + (bRow % 2) * 0.5;
      const bCol = Math.floor(bColF);
      const bx = (bColF - bCol) * (S / 14);
      const by = (v * 28 - bRow) * (S / 28);
      const mortar = bx < 2.2 || by < 2.0;
      const brickTint = hash2(((bCol % 14) + 14) % 14, bRow, 643);

      let R: number;
      let G: number;
      let B: number;
      let rg: number;
      let hVal: number;

      if (v > 0.80) {
        // White Istrian stone quay coping block
        const blockJoint = ((u * 5) % 1) < 0.03;
        const t = (blockJoint ? 185 : 226) + (noise - 0.5) * 18;
        R = t + 3;
        G = t;
        B = t - 6;
        rg = 0.68;
        hVal = blockJoint ? 0.45 : 0.84 + (fine - 0.5) * 0.05;
      } else {
        // Weathered Venetian brick masonry with dark damp tide stain & olive algae below v < 0.48
        R = mortar ? 172 : 168 + (brickTint - 0.5) * 44;
        G = mortar ? 166 : 126 + (brickTint - 0.5) * 32;
        B = mortar ? 156 : 106 + (brickTint - 0.5) * 24;
        hVal = mortar ? 0.25 : 0.64 + (brickTint - 0.5) * 0.08;
        rg = mortar ? 0.92 : 0.82;

        const algaeEdge = 0.48 + (noise - 0.5) * 0.14;
        if (v < algaeEdge) {
          const wet = Math.min(1, (algaeEdge - v) * 4.5);
          R = R * (1 - wet * 0.65) + 46 * (wet * 0.65);
          G = G * (1 - wet * 0.52) + 72 * (wet * 0.52);
          B = B * (1 - wet * 0.58) + 52 * (wet * 0.58);
          rg = rg * (1 - wet * 0.68) + 0.24 * (wet * 0.68); // wet mossy shine!
        }
      }

      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R + (fine - 0.5) * 10);
      albedo[idx + 1] = clampByte(G + (fine - 0.5) * 10);
      albedo[idx + 2] = clampByte(B + (fine - 0.5) * 10);
      albedo[idx + 3] = 255;

      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = hVal;
    }
  }

  cachedEmbankment = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 2.8),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedEmbankment;
}

/** 256x256 organic Mediterranean park turf, garden soil & dappled leaf ground texture. */
export function parkGroundTextures(): PbrTextureSet {
  if (cachedPark) return cachedPark;
  const S = 256;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  for (let py = 0; py < S; py += 1) {
    const v = py / S;
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const macro = tileFbm(u, v, 6, 701);
      const blades = tileNoise(u, v, 48, 48, 727);
      const speck = tileNoise(u, v, 96, 96, 751);
      // Neutral warm-green base so vertex colors (park/garden/wood/grass) tint naturally
      const lum = 196 + (macro - 0.5) * 48 + (blades - 0.5) * 28 + (speck - 0.5) * 16;
      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(lum - 4 + (macro - 0.5) * 18);
      albedo[idx + 1] = clampByte(lum + 10);
      albedo[idx + 2] = clampByte(lum - 14);
      albedo[idx + 3] = 255;
      const rByte = clampByte((0.88 + (blades - 0.5) * 0.14) * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = 0.45 + macro * 0.25 + blades * 0.22;
    }
  }

  cachedPark = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 1.8),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedPark;
}

/** 256x256 weathered Venetian lead-sheet ribbed dome texture (Basilica, Salute, San Giorgio, Redentore). */
export function leadDomeTextures(): PbrTextureSet {
  if (cachedLeadDome) return cachedLeadDome;
  const S = 256;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);

  for (let py = 0; py < S; py += 1) {
    const v = py / S;
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const pat = tileFbm(u, v, 6, 809);
      // 32 rolled seams run up the sheet and 12 laps cross it. Each is a soft ridge about a texel wide,
      // so from a distance the roof reads as one grey skin and the seams only show close up
      const seamU = Math.min((u * 32) % 1, 1 - ((u * 32) % 1));
      const seamV = Math.min((v * 12) % 1, 1 - ((v * 12) % 1));
      const rib = Math.max(0, 1 - seamU / 0.16);
      const lap = Math.max(0, 1 - seamV / 0.09);
      // Old lead sheet is a dull, chalky grey: pale where rain has washed its oxide down the
      // sheet, a little darker under each lap, and nowhere shiny
      const streak = tileNoise(u, v * 0.25, 64, 4, 811);
      const tone = 170 + (pat - 0.5) * 26 + (streak - 0.5) * 22 + rib * 7 - lap * 5;
      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(tone - 2);
      albedo[idx + 1] = clampByte(tone + 1);
      albedo[idx + 2] = clampByte(tone + 2);
      albedo[idx + 3] = 255;
      const rg = 0.72 + (pat - 0.5) * 0.16 + lap * 0.1;
      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = 0.45 + rib * 0.24 - lap * 0.04 + pat * 0.1;
    }
  }

  cachedLeadDome = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 3.0),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedLeadDome;
}

/**
 * 512x512 Palazzo Ducale bespoke Venetian Gothic facade PBR texture:
 * lower ground-floor pointed-arch colonnade + middle quatrefoil Istrian loggia + upper
 * pale-rose & ivory Verona marble diamond diaper pattern (losanghe) with glossy Gothic windows!
 */
export function palazzoDucaleTexture(): PbrTextureSet {
  if (cachedDucale) return cachedDucale;
  const S = 512;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);
  for (let py = 0; py < S; py += 1) {
    const v = py / S; // 0 = ground colonnade, 0.24..0.46 = upper loggia, 0.46..1.0 = Verona diamond wall
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const grit = (tileNoise(u, v, 48, 48, 881) - 0.5) * 14;
      let R = 232;
      let G = 226;
      let B = 214;
      let rg = 0.72;
      let hVal = 0.72;

      if (v < 0.24) {
        // Ground-floor monumental Istrian stone Gothic colonnade (4 wide pointed arches per tile)
        const bay = (u * 4) % 1;
        const dx = Math.abs(bay - 0.5) * 2; // 0 at arch center, 1 at column
        const archTop = v < 0.14 ? 0.72 : Math.max(0, 0.72 * Math.sqrt(Math.max(0, 1 - Math.pow((v - 0.14) / 0.085, 2))));
        if (dx < archTop && v > 0.01) {
          // Deep shaded Gothic portico interior
          R = 48;
          G = 43;
          B = 40;
          rg = 0.92;
          hVal = 0.12;
        } else {
          const shade = dx > 0.82 ? 1.04 : 0.94;
          R = (232 + grit) * shade;
          G = (226 + grit) * shade;
          B = (214 + grit) * shade;
          rg = 0.66;
          hVal = dx > 0.82 ? 0.90 : 0.78;
        }
      } else if (v < 0.48) {
        // Middle Istrian marble Gothic loggia (8 slender arches + quatrefoil medallions above)
        if (v < 0.275 || v > 0.445) {
          // Carved marble balustrade & cornice molding
          R = 238 + grit;
          G = 232 + grit;
          B = 220 + grit;
          rg = 0.64;
          hVal = 0.92;
        } else {
          const bay = (u * 8) % 1;
          const dx = Math.abs(bay - 0.5) * 2;
          const inQuat = v > 0.375 && Math.hypot(dx * 0.6, (v - 0.41) / 0.032) < 0.55;
          const inArch = v <= 0.375 && dx < 0.66;
          if (inArch || inQuat) {
            R = 44;
            G = 40;
            B = 38;
            rg = 0.92;
            hVal = 0.14;
          } else {
            R = 236 + grit;
            G = 230 + grit;
            B = 218 + grit;
            rg = 0.66;
            hVal = 0.84;
          }
        }
      } else {
        // Upper iconic pink-and-white Verona marble diamond diaper pattern (losanghe) + 2 tall Gothic windows!
        const pA = (u * 16 + v * 16) + 100;
        const pB = (u * 16 - v * 16) + 100;
        const dA = Math.floor(pA);
        const dB = Math.floor(pB);
        const fA = Math.min(pA - dA, 1 - (pA - dA));
        const fB = Math.min(pB - dB, 1 - (pB - dB));
        const seam = Math.min(fA, fB) < 0.045;
        const isRose = ((dA + dB) & 1) === 0;
        const seamMul = seam ? 0.88 : 1.0;
        R = ((isRose ? 228 : 242) + grit) * seamMul;
        G = ((isRose ? 186 : 236) + grit) * seamMul;
        B = ((isRose ? 174 : 224) + grit) * seamMul;
        rg = seam ? 0.82 : 0.54; // Polished Verona marble sheen!
        hVal = seam ? 0.54 : isRose ? 0.72 : 0.76;

        // Two tall pointed Gothic windows per tile
        const wBay = (u * 2) % 1;
        const wdx = Math.abs(wBay - 0.5);
        const inWin =
          (v >= 0.58 && v <= 0.80 && wdx < 0.085) ||
          (v > 0.80 && v <= 0.87 && Math.hypot(wdx / 0.085, (v - 0.80) / 0.07) < 1.0);
        const inFrame =
          !inWin &&
          ((v >= 0.56 && v <= 0.81 && wdx < 0.11) ||
            (v > 0.80 && v <= 0.89 && Math.hypot(wdx / 0.11, (v - 0.80) / 0.09) < 1.0));
        if (inWin) {
          R = 42;
          G = 56;
          B = 68;
          rg = 0.10;
          hVal = 0.12;
        } else if (inFrame) {
          R = 240 + grit;
          G = 235 + grit;
          B = 224 + grit;
          rg = 0.62;
          hVal = 0.90;
        }
      }

      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R);
      albedo[idx + 1] = clampByte(G);
      albedo[idx + 2] = clampByte(B);
      albedo[idx + 3] = 255;
      const rByte = clampByte(rg * 255);
      rough[idx] = rByte;
      rough[idx + 1] = rByte;
      rough[idx + 2] = rByte;
      rough[idx + 3] = 255;
      height[py * S + px] = hVal;
    }
  }
  cachedDucale = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 2.8),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedDucale;
}

/**
 * 256x256 weathered Venetian oak / larch pier plank texture (albedo + Sobel normal + roughness):
 * salt-bleached timber boards with dark bevel seams, fine longitudinal wood grain, and iron nail heads.
 */
export function timberDeckTextures(): PbrTextureSet {
  if (cachedTimber) return cachedTimber;
  const S = 256;
  const albedo = new Uint8Array(S * S * 4);
  const rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);
  const PLANKS = 10;
  for (let py = 0; py < S; py += 1) {
    const v = py / S;
    const pRow = Math.floor(v * PLANKS);
    const pV = (v * PLANKS) % 1;
    const plankTone = (hash2(pRow, 17, 613) - 0.5) * 26;
    const buttOff = hash2(pRow, 41, 619);
    for (let px = 0; px < S; px += 1) {
      const u = px / S;
      const grain = (tileNoise(u, v, 6, 64, 631) - 0.5) * 22 + (tileNoise(u, v, 18, 128, 641) - 0.5) * 10;
      const salt = tileFbm(u, v, 4, 653);
      const seamV = pV < 0.055 || pV > 0.945;
      const uButt = (u + buttOff) % 0.5;
      const seamU = uButt < 0.012;
      const isSeam = seamV || seamU;
      let R = 152 + plankTone + grain + (salt - 0.5) * 18;
      let G = 128 + plankTone * 0.9 + grain * 0.85 + (salt - 0.5) * 16;
      let B = 100 + plankTone * 0.78 + grain * 0.72 + (salt - 0.5) * 14;
      let hVal = 0.68 + grain * 0.008;
      let rg = 0.84;
      if (isSeam) {
        R *= 0.36;
        G *= 0.36;
        B *= 0.38;
        hVal = 0.14;
        rg = 0.95;
      }
      const idx = (py * S + px) * 4;
      albedo[idx] = clampByte(R);
      albedo[idx + 1] = clampByte(G);
      albedo[idx + 2] = clampByte(B);
      albedo[idx + 3] = 255;
      const rb = clampByte(rg * 255);
      rough[idx] = rb;
      rough[idx + 1] = rb;
      rough[idx + 2] = rb;
      rough[idx + 3] = 255;
      height[py * S + px] = hVal;
    }
  }
  cachedTimber = {
    map: makeDataTexture(albedo, S, true),
    normalMap: heightToNormal(height, S, 2.2),
    roughnessMap: makeDataTexture(rough, S, false),
  };
  return cachedTimber;
}

export interface VeniceWeatheringOptions {
  /** Strength of world-space macro organic weathering (breaks any texture tile repetition). */
  macroStrength: number;
  /** Apply crisp per-pixel Venetian waterline algae patina & ground-contact AO along lower walls (y = 0..3.6 m). */
  groundAo?: boolean;
  /** Subtle vertical rain-streak stucco aging on vertical Venetian facades. */
  verticalStreaks?: boolean;
  /** Subtle damp-stone gloss & darkening on low-elevation paving near canal tide level. */
  pavingWet?: boolean;
  /** Subtle warm/cool architectural pigment drift across large expanses. */
  hueDrift?: number;
  /** Unique shader cache key suffix. */
  key: string;
}

/**
 * Inject crisp per-pixel world-space Venetian weathering (non-periodic stucco/stone mottling,
 * undulating waterline algae tide-mark & wet-stone gloss, vertical rain patina, and ground-contact AO)
 * into any PBR/Lambert material using pure ALU world-space noise with zero extra texture taps.
 */
export function enhanceVeniceMaterial<
  T extends THREE.MeshStandardMaterial | THREE.MeshPhongMaterial | THREE.MeshLambertMaterial,
>(material: T, opts: VeniceWeatheringOptions): T {
  const macro = opts.macroStrength.toFixed(3);
  const drift = (opts.hueDrift ?? 0.04).toFixed(3);
  const isPbr = material instanceof THREE.MeshStandardMaterial;

  const groundAoCode = opts.groundAo
    ? `
      if (vVeniceWPos.y < 3.8) {
        float wBandNoise = veniceNoise(vVeniceWPos.xz * 0.38 + vec2(4.1, -9.3));
        float wHeight = vVeniceWPos.y - (0.62 + (wBandNoise - 0.5) * 0.42);
        float wAlgae = 1.0 - smoothstep(-0.15, 0.92, wHeight);
        float wDamp = 1.0 - smoothstep(0.0, 2.35, max(0.0, vVeniceWPos.y - 0.72));
        float wBaseAo = mix(0.72, 1.0, smoothstep(0.0, 3.4, max(0.0, vVeniceWPos.y - 0.85)));
        vec3 algaeTint = vec3(0.38, 0.49, 0.36);
        diffuseColor.rgb = mix(diffuseColor.rgb * wBaseAo, diffuseColor.rgb * algaeTint, wAlgae * 0.62);
        diffuseColor.rgb *= mix(1.0, 0.84, wDamp * 0.45);
        veniceWet = max(veniceWet, wAlgae * 0.85 + wDamp * 0.25);
      }
    `
    : '';

  const streakCode = opts.verticalStreaks
    ? `
      float wStreak = veniceNoise(vec2(vVeniceWPos.x * 0.46 + vVeniceWPos.z * 0.46, vVeniceWPos.y * 0.095));
      diffuseColor.rgb *= (0.91 + 0.16 * wStreak);
    `
    : '';

  const pavingCode = opts.pavingWet
    ? `
      if (vVeniceWPos.y < 1.20) {
        float wPaveFine = veniceNoise(vVeniceWPos.xz * 0.26 + vec2(-7.3, 11.4));
        float wLowDamp = (1.0 - smoothstep(0.84, 1.18, vVeniceWPos.y)) * (0.45 + 0.55 * wPaveFine);
        diffuseColor.rgb *= mix(1.0, 0.88, wLowDamp * 0.45);
        veniceWet = max(veniceWet, wLowDamp * 0.35);
      }
    `
    : '';

  const needFragNoise = Boolean(opts.groundAo || opts.verticalStreaks || opts.pavingWet);
  const fragNoiseHelpers = needFragNoise
    ? `
float veniceHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float veniceNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(veniceHash(i), veniceHash(i + vec2(1.0, 0.0)), u.x),
    mix(veniceHash(i + vec2(0.0, 1.0)), veniceHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}`
    : '';

  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vVeniceWPos;
varying vec3 vVeniceMacro;
float veniceVHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float veniceVNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(veniceVHash(i), veniceVHash(i + vec2(1.0, 0.0)), u.x),
    mix(veniceVHash(i + vec2(0.0, 1.0)), veniceVHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
      vVeniceWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
      float vMacro = veniceVNoise(vVeniceWPos.xz * 0.045 + vec2(13.7, -5.2)) - 0.5;
      vVeniceMacro = vec3(1.0 + vMacro * ${macro}) * vec3(1.0 + vMacro * ${drift}, 1.0, 1.0 - vMacro * ${drift});`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vVeniceWPos;
varying vec3 vVeniceMacro;
${fragNoiseHelpers}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
      float veniceWet = 0.0;
      diffuseColor.rgb *= vVeniceMacro;
      ${groundAoCode}
      ${streakCode}
      ${pavingCode}`,
      );
    if (isPbr && (opts.groundAo || opts.pavingWet)) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
      roughnessFactor = mix(roughnessFactor, 0.22, clamp(veniceWet, 0.0, 1.0) * 0.72);`,
      );
    }
  };
  material.customProgramCacheKey = () => `venice-pbr-frag2-${opts.key}`;
  return material;
}
