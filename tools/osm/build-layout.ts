#!/usr/bin/env node
// Compile raw OpenStreetMap extracts in artifacts/osm-raw/ into compact committed JSON under public/data/.
//
//   node tools/osm/build-layout.ts

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORIGIN_LAT, ORIGIN_LON } from '../../src/shared/geo.ts';
import type { Provenance } from '../../src/shared/layout.ts';
import { buildBuildings } from './buildings.ts';
import { buildCanals } from './canals.ts';
import { buildLand } from './land.ts';
import { OsmData } from './lib/osm.ts';
import { buildPlaces } from './places.ts';
import { buildStreets } from './streets.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rawDir = join(root, 'artifacts', 'osm-raw');
const outDir = join(root, 'public', 'data');

const manifestPath = join(rawDir, 'manifest.json');
if (!existsSync(manifestPath)) {
  throw new Error('artifacts/osm-raw/manifest.json is missing: run `npm run data:fetch` first');
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
  bbox: [number, number, number, number];
  themes: Provenance['themes'];
};

const osm = new OsmData();
for (const theme of Object.keys(manifest.themes)) {
  osm.load(join(rawDir, `${theme}.json`));
}

const log = (section: string) => (line: string) => console.log(`[${section}] ${line}`);
mkdirSync(outDir, { recursive: true });

const writeSection = (section: string, data: unknown): void => {
  const text = `${JSON.stringify(data)}\n`;
  writeFileSync(join(outDir, `${section}.json`), text);
  const kib = Buffer.byteLength(text) / 1024;
  console.log(`[${section}] wrote public/data/${section}.json (${kib.toFixed(1)} KiB)`);
  if (kib > 990) throw new Error(`${section}.json is ${kib.toFixed(0)} KiB: exceeds the 1 MiB tracked file limit`);
};

const land = buildLand(osm, manifest.bbox, log('land'));
const { west, east } = buildBuildings(osm, land.bounds, log('buildings'));
const allBuildings = [...west, ...east];
const streets = buildStreets(osm, land, log('streets'), allBuildings);
// Sync rendered Acqua Alta passerelle planks directly onto every passerella-tagged street edge
// so 100% of protected pedestrian links physically run on top of a rendered wooden walkway (F20).
for (const e of streets.edges) {
  if (!e.passerella) continue;
  const ax = streets.nodes[e.a * 3];
  const ay = streets.nodes[e.a * 3 + 1];
  const bx = streets.nodes[e.b * 3];
  const by = streets.nodes[e.b * 3 + 1];
  land.passerelle.push([ax, ay, bx, by]);
}
const canals = buildCanals(osm, land, allBuildings, streets, log('canals'));
const places = buildPlaces(osm, land, canals, streets, allBuildings, log('places'));

writeSection('land', land);
writeSection('streets', streets);
writeSection('canals', canals);
writeSection('buildings-w', { buildings: west });
writeSection('buildings-e', { buildings: east });
writeSection('places', places);

const provenance: Provenance = {
  source: 'OpenStreetMap, via the Overpass API',
  license: 'Open Database License (ODbL) 1.0, https://opendatacommons.org/licenses/odbl/',
  attribution: '© OpenStreetMap contributors, https://www.openstreetmap.org/copyright',
  osmBase: osm.osmBase,
  bbox: manifest.bbox,
  origin: { lat: ORIGIN_LAT, lon: ORIGIN_LON },
  themes: manifest.themes,
  generatedBy: 'tools/osm/fetch.mjs then tools/osm/build-layout.ts',
};
writeFileSync(join(outDir, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
console.log('[provenance] wrote public/data/provenance.json');
