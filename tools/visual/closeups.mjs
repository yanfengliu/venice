#!/usr/bin/env node
// Street-level close-up asset-class audit for Venice: flies the real camera down to 18-60 m
// across every built feature class (bridges, marina piers, cafes, market stalls, pedestrians/porters,
// vessels/pontoons, palazzo facades/waterlines, park trees/wellheads, Santa Lucia trains) so visual
// defects invisible from high-altitude overviews cannot hide.

import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ARTIFACTS, prune, sweepFolder } from './prune.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
if (!existsSync(join(dist, 'index.html'))) {
  console.error('closeups: dist/index.html missing. Run `npm run build` first.');
  process.exit(2);
}

const argv = process.argv.slice(2);
const option = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const [width, height] = option('size', '1920x1080').split('x').map(Number);
const stamp = sweepFolder(new Date());
const outDir = resolve(option('out', join(root, 'artifacts', 'visual', `closeups-${stamp}`)));
mkdirSync(outDir, { recursive: true });

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.bin': 'application/octet-stream',
};

const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = normalize(join(dist, path));
  if (!file.startsWith(dist)) {
    res.writeHead(403).end();
    return;
  }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;

let browser;
try {
  browser = await chromium.launch({
    headless: true,
    channel: 'chromium',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--disable-renderer-backgrounding'],
  });
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await page.goto(`http://127.0.0.1:${port}/?capture=1&t=11:30`);
  await page.waitForFunction(() => window.__venice?.ready === true, null, { timeout: 120_000 });
  // Pause before hiding the HUD, and fail if the city keeps moving. The click used to come after the HUD was hidden, so it
  // waited 30 s for a hidden button and its failure was swallowed: the city ran on, and the gondola drifted out of its
  // close-up while the shots were taken.
  await page.click('[data-speed="0"]');
  const pausedAt = await page.evaluate(() => window.__venice.sim().time);
  await page.waitForTimeout(500);
  const stillAt = await page.evaluate(() => window.__venice.sim().time);
  if (stillAt !== pausedAt) throw new Error(`closeups: the city did not pause (sim time ${pausedAt} -> ${stillAt})`);
  await page.keyboard.press('h'); // hide HUD for pure geometry inspection

  // Dynamically locate a live vaporetto, gondola, and an unobstructed Centro Storico cart-bearing porter for real actor closeups
  const targets = await page.evaluate(() => {
    const sim = window.__venice.sim();
    const hasDeliveringPorter = () =>
      sim.people.people.some(
        (p) => p.role === 'porter' && p.state === 'porter-delivering' && p.x > -1500 && p.x < 1500,
      );
    for (let step = 0; step < 5 && !hasDeliveringPorter(); step += 1) {
      window.advanceTime(60_000);
    }
    const vap = sim.marine.vessels.find((v) => v.kind === 'vaporetto' && v.state === 'underway') ?? sim.marine.vessels.find((v) => v.kind === 'vaporetto');
    const gond = sim.marine.vessels.find((v) => v.kind === 'gondola' && v.state === 'underway') ?? sim.marine.vessels.find((v) => v.kind === 'gondola');
    const bBoxes = (sim.layout?.buildings ?? []).map((b) => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      const poly = b.poly ?? [];
      for (let i = 0; i < poly.length; i += 2) {
        const bx = poly[i], by = poly[i + 1];
        if (bx < minX) minX = bx;
        if (bx > maxX) maxX = bx;
        if (by < minY) minY = by;
        if (by > maxY) maxY = by;
      }
      return { minX: minX - 1.5, maxX: maxX + 1.5, minY: minY - 1.5, maxY: maxY + 1.5, h: (b.h ?? 12) + 3.5 };
    });
    // The first bearing whose line of sight from the eye to the focus clears every building. The eye stands where the
    // camera puts it (src/render/camera.ts placeCamera: behind the focus along the bearing, at least 35 m off); it used to
    // be mirrored east-west and drawn in at the asked distance, so this checked a line the camera never looked along.
    const clearBearingFor = (px, py, dist, tiltDeg, bearings = [40, 130, 220, 310, 0, 90, 180, 270]) => {
      const horiz = Math.max(35, dist) * Math.cos((tiltDeg * Math.PI) / 180);
      const vert = Math.max(35, dist) * Math.sin((tiltDeg * Math.PI) / 180);
      for (const bearing of bearings) {
        const rad = (bearing * Math.PI) / 180;
        const dx = -Math.sin(rad) * horiz;
        const dy = -Math.cos(rad) * horiz;
        let blocked = false;
        for (let k = 1; k <= 8 && !blocked; k += 1) {
          const t = k / 8;
          const sx = px + dx * t;
          const sy = py + dy * t;
          const sz = 1.4 + vert * t;
          for (let j = 0; j < bBoxes.length; j += 1) {
            const bb = bBoxes[j];
            if (sx >= bb.minX && sx <= bb.maxX && sy >= bb.minY && sy <= bb.maxY && sz <= bb.h + 1.5) {
              blocked = true;
              break;
            }
          }
        }
        if (!blocked) return bearing;
      }
      return null;
    };
    const inCentro = (p) => p.x > -1500 && p.x < 1500;
    const porterPool = [
      ...sim.people.people.filter((p) => p.role === 'porter' && p.state === 'porter-delivering' && inCentro(p)),
      ...sim.people.people.filter((p) => p.role === 'porter' && p.state === 'porter-to-wharf' && inCentro(p)),
      ...sim.people.people.filter((p) => p.role === 'porter' && (p.state === 'porter-delivering' || p.state === 'porter-to-wharf')),
      ...sim.people.people.filter((p) => p.role === 'porter' && p.state === 'walking'),
      ...sim.people.people.filter((p) => p.state === 'walking'),
    ];
    let porterView = { x: 440, y: -380, bearing: 40, state: 'fallback', id: -1 };
    for (const p of porterPool) {
      const b = clearBearingFor(p.x, p.y, 18, 30);
      if (b !== null) {
        porterView = { x: p.x, y: p.y, bearing: b, state: p.state, id: p.id };
        break;
      }
    }
    if (porterView.state === 'fallback' && porterPool[0]) {
      porterView = { x: porterPool[0].x, y: porterPool[0].y, bearing: 40, state: porterPool[0].state, id: porterPool[0].id };
    }
    const vapPos = vap ? { x: vap.x, y: vap.y } : { x: 263, y: 20 };
    const vapBearing = clearBearingFor(vapPos.x, vapPos.y, 34, 24) ?? 50;
    // A cargo boat seen over its bow quarter, so its hull, bow and load all show: a heading is radians from east, a
    // bearing degrees clockwise from north, and the camera looks along the bearing from behind the focus.
    const cargoPool = [
      ...sim.marine.vessels.filter((v) => v.kind === 'cargoBarge' && v.state === 'underway' && inCentro(v)),
      ...sim.marine.vessels.filter((v) => v.kind === 'cargoBarge' && inCentro(v)),
      ...sim.marine.vessels.filter((v) => v.kind === 'cargoBarge'),
    ];
    let cargoView = { x: -400, y: -700, bearing: 30, state: 'fallback', id: -1 };
    for (const v of cargoPool) {
      const bow = 90 - (v.heading * 180) / Math.PI;
      const quarters = [bow + 135, bow + 225, bow + 45, bow + 315, bow + 90, bow + 270].map((a) => ((a % 360) + 360) % 360);
      const b = clearBearingFor(v.x, v.y, 35, 20, quarters);
      if (b !== null) {
        cargoView = { x: v.x, y: v.y, bearing: b, state: v.state, id: v.id };
        break;
      }
    }
    return {
      vap: { ...vapPos, bearing: vapBearing },
      gond: gond ? { x: gond.x, y: gond.y } : { x: 480, y: -420 },
      cargo: cargoView,
      porter: porterView,
    };
  });
  console.log(`  porter target: #${targets.porter.id} (${targets.porter.state}) at (${targets.porter.x.toFixed(1)}, ${targets.porter.y.toFixed(1)}) bearing=${targets.porter.bearing}`);
  console.log(`  vaporetto target at (${targets.vap.x.toFixed(1)}, ${targets.vap.y.toFixed(1)}) bearing=${targets.vap.bearing}`);
  console.log(`  cargo boat target: #${targets.cargo.id} (${targets.cargo.state}) at (${targets.cargo.x.toFixed(1)}, ${targets.cargo.y.toFixed(1)}) bearing=${targets.cargo.bearing.toFixed(0)}`);

  const shots = [
    { name: '01-bridge-paglia', view: { x: 664, y: -428, h: 2.5, distance: 34, tilt: 28, bearing: 165 } },
    { name: '02-bridge-rialto', view: { x: 264, y: 53, h: 4.5, distance: 58, tilt: 22, bearing: 155 } },
    { name: '03-bridge-accademia', view: { x: -278, y: -644, h: 4.0, distance: 56, tilt: 22, bearing: 35 } },
    { name: '04-marina-piers', view: { x: -440, y: -912, h: 1.5, distance: 45, tilt: 32, bearing: 25 } },
    { name: '05-cafe-san-marco', view: { x: 446, y: -356, h: 1.8, distance: 30, tilt: 28, bearing: 30 } },
    { name: '06-market-rialto', view: { x: 112, y: 245, h: 2.0, distance: 22, tilt: 30, bearing: 30 } },
    { name: '07-people-and-porter', view: { x: targets.porter.x, y: targets.porter.y, h: 1.4, distance: 18, tilt: 30, bearing: targets.porter.bearing } },
    { name: '08-vaporetto-and-water', view: { x: targets.vap.x, y: targets.vap.y, h: 2.0, distance: 34, tilt: 24, bearing: targets.vap.bearing } },
    { name: '09-gondola-and-rio', view: { x: targets.gond.x, y: targets.gond.y, h: 1.6, distance: 22, tilt: 22, bearing: 30 } },
    { name: '10-palazzo-waterline', view: { x: 270, y: 12, h: 7.0, distance: 46, tilt: 16, bearing: 55 } },
    { name: '11-trees-giardinetti', view: { x: 445, y: -495, h: 3.0, distance: 52, tilt: 26, bearing: 20 } },
    { name: '12-wellhead-campo', view: { x: -686.6, y: -366.9, h: 1.6, distance: 26, tilt: 26, bearing: 30 } },
    { name: '13-trains-santa-lucia', view: { x: -1025, y: 418, h: 3.0, distance: 58, tilt: 24, bearing: 45 } },
    { name: '14-cargo-boat', view: { x: targets.cargo.x, y: targets.cargo.y, h: 1.0, distance: 35, tilt: 20, bearing: targets.cargo.bearing } },
  ];

  for (const s of shots) {
    await page.evaluate((vw) => {
      window.__venice.camera.setView(vw, true);
    }, s.view);
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(outDir, `${s.name}.png`) });
    console.log(`  ${s.name}.png`);
  }

  console.log(`${shots.length} close-ups in ${outDir}`);
  const pruned = prune(ARTIFACTS, 100);
  console.log(`prune: kept ${pruned.kept}, removed ${pruned.removed}`);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  server.close();
}
