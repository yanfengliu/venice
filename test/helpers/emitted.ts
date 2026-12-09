// The vertices a geometry draws, three to a triangle in drawing order, whether or not it is welded.
//
// MeshBuilder welds identical vertices behind an index (src/render/builder.ts). A test that counts vertices,
// weighs them or walks them three at a time reads them through this, so it measures what was emitted.

import type * as THREE from 'three';

export function asEmitted(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  return geometry.index ? geometry.toNonIndexed() : geometry;
}
