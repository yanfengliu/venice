#!/usr/bin/env node
// Visual sweep for Venice: drives the built production bundle in headless Chromium on the Metal GPU,
// saves full-resolution 2560x1440 captures across day, dusk and night (fixed presets + seeded random),
// measures running peak FPS at 1920x1080 and prunes older captures.

import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ARTIFACTS, prune, sweepFolder } from './prune.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
if (!existsSync(join(dist, 'index.html'))) {
  console.error('sweep: dist/index.html missing. Run `npm run build` first.');
  process.exit(2);
}

const argv = process.argv.slice(2);
const option = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const [width, height] = option('size', '2560x1440').split('x').map(Number);
const times = option('times', 'day,dusk,night').split(',').filter(Boolean);
const randomCount = Number(option('random', '4'));
const seed = Number(option('seed', '7'));
const settle = Number(option('settle', '800'));
const extraQuery = option('query', '');
const stamp = sweepFolder(new Date());
const outDir = resolve(option('out', join(root, 'artifacts', 'visual', stamp)));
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

let rngState = seed >>> 0;
const rand = () => {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return rngState / 4294967296;
};
const between = (a, b) => a + (b - a) * rand();

const errors = [];
let browser;
let exitCode = 0;

try {
  browser = await chromium.launch({
    headless: true,
    channel: 'chromium',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--disable-renderer-backgrounding'],
  });
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  const started = Date.now();
  await page.goto(`http://127.0.0.1:${port}/?capture=1${extraQuery ? `&${extraQuery}` : ''}`);
  await page.waitForFunction(() => window.__venice?.ready === true, null, { timeout: 120_000 });
  const loadMs = Date.now() - started;
  const gpu = await page.evaluate(() => window.__venice.gpu);
  console.log(`loaded Venice in ${loadMs} ms on ${gpu}`);
  if (/swiftshader|llvmpipe|software/i.test(gpu)) errors.push(`software renderer: ${gpu}`);

  const waitSettled = async () => {
    await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 30_000 });
    await page.waitForTimeout(settle);
  };

  const captures = [];
  const capture = async (name, extra = {}) => {
    const file = `${name}.png`;
    await page.screenshot({ path: join(outDir, file) });
    const info = await page.evaluate(() => ({
      view: window.__venice.view(),
      fps: window.__venice.fps(),
      render: window.__venice.renderInfo(),
      text: window.render_game_to_text(),
    }));
    captures.push({ file, ...extra, view: info.view, fps: Math.round(info.fps * 10) / 10, render: info.render, state: JSON.parse(info.text) });
    console.log(`  ${file}  ${Math.round(info.fps)} fps, ${info.render.calls} calls, ${info.render.triangles} tris`);
  };

  const presetIds = await page.$$eval('[data-preset]', (nodes) => nodes.map((n) => n.dataset.preset));
  const views = option('views', presetIds.join(',')).split(',').filter(Boolean);

  for (const time of times) {
    console.log(`time: ${time}`);
    await page.click(`[data-jump="${time}"]`);
    await page.click('[data-speed="0"]');

    for (const id of views) {
      await page.click(`[data-preset="${id}"]`);
      await waitSettled();
      await capture(`${time}-fixed-${id}`, { kind: 'fixed', time, preset: id });
    }

    for (let i = 0; i < randomCount; i += 1) {
      const from = presetIds[Math.floor(rand() * presetIds.length)];
      await page.click(`[data-preset="${from}"]`);
      await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 30_000 });
      const steps = 2 + Math.floor(rand() * 3);
      for (let s = 0; s < steps; s += 1) {
        const x = between(width * 0.25, width * 0.75);
        const y = between(height * 0.25, height * 0.75);
        await page.mouse.move(x, y);
        const roll = rand();
        if (roll < 0.4) {
          await page.mouse.wheel(0, between(-500, 450));
        } else {
          const button = roll < 0.7 ? 'left' : 'right';
          const dx = between(-width * 0.18, width * 0.18);
          const dy = between(-height * 0.14, height * 0.14);
          await page.mouse.down({ button });
          await page.mouse.move(x + dx, y + dy, { steps: 6 });
          await page.mouse.up({ button });
        }
        await page.waitForTimeout(100);
      }
      await waitSettled();
      await capture(`${time}-random-${String(i + 1).padStart(2, '0')}`, { kind: 'random', time, from });
    }
  }

  await page.close();

  const perf = [];
  if (!argv.includes('--no-perf')) {
    const perfPage = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    perfPage.on('pageerror', (e) => errors.push(`pageerror (perf): ${e.message}`));
    // Build realistic peak midday tourism workload (08:30 -> 13:30) before measuring peak GPU FPS!
    await perfPage.goto(`http://127.0.0.1:${port}/?t=08:30`);
    await perfPage.waitForFunction(() => window.__venice?.ready === true, null, { timeout: 120_000 });
    await perfPage.evaluate(() => window.advanceTime(5 * 3600 * 1000));
    await perfPage.waitForTimeout(250);
    const workload = await perfPage.evaluate(() => {
      const st = JSON.parse(window.render_game_to_text());
      return { activePeople: st.activePeople, vesselsUnderway: st.vesselsUnderway, rendered: window.__venice.renderedInstances() };
    });
    console.log(
      `  perf peak workload: ${workload.activePeople} people (${workload.rendered.people} drawn), ${workload.vesselsUnderway} boats underway (${workload.rendered.vessels} drawn)`,
    );
    if (
      workload.activePeople < 1500 ||
      workload.rendered.people < 800 ||
      workload.rendered.vessels < 75 ||
      workload.vesselsUnderway < 35
    ) {
      errors.push(
        `perf workload below peak floor: people=${workload.activePeople} (drawn=${workload.rendered.people}), vesselsUnderway=${workload.vesselsUnderway} (drawn=${workload.rendered.vessels})`,
      );
    }
    const LIMITS = { 1: 45, 60: 20 };
    for (const id of ['overview', 'san-marco', 'rialto', 'salute']) {
      await perfPage.click(`[data-preset="${id}"]`);
      await perfPage.waitForFunction(() => window.__venice.settled(), null, { timeout: 30_000 });
      for (const speed of [1, 60]) {
        await perfPage.click(`[data-speed="${speed}"]`);
        await perfPage.waitForTimeout(600);
        const measured = await perfPage.evaluate(
          (ms) =>
            new Promise((done) => {
              let longest = 0;
              const start = window.performance.now();
              const startRenderFrame = window.__venice.renderInfo().frame;
              let lastRenderFrame = startRenderFrame;
              let lastDrawTime = start;
              const tick = (now) => {
                const curRenderFrame = window.__venice.renderInfo().frame;
                if (curRenderFrame > lastRenderFrame) {
                  longest = Math.max(longest, now - lastDrawTime);
                  lastDrawTime = now;
                  lastRenderFrame = curRenderFrame;
                }
                if (now - start < ms) requestAnimationFrame(tick);
                else {
                  const elapsedMs = Math.max(1, now - start);
                  const drawnFrames = curRenderFrame - startRenderFrame;
                  const st = JSON.parse(window.render_game_to_text());
                  done({
                    fps: (drawnFrames * 1000) / elapsedMs,
                    longest: Math.max(longest, now - lastDrawTime),
                    activePeople: st.activePeople,
                    vesselsUnderway: st.vesselsUnderway,
                    rendered: window.__venice.renderedInstances(),
                  });
                }
              };
              requestAnimationFrame(tick);
            }),
          3000,
        );
        const fps = Math.round(measured.fps * 10) / 10;
        const workloadOk =
          measured.activePeople >= 1500 &&
          measured.rendered.people >= 800 &&
          measured.rendered.vessels >= 75 &&
          measured.vesselsUnderway >= 35;
        const pass = fps >= LIMITS[speed] && workloadOk;
        perf.push({
          view: id,
          speed,
          fps,
          longestMs: Math.round(measured.longest),
          activePeople: measured.activePeople,
          renderedPeople: measured.rendered.people,
          renderedVessels: measured.rendered.vessels,
          vesselsUnderway: measured.vesselsUnderway,
          pass,
        });
        console.log(
          `  perf ${id} @ ${speed}×: ${fps} fps (longest ${Math.round(measured.longest)} ms, ${measured.activePeople} people/${measured.rendered.people} drawn, ${measured.vesselsUnderway}/${measured.rendered.vessels} boats)${pass ? '' : ' FAILED'}`,
        );
        if (fps < LIMITS[speed]) errors.push(`slow: ${id} at ${speed}× drew ${fps} fps (< ${LIMITS[speed]})`);
        if (!workloadOk) {
          errors.push(
            `perf workload dropped at ${id} ${speed}×: people=${measured.activePeople} (drawn=${measured.rendered.people}), underway=${measured.vesselsUnderway} (drawn=${measured.rendered.vessels})`,
          );
        }
      }
      await perfPage.click('[data-speed="0"]');
    }
    await perfPage.close();
  }

  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify({ stamp, size: [width, height], gpu, loadMs, seed, performance: perf, errors, captures }, null, 2)}\n`);
  console.log(`${captures.length} captures in ${outDir}`);
} catch (err) {
  errors.push(`sweep: ${err.message}`);
  exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}

const pruned = prune(ARTIFACTS);
console.log(`prune: kept ${pruned.kept}, removed ${pruned.removed}`);
if (errors.length) {
  console.error(`errors (${errors.length}):\n  ${errors.join('\n  ')}`);
  exitCode = 1;
}
process.exit(exitCode);
