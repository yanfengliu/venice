// Owner's report, 2026-12-09, of the cargo boat in the people-and-porter close-up: "That boat is ugly". It was built as a
// box: one width for 12 of its 14.4 m, a bow still 86 % as wide as the boat, a sheer that rose 0.16 m, a wheelhouse like
// a refrigerator and bare coloured blocks for cargo. The class is a boat model without the hull of the Venetian boat it
// stands for. Each shipped vessel's form is pinned here from the real boat, measured on the compiled mesh by
// `vesselForm` (test/helpers/vessel-form.ts): how narrow its bow is 5 % of its length behind the stem, as a share of its
// widest section, and how far its gunwale rises from amidships to the bow.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeModel, type ModelInfo } from '../src/render/models/library.ts';
import { repoRoot } from './helpers/layout.ts';
import { vesselForm } from './helpers/vessel-form.ts';

const FORM: Record<string, { boat: string; bowFinenessMax: number; sheerRiseMinM: number }> = {
  'venice-gondola': { boat: 'gondola: a fine bow whose stem and ferro rise high over the water', bowFinenessMax: 0.35, sheerRiseMinM: 0.6 },
  'venice-traghetto': { boat: 'traghetto: a gondola-like ferry, fine at both ends', bowFinenessMax: 0.5, sheerRiseMinM: 0.15 },
  'venice-water-taxi': { boat: 'motoscafo: a fine planing bow with a raised foredeck', bowFinenessMax: 0.35, sheerRiseMinM: 0.2 },
  'venice-emergency': { boat: 'police or ambulance launch: a fine planing bow', bowFinenessMax: 0.45, sheerRiseMinM: 0.15 },
  'venice-vaporetto': { boat: 'vaporetto: a full, rounded bow under a raised foredeck', bowFinenessMax: 0.6, sheerRiseMinM: 0.4 },
  'venice-cargo-barge': { boat: 'mototopo: a pointed, raked bow and a sheer rising to it', bowFinenessMax: 0.4, sheerRiseMinM: 0.45 },
  // A refuse barge is a barge: square in plan and flat in sheer, so only a bow wider than the boat would fail.
  'venice-waste-barge': { boat: 'refuse barge: a barge hull', bowFinenessMax: 0.95, sheerRiseMinM: 0 },
};

describe('vessel models have the hull of the Venetian boat each stands for', () => {
  const index = JSON.parse(readFileSync(join(repoRoot, 'public/models/index.json'), 'utf8')) as { models: ModelInfo[] };
  const vessels = index.models.filter((m) => m.category === 'vessel');

  it('pins a form for every shipped vessel and no other', () => {
    expect(vessels.map((m) => m.id).sort()).toEqual(Object.keys(FORM).sort());
  });

  it.each(Object.keys(FORM))('%s', (id) => {
    const info = vessels.find((m) => m.id === id)!;
    const buf = readFileSync(join(repoRoot, 'public/models', info.file));
    const model = decodeModel(info, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const form = vesselForm(model.geometry);
    model.geometry.dispose();
    const spec = FORM[id];
    expect(form.bowFineness, `${spec.boat}: bow half-width 5 % behind the stem / widest`).toBeLessThanOrEqual(spec.bowFinenessMax);
    expect(form.sheerRiseM, `${spec.boat}: gunwale rise from amidships to the bow (m)`).toBeGreaterThanOrEqual(spec.sheerRiseMinM);
  });
});
