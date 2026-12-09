#!/usr/bin/env node
// Load gate for Venice: opens the built production bundle in headless Chromium on the Metal GPU, at the
// owner's real display configuration (2560x1440 CSS pixels at device pixel ratio 2), and measures how long
// the page takes to show living Venice and how long it ever freezes on the way.
//
// It passes when, taking the median of the runs:
//   - the first frame the viewer sees is on screen within LIMITS.firstFrameMs of navigation,
//   - no main-thread task ran longer than LIMITS.longestTaskMs,
//   - no frame in the five seconds after that took longer than LIMITS.longestFrameMs,
//   - and that first frame built no shader program (they were all built behind the loading card).
//
// Other work on the machine can only make these times worse, so a pass is a pass whatever the load.
// A failure on a busy machine says so: rerun it when the machine is quiet before believing it.

import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { sweepFolder } from './prune.ts';
import { BUSY, DEVICE_PIXEL_RATIO, loadPerCore, minRatioFor } from './windows.mjs';

const LIMITS = { firstFrameMs: 3000, longestTaskMs: 1000, longestFrameMs: 250 };
const WATCH_MS = 5000;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const option = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const dist = resolve(option('dist', join(root, 'dist')));
if (!existsSync(join(dist, 'index.html'))) {
  console.error('load: dist/index.html missing. Run `npm run build` first.');
  process.exit(2);
}
const [width, height] = option('size', '2560x1440').split('x').map(Number);
const dpr = Number(option('dpr', String(DEVICE_PIXEL_RATIO)));
const runs = Math.max(1, Number(option('runs', '3')));
const extraQuery = option('query', '');
const outDir = resolve(option('out', join(root, 'artifacts', 'visual', sweepFolder(new Date()))));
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

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Machine load per core over the last minute: above about 0.5, something else is competing for the machine. */

const errors = [];
const results = [];
const loadBefore = loadPerCore();
let browser;
let exitCode = 0;

try {
  browser = await chromium.launch({
    headless: true,
    channel: 'chromium',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--disable-renderer-backgrounding'],
  });

  for (let run = 0; run < runs; run += 1) {
    // A fresh context each time: nothing cached, as on a first visit
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
    const page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console (run ${run + 1}): ${m.text()}`);
    });
    page.on('pageerror', (e) => errors.push(`pageerror (run ${run + 1}): ${e.message}`));

    // Long tasks are observed from the very first script on, so none can slip by before the page is up
    await page.addInitScript(() => {
      const tasks = [];
      window.__loadGate = { tasks };
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) tasks.push({ start: entry.startTime, duration: entry.duration });
      }).observe({ type: 'longtask', buffered: true });
    });

    await page.goto(`http://127.0.0.1:${port}/${extraQuery ? `?${extraQuery}` : ''}`);
    await page.waitForFunction(() => window.__venice?.ready === true, null, { timeout: 180_000 });
    await page.waitForFunction(() => performance.getEntriesByName('venice:frame-1-shown').length > 0, null, { timeout: 60_000 });

    // Watch the frames the viewer gets for the next five seconds
    const watched = await page.evaluate(
      (ms) =>
        new Promise((done) => {
          const info = () => window.__venice.renderInfo();
          const start = performance.now();
          let lastFrame = info().frame;
          let lastTime = start;
          let longest = 0;
          let drawn = 0;
          let minRatio = info().pixelRatio;
          const tick = (now) => {
            const { frame, pixelRatio } = info();
            minRatio = Math.min(minRatio, pixelRatio);
            if (frame > lastFrame) {
              longest = Math.max(longest, now - lastTime);
              drawn += frame - lastFrame;
              lastFrame = frame;
              lastTime = now;
            }
            if (now - start < ms) requestAnimationFrame(tick);
            else done({ longestFrameMs: Math.max(longest, now - lastTime), fps: (drawn * 1000) / Math.max(1, now - start), minRatio });
          };
          requestAnimationFrame(tick);
        }),
      WATCH_MS,
    );

    const report = await page.evaluate(() => {
      const marks = {};
      for (const m of performance.getEntriesByType('mark')) {
        if (m.name.startsWith('venice:')) marks[m.name.slice(7)] = Math.round(m.startTime);
      }
      const nav = performance.getEntriesByType('navigation')[0];
      const st = JSON.parse(window.render_game_to_text());
      return {
        marks,
        responseEndMs: nav ? Math.round(nav.responseEnd) : null,
        tasks: window.__loadGate.tasks.map((t) => ({ start: Math.round(t.start), duration: Math.round(t.duration) })),
        startup: window.__venice.startup,
        gpu: window.__venice.gpu,
        drawingBuffer: [window.__venice.stage.renderer.domElement.width, window.__venice.stage.renderer.domElement.height],
        devicePixelRatio: window.devicePixelRatio,
        pixelRatio: window.__venice.renderInfo().pixelRatio,
        pixelRatioAuto: window.__venice.renderInfo().pixelRatioAuto,
        activePeople: st.activePeople,
        vesselsUnderway: st.vesselsUnderway,
        rendered: window.__venice.renderedInstances(),
      };
    });
    await context.close();

    const longTasks = report.tasks.filter((t) => t.duration >= 200).sort((a, b) => b.duration - a.duration);
    const result = {
      firstFrameMs: report.marks['frame-1-shown'],
      readyMs: report.marks.ready,
      longestTaskMs: report.tasks.reduce((worst, t) => Math.max(worst, t.duration), 0),
      longestFrameMs: Math.round(watched.longestFrameMs),
      fpsAfterLoad: Math.round(watched.fps * 10) / 10,
      programs: report.startup,
      marks: report.marks,
      longTasks,
      gpu: report.gpu,
      drawingBuffer: report.drawingBuffer,
      devicePixelRatio: report.devicePixelRatio,
      pixelRatio: report.pixelRatio,
      pixelRatioAuto: report.pixelRatioAuto,
      minPixelRatio: watched.minRatio,
      activePeople: report.activePeople,
      vesselsUnderway: report.vesselsUnderway,
      rendered: report.rendered,
    };
    results.push(result);
    if (/swiftshader|llvmpipe|software/i.test(report.gpu)) errors.push(`software renderer: ${report.gpu}`);
    console.log(
      `  load run ${run + 1}: first frame ${result.firstFrameMs} ms, longest task ${result.longestTaskMs} ms, longest frame after ${result.longestFrameMs} ms, ` +
        `${result.fpsAfterLoad} fps, programs ${result.programs.programsCompiledAhead}/${result.programs.programsAtReady}/${result.programs.programsAfterFirstFrame} ` +
        `(ahead/at ready/after first frame), ${result.activePeople} people, ${result.vesselsUnderway} boats underway`,
    );
    const stages = Object.entries(result.marks).sort((a, b) => a[1] - b[1]);
    console.log(`    stages: ${stages.map(([name, at]) => `${name} ${at}`).join(' · ')}`);
    if (longTasks.length) console.log(`    long tasks: ${longTasks.map((t) => `${t.duration} ms at ${t.start}`).join(', ')}`);
  }

  const loadAfter = loadPerCore();
  const busy = Math.max(loadBefore, loadAfter) > BUSY;
  const summary = {
    firstFrameMs: median(results.map((r) => r.firstFrameMs)),
    longestTaskMs: median(results.map((r) => r.longestTaskMs)),
    longestFrameMs: median(results.map((r) => r.longestFrameMs)),
  };
  const failures = [];
  const pinned = /(^|&)(ratio|capture)=/.test(extraQuery);
  const minRatio = Math.min(dpr, minRatioFor(width, height));
  if (!(summary.firstFrameMs <= LIMITS.firstFrameMs)) failures.push(`first frame after ${summary.firstFrameMs} ms (limit ${LIMITS.firstFrameMs})`);
  if (!(summary.longestTaskMs <= LIMITS.longestTaskMs)) failures.push(`a main-thread task of ${summary.longestTaskMs} ms (limit ${LIMITS.longestTaskMs})`);
  if (!(summary.longestFrameMs <= LIMITS.longestFrameMs)) failures.push(`a frame of ${summary.longestFrameMs} ms after loading (limit ${LIMITS.longestFrameMs})`);
  for (const [i, r] of results.entries()) {
    // The first frame the viewer sees must find every program built: building one freezes it
    if (r.programs.programsAfterFirstFrame !== r.programs.programsAtReady) {
      failures.push(`run ${i + 1}: the first frame built ${r.programs.programsAfterFirstFrame - r.programs.programsAtReady} shader programs`);
    }
    if (!(r.programs.programsAtReady > 0)) failures.push(`run ${i + 1}: no shader programs were counted at start-up`);
    // "Living" means the city is already busy when the card lifts
    if (!(r.activePeople > 0 && r.vesselsUnderway > 0)) failures.push(`run ${i + 1}: Venice was empty at the first frame`);
    // Measured as the owner sees it: on a display of the density asked for, with the 3D view choosing its own
    // resolution, and without that resolution falling under the window's floor to make the times
    if (r.devicePixelRatio !== dpr) failures.push(`run ${i + 1}: the page ran at device pixel ratio ${r.devicePixelRatio}, not ${dpr}`);
    if (!pinned && r.pixelRatioAuto !== true) failures.push(`run ${i + 1}: the 3D view's resolution was pinned, not chosen by the app`);
    if (r.drawingBuffer[0] !== Math.floor(width * r.pixelRatio)) {
      failures.push(`run ${i + 1}: drew ${r.drawingBuffer.join('x')}, not ${Math.floor(width * r.pixelRatio)} pixels wide (ratio ${r.pixelRatio})`);
    }
    if (!pinned && !(r.minPixelRatio >= minRatio)) {
      failures.push(`run ${i + 1}: the 3D view dropped to ${r.minPixelRatio} pixels per CSS pixel (floor ${minRatio})`);
    }
  }
  console.log(
    `load: median first frame ${summary.firstFrameMs} ms (limit ${LIMITS.firstFrameMs}), longest task ${summary.longestTaskMs} ms (limit ${LIMITS.longestTaskMs}), ` +
      `longest frame after loading ${summary.longestFrameMs} ms (limit ${LIMITS.longestFrameMs}) at ${width}x${height} @ ${dpr}x; machine load per core ${loadBefore.toFixed(2)} -> ${loadAfter.toFixed(2)}`,
  );
  for (const f of failures) errors.push(`load: ${f}`);
  if (failures.length && busy) {
    errors.push(`load: the machine was busy during this run (load per core above ${BUSY}), which inflates every time: rerun on a quiet machine before believing these failures`);
  }
  writeFileSync(
    join(outDir, 'load.json'),
    `${JSON.stringify({ size: [width, height], dpr, limits: LIMITS, summary, loadPerCore: [loadBefore, loadAfter], busy, runs: results, errors }, null, 2)}\n`,
  );
  console.log(`load report in ${join(outDir, 'load.json')}`);
} catch (err) {
  errors.push(`load: ${err.message}`);
  exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}

if (errors.length) {
  console.error(`errors (${errors.length}):\n  ${errors.join('\n  ')}`);
  exitCode = 1;
}
process.exit(exitCode);
