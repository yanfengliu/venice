// How far the walkable streets of a layout run deep inside its drawn buildings. A point of a street edge (bridges
// aside) is deep when it lies more than `depthM` inside the drawn buildings, as `tools/osm/lib/footprint-depth.ts`
// measures it for the street builder too: the deepest of every footprint that contains it, to the nearest ring of that
// footprint (outer ring or courtyard). A calle whose middle line grazes the mapped outlines on either side has no deep
// part, while a link cut across a block does. Edges are sampled every `stepM` metres.
import type { Layout } from '../../src/shared/layout.ts';
import { footprintDepth } from '../../tools/osm/lib/footprint-depth.ts';

export interface DeepInBuildings {
  /** Metres of walkable street that lie deep inside a building. */
  metres: number;
  /** Walkable edges with more than `edgeOverM` metres deep inside a building. */
  edges: number;
}

export function deepInBuildings(layout: Layout, depthM = 1.5, stepM = 0.25, edgeOverM = 2): DeepInBuildings {
  const depthAt = footprintDepth(layout.buildings);
  const { nodes, edges } = layout.streets;
  let metres = 0;
  let deepEdges = 0;
  for (const e of edges) {
    if (e.kind === 'bridge') continue;
    const ax = nodes[e.a * 3];
    const ay = nodes[e.a * 3 + 1];
    const bx = nodes[e.b * 3];
    const by = nodes[e.b * 3 + 1];
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len / stepM));
    let deep = 0;
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      if (depthAt(ax + (bx - ax) * t, ay + (by - ay) * t) > depthM) deep += len / steps;
    }
    metres += deep;
    if (deep > edgeOverM) deepEdges += 1;
  }
  return { metres, edges: deepEdges };
}
