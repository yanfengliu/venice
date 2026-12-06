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
  await page.keyboard.press('h'); // hide HUD for pure geometry inspection
  await page.click('[data-speed="0"]').catch(() => {});
  await page.keyboard.press(' '); // pause cleanly

  // Dynamically locate a live vaporetto, gondola, and walking porter/pedestrian cluster for real actor closeups
  const targets = await page.evaluate(() => {
    const sim = window.__venice.sim();
    const vap = sim.marine.vessels.find((v) => v.kind === 'vaporetto' && v.state === 'underway') ?? sim.marine.vessels.find((v) => v.kind === 'vaporetto');
    const gond = sim.marine.vessels.find((v) => v.kind === 'gondola' && v.state === 'underway') ?? sim.marine.vessels.find((v) => v.kind === 'gondola');
    const cargo = sim.marine.vessels.find((v) => v.kind === 'cargoBarge' && v.state === 'underway') ?? sim.marine.vessels.find((v) => v.kind === 'cargoBarge');
    const porter = sim.people.people.find((p) => p.role === 'porter' && p.state === 'walking') ?? sim.people.people.find((p) => p.state === 'walking');
    return {
      vap: vap ? { x: vap.x, y: vap.y } : { x: 263, y: 20 },
      gond: gond ? { x: gond.x, y: gond.y } : { x: 480, y: -420 },
      cargo: cargo ? { x: cargo.x, y: cargo.y } : { x: -400, y: -700 },
      porter: porter ? { x: porter.x, y: porter.y } : { x: 440, y: -380 },
    };
  });

  const shots = [
    { name: '01-bridge-paglia', view: { x: 664, y: -428, h: 2.5, distance: 34, tilt: 28, bearing: 165 } },
    { name: '02-bridge-rialto', view: { x: 264, y: 53, h: 4.5, distance: 58, tilt: 22, bearing: 155 } },
    { name: '03-bridge-accademia', view: { x: -278, y: -644, h: 4.0, distance: 56, tilt: 22, bearing: 35 } },
    { name: '04-marina-piers', view: { x: -440, y: -912, h: 1.5, distance: 45, tilt: 32, bearing: 25 } },
    { name: '05-cafe-san-marco', view: { x: 446, y: -356, h: 1.8, distance: 30, tilt: 28, bearing: 30 } },
    { name: '06-market-rialto', view: { x: 238, y: 150, h: 2.2, distance: 34, tilt: 28, bearing: 120 } },
    { name: '07-people-and-porter', view: { x: targets.porter.x, y: targets.porter.y, h: 1.4, distance: 18, tilt: 22, bearing: 40 } },
    { name: '08-vaporetto-and-water', view: { x: targets.vap.x, y: targets.vap.y, h: 2.0, distance: 34, tilt: 20, bearing: 50 } },
    { name: '09-gondola-and-rio', view: { x: targets.gond.x, y: targets.gond.y, h: 1.6, distance: 22, tilt: 22, bearing: 30 } },
    { name: '10-palazzo-waterline', view: { x: 270, y: 12, h: 7.0, distance: 46, tilt: 16, bearing: 55 } },
    { name: '11-trees-giardinetti', view: { x: 445, y: -495, h: 3.0, distance: 52, tilt: 26, bearing: 20 } },
    { name: '12-wellhead-campo', view: { x: -686.6, y: -366.9, h: 1.6, distance: 26, tilt: 26, bearing: 30 } },
    { name: '13-trains-santa-lucia', view: { x: -1025, y: 418, h: 3.0, distance: 58, tilt: 24, bearing: 45 } },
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
