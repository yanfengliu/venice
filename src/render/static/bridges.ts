// Venice's 517 footbridges (parabolic arched stone, iron and wood spans plus bespoke
// architectural builds for Ponte di Rialto, Accademia, Scalzi and Costituzione) and Santa Lucia rails.

import * as THREE from 'three';
import { bridgeArchOffset } from '../../shared/geo.ts';
import type { BridgeData, Streets } from '../../shared/layout.ts';
import { elevationAt } from '../../shared/sestieri.ts';
import { MeshBuilder, ribbonPolyline, rgb, tint, type RGB } from '../builder.ts';

function addArchedSpan(
  builder: MeshBuilder,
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
  const deckThick = br.style === 'rialto' ? 1.0 : 0.42;
  const paraH = br.style === 'rialto' ? 1.25 : 0.92;
  const paraW = 0.24;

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
      tint(deckCol, 0.72),
    );
    // Side fascia thickness
    const sideCol = tint(parapetCol, 0.88);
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
      );
    }
  }

  // Bespoke Ponte di Rialto twin marble colonnaded shop arcades & central triumphal portico
  if (br.style === 'rialto') {
    const marble = rgb(0xebe4d6);
    const roofTile = rgb(0xb86245);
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
        builder.box(sx, sy, sz, sz + 4.4, len * 0.34, 2.8, heading, marble, roofTile);
      }
      // Central iconic double-arch triumphal portico at crown
      builder.box(mx + ox, my + oy, peakZ, peakZ + 6.4, 7.6, 3.2, heading, marble, marble);
      builder.box(mx + ox, my + oy, peakZ + 6.4, peakZ + 7.8, 8.2, 3.6, heading, roofTile, roofTile);
    }
  }

  // Ponte dell'Accademia warm timber truss ribs
  if (br.style === 'accademia') {
    const timber = rgb(0x7c5438);
    const heading = Math.atan2(dy, dx);
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const peakZ = baseZ + 0.25 + br.arch;
    for (const side of [-1, 1]) {
      builder.box(mx + nx * side * (hw - 0.3), my + ny * side * (hw - 0.3), peakZ - 1.2, peakZ + 1.3, len * 0.72, 0.45, heading, timber, timber);
    }
  }

  // Ponte della Costituzione modern red steel ribs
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
  const stoneDeck = rgb(0xd3c9b8);
  const istrianStone = rgb(0xe4ddd0);
  const ironCol = rgb(0x465156);
  const timberCol = rgb(0x8a6142);
  const glassDeck = rgb(0xb8ccd0);

  for (const br of streets.bridges) {
    const mx = (br.x0 + br.x1) / 2;
    const my = (br.y0 + br.y1) / 2;
    const baseZ = elevationAt(mx, my);
    if (br.style === 'rialto') addArchedSpan(builder, br, baseZ, istrianStone, istrianStone, 10);
    else if (br.style === 'accademia') addArchedSpan(builder, br, baseZ, timberCol, timberCol, 10);
    else if (br.style === 'scalzi') addArchedSpan(builder, br, baseZ, istrianStone, istrianStone, 10);
    else if (br.style === 'costituzione') addArchedSpan(builder, br, baseZ, glassDeck, rgb(0x9e322e), 10);
    else if (br.style === 'iron') addArchedSpan(builder, br, baseZ, stoneDeck, ironCol, 6);
    else addArchedSpan(builder, br, baseZ, stoneDeck, istrianStone, 6);
  }

  // Santa Lucia railway tracks over Ponte della Libertà (elevated viaduct decks across Scomenzera & Santa Chiara canals!)
  const railBallast = rgb(0x5d5a54);
  const railZ = (x: number, y: number): number => {
    const base = elevationAt(x, y) + 0.16;
    if (x > -1560 && x < -1340 && y > 720 && y < 940) {
      // Smooth viaduct arch clearance (6.4 m) over navigable Canale della Scomenzera (edge 99)
      const r = Math.min(1, Math.hypot((x + 1450) / 110, (y - 830) / 110));
      return base + (1 - r * r) * 5.2;
    }
    if (x > -1340 && x < -1160 && y > 380 && y < 540) {
      // Smooth viaduct arch clearance (6.4 m) over navigable Canale di Santa Chiara (edge 4)
      const r = Math.min(1, Math.hypot((x + 1252) / 95, (y - 462) / 85));
      return base + (1 - r * r) * 5.2;
    }
    return base;
  };
  for (const line of streets.rails) {
    ribbonPolyline(builder, line, 2.8, railZ, railBallast, 0.3);
  }

  const mesh = new THREE.Mesh(builder.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.renderOrder = 6;
  mesh.name = 'venice-bridges';
  group.add(mesh);

  return group;
}
