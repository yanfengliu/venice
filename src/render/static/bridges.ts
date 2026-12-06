// Venice's 706 footbridges (parabolic arched Istrian stone, iron and wood spans plus bespoke
// architectural builds for Ponte di Rialto, Accademia, Scalzi and Costituzione) and Santa Lucia
// timber-sleeper + steel railway tracks.

import * as THREE from 'three';
import { bridgeArchOffset } from '../../shared/geo.ts';
import type { BridgeData, Streets } from '../../shared/layout.ts';
import { elevationAt, railElevationAt, subdividePolyline } from '../../shared/sestieri.ts';
import { MeshBuilder, ribbonPolyline, rgb, tint, type RGB } from '../builder.ts';
import { enhanceVeniceMaterial, istrianStoneTextures, roofTileTexture } from '../textures.ts';

function addArchedSpan(
  builder: MeshBuilder,
  tileBuilder: MeshBuilder,
  br: BridgeData,
  baseZ: number,
  deckCol: RGB,
  parapetCol: RGB,
  segments = 8,
): void {
  const dx = br.x1 - br.x0;
  const dy = br.y1 - br.y0;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const hw = br.width / 2;
  const deckThick = br.style === 'rialto' ? 1.05 : 0.44;
  const paraH = br.style === 'rialto' ? 1.25 : 0.94;
  const paraW = br.style === 'rialto' ? 0.34 : 0.24;

  const archAt = (t: number): number => baseZ + 0.25 + bridgeArchOffset(t, br.arch);

  for (let i = 0; i < segments; i += 1) {
    const t0 = i / segments;
    const t1 = (i + 1) / segments;
    const ax = br.x0 + dx * t0;
    const ay = br.y0 + dy * t0;
    const bx = br.x0 + dx * t1;
    const by = br.y0 + dy * t1;
    const z0 = archAt(t0);
    const z1 = archAt(t1);
    const segL = len / segments;
    const u0 = t0 * len * 0.22;
    const u1 = t1 * len * 0.22;
    const vW = br.width * 0.22;

    // Top deck (CCW from +Y upward normal) & soffit underside (downward normal)
    builder.quad(
      ax - nx * hw,
      ay - ny * hw,
      z0,
      bx - nx * hw,
      by - ny * hw,
      z1,
      bx + nx * hw,
      by + ny * hw,
      z1,
      ax + nx * hw,
      ay + ny * hw,
      z0,
      deckCol,
      u0,
      0,
      u1,
      vW,
    );
    builder.quad(
      ax - nx * hw,
      ay - ny * hw,
      z0 - deckThick,
      ax + nx * hw,
      ay + ny * hw,
      z0 - deckThick,
      bx + nx * hw,
      by + ny * hw,
      z1 - deckThick,
      bx - nx * hw,
      by - ny * hw,
      z1 - deckThick,
      tint(deckCol, 0.70),
      u0,
      0,
      u1,
      vW,
    );
    // Side stone arch fascia + parapet wall
    const sideCol = tint(parapetCol, 0.90);
    builder.quad(
      ax - nx * hw,
      ay - ny * hw,
      z0 - deckThick,
      bx - nx * hw,
      by - ny * hw,
      z1 - deckThick,
      bx - nx * hw,
      by - ny * hw,
      z1 + paraH,
      ax - nx * hw,
      ay - ny * hw,
      z0 + paraH,
      sideCol,
      0,
      0,
      segL * 0.25,
      (deckThick + paraH) * 0.25,
    );
    builder.quad(
      bx + nx * hw,
      by + ny * hw,
      z1 - deckThick,
      ax + nx * hw,
      ay + ny * hw,
      z0 - deckThick,
      ax + nx * hw,
      ay + ny * hw,
      z0 + paraH,
      bx + nx * hw,
      by + ny * hw,
      z1 + paraH,
      sideCol,
      0,
      0,
      segL * 0.25,
      (deckThick + paraH) * 0.25,
    );
    // Parapet top coping (upward +Y normal on both sides)
    for (const side of [-1, 1]) {
      const lo = side === 1 ? hw - paraW : -hw;
      const hi = side === 1 ? hw : -(hw - paraW);
      builder.quad(
        ax + nx * lo,
        ay + ny * lo,
        z0 + paraH,
        bx + nx * lo,
        by + ny * lo,
        z1 + paraH,
        bx + nx * hi,
        by + ny * hi,
        z1 + paraH,
        ax + nx * hi,
        ay + ny * hi,
        z0 + paraH,
        parapetCol,
        u0,
        0,
        u1,
        0.2,
      );
    }
  }

  // Bespoke Ponte di Rialto: twin colonnaded Istrian marble shop arcades with recessed arched
  // bays, pitched terracotta-tiled arcade roofs, and iconic central double-arch triumphal pediment!
  if (br.style === 'rialto') {
    const marble = rgb(0xeee7d9);
    const marbleShade = rgb(0xdad1c1);
    const archDark = rgb(0x3a322c);
    const roofTile = rgb(0xc46b4b);
    const heading = Math.atan2(dy, dx);
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const peakZ = baseZ + 0.25 + br.arch;
    // Two parallel colonnaded shop rows along the inclined ramps
    for (const side of [-1, 1]) {
      const ox = nx * side * 3.8;
      const oy = ny * side * 3.8;
      for (let k = 0; k < 2; k += 1) {
        const t = k === 0 ? 0.26 : 0.74;
        const sx = br.x0 + dx * t + ox;
        const sy = br.y0 + dy * t + oy;
        const sz = archAt(t);
        const wingL = len * 0.34;
        // Recessed dark shop interior core framed by carved marble cornice & piers
        builder.box(sx, sy, sz, sz + 3.8, wingL * 0.94, 2.35, heading, archDark, marbleShade);
        // 7 carved Istrian marble arcade piers flanking the 6 vaulted shop openings
        for (let p = 0; p <= 6; p += 1) {
          const frac = (p / 6 - 0.5) * wingL * 0.96;
          const px = sx + ux * frac;
          const py = sy + uy * frac;
          builder.box(px, py, sz, sz + 3.9, 0.62, 2.82, heading, marble, marble);
        }
        // Continuous carved marble entablature cornice band above the arches
        builder.box(sx, sy, sz + 3.7, sz + 4.45, wingL * 1.02, 2.95, heading, marble, marbleShade);
        // Pitched Venetian terracotta tiled roof over each shop wing!
        const cH = Math.cos(heading);
        const sH = Math.sin(heading);
        const rPt = (lx: number, ly: number): [number, number] => [sx + lx * cH - ly * sH, sy + lx * sH + ly * cH];
        const rHL = wingL * 0.52;
        const rHW = 1.62;
        const eaveZ = sz + 4.42;
        const ridgeZ = sz + 5.55;
        const [a0x, a0y] = rPt(-rHL, -rHW);
        const [a1x, a1y] = rPt(rHL, -rHW);
        const [b0x, b0y] = rPt(-rHL, rHW);
        const [b1x, b1y] = rPt(rHL, rHW);
        const [r0x, r0y] = rPt(-rHL, 0);
        const [r1x, r1y] = rPt(rHL, 0);
        tileBuilder.quad(a0x, a0y, eaveZ, a1x, a1y, eaveZ, r1x, r1y, ridgeZ, r0x, r0y, ridgeZ, roofTile, 0, 0, wingL * 0.24, 0.55);
        tileBuilder.quad(b1x, b1y, eaveZ, b0x, b0y, eaveZ, r0x, r0y, ridgeZ, r1x, r1y, ridgeZ, tint(roofTile, 0.94), 0, 0, wingL * 0.24, 0.55);
      }
      // Central iconic triumphal portico at crown: dark central arch + twin marble piers + triangular pediment!
      builder.box(mx + ox, my + oy, peakZ, peakZ + 5.8, 6.2, 2.55, heading, archDark, marbleShade);
      for (const pOff of [-3.2, 3.2]) {
        builder.box(mx + ox + ux * pOff, my + oy + uy * pOff, peakZ, peakZ + 6.3, 1.35, 3.3, heading, marble, marble);
      }
      builder.box(mx + ox, my + oy, peakZ + 5.5, peakZ + 6.55, 8.2, 3.5, heading, marble, marble);
      // Classical pediment gable & terracotta crown roof
      const cH = Math.cos(heading);
      const sH = Math.sin(heading);
      const pPt = (lx: number, ly: number): [number, number] => [mx + ox + lx * cH - ly * sH, my + oy + lx * sH + ly * cH];
      const [g0x, g0y] = pPt(-4.3, -1.85);
      const [g1x, g1y] = pPt(4.3, -1.85);
      const [g2x, g2y] = pPt(4.3, 1.85);
      const [g3x, g3y] = pPt(-4.3, 1.85);
      const [t0x, t0y] = pPt(0, -1.85);
      const [t1x, t1y] = pPt(0, 1.85);
      const pedZ = peakZ + 6.55;
      const apexZ = peakZ + 8.35;
      // Front & back triangular marble tympana
      builder.tri(g0x, g0y, pedZ, g1x, g1y, pedZ, t0x, t0y, apexZ, marble);
      builder.tri(g2x, g2y, pedZ, g3x, g3y, pedZ, t1x, t1y, apexZ, marble);
      // Sloped terracotta portico roof planes
      tileBuilder.quad(g0x, g0y, pedZ, t0x, t0y, apexZ, t1x, t1y, apexZ, g3x, g3y, pedZ, roofTile, 0, 0, 1.2, 0.9);
      tileBuilder.quad(t0x, t0y, apexZ, g1x, g1y, pedZ, g2x, g2y, pedZ, t1x, t1y, apexZ, tint(roofTile, 0.92), 0, 0, 1.2, 0.9);
    }
  }

  // Ponte dell'Accademia warm timber truss ribs & cross-bracing
  if (br.style === 'accademia') {
    const timber = rgb(0x744d32);
    const timberDark = rgb(0x563924);
    const heading = Math.atan2(dy, dx);
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const peakZ = baseZ + 0.25 + br.arch;
    for (const side of [-1, 1]) {
      builder.box(mx + nx * side * (hw - 0.3), my + ny * side * (hw - 0.3), peakZ - 1.2, peakZ + 1.35, len * 0.74, 0.48, heading, timber, timberDark);
    }
  }

  // Ponte della Costituzione modern crimson-red steel arch ribs
  if (br.style === 'costituzione') {
    const steel = rgb(0x9e322e);
    const heading = Math.atan2(dy, dx);
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const peakZ = baseZ + 0.25 + br.arch;
    builder.box(mx, my, peakZ - 1.4, peakZ - 0.3, len * 0.85, br.width * 0.5, heading, steel, steel);
  }
}

export function buildBridgesAndRails(streets: Streets): THREE.Group {
  const group = new THREE.Group();
  group.name = 'venice-bridges-and-rails';

  const builder = new MeshBuilder();
  const tileBuilder = new MeshBuilder();
  const stoneDeck = rgb(0xd0c6b5);
  const istrianStone = rgb(0xe7e0d2);
  const ironCol = rgb(0x3b464b);
  const timberCol = rgb(0x845c3d);
  const glassDeck = rgb(0xb8ccd0);

  for (const br of streets.bridges) {
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const baseZ = elevationAt(mx, my);
    if (br.style === 'rialto') addArchedSpan(builder, tileBuilder, br, baseZ, istrianStone, istrianStone, 16);
    else if (br.style === 'accademia') addArchedSpan(builder, tileBuilder, br, baseZ, timberCol, timberCol, 12);
    else if (br.style === 'scalzi') addArchedSpan(builder, tileBuilder, br, baseZ, istrianStone, istrianStone, 12);
    else if (br.style === 'costituzione') addArchedSpan(builder, tileBuilder, br, baseZ, glassDeck, rgb(0x9e322e), 12);
    else if (br.style === 'iron') addArchedSpan(builder, tileBuilder, br, baseZ, stoneDeck, ironCol, 6);
    else addArchedSpan(builder, tileBuilder, br, baseZ, stoneDeck, istrianStone, 6);
  }

  // Santa Lucia railway tracks over Ponte della Libertà (crushed dark granite ballast + twin steel rails,
  // subdivided <= 4 m so viaduct elevation matches railElevationAt verbatim, F2; emitted in a non-shadow-casting
  // mesh so thin rail ribbons never waste shadow-map draw work!)
  const railBuilder = new MeshBuilder();
  const railBallast = rgb(0x4b4640);
  const steelRail = rgb(0x9ca6ad);
  const railTrackZ = (x: number, y: number): number => {
    const rz = railElevationAt(x, y);
    const gz = elevationAt(x, y);
    return rz <= gz + 0.25 ? gz + 0.08 : rz;
  };
  for (const line of streets.rails) {
    let elevated = false;
    for (let k = 0; k < line.length; k += 2) {
      if (railElevationAt(line[k], line[k + 1]) > elevationAt(line[k], line[k + 1]) + 0.25) {
        elevated = true;
        break;
      }
    }
    const sub = subdividePolyline(line, elevated ? 4 : 16);
    ribbonPolyline(railBuilder, sub, 2.6, railTrackZ, railBallast, 0.35);
    for (const gauge of [-0.72, 0.72]) {
      const shifted: number[] = [];
      for (let k = 0; k < sub.length; k += 2) {
        const prev = Math.max(0, k - 2);
        const next = Math.min(sub.length - 2, k + 2);
        const dx = sub[next] - sub[prev];
        const dy = sub[next + 1] - sub[prev + 1];
        const l = Math.hypot(dx, dy) || 1;
        shifted.push(sub[k] - (dy / l) * gauge, sub[k + 1] + (dx / l) * gauge);
      }
      ribbonPolyline(railBuilder, shifted, 0.16, (x, y) => railTrackZ(x, y) + 0.06, steelRail, 0.5);
    }
  }

  const stonePbr = istrianStoneTextures();
  const mesh = new THREE.Mesh(
    builder.build(),
    enhanceVeniceMaterial(
      new THREE.MeshLambertMaterial({
        vertexColors: true,
        map: stonePbr.map,
      }),
      { macroStrength: 0.18, hueDrift: 0.03, key: 'bridges-stone' },
    ),
  );
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.renderOrder = 6;
  mesh.name = 'venice-bridges';
  group.add(mesh);

  if (railBuilder.count > 0) {
    const railsMesh = new THREE.Mesh(
      railBuilder.build(),
      new THREE.MeshLambertMaterial({ vertexColors: true, map: stonePbr.map }),
    );
    railsMesh.castShadow = false;
    railsMesh.receiveShadow = true;
    railsMesh.renderOrder = 6;
    railsMesh.name = 'venice-bridge-rails';
    group.add(railsMesh);
  }

  if (tileBuilder.count > 0) {
    const roofPbr = roofTileTexture();
    const rialtoRoofMesh = new THREE.Mesh(
      tileBuilder.build(),
      enhanceVeniceMaterial(
        new THREE.MeshLambertMaterial({
          vertexColors: true,
          map: roofPbr.map,
        }),
        { macroStrength: 0.18, hueDrift: 0.04, key: 'bridges-tiles' },
      ),
    );
    rialtoRoofMesh.castShadow = true;
    rialtoRoofMesh.receiveShadow = true;
    rialtoRoofMesh.renderOrder = 6;
    rialtoRoofMesh.name = 'venice-bridge-roofs';
    group.add(rialtoRoofMesh);
  }

  return group;
}
