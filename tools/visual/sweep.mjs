#!/usr/bin/env node
// Visual sweep for Venice: drives the built production bundle in headless Chromium on the Metal GPU,
// saves full-resolution 2560x1440 captures across day, dusk and night (fixed presets + seeded random),
// measures running peak frame rates at device pixel ratio 2 (a 5K display and the MacBook Air panel, camera
// still and orbiting) and prunes older captures.

import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ARTIFACTS, prune, sweepFolder } from './prune.ts';
import { BUSY, DEVICE_PIXEL_RATIO, loadPerCore, WINDOWS } from './windows.mjs';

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
    // Frame rate is measured where the owner looks at it: on high-density displays (device pixel ratio 2),
    // at the size of a 5K external display and of the MacBook Air's own panel, with the camera still and
    // while it orbits, at peak load. The app chooses how many pixels the 3D view is drawn with to hold the
    // frame rate, so each measurement also has to keep that ratio at or above the window's floor: a frame
    // rate bought with a blurred picture does not pass.
    const LIMITS = { still: 55, orbit: 55, fast: 30 };
    // A settled view must not stall either: no frame of a measurement may take longer than three display frames.
    // Over four sweeps, 95 of 96 measurements held their longest frame to 18-19 ms. A deoptimised crowd update held
    // San Marco at 60x at 117 ms for a second (2026-12-09), which the frame rate alone (55 fps) let through.
    const LONGEST_FRAME_MS = 50;
    // People on foot are posed and drawn only where the camera can see them, so the load a view carries is
    // judged twice: the crowd the layer accounted for (drawn, or left out as outside the view) must be the
    // whole peak crowd, and each view must really show its share of it (about half of what it shows at 13:30).
    // The whole crowd is the simulation's own count of people out of doors (`peopleOnStreet`), so a layer that
    // leaves anyone out fails whatever the floor. MIN_ON_FOOT keeps the measurement at the midday peak. It was
    // 1,200 while visitors served in shops, cafés and museums, and residents at home, were drawn standing in the
    // street (1,694 on foot at 13:30). Work Unit 3 took them indoors on purpose, which left 1,085 on foot at 13:30
    // (2026-12-09), so the floor is now 900: under 17 % below that crowd, where it was 29 % below before.
    const MIN_ON_FOOT = 900;
    const MIN_DRAWN = { opening: 400, overview: 800, 'san-marco': 400, rialto: 120, salute: 300 };
    const onFoot = (rendered) => rendered.people + rendered.crowd.culled;
    const perfContext = await browser.newContext({ viewport: { width: WINDOWS[0].width, height: WINDOWS[0].height }, deviceScaleFactor: DEVICE_PIXEL_RATIO });
    const perfPage = await perfContext.newPage();
    perfPage.on('pageerror', (e) => errors.push(`pageerror (perf): ${e.message}`));
    // Build realistic peak midday tourism workload (08:30 -> 13:30) before measuring peak GPU FPS!
    await perfPage.goto(`http://127.0.0.1:${port}/?t=08:30`);
    await perfPage.waitForFunction(() => window.__venice?.ready === true, null, { timeout: 120_000 });
    await perfPage.evaluate(() => window.advanceTime(5 * 3600 * 1000));
    await perfPage.waitForTimeout(250);
    const workload = await perfPage.evaluate(() => {
      const st = JSON.parse(window.render_game_to_text());
      return { activePeople: st.activePeople, peopleOnStreet: st.peopleOnStreet, vesselsUnderway: st.vesselsUnderway, rendered: window.__venice.renderedInstances() };
    });
    console.log(
      `  perf peak workload: ${workload.activePeople} people (${workload.peopleOnStreet} out of doors, ${onFoot(workload.rendered)} on foot, ${workload.rendered.people} drawn), ${workload.vesselsUnderway} boats underway (${workload.rendered.vessels} drawn)`,
    );
    if (
      workload.activePeople < 1500 ||
      onFoot(workload.rendered) < MIN_ON_FOOT ||
      onFoot(workload.rendered) !== workload.peopleOnStreet ||
      workload.rendered.people < MIN_DRAWN.opening ||
      workload.rendered.vessels < 75 ||
      workload.vesselsUnderway < 35
    ) {
      errors.push(
        `perf workload below peak floor: people=${workload.activePeople} (out of doors=${workload.peopleOnStreet}, on foot=${onFoot(workload.rendered)}, drawn=${workload.rendered.people}), vesselsUnderway=${workload.vesselsUnderway} (drawn=${workload.rendered.vessels})`,
      );
    }
    /** Frames drawn per second over `ms`, the longest gap between two of them, and the 3D pixel ratio held. */
    const measure = (ms) =>
      perfPage.evaluate(
        (ms) =>
          new Promise((done) => {
            let longest = 0;
            const start = window.performance.now();
            const first = window.__venice.renderInfo();
            const startRenderFrame = first.frame;
            let lastRenderFrame = startRenderFrame;
            let lastDrawTime = start;
            let minRatio = first.pixelRatio;
            let gpuSum = 0;
            let gpuCount = 0;
            const tick = (now) => {
              const info = window.__venice.renderInfo();
              const curRenderFrame = info.frame;
              if (curRenderFrame > lastRenderFrame) {
                longest = Math.max(longest, now - lastDrawTime);
                lastDrawTime = now;
                lastRenderFrame = curRenderFrame;
                minRatio = Math.min(minRatio, info.pixelRatio);
                if (info.gpuMs > 0) {
                  gpuSum += info.gpuMs;
                  gpuCount += 1;
                }
              }
              if (now - start < ms) requestAnimationFrame(tick);
              else {
                const elapsedMs = Math.max(1, now - start);
                const drawnFrames = curRenderFrame - startRenderFrame;
                const st = JSON.parse(window.render_game_to_text());
                const canvas = window.__venice.stage.renderer.domElement;
                done({
                  fps: (drawnFrames * 1000) / elapsedMs,
                  longest: Math.max(longest, now - lastDrawTime),
                  pixelRatio: info.pixelRatio,
                  minRatio,
                  gpuMs: gpuCount ? gpuSum / gpuCount : 0,
                  drawing: [canvas.width, canvas.height],
                  activePeople: st.activePeople,
                  peopleOnStreet: st.peopleOnStreet,
                  vesselsUnderway: st.vesselsUnderway,
                  rendered: window.__venice.renderedInstances(),
                });
              }
            };
            requestAnimationFrame(tick);
          }),
        ms,
      );
    for (const win of WINDOWS) {
      await perfPage.setViewportSize({ width: win.width, height: win.height });
      await perfPage.waitForTimeout(400);
      for (const id of ['overview', 'san-marco', 'rialto', 'salute']) {
        await perfPage.click(`[data-preset="${id}"]`);
        await perfPage.waitForFunction(() => window.__venice.settled(), null, { timeout: 30_000 });
        for (const mode of ['still', 'orbit', 'fast']) {
          await perfPage.click(`[data-speed="${mode === 'fast' ? 60 : 1}"]`);
          // Orbiting is done as a viewer does it, by holding the orbit key (60 degrees a second)
          if (mode === 'orbit') await perfPage.keyboard.down('e');
          // Time for the view to settle and for the app to find the resolution this view can hold
          await perfPage.waitForTimeout(mode === 'fast' ? 600 : 2500);
          const measured = await measure(3000);
          if (mode === 'orbit') {
            await perfPage.keyboard.up('e');
            await perfPage.waitForFunction(() => window.__venice.settled(), null, { timeout: 30_000 });
          }
          const fps = Math.round(measured.fps * 10) / 10;
          const workloadOk =
            measured.activePeople >= 1500 &&
            onFoot(measured.rendered) >= MIN_ON_FOOT &&
            onFoot(measured.rendered) === measured.peopleOnStreet &&
            measured.rendered.people >= MIN_DRAWN[id] &&
            measured.rendered.vessels >= 75 &&
            measured.vesselsUnderway >= 35;
          const sharpOk = measured.minRatio >= win.minRatio;
          const smooth = measured.longest <= LONGEST_FRAME_MS;
          const pass = fps >= LIMITS[mode] && workloadOk && sharpOk && smooth;
          perf.push({
            window: win.name,
            size: [win.width, win.height],
            view: id,
            mode,
            fps,
            longestMs: Math.round(measured.longest),
            pixelRatio: measured.pixelRatio,
            minPixelRatio: measured.minRatio,
            drawing: measured.drawing,
            gpuMs: Math.round(measured.gpuMs * 10) / 10,
            activePeople: measured.activePeople,
            renderedPeople: measured.rendered.people,
            peopleOutOfView: measured.rendered.crowd.culled,
            renderedVessels: measured.rendered.vessels,
            vesselsUnderway: measured.vesselsUnderway,
            pass,
          });
          console.log(
            `  perf ${win.name} ${id} ${mode}: ${fps} fps (longest ${Math.round(measured.longest)} ms, GPU ${measured.gpuMs.toFixed(1)} ms) at ${measured.drawing.join('x')} ` +
              `(ratio ${measured.pixelRatio}, lowest ${measured.minRatio}), ${measured.activePeople} people/${measured.rendered.people} drawn, ${measured.vesselsUnderway}/${measured.rendered.vessels} boats${pass ? '' : ' FAILED'}`,
          );
          if (fps < LIMITS[mode]) errors.push(`slow: ${win.name} ${id} ${mode} drew ${fps} fps (< ${LIMITS[mode]})`);
          if (!sharpOk) errors.push(`soft: ${win.name} ${id} ${mode} dropped the 3D view to ${measured.minRatio} pixels per CSS pixel (< ${win.minRatio})`);
          if (!smooth) errors.push(`stall: ${win.name} ${id} ${mode} held a frame for ${Math.round(measured.longest)} ms (> ${LONGEST_FRAME_MS})`);
          if (!workloadOk) {
            errors.push(
              `perf workload dropped at ${win.name} ${id} ${mode}: people=${measured.activePeople} (out of doors=${measured.peopleOnStreet}, on foot=${onFoot(measured.rendered)}, drawn=${measured.rendered.people}, floor ${MIN_DRAWN[id]}), underway=${measured.vesselsUnderway} (drawn=${measured.rendered.vessels})`,
            );
          }
        }
        await perfPage.click('[data-speed="0"]');
      }
    }
    const busy = loadPerCore();
    if (perf.some((p) => !p.pass) && busy > BUSY) {
      errors.push(`perf: the machine was busy during this run (load per core ${busy.toFixed(2)}), which lowers every frame rate: rerun on a quiet machine before believing these failures`);
    }
    await perfContext.close();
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
