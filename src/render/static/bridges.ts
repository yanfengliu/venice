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
    // Side stone arch fascia + solid 3D parapet walls (outer face, inner face, top coping, and abutment end caps —
    // zero back-face-culled floating coping ribbons from any viewing angle, R17!)
    const sideCol = tint(parapetCol, 0.90);
    const innerCol = tint(parapetCol, 0.84);
    const innerHW = hw - paraW;
    // Outer parapet faces (-n and +n)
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
    // Inner parapet faces (+n for -side wall, -n for +side wall)
    builder.quad(
      bx - nx * innerHW,
      by - ny * innerHW,
      z1,
      ax - nx * innerHW,
      ay - ny * innerHW,
      z0,
      ax - nx * innerHW,
      ay - ny * innerHW,
      z0 + paraH,
      bx - nx * innerHW,
      by - ny * innerHW,
      z1 + paraH,
      innerCol,
      0,
      0,
      segL * 0.25,
      paraH * 0.25,
    );
    builder.quad(
      ax + nx * innerHW,
      ay + ny * innerHW,
      z0,
      bx + nx * innerHW,
      by + ny * innerHW,
      z1,
      bx + nx * innerHW,
      by + ny * innerHW,
      z1 + paraH,
      ax + nx * innerHW,
      ay + ny * innerHW,
      z0 + paraH,
      innerCol,
      0,
      0,
      segL * 0.25,
      paraH * 0.25,
    );
    // Parapet top coping (upward +Y normal on both sides) & closed abutment end caps
    for (const side of [-1, 1]) {
      const lo = side === 1 ? innerHW : -hw;
      const hi = side === 1 ? hw : -innerHW;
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
      if (i === 0) {
        builder.quad(
          ax + nx * hi,
          ay + ny * hi,
          z0 - deckThick,
          ax + nx * lo,
          ay + ny * lo,
          z0 - deckThick,
          ax + nx * lo,
          ay + ny * lo,
          z0 + paraH,
          ax + nx * hi,
          ay + ny * hi,
          z0 + paraH,
          sideCol,
          0,
          0,
          0.12,
          (deckThick + paraH) * 0.25,
        );
      }
      if (i === segments - 1) {
        builder.quad(
          bx + nx * lo,
          by + ny * lo,
          z1 - deckThick,
          bx + nx * hi,
          by + ny * hi,
          z1 - deckThick,
          bx + nx * hi,
          by + ny * hi,
          z1 + paraH,
          bx + nx * lo,
          by + ny * lo,
          z1 + paraH,
          sideCol,
          0,
          0,
          0.12,
          (deckThick + paraH) * 0.25,
        );
      }
    }
    if (i === 0) {
      builder.quad(
        ax + nx * innerHW,
        ay + ny * innerHW,
        z0 - deckThick,
        ax - nx * innerHW,
        ay - ny * innerHW,
        z0 - deckThick,
        ax - nx * innerHW,
        ay - ny * innerHW,
        z0,
        ax + nx * innerHW,
        ay + ny * innerHW,
        z0,
        sideCol,
        0,
        0,
        vW,
        deckThick * 0.25,
      );
    }
    if (i === segments - 1) {
      builder.quad(
        bx - nx * innerHW,
        by - ny * innerHW,
        z1 - deckThick,
        bx + nx * innerHW,
        by + ny * innerHW,
        z1 - deckThick,
        bx + nx * innerHW,
        by + ny * innerHW,
        z1,
        bx - nx * innerHW,
        by - ny * innerHW,
        z1,
        sideCol,
        0,
        0,
        vW,
        deckThick * 0.25,
      );
    }
  }

  // Bespoke Ponte di Rialto: twin inclined colonnaded Istrian marble shop arcades seated solidly on the
  // bridge arch at every column, sloped pitched terracotta arcade roofs, and central triumphal pediment!
  if (br.style === 'rialto') {
    const marble = rgb(0xeee7d9);
    const marbleShade = rgb(0xdad1c1);
    const archDark = rgb(0x3a322c);
    const roofTile = rgb(0xc46b4b);
    const heading = Math.atan2(dy, dx);
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const peakZ = baseZ + 0.25 + br.arch;
    // Exact piecewise-linear bridge deck elevation matching the 16 rendered bridge segments above
    const deckZAt = (t: number): number => {
      const clamped = Math.max(0, Math.min(1, t));
      const f = clamped * segments;
      const i0 = Math.min(segments - 1, Math.floor(f));
      const a = f - i0;
      return archAt(i0 / segments) * (1 - a) + archAt((i0 + 1) / segments) * a;
    };
    const emitSlopedPrism = (
      target: MeshBuilder,
      tA: number,
      tB: number,
      ox: number,
      oy: number,
      halfW: number,
      zBotA: number,
      zTopA: number,
      zBotB: number,
      zTopB: number,
      sideCol: RGB,
      topCol: RGB,
    ): void => {
      const ax = br.x0 + dx * tA + ox;
      const ay = br.y0 + dy * tA + oy;
      const bx = br.x0 + dx * tB + ox;
      const by = br.y0 + dy * tB + oy;
      const lx = nx * halfW;
      const ly = ny * halfW;
      const wLen = Math.abs(tB - tA) * len;
      // -n side face (outward normal -n)
      target.quad(ax - lx, ay - ly, zBotA, bx - lx, by - ly, zBotB, bx - lx, by - ly, zTopB, ax - lx, ay - ly, zTopA, sideCol, 0, 0, wLen * 0.25, 1);
      // +n side face (outward normal +n)
      target.quad(bx + lx, by + ly, zBotB, ax + lx, ay + ly, zBotA, ax + lx, ay + ly, zTopA, bx + lx, by + ly, zTopB, sideCol, 0, 0, wLen * 0.25, 1);
      // Top cap (+Z normal)
      target.quad(ax - lx, ay - ly, zTopA, bx - lx, by - ly, zTopB, bx + lx, by + ly, zTopB, ax + lx, ay + ly, zTopA, topCol, 0, 0, wLen * 0.25, halfW * 0.5);
      // End caps
      target.quad(ax + lx, ay + ly, zBotA, ax - lx, ay - ly, zBotA, ax - lx, ay - ly, zTopA, ax + lx, ay + ly, zTopA, sideCol, 0, 0, halfW * 0.5, 1);
      target.quad(bx - lx, by - ly, zBotB, bx + lx, by + ly, zBotB, bx + lx, by + ly, zTopB, bx - lx, by - ly, zTopB, sideCol, 0, 0, halfW * 0.5, 1);
    };

    // Two parallel colonnaded shop rows following the inclined stone ramps cleanly into the bridge deck
    for (const side of [-1, 1]) {
      const ox = nx * side * 3.8;
      const oy = ny * side * 3.8;
      for (let k = 0; k < 2; k += 1) {
        const tA = k === 0 ? 0.095 : 0.575;
        const tB = k === 0 ? 0.425 : 0.905;
        const zA = deckZAt(tA);
        const zB = deckZAt(tB);
        const wingL = (tB - tA) * len;
        // Sloped recessed dark shop interior core seated 0.30 m into bridge deck
        emitSlopedPrism(builder, tA, tB, ox, oy, 1.15, zA - 0.30, zA + 3.80, zB - 0.30, zB + 3.80, archDark, marbleShade);
        // 7 carved Istrian marble arcade piers flanking the 6 vaulted shop openings — EVERY column base seated solidly at its own deckZAt(tp)!
        for (let p = 0; p <= 6; p += 1) {
          const frac = p / 6;
          const tp = tA + frac * (tB - tA);
          const px = br.x0 + dx * tp + ox;
          const py = br.y0 + dy * tp + oy;
          const colBaseZ = Math.min(deckZAt(tp - 0.35 / len), deckZAt(tp + 0.35 / len)) - 0.30;
          const colTopZ = (zA + (zB - zA) * frac) + 3.92;
          builder.box(px, py, colBaseZ, colTopZ, 0.62, 2.82, heading, marble, marble);
        }
        // Continuous sloped carved marble entablature cornice band above the inclined arcade arches
        emitSlopedPrism(builder, tA - 0.008, tB + 0.008, ox, oy, 1.48, zA + 3.70, zA + 4.45, zB + 3.70, zB + 4.45, marble, marbleShade);
        // Sloped pitched Venetian terracotta tiled roof over each shop wing (outward normals!)
        const tRa = tA - 0.012;
        const tRb = tB + 0.012;
        const eaveZa = zA + 4.42;
        const eaveZb = zB + 4.42;
        const ridgeZa = zA + 5.55;
        const ridgeZb = zB + 5.55;
        const rHW = 1.62;
        const a0x = br.x0 + dx * tRa + ox - nx * rHW;
        const a0y = br.y0 + dy * tRa + oy - ny * rHW;
        const a1x = br.x0 + dx * tRb + ox - nx * rHW;
        const a1y = br.y0 + dy * tRb + oy - ny * rHW;
        const b0x = br.x0 + dx * tRa + ox + nx * rHW;
        const b0y = br.y0 + dy * tRa + oy + ny * rHW;
        const b1x = br.x0 + dx * tRb + ox + nx * rHW;
        const b1y = br.y0 + dy * tRb + oy + ny * rHW;
        const r0x = br.x0 + dx * tRa + ox;
        const r0y = br.y0 + dy * tRa + oy;
        const r1x = br.x0 + dx * tRb + ox;
        const r1y = br.y0 + dy * tRb + oy;
        tileBuilder.quad(a0x, a0y, eaveZa, a1x, a1y, eaveZb, r1x, r1y, ridgeZb, r0x, r0y, ridgeZa, roofTile, 0, 0, wingL * 0.24, 0.55);
        tileBuilder.quad(b1x, b1y, eaveZb, b0x, b0y, eaveZa, r0x, r0y, ridgeZa, r1x, r1y, ridgeZb, tint(roofTile, 0.94), 0, 0, wingL * 0.24, 0.55);
      }
      // Central iconic triumphal portico at crown: seated cleanly down into crown deck!
      const crownBaseZ = Math.min(deckZAt(0.43), deckZAt(0.57)) - 0.30;
      builder.box(mx + ox, my + oy, crownBaseZ, peakZ + 5.8, 6.2, 2.55, heading, archDark, marbleShade);
      for (const pOff of [-3.2, 3.2]) {
        const tp = 0.5 + pOff / len;
        const pBase = Math.min(deckZAt(tp - 0.7 / len), deckZAt(tp + 0.7 / len)) - 0.30;
        builder.box(mx + ox + ux * pOff, my + oy + uy * pOff, pBase, peakZ + 6.3, 1.35, 3.3, heading, marble, marble);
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

  // Ponte dell'Accademia arched Venetian timber truss ribs & balustrade posts following the true arch curve
  if (br.style === 'accademia') {
    const timber = rgb(0x744d32);
    const timberDark = rgb(0x563924);
    const heading = Math.atan2(dy, dx);
    for (const side of [-1, 1]) {
      const ox = nx * side * (hw - 0.14);
      const oy = ny * side * (hw - 0.14);
      for (let k = 1; k < segments; k += 1) {
        const tk = k / segments;
        const px = br.x0 + dx * tk + ox;
        const py = br.y0 + dy * tk + oy;
        const zk = archAt(tk);
        builder.box(px, py, zk - deckThick - 0.55, zk + paraH + 0.32, 0.34, 0.36, heading, timberDark, timber);
      }
      // Arched upper handrail chord seated across the timber posts
      for (let k = 0; k < segments; k += 1) {
        const t0 = k / segments;
        const t1 = (k + 1) / segments;
        const mx = br.x0 + dx * ((t0 + t1) * 0.5) + ox;
        const my = br.y0 + dy * ((t0 + t1) * 0.5) + oy;
        const zm = (archAt(t0) + archAt(t1)) * 0.5;
        builder.box(mx, my, zm + paraH + 0.08, zm + paraH + 0.32, len / segments + 0.18, 0.32, heading, timber, timber);
      }
    }
  }

  // Ponte della Costituzione modern crimson-red steel arch spine seated beneath the glass arch
  if (br.style === 'costituzione') {
    const steel = rgb(0x9e322e);
    const heading = Math.atan2(dy, dx);
    for (let k = 1; k < segments - 1; k += 1) {
      const t0 = k / segments;
      const t1 = (k + 1) / segments;
      const mx = br.x0 + dx * ((t0 + t1) * 0.5);
      const my = br.y0 + dy * ((t0 + t1) * 0.5);
      const zm = (archAt(t0) + archAt(t1)) * 0.5;
      builder.box(mx, my, zm - deckThick - 0.85, zm - deckThick, len / segments + 0.12, br.width * 0.56, heading, steel, steel);
    }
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
  const bridgeMat = enhanceVeniceMaterial(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: stonePbr.map,
      normalMap: stonePbr.normalMap,
      normalScale: new THREE.Vector2(0.88, 0.88),
      roughnessMap: stonePbr.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    }),
    { macroStrength: 0.18, groundAo: true, hueDrift: 0.03, key: 'bridges-stone-pbr' },
  );
  bridgeMat.userData.skipEnvMap = true;
  const mesh = new THREE.Mesh(builder.build(true), bridgeMat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.renderOrder = 6;
  mesh.name = 'venice-bridges';
  group.add(mesh);

  if (railBuilder.count > 0) {
    const railMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: stonePbr.map,
      roughness: 0.58,
      metalness: 0.32,
    });
    railMat.userData.skipEnvMap = true;
    const railsMesh = new THREE.Mesh(railBuilder.build(), railMat);
    railsMesh.castShadow = false;
    railsMesh.receiveShadow = true;
    railsMesh.renderOrder = 6;
    railsMesh.name = 'venice-bridge-rails';
    group.add(railsMesh);
  }

  if (tileBuilder.count > 0) {
    const roofPbr = roofTileTexture();
    const rialtoRoofMat = enhanceVeniceMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        map: roofPbr.map,
        normalMap: roofPbr.normalMap,
        normalScale: new THREE.Vector2(1.0, 1.0),
        roughnessMap: roofPbr.roughnessMap,
        roughness: 1.0,
        metalness: 0.0,
      }),
      { macroStrength: 0.18, hueDrift: 0.04, key: 'bridges-tiles-pbr' },
    );
    rialtoRoofMat.userData.skipEnvMap = true;
    const rialtoRoofMesh = new THREE.Mesh(tileBuilder.build(true), rialtoRoofMat);
    rialtoRoofMesh.castShadow = true;
    rialtoRoofMesh.receiveShadow = true;
    rialtoRoofMesh.renderOrder = 6;
    rialtoRoofMesh.name = 'venice-bridge-roofs';
    group.add(rialtoRoofMesh);
  }

  return group;
}
