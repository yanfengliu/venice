// The static city is drawn through an index from its distinct vertices (weldVertices in src/render/builder.ts):
// it must draw exactly what was emitted, and the city must stay indexed, since three vertices to a triangle cost
// the owner's GPU 1.5 to 2.6 ms a frame at 5K.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { MeshBuilder, rgb, weldVertices, type VertexStream } from '../src/render/builder.ts';
import { buildStaticWorld } from '../src/render/world.ts';
import { asEmitted } from './helpers/emitted.ts';
import { loadDiskLayout } from './helpers/layout.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every stored bit of one vertex, as a string. */
function bitsOf(s: VertexStream, i: number): string {
  const pos = new Uint32Array(s.pos.buffer, s.pos.byteOffset, s.count * 3);
  const uv = new Uint32Array(s.uv.buffer, s.uv.byteOffset, s.count * 2);
  const nor = new Uint32Array(s.nor.buffer, s.nor.byteOffset, s.count);
  const col = new Uint32Array(s.col.buffer, s.col.byteOffset, s.count);
  return [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], uv[i * 2], uv[i * 2 + 1], nor[i], col[i]].join(',');
}

function emptyStream(count: number): VertexStream {
  return { count, pos: new Float32Array(count * 3), uv: new Float32Array(count * 2), nor: new Int8Array(count * 4), col: new Uint8Array(count * 4) };
}

function copyVertex(from: VertexStream, i: number, to: VertexStream, k: number): void {
  to.pos.set(from.pos.subarray(i * 3, i * 3 + 3), k * 3);
  to.uv.set(from.uv.subarray(i * 2, i * 2 + 2), k * 2);
  to.nor.set(from.nor.subarray(i * 4, i * 4 + 4), k * 4);
  to.col.set(from.col.subarray(i * 4, i * 4 + 4), k * 4);
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
/** The next float away from zero: the smallest change a stored position can take. */
function oneUlp(x: number): number {
  f32[0] = x;
  u32[0] += 1;
  return f32[0];
}

/** A pool of vertices, some followed by twins that differ from the one before in one stored field only. */
function pool(rand: () => number, size: number): VertexStream {
  const p = emptyStream(size);
  for (let k = 0; k < size; k += 1) {
    if (k === 0 || rand() < 0.5) {
      for (let c = 0; c < 3; c += 1) p.pos[k * 3 + c] = rand() < 0.3 ? 0 : Math.round((rand() - 0.5) * 2000) / 4;
      for (let c = 0; c < 2; c += 1) p.uv[k * 2 + c] = Math.round(rand() * 16) / 4;
      for (let c = 0; c < 3; c += 1) p.nor[k * 4 + c] = Math.round((rand() - 0.5) * 254);
      for (let c = 0; c < 3; c += 1) p.col[k * 4 + c] = Math.floor(rand() * 256);
      p.col[k * 4 + 3] = 255;
      continue;
    }
    copyVertex(p, k - 1, p, k);
    const field = Math.floor(rand() * 5);
    if (field === 0) {
      // Zero to minus zero and back, or a value to zero
      const c = k * 3 + Math.floor(rand() * 3);
      p.pos[c] = Object.is(p.pos[c], 0) ? -0 : 0;
    } else if (field === 1) p.pos[k * 3 + Math.floor(rand() * 3)] = oneUlp(p.pos[k * 3]);
    else if (field === 2) p.uv[k * 2 + Math.floor(rand() * 2)] += 0.25;
    else if (field === 3) p.nor[k * 4 + Math.floor(rand() * 3)] ^= 1;
    else p.col[k * 4 + Math.floor(rand() * 3)] ^= 1;
  }
  return p;
}

describe('weldVertices', () => {
  it('draws every emitted vertex from one equal to it in every stored bit, and shares every equal pair', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const rand = mulberry32(seed);
      const from = pool(rand, 2 + Math.floor(rand() * 60));
      const count = 3 * (1 + Math.floor(rand() * 300));
      const stream = emptyStream(count);
      for (let k = 0; k < count; k += 1) copyVertex(from, Math.floor(rand() * from.count), stream, k);

      const welded = weldVertices(stream);
      expect(welded.index.length).toBe(count);
      const emitted = new Set<string>();
      for (let k = 0; k < count; k += 1) {
        emitted.add(bitsOf(stream, k));
        expect(welded.index[k]).toBeLessThan(welded.count);
        expect(bitsOf(welded, welded.index[k]), `seed ${seed} vertex ${k}`).toBe(bitsOf(stream, k));
      }
      // As few vertices as there are distinct ones, each kept once
      expect(welded.count).toBe(emitted.size);
      const kept = new Set<string>();
      for (let k = 0; k < welded.count; k += 1) kept.add(bitsOf(welded, k));
      expect(kept.size).toBe(welded.count);
    }
  });

  it('keeps apart vertices that differ in a single stored bit, -0 from 0 included', () => {
    const variants: ((s: VertexStream) => void)[] = [
      (s) => (s.pos[3] = -0),
      (s) => (s.pos[4] = Math.fround(1 + 2 ** -23)),
      (s) => (s.uv[3] = 0.5),
      (s) => (s.nor[5] = 1),
      (s) => (s.col[4] = 1),
      (s) => (s.col[7] = 254),
    ];
    for (const change of variants) {
      const s = emptyStream(3);
      s.pos.set([0, 1, 0, 0, 1, 0, 0, 1, 0]);
      s.col.set([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
      change(s);
      const w = weldVertices(s);
      // Vertex 1 changed; vertices 0 and 2 are the same
      expect(w.count).toBe(2);
      expect(Array.from(w.index)).toEqual([0, 1, 0]);
    }
  });

  it('indexes with 16 bits up to 65536 vertices and 32 bits beyond', () => {
    const at = (count: number): VertexStream => {
      const s = emptyStream(count);
      for (let k = 0; k < count; k += 1) s.pos[k * 3] = k;
      return s;
    };
    expect(weldVertices(at(65536)).index).toBeInstanceOf(Uint16Array);
    const big = weldVertices(at(65537));
    expect(big.index).toBeInstanceOf(Uint32Array);
    expect(big.index[65536]).toBe(65536);
  });
});

describe('MeshBuilder.build', () => {
  it('draws a quad from four vertices and gives back the emitted triangles exactly', () => {
    const b = new MeshBuilder();
    b.quad(0, 0, 0, 4, 0, 0, 4, 0, 3, 0, 0, 3, rgb(0xc8a27a), 0, 0, 1, 1, rgb(0xe0c8a0));
    b.tri(10, 10, 0, 12, 10, 0, 10, 12, 1, rgb(0x806040));
    const reference = new MeshBuilder();
    reference.quad(0, 0, 0, 4, 0, 0, 4, 0, 3, 0, 0, 3, rgb(0xc8a27a), 0, 0, 1, 1, rgb(0xe0c8a0));
    reference.tri(10, 10, 0, 12, 10, 0, 10, 12, 1, rgb(0x806040));
    const geometry = b.build();
    expect(geometry.getIndex()?.count).toBe(9);
    expect(geometry.getAttribute('position').count).toBe(4 + 3);
    // Every attribute of the expanded geometry matches the emitted stream value for value
    const soup = asEmitted(geometry);
    const raw = reference as unknown as { pos: Float32Array; uv: Float32Array; nor: Int8Array; col: Uint8Array };
    const pos = soup.getAttribute('position');
    const uv = soup.getAttribute('uv');
    const nor = soup.getAttribute('normal');
    const col = soup.getAttribute('color');
    expect(pos.count).toBe(9);
    for (let i = 0; i < 9; i += 1) {
      expect([pos.getX(i), pos.getY(i), pos.getZ(i)]).toEqual(Array.from(raw.pos.subarray(i * 3, i * 3 + 3)));
      expect([uv.getX(i), uv.getY(i)]).toEqual(Array.from(raw.uv.subarray(i * 2, i * 2 + 2)));
      expect(Array.from((nor.array as Int8Array).subarray(i * 3, i * 3 + 3))).toEqual(Array.from(raw.nor.subarray(i * 4, i * 4 + 3)));
      expect(Array.from((col.array as Uint8Array).subarray(i * 3, i * 3 + 3))).toEqual(Array.from(raw.col.subarray(i * 4, i * 4 + 3)));
    }
    // Bounds are those of the emitted vertices
    const plain = (v: THREE.Vector3 | undefined): number[] => (v ? v.toArray().map((x) => x + 0) : []);
    expect(plain(geometry.boundingBox?.min)).toEqual([0, 0, -12]);
    expect(plain(geometry.boundingBox?.max)).toEqual([12, 3, 0]);
  });

  it('builds an empty geometry from no triangles', () => {
    const geometry = new MeshBuilder().build();
    expect(geometry.getAttribute('position').count).toBe(0);
    expect(geometry.getIndex()?.count).toBe(0);
  });
});

describe('the static city', () => {
  it('is drawn through an index from about half the vertices it emits', async () => {
    const layout = await loadDiskLayout();
    const world = buildStaticWorld(layout);
    const unindexed: string[] = [];
    let meshes = 0;
    let emitted = 0;
    let drawnFrom = 0;
    world.group.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry.getAttribute('position')) return;
      meshes += 1;
      const vertices = mesh.geometry.getAttribute('position').count;
      const index = mesh.geometry.getIndex();
      if (!index) {
        if (vertices > 0) unindexed.push(`${mesh.name || mesh.uuid}: ${vertices} vertices`);
        return;
      }
      emitted += index.count;
      drawnFrom += vertices;
    });
    expect(meshes).toBeGreaterThan(20);
    expect(unindexed).toEqual([]);
    // 49 % when this was written; three to a triangle would be 100 %
    expect(drawnFrom / emitted).toBeLessThan(0.6);
  });
});
