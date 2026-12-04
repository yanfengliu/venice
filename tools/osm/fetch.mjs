#!/usr/bin/env node
// Fetch raw OpenStreetMap extracts for historic Venice via Overpass API.
//
//   node tools/osm/fetch.mjs [--only <theme>[,<theme>]] [--force]
//
// Raw responses stay in ignored artifacts/osm-raw/ alongside manifest.json.
// tools/osm/build-layout.ts compiles them into compact committed JSON under public/data/.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outDir = join(root, 'artifacts', 'osm-raw');

// South, west, north, east: Centro Storico (all six sestieri), Giudecca, San Giorgio Maggiore,
// Tronchetto, Santa Lucia rail terminus, Piazzale Roma, Arsenale and Sant'Elena.
export const BBOX = [45.4200, 12.3020, 45.4520, 12.3680];

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const recurse = 'out body;\n>;\nout skel qt;';

export const THEMES = {
  water: `(way["natural"="coastline"];way["natural"="water"];relation["natural"="water"];way["waterway"];nwr["place"~"island|islet"];nwr["man_made"~"pier|quay|breakwater"];node["amenity"="ferry_terminal"];way["amenity"="ferry_terminal"];relation["route"="ferry"];);\nout body;\n>>;\nout skel qt;`,
  streets: `(way["highway"~"footway|pedestrian|steps|path|residential|living_street|unclassified|tertiary|secondary|primary|service|trunk"];way["bridge"];way["railway"~"rail|tram|monorail|funicular"];node["railway"~"station|stop"];way["place"="square"];);\n${recurse}`,
  buildings: `(way["building"];relation["building"];way["building:part"];);\nout body;\n>>;\nout skel qt;`,
  places: `(node["shop"];way["shop"];node["amenity"];way["amenity"];node["tourism"];way["tourism"];node["historic"];way["historic"];node["craft"];way["leisure"~"park|garden|marina|pitch"];way["landuse"];way["natural"~"wood|grass|scrub|wetland"];node["place"~"suburb|quarter|neighbourhood|square|island|islet"];);\n${recurse}`,
};

const queryFor = (theme) => `[out:json][timeout:170][bbox:${BBOX.join(',')}];\n${THEMES[theme]}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(endpoint, query) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 240_000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'venice-sim-build/0.1 (one-off layout preparation)',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 90).replace(/\s+/g, ' ')}`);
    const json = JSON.parse(text);
    if (!Array.isArray(json.elements)) throw new Error('response has no elements array');
    if (json.remark) throw new Error(`Overpass remark: ${json.remark}`);
    return { text, json };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTheme(theme) {
  const query = queryFor(theme);
  let wait = 12_000;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const endpoint = ENDPOINTS[(attempt - 1) % ENDPOINTS.length];
    const started = Date.now();
    try {
      const { text, json } = await ask(endpoint, query);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`${theme}: ${json.elements.length} elements, ${(text.length / 1024).toFixed(0)} KiB from ${endpoint} in ${seconds}s (attempt ${attempt})`);
      return {
        text,
        entry: {
          theme,
          query,
          endpoint,
          fetchedAt: new Date().toISOString(),
          osmBase: json.osm3s?.timestamp_osm_base ?? null,
          elements: json.elements.length,
          bytes: Buffer.byteLength(text),
          sha256: createHash('sha256').update(text).digest('hex'),
        },
      };
    } catch (err) {
      console.log(`${theme}: attempt ${attempt} at ${endpoint} failed (${err.message}); waiting ${wait / 1000}s`);
      await sleep(wait);
      wait = Math.min(wait * 1.6, 120_000);
    }
  }
  throw new Error(`${theme}: no endpoint answered after 12 attempts`);
}

const argv = process.argv.slice(2);
const force = argv.includes('--force');
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : Object.keys(THEMES);
for (const theme of only) if (!THEMES[theme]) throw new Error(`unknown theme ${theme}`);

mkdirSync(outDir, { recursive: true });
const manifestPath = join(outDir, 'manifest.json');
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : { bbox: BBOX, themes: {} };
manifest.bbox = BBOX;

for (const theme of only) {
  const file = join(outDir, `${theme}.json`);
  if (existsSync(file) && manifest.themes[theme] && !force) {
    console.log(`${theme}: already on disk, kept (use --force to refetch)`);
    continue;
  }
  const { text, entry } = await fetchTheme(theme);
  writeFileSync(file, text);
  manifest.themes[theme] = entry;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await sleep(3_000);
}
console.log('done');
