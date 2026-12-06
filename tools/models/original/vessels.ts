// Original low-poly flat-shaded slot-coloured 3D models of iconic Venetian watercraft and street props.
// Local frame: +z forward (bow), +y up, +x starboard, origin at waterline (y=0) midship.

export interface PartMesh {
  positions: number[]; // flat [x, y, z, ...]
  slots: number[]; // palette index per vertex
  indices: number[]; // triangle vertex indices
}

export interface AuthoredModel {
  id: string;
  name: string;
  category: 'vessel' | 'prop' | 'character';
  source: 'original';
  credit: string;
  palette: number[]; // flat linear RGB [r, g, b, ...] in [0, 1]
  glowSlots?: number[];
  mesh: PartMesh;
}

function hexToLinear(hex: number): [number, number, number] {
  const srgb = [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
  return [Math.pow(srgb[0], 2.2), Math.pow(srgb[1], 2.2), Math.pow(srgb[2], 2.2)];
}

class ModelBuilder {
  private readonly pos: number[] = [];
  private readonly slots: number[] = [];
  private readonly idx: number[] = [];
  private readonly palette: number[] = [];

  addColor(hex: number): number {
    const slot = this.palette.length / 3;
    const [r, g, b] = hexToLinear(hex);
    this.palette.push(r, g, b);
    return slot;
  }

  private addVert(x: number, y: number, z: number, slot: number): number {
    const id = this.pos.length / 3;
    this.pos.push(x, y, z);
    this.slots.push(slot);
    return id;
  }

  tri(a: [number, number, number], b: [number, number, number], c: [number, number, number], slot: number): void {
    const i0 = this.addVert(a[0], a[1], a[2], slot);
    const i1 = this.addVert(b[0], b[1], b[2], slot);
    const i2 = this.addVert(c[0], c[1], c[2], slot);
    this.idx.push(i0, i1, i2);
  }

  quad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    slot: number,
  ): void {
    const i0 = this.addVert(a[0], a[1], a[2], slot);
    const i1 = this.addVert(b[0], b[1], b[2], slot);
    const i2 = this.addVert(c[0], c[1], c[2], slot);
    const i3 = this.addVert(d[0], d[1], d[2], slot);
    this.idx.push(i0, i1, i2, i0, i2, i3);
  }

  /** Axis-aligned box centred at (cx, cy, cz) with full size (sx, sy, sz). */
  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, slot: number): void {
    const x0 = cx - sx / 2;
    const x1 = cx + sx / 2;
    const y0 = cy - sy / 2;
    const y1 = cy + sy / 2;
    const z0 = cz - sz / 2;
    const z1 = cz + sz / 2;
    // +z front, -z back, +x right, -x left, +y top, -y bottom
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], slot);
    this.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], slot);
    this.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], slot);
    this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], slot);
    this.quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], slot);
    this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], slot);
  }

  /** Tapered boat hull lofted across longitudinal stations [z, halfWidthBottom, halfWidthTop, yBottom, yTop]. */
  hull(stations: readonly [number, number, number, number, number][], sideSlot: number, deckSlot: number): void {
    for (let i = 1; i < stations.length; i += 1) {
      const [z0, b0, t0, yb0, yt0] = stations[i - 1];
      const [z1, b1, t1, yb1, yt1] = stations[i];
      // Starboard side (+x outward normal)
      this.quad([b1, yb1, z1], [b0, yb0, z0], [t0, yt0, z0], [t1, yt1, z1], sideSlot);
      // Port side (-x outward normal)
      this.quad([-b0, yb0, z0], [-b1, yb1, z1], [-t1, yt1, z1], [-t0, yt0, z0], sideSlot);
      // Deck top (+y upward normal)
      this.quad([-t0, yt0, z0], [-t1, yt1, z1], [t1, yt1, z1], [t0, yt0, z0], deckSlot);
      // Keel bottom (-y downward normal)
      this.quad([b0, yb0, z0], [b1, yb1, z1], [-b1, yb1, z1], [-b0, yb0, z0], sideSlot);
    }
    // Transom caps (stern -z outward, bow +z outward)
    const first = stations[0];
    if (first[2] > 0.05) {
      this.quad([first[1], first[3], first[0]], [-first[1], first[3], first[0]], [-first[2], first[4], first[0]], [first[2], first[4], first[0]], sideSlot);
    }
    const last = stations[stations.length - 1];
    if (last[2] > 0.05) {
      this.quad([-last[1], last[3], last[0]], [last[1], last[3], last[0]], [last[2], last[4], last[0]], [-last[2], last[4], last[0]], sideSlot);
    }
  }

  finish(id: string, name: string, category: AuthoredModel['category'], glowSlots?: number[]): AuthoredModel {
    return {
      id,
      name,
      category,
      source: 'original',
      credit: `${name} — original Venetian low-poly model (venice repo)`,
      palette: this.palette,
      ...(glowSlots?.length ? { glowSlots } : {}),
      mesh: { positions: this.pos, slots: this.slots, indices: this.idx },
    };
  }
}

/** ACTV Vaporetto (Series 80/90 Venetian waterbus: 23.8 m × 4.2 m × 3.1 m). */
function makeVaporetto(): AuthoredModel {
  const b = new ModelBuilder();
  const hullDark = b.addColor(0x1f363d);
  const deckGrey = b.addColor(0xc9c5bc);
  const cabinWhite = b.addColor(0xf2eee6);
  const actvYellow = b.addColor(0xeab534);
  const windowGlow = b.addColor(0x284052);
  const roofDark = b.addColor(0x525c63);
  const redLight = b.addColor(0xe64a3b);

  b.hull(
    [
      [-11.8, 1.5, 1.85, -0.5, 0.85],
      [-8.5, 1.85, 2.04, -0.55, 0.9],
      [6.5, 1.85, 2.04, -0.55, 0.95],
      [10.2, 1.1, 1.55, -0.45, 1.1],
      [11.8, 0.15, 0.35, -0.2, 1.25],
    ],
    hullDark,
    deckGrey,
  );
  // Iconic yellow ACTV livery band (strictly within beamM = 4.2 m, F1)
  b.box(0, 0.72, -1.0, 4.14, 0.28, 18.0, actvYellow);
  // Main passenger cabin (mid-aft)
  b.box(0, 1.85, -3.4, 3.65, 1.7, 13.0, cabinWhite);
  // Panoramic passenger windows (glows warm amber at dusk/night)
  b.box(0, 1.98, -3.4, 3.74, 0.85, 11.4, windowGlow);
  // Cabin roof & raised forward wheelhouse (max vertex Y = 3.05 m <= 3.10 m airDraftM, F2)
  b.box(0, 2.55, -3.4, 3.8, 0.16, 13.4, roofDark);
  b.box(0, 2.08, 4.6, 2.7, 1.5, 3.2, cabinWhite);
  b.box(0, 2.28, 4.9, 2.78, 0.68, 2.2, windowGlow);
  // Open bow boarding rail + compact navigation mast & beacon
  b.box(-1.8, 1.35, 8.2, 0.14, 0.75, 4.6, cabinWhite);
  b.box(1.8, 1.35, 8.2, 0.14, 0.75, 4.6, cabinWhite);
  b.box(0, 2.86, 4.4, 0.16, 0.24, 0.16, roofDark);
  b.box(0, 2.98, 4.4, 0.3, 0.14, 0.3, redLight);

  return b.finish('venice-vaporetto', 'ACTV Vaporetto', 'vessel', [windowGlow, redLight]);
}

/** Iconic Venetian Gondola (10.8 m × 1.4 m) with silver ferro prow, crimson bench & standing gondolier. */
function makeGondola(): AuthoredModel {
  const b = new ModelBuilder();
  const black = b.addColor(0x181a1d);
  const crimson = b.addColor(0x9e2528);
  const gold = b.addColor(0xdca845);
  const silver = b.addColor(0xdce2e8);
  const wood = b.addColor(0x8a5d3b);
  const shirt = b.addColor(0xf0ece4);
  const skin = b.addColor(0xe6b994);
  const hat = b.addColor(0xe2c37c);

  b.hull(
    [
      [-5.25, 0.08, 0.14, 0.15, 0.95],
      [-3.5, 0.42, 0.54, -0.18, 0.48],
      [0.0, 0.56, 0.68, -0.22, 0.42],
      [3.5, 0.4, 0.5, -0.18, 0.52],
      [5.0, 0.08, 0.14, 0.2, 1.05],
    ],
    black,
    black,
  );
  // Iconic silver ferro prow comb at +z bow (strictly within lengthM = 10.8 m, beamM = 1.4 m, airDraftM = 1.55 m, F1/F2)
  b.box(0, 1.18, 5.02, 0.1, 0.54, 0.36, silver);
  b.box(0, 1.34, 5.16, 0.08, 0.18, 0.4, silver);
  // Velvet crimson passenger bench & brass armrests
  b.box(0, 0.52, -0.3, 1.1, 0.38, 2.2, crimson);
  b.box(0, 0.85, -1.25, 1.12, 0.45, 0.3, crimson);
  b.box(-0.58, 0.68, -0.3, 0.08, 0.24, 1.8, gold);
  b.box(0.58, 0.68, -0.3, 0.08, 0.24, 1.8, gold);
  // Rowing gondolier at stern (leaning forward under bridges, max Y = 1.50 m)
  b.box(0.12, 0.62, -3.4, 0.34, 0.48, 0.26, black);
  b.box(0.12, 1.04, -3.4, 0.42, 0.42, 0.28, shirt);
  b.box(0.12, 1.34, -3.4, 0.24, 0.22, 0.24, skin);
  b.box(0.12, 1.46, -3.4, 0.42, 0.08, 0.42, hat);
  b.box(0.65, 0.82, -2.5, 0.08, 0.08, 3.6, wood);

  return b.finish('venice-gondola', 'Venetian Gondola', 'vessel');
}

/** Traghetto: larger twin-oared Grand Canal ferry gondola (11.5 m × 1.7 m). */
function makeTraghetto(): AuthoredModel {
  const b = new ModelBuilder();
  const black = b.addColor(0x1b1e22);
  const wood = b.addColor(0x885c3c);
  const shirt = b.addColor(0x284e78);
  const skin = b.addColor(0xe6b994);

  b.hull(
    [
      [-5.6, 0.12, 0.22, 0.1, 0.92],
      [-3.6, 0.58, 0.74, -0.2, 0.5],
      [0.0, 0.7, 0.83, -0.24, 0.48],
      [3.6, 0.55, 0.7, -0.2, 0.52],
      [5.6, 0.12, 0.22, 0.15, 0.98],
    ],
    black,
    wood,
  );
  // Wooden passenger benches & two oarsmen (bow & stern)
  b.box(-0.58, 0.62, 0, 0.28, 0.26, 4.4, wood);
  b.box(0.58, 0.62, 0, 0.28, 0.26, 4.4, wood);
  for (const z of [-3.9, 3.7]) {
    b.box(0, 0.96, z, 0.42, 0.72, 0.3, shirt);
    b.box(0, 1.46, z, 0.24, 0.24, 0.24, skin);
  }

  return b.finish('venice-traghetto', 'Grand Canal Traghetto', 'vessel');
}

/** Classic Mahogany Venetian Water Taxi (Motoscafo: 9.2 m × 2.3 m × 1.85 m). */
function makeWaterTaxi(): AuthoredModel {
  const b = new ModelBuilder();
  const mahogany = b.addColor(0x7c3b20);
  const hullWhite = b.addColor(0xede7db);
  const creamCabin = b.addColor(0xf4efe4);
  const glass = b.addColor(0x233845);
  const chrome = b.addColor(0xd5dce0);

  b.hull(
    [
      [-4.5, 0.9, 1.08, -0.35, 0.72],
      [-1.0, 0.98, 1.12, -0.38, 0.78],
      [2.6, 0.72, 0.92, -0.32, 0.88],
      [4.55, 0.1, 0.22, -0.1, 0.98],
    ],
    hullWhite,
    mahogany,
  );
  // Glossy varnished mahogany foredeck + cream passenger limousine cabin (max Y = 1.80 m <= 1.85 m airDraftM)
  b.box(0, 0.85, 2.2, 1.85, 0.18, 3.2, mahogany);
  b.box(0, 1.32, -0.8, 1.92, 0.86, 4.4, creamCabin);
  b.box(0, 1.42, -0.6, 1.98, 0.46, 3.6, glass);
  b.box(0, 1.75, -0.8, 1.85, 0.1, 4.2, chrome);

  return b.finish('venice-water-taxi', 'Venetian Water Taxi', 'vessel', [glass]);
}

/** Venetian Logistics Cargo Barge (Motozattera: 14.5 m × 3.4 m × 2.35 m) with crane & stacked pallets. */
function makeCargoBarge(): AuthoredModel {
  const b = new ModelBuilder();
  const hullBlue = b.addColor(0x2a4d68);
  const deckRust = b.addColor(0x7a483a);
  const cabWhite = b.addColor(0xe9e4d9);
  const glass = b.addColor(0x2d4352);
  const craneYellow = b.addColor(0xe4a52a);
  const crateWood = b.addColor(0xc5975c);
  const crateGreen = b.addColor(0x528046);
  const crateRed = b.addColor(0xb8493c);

  b.hull(
    [
      [-7.2, 1.45, 1.68, -0.5, 0.88],
      [4.8, 1.45, 1.68, -0.5, 0.9],
      [7.2, 0.95, 1.35, -0.35, 1.05],
    ],
    hullBlue,
    deckRust,
  );
  // Stern wheelhouse & stowed bow crane (max Y = 2.30 m <= 2.35 m airDraftM, F2)
  b.box(0, 1.56, -5.2, 2.45, 1.46, 2.8, cabWhite);
  b.box(0, 1.78, -4.7, 2.52, 0.58, 1.9, glass);
  // Yellow hydraulic bow crane (stowed low for Venetian bridge clearance)
  b.box(0.85, 1.54, 4.4, 0.38, 1.28, 0.38, craneYellow);
  b.box(0.85, 2.15, 3.0, 0.3, 0.28, 3.2, craneYellow);
  // Stacked cargo pallets (fresh produce, wine & retail crates)
  b.box(-0.7, 1.48, 1.8, 1.2, 1.1, 2.0, crateWood);
  b.box(0.65, 1.45, 0.6, 1.15, 1.05, 1.8, crateGreen);
  b.box(-0.65, 1.45, -1.2, 1.25, 1.1, 2.1, crateRed);
  b.box(0.65, 1.38, -1.4, 1.15, 0.95, 1.7, crateWood);

  return b.finish('venice-cargo-barge', 'Venetian Motozattera Cargo Barge', 'vessel', [glass]);
}

/** Veritas Municipal Waste Barge (13.5 m × 3.2 m × 2.3 m). */
function makeWasteBarge(): AuthoredModel {
  const b = new ModelBuilder();
  const teal = b.addColor(0x28786e);
  const white = b.addColor(0xe8eae6);
  const binGrey = b.addColor(0x636d70);
  const binGreen = b.addColor(0x4c8a52);
  const glass = b.addColor(0x273a42);

  b.hull(
    [
      [-6.7, 1.35, 1.58, -0.48, 0.86],
      [4.5, 1.35, 1.58, -0.48, 0.88],
      [6.7, 0.9, 1.25, -0.32, 1.0],
    ],
    teal,
    binGrey,
  );
  b.box(0, 1.54, -4.8, 2.35, 1.38, 2.6, white);
  b.box(0, 1.74, -4.3, 2.42, 0.56, 1.8, glass);
  // Compactor refuse containers
  b.box(0, 1.52, 0.6, 2.5, 1.28, 5.2, binGreen);
  b.box(0, 1.42, 4.2, 2.2, 1.04, 1.6, binGrey);

  return b.finish('venice-waste-barge', 'Veritas Waste Collection Barge', 'vessel', [glass]);
}

/** Emergency / Polizia Locale / 118 Ambulance Launch (9.6 m × 2.5 m). */
function makeEmergencyLaunch(): AuthoredModel {
  const b = new ModelBuilder();
  const navy = b.addColor(0x1b4578);
  const white = b.addColor(0xf4f6f8);
  const orange = b.addColor(0xeb6424);
  const glass = b.addColor(0x203547);
  const beacon = b.addColor(0x3ba6ff);

  b.hull(
    [
      [-4.7, 1.0, 1.22, -0.38, 0.78],
      [1.8, 0.95, 1.18, -0.38, 0.88],
      [4.8, 0.14, 0.3, -0.1, 1.08],
    ],
    navy,
    white,
  );
  b.box(0, 0.74, 0.2, 2.46, 0.24, 7.6, orange);
  b.box(0, 1.34, -0.7, 2.0, 1.0, 4.4, white);
  b.box(0, 1.46, -0.4, 2.08, 0.48, 3.4, glass);
  b.box(0, 1.94, -0.2, 0.52, 0.22, 0.35, beacon);

  return b.finish('venice-emergency', 'Polizia & 118 Emergency Launch', 'vessel', [beacon, glass]);
}

/** Venetian Porter Handcart (Carrello) loaded with crates for last-mile bridge logistics. */
function makeHandcart(): AuthoredModel {
  const b = new ModelBuilder();
  const steel = b.addColor(0x465259);
  const wood = b.addColor(0xc8995a);
  const produce = b.addColor(0x5d8d4a);
  const wine = b.addColor(0x9a3330);

  b.box(0, 0.26, 0, 0.76, 0.1, 1.15, steel);
  b.box(-0.36, 0.16, 0.1, 0.08, 0.32, 0.32, steel);
  b.box(0.36, 0.16, 0.1, 0.08, 0.32, 0.32, steel);
  b.box(0, 0.85, -0.52, 0.74, 1.1, 0.08, steel);
  b.box(0, 0.58, 0.08, 0.68, 0.52, 0.88, wood);
  b.box(-0.16, 1.02, 0.1, 0.32, 0.36, 0.42, produce);
  b.box(0.18, 1.0, 0.08, 0.3, 0.32, 0.4, wine);

  return b.finish('venice-handcart', 'Venetian Porter Handcart', 'prop');
}

/** Outdoor Venetian Café Table with Peaked Ivory Parasol & Bistro Chairs (Caffè Florian / Quadri style). */
function makeCafeSet(): AuthoredModel {
  const b = new ModelBuilder();
  const linen = b.addColor(0xf3ece0);
  const canopy = b.addColor(0xefe6d4);
  const trim = b.addColor(0x8e332c);
  const bronze = b.addColor(0x363a3e);
  const rattan = b.addColor(0xa68258);
  const brass = b.addColor(0xc9a24c);

  // Slender wrought-iron table base, pedestal & umbrella pole
  b.box(0, 0.03, 0, 0.56, 0.06, 0.08, bronze);
  b.box(0, 0.03, 0, 0.08, 0.06, 0.56, bronze);
  b.box(0, 0.39, 0, 0.07, 0.72, 0.07, bronze);
  b.box(0, 1.56, 0, 0.055, 1.62, 0.055, bronze);
  // Draped octagonal-feel café tablecloth + tabletop & tiny espresso cups
  b.box(0, 0.75, 0, 0.96, 0.07, 0.96, linen);
  b.box(0, 0.70, 0, 0.92, 0.12, 0.92, linen);
  b.box(-0.22, 0.82, 0.14, 0.10, 0.07, 0.10, canopy);
  b.box(0.20, 0.82, -0.18, 0.10, 0.07, 0.10, canopy);

  // Peaked 4-sided pyramidal Venetian canvas umbrella canopy + subtle burgundy valance skirt + brass finial
  const eave = 1.04;
  const eaveY = 2.08;
  const peakY = 2.48;
  const apex: [number, number, number] = [0, peakY, 0];
  const c0: [number, number, number] = [-eave, eaveY, eave];
  const c1: [number, number, number] = [eave, eaveY, eave];
  const c2: [number, number, number] = [eave, eaveY, -eave];
  const c3: [number, number, number] = [-eave, eaveY, -eave];
  // Outer sloped canopy faces (CCW outward) + underside so it never disappears from low camera angles
  b.tri(c0, c1, apex, canopy);
  b.tri(c1, c2, apex, canopy);
  b.tri(c2, c3, apex, canopy);
  b.tri(c3, c0, apex, canopy);
  b.tri(c1, c0, apex, linen);
  b.tri(c2, c1, apex, linen);
  b.tri(c3, c2, apex, linen);
  b.tri(c0, c3, apex, linen);
  // Thin burgundy perimeter valance skirt around eave
  const valY = 1.98;
  b.box(0, (eaveY + valY) * 0.5, eave, eave * 2, eaveY - valY, 0.03, trim);
  b.box(0, (eaveY + valY) * 0.5, -eave, eave * 2, eaveY - valY, 0.03, trim);
  b.box(eave, (eaveY + valY) * 0.5, 0, 0.03, eaveY - valY, eave * 2, trim);
  b.box(-eave, (eaveY + valY) * 0.5, 0, 0.03, eaveY - valY, eave * 2, trim);
  b.box(0, peakY + 0.05, 0, 0.07, 0.10, 0.07, brass);

  // Four slender Venetian bistro chairs with thin corner legs, rattan seats & upright backrests
  const chairs: [number, number, number, number][] = [
    [-0.78, 0, -1, 0],
    [0.78, 0, 1, 0],
    [0, -0.78, 0, -1],
    [0, 0.78, 0, 1],
  ];
  for (const [cx, cz, bx, bz] of chairs) {
    // 4 slender chair legs
    for (const lx of [-0.15, 0.15]) {
      for (const lz of [-0.15, 0.15]) {
        b.box(cx + lx, 0.22, cz + lz, 0.04, 0.44, 0.04, bronze);
      }
    }
    // Seat cushion
    b.box(cx, 0.45, cz, 0.36, 0.05, 0.36, rattan);
    // Upright outer backrest (aligned perpendicular to outward radial direction)
    if (bx !== 0) {
      b.box(cx + bx * 0.16, 0.68, cz, 0.045, 0.42, 0.34, bronze);
      b.box(cx + bx * 0.15, 0.72, cz, 0.05, 0.18, 0.28, rattan);
    } else {
      b.box(cx, 0.68, cz + bz * 0.16, 0.34, 0.42, 0.045, bronze);
      b.box(cx, 0.72, cz + bz * 0.15, 0.28, 0.18, 0.05, rattan);
    }
  }

  return b.finish('venice-cafe-set', 'Venetian Campo Café Table & Parasol', 'prop');
}

/** Rialto Mercato Market Stall with Awning and Fresh Produce/Seafood Crates. */
function makeMarketStall(): AuthoredModel {
  const b = new ModelBuilder();
  const wood = b.addColor(0x8c613d);
  const awning = b.addColor(0xd98a3c);
  const white = b.addColor(0xf3eee3);
  const green = b.addColor(0x4e8c45);
  const tomato = b.addColor(0xc94234);

  b.box(0, 0.46, 0, 2.8, 0.92, 1.25, wood);
  b.box(-1.32, 1.35, -0.52, 0.12, 2.5, 0.12, wood);
  b.box(1.32, 1.35, -0.52, 0.12, 2.5, 0.12, wood);
  b.box(-1.32, 1.22, 0.52, 0.12, 2.2, 0.12, wood);
  b.box(1.32, 1.22, 0.52, 0.12, 2.2, 0.12, wood);
  b.box(0, 2.48, 0, 3.05, 0.16, 1.65, awning);
  b.box(0, 2.52, 0, 1.0, 0.18, 1.68, white);
  b.box(-0.75, 1.08, 0, 0.9, 0.34, 0.95, green);
  b.box(0.55, 1.08, 0, 1.0, 0.34, 0.95, tomato);

  return b.finish('venice-market-stall', 'Rialto Market Stall', 'prop');
}

/** Stylized low-poly Venetian person (slot 0 skin, 1 hair, 2 top, 3 bottom, 4 shoes/bag). */
function makePerson(): AuthoredModel {
  const b = new ModelBuilder();
  const skin = b.addColor(0xe6b894);
  const hair = b.addColor(0x3a2a1e);
  const top = b.addColor(0xd87a4a);
  const bottom = b.addColor(0x2f3e56);
  const shoes = b.addColor(0x26282b);

  // Feet & legs
  b.box(-0.11, 0.08, 0.02, 0.12, 0.16, 0.24, shoes);
  b.box(0.11, 0.08, 0.02, 0.12, 0.16, 0.24, shoes);
  b.box(-0.11, 0.48, 0, 0.15, 0.66, 0.16, bottom);
  b.box(0.11, 0.48, 0, 0.15, 0.66, 0.16, bottom);
  // Torso & arms
  b.box(0, 1.08, 0, 0.42, 0.58, 0.24, top);
  b.box(-0.27, 1.04, 0, 0.12, 0.52, 0.14, top);
  b.box(0.27, 1.04, 0, 0.12, 0.52, 0.14, top);
  // Head & hair
  b.box(0, 1.54, 0, 0.24, 0.28, 0.24, skin);
  b.box(0, 1.66, -0.02, 0.26, 0.12, 0.26, hair);

  return b.finish('venice-person', 'Venetian Pedestrian', 'character');
}

export function buildAllOriginalModels(): AuthoredModel[] {
  return [
    makeVaporetto(),
    makeGondola(),
    makeTraghetto(),
    makeWaterTaxi(),
    makeCargoBarge(),
    makeWasteBarge(),
    makeEmergencyLaunch(),
    makeHandcart(),
    makeCafeSet(),
    makeMarketStall(),
    makePerson(),
  ];
}
