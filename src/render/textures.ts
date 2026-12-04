// Procedural Venetian textures: Gothic/Renaissance arched window facades, warm night window glow,
// terracotta pantile roofs and weathered trachyte masegni paving.

import * as THREE from 'three';

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return [canvas, canvas.getContext('2d')!];
}

function configure(tex: THREE.CanvasTexture, srgb = true): THREE.CanvasTexture {
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Venetian stucco facade texture with arched Istrian stone window frames, green shutters and subtle plaster patina. */
export function venetianFacadeTextures(): { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture } {
  const W = 256;
  const H = 256;
  const [c, g] = makeCanvas(W, H);
  const [ec, eg] = makeCanvas(W, H);

  // Base plaster (neutral near-white so vertex color carries the Venetian ochre/rose/terracotta hue)
  g.fillStyle = '#ede8de';
  g.fillRect(0, 0, W, H);
  eg.fillStyle = '#000000';
  eg.fillRect(0, 0, W, H);

  // Subtle horizontal stone stringcourses and weathered plaster grain
  for (let y = 0; y < H; y += 64) {
    g.fillStyle = 'rgba(245, 240, 232, 0.55)';
    g.fillRect(0, y, W, 4);
    g.fillStyle = 'rgba(85, 70, 56, 0.14)';
    g.fillRect(0, y + 4, W, 3);
  }
  // Subtle stucco speckling (deterministic pseudo-random)
  let s = 1337;
  const rand = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < 900; i += 1) {
    const x = rand() * W;
    const y = rand() * H;
    const v = rand() > 0.5 ? 'rgba(255,250,240,0.08)' : 'rgba(70,55,42,0.09)';
    g.fillStyle = v;
    g.fillRect(x, y, 4 + rand() * 8, 2 + rand() * 5);
  }

  // 4 storeys × 4 window bays per tile (~12 m × 12 m in world space)
  for (let row = 0; row < 4; row += 1) {
    const wy = row * 64 + 16;
    for (let col = 0; col < 4; col += 1) {
      const wx = col * 64 + 20;
      const ww = 24;
      const wh = 34;

      // Istrian stone arched surround
      g.fillStyle = '#dcd6ca';
      g.fillRect(wx - 3, wy + 5, ww + 6, wh - 2);
      g.beginPath();
      g.arc(wx + ww / 2, wy + 6, ww / 2 + 3, Math.PI, 0);
      g.fill();

      // Dark Venetian green shutters on flanks
      g.fillStyle = '#334d3e';
      g.fillRect(wx - 9, wy + 7, 6, wh - 5);
      g.fillRect(wx + ww + 3, wy + 7, 6, wh - 5);

      // Recessed dark window glass
      g.fillStyle = '#25313a';
      g.fillRect(wx, wy + 6, ww, wh - 6);
      g.beginPath();
      g.arc(wx + ww / 2, wy + 6, ww / 2, Math.PI, 0);
      g.fill();

      // Mullion crossbars
      g.fillStyle = '#b9b2a4';
      g.fillRect(wx + ww / 2 - 1, wy, 2, wh);
      g.fillRect(wx, wy + 18, ww, 2);

      // Warm lit window probability (~46% of windows glow warmly at night)
      if (rand() < 0.46) {
        const warmth = rand();
        eg.fillStyle = warmth > 0.4 ? '#ffca72' : '#ffad4d';
        eg.fillRect(wx + 2, wy + 7, ww - 4, wh - 8);
      }
    }
  }

  return {
    map: configure(new THREE.CanvasTexture(c), true),
    emissiveMap: configure(new THREE.CanvasTexture(ec), true),
  };
}

/** Neutral warm pantile roof texture so vertex colors deliver varied sunlit Venetian clay/terracotta tones. */
export function roofTileTexture(): THREE.CanvasTexture {
  const [c, g] = makeCanvas(128, 128);
  g.fillStyle = '#ebe3da';
  g.fillRect(0, 0, 128, 128);
  for (let x = 0; x < 128; x += 8) {
    g.fillStyle = x % 16 === 0 ? 'rgba(255, 248, 236, 0.24)' : 'rgba(92, 62, 44, 0.16)';
    g.fillRect(x, 0, 4, 128);
  }
  for (let y = 0; y < 128; y += 16) {
    g.fillStyle = 'rgba(78, 50, 34, 0.20)';
    g.fillRect(0, y, 128, 2);
  }
  return configure(new THREE.CanvasTexture(c), true);
}

/** Venetian masegni trachyte stone slab paving texture for campi and fondamenta. */
export function pavingTexture(): THREE.CanvasTexture {
  const [c, g] = makeCanvas(128, 128);
  g.fillStyle = '#b5ada0';
  g.fillRect(0, 0, 128, 128);
  let s = 4242;
  const rand = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let row = 0; row < 8; row += 1) {
    const y = row * 16;
    const off = (row % 2) * 16;
    for (let col = -1; col < 5; col += 1) {
      const x = col * 32 + off;
      const shade = 166 + Math.floor(rand() * 24);
      g.fillStyle = `rgb(${shade + 5}, ${shade}, ${shade - 8})`;
      g.fillRect(x + 1, y + 1, 30, 14);
    }
  }
  return configure(new THREE.CanvasTexture(c), true);
}
