#!/usr/bin/env node
// Real-input controls verification for Venice: drives the production bundle in headless Chromium
// on the Metal GPU through mouse & keyboard events, verifying every control and simulation response.

import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { ARTIFACTS, prune, sweepFolder } from './prune.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
if (!existsSync(join(dist, 'index.html'))) {
  console.error('controls: dist/index.html missing. Run `npm run build` first.');
  process.exit(2);
}

const outDir = join(root, 'artifacts', 'visual', `controls-${sweepFolder(new Date())}`);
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
  if (!file.startsWith(dist)) return void res.writeHead(403).end();
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) return void res.writeHead(404).end('not found');
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;

const results = [];
const errors = [];
let browser;
let exitCode = 0;

try {
  browser = await chromium.launch({
    headless: true,
    channel: 'chromium',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--disable-renderer-backgrounding'],
  });
  const width = 1920;
  const height = 1080;
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  let idx = 0;
  const check = async (name, ok, detail = '', shot = false) => {
    idx += 1;
    let file = null;
    if (shot) {
      file = join(outDir, `${String(idx).padStart(2, '0')}-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`);
      await page.screenshot({ path: file });
    }
    results.push({ name, ok: Boolean(ok), detail, file });
    console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`);
    if (!ok) errors.push(`check failed: ${name} (${detail})`);
  };

  await page.goto(`http://127.0.0.1:${port}/?t=11:30&view=san-marco`);
  await page.waitForFunction(() => window.__venice?.ready === true, null, { timeout: 120_000 });
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 30_000 });

  const gpu = await page.evaluate(() => window.__venice.gpu);
  await check('opens on Metal GPU with Operations panel visible', !/swiftshader|llvmpipe|software/i.test(gpu) && (await page.isVisible('.ops-panel')), gpu, true);

  // First-frame living city motion check (boats & people genuinely moving across rendered frames!)
  const motion = await page.evaluate(
    () =>
      new Promise((done) => {
        const sim = window.__venice.sim();
        const b0 = new Map(sim.marine.vessels.map((v) => [v.id, [v.x, v.y]]));
        const p0 = new Map(sim.people.people.map((p) => [p.id, [p.x, p.y]]));
        const t0 = sim.time;
        let frames = 0;
        const tick = () => {
          frames += 1;
          if (frames < 75) return void requestAnimationFrame(tick);
          const boatsMoved = sim.marine.vessels.filter((v) => b0.has(v.id) && Math.hypot(v.x - b0.get(v.id)[0], v.y - b0.get(v.id)[1]) > 0.3).length;
          const peopleMoved = sim.people.people.filter((p) => p0.has(p.id) && Math.hypot(p.x - p0.get(p.id)[0], p.y - p0.get(p.id)[1]) > 0.3).length;
          const rendered = window.__venice.renderedInstances();
          done({ dt: sim.time - t0, boatsMoved, peopleMoved, totalPeople: sim.people.people.length, rendered });
        };
        requestAnimationFrame(tick);
      }),
  );
  await check(
    'opens as living Venice with rendered boats and crowds moving on first frame',
    motion.dt > 0.5 && motion.boatsMoved >= 15 && motion.peopleMoved >= 100 && motion.rendered.vessels >= 50 && motion.rendered.people >= 500,
    `${motion.boatsMoved} boats (${motion.rendered.vessels} drawn) & ${motion.peopleMoved}/${motion.totalPeople} people (${motion.rendered.people} drawn) in ${motion.dt.toFixed(1)} s`,
  );

  // Speed, Pause, Keyboard [ and ]
  await page.click('[data-speed="60"]');
  const s0 = await page.evaluate(() => window.__venice.time());
  await page.waitForTimeout(1000);
  const s1 = await page.evaluate(() => window.__venice.time());
  await check('60x advances clock smoothly', s1 - s0 > 25 && s1 - s0 < 180, `${Math.round(s1 - s0)} sim-s in 1 s`);

  await page.keyboard.press('Space');
  const p0 = await page.evaluate(() => window.__venice.time());
  await page.waitForTimeout(600);
  const p1 = await page.evaluate(() => window.__venice.time());
  await check('Space pauses clock', p1 === p0, `delta ${p1 - p0}`);
  await page.keyboard.press('Space');
  await page.click('[data-speed="1"]');
  await page.keyboard.press('BracketRight');
  const spUp = await page.evaluate(() => JSON.parse(window.render_game_to_text()).speed);
  await page.keyboard.press('BracketLeft');
  const spDown = await page.evaluate(() => JSON.parse(window.render_game_to_text()).speed);
  await check('] and [ step simulation speed', spUp === 5 && spDown === 1, `${spUp}x -> ${spDown}x`);

  // Camera controls: left-drag pan, right-drag orbit, wheel zoom, number key preset
  const v0 = await page.evaluate(() => window.__venice.view());
  await page.mouse.move(width * 0.45, height * 0.5);
  await page.mouse.down({ button: 'left' });
  await page.mouse.move(width * 0.3, height * 0.5, { steps: 8 });
  await page.mouse.up({ button: 'left' });
  await page.waitForTimeout(350);
  const v1 = await page.evaluate(() => window.__venice.view());
  await check('left-drag pans camera', Math.hypot(v1.x - v0.x, v1.y - v0.y) > 25, `moved ${Math.round(Math.hypot(v1.x - v0.x, v1.y - v0.y))} m`);

  await page.mouse.down({ button: 'right' });
  await page.mouse.move(width * 0.42, height * 0.5, { steps: 8 });
  await page.mouse.up({ button: 'right' });
  await page.waitForTimeout(350);
  const v2 = await page.evaluate(() => window.__venice.view());
  await check('right-drag orbits camera', Math.abs(((v2.bearing - v1.bearing + 540) % 360) - 180) > 8, `${Math.round(v1.bearing)}° -> ${Math.round(v2.bearing)}°`);

  await page.mouse.wheel(0, -450);
  await page.waitForTimeout(500);
  const v3 = await page.evaluate(() => window.__venice.view());
  await check('wheel zooms camera in', v3.distance < v2.distance * 0.85, `${Math.round(v2.distance)} m -> ${Math.round(v3.distance)} m`);

  await page.keyboard.press('Digit3');
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  const rialtoPresetActive = await page.isVisible('[data-preset="rialto"].is-active');
  await check('number key 3 moves to Rialto preset', rialtoPresetActive);

  // Operations interventions: Acqua Alta + Lower MOSE -> floods San Marco & deploys passerelle!
  await page.click('[data-preset="san-marco"]');
  await page.click('[data-weather="acqua-alta"]');
  await page.click('[data-mose="lowered"]');
  await page.evaluate(() => window.advanceTime(3600 * 1000));
  await page.waitForTimeout(400);
  const floodState = await page.evaluate(() => JSON.parse(window.render_game_to_text()));
  await check(
    'Acqua Alta + MOSE lowered raises tide and deploys passerelle',
    floodState.weather === 'acqua-alta' && floodState.tideCm >= 85 && floodState.passerelleDeployed === true,
    `tide +${floodState.tideCm} cm, passerelle=${floodState.passerelleDeployed}`,
    true,
  );

  // Policy interventions: Access Fee €20, Strict Anti-Wake, Regatta Rialto Closure, MOSE Raised
  await page.click('[data-mose="raised"]');
  await page.click('[data-fee="20"]');
  await page.click('[data-enforce="strict"]');
  await page.click('[data-regatta="toggle"]');
  await page.waitForTimeout(250);
  const polState = await page.evaluate(() => JSON.parse(window.render_game_to_text()));
  await check(
    'policy buttons update MOSE, Access Fee, wake enforcement and Regatta closure',
    polState.moseMode === 'raised' && polState.accessFeeEur === 20 && polState.speedEnforcement === 'strict' && polState.closedCanalEdges > 0,
    `mose=${polState.moseMode}, fee=€${polState.accessFeeEur}, wake=${polState.speedEnforcement}, closed=${polState.closedCanalEdges}`,
  );
  // Restore normal clear operations
  await page.click('[data-regatta="toggle"]');
  await page.click('[data-weather="clear"]');
  await page.click('[data-mose="auto"]');

  // Boards drawer (B): fleet, businesses, sestieri + click row to inspect & follow!
  await page.keyboard.press('KeyB');
  await page.waitForTimeout(300);
  const fleetRows = await page.locator('.boards-panel [data-vessel]').count();
  await check('B opens Boards with live vessel rows', (await page.isVisible('.boards-panel')) && fleetRows >= 10, `${fleetRows} rows`, true);

  await page.locator('.boards-panel [data-vessel]').first().click();
  await page.waitForTimeout(500);
  const inspState = await page.evaluate(() => JSON.parse(window.render_game_to_text()));
  await check(
    'clicking a fleet row opens Inspector and follows the vessel',
    (await page.isVisible('.inspector-card')) && inspState.selection?.kind === 'vessel' && inspState.following === true,
    `vessel #${inspState.selection?.id}`,
    true,
  );

  await page.click('[data-tab="businesses"]');
  await page.waitForTimeout(250);
  const bizRows = await page.locator('.boards-panel [data-biz]').count();
  await check('Businesses tab shows Venetian establishments', bizRows >= 10, `${bizRows} rows`);

  await page.click('[data-tab="sestieri"]');
  await page.waitForTimeout(250);
  const sestText = await page.textContent('.boards-panel');
  await check('Sestieri tab lists San Marco and Dorsoduro', /San Marco/.test(sestText ?? '') && /Dorsoduro/.test(sestText ?? ''));

  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await check('Escape closes Inspector and releases follow', !(await page.isVisible('.inspector-card')));

  // Real canvas click picks a visible unoccluded vessel at its exact screen pixel (occlusion-aware!)
  await page.click('[data-preset="salute"]');
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  const visibleVessel = await page.evaluate(() => {
    const sim = window.__venice.sim();
    for (const v of sim.marine.vessels) {
      const p = window.__venice.screenOfVessel(v.id);
      if (!p || !p.onScreen || p.sx < 120 || p.sx > 1400 || p.sy < 120 || p.sy > 960) continue;
      const picked = window.__venice.pickAt(p.sx, p.sy);
      if (picked && picked.kind === 'vessel' && picked.id === v.id) {
        return { id: v.id, callsign: v.callsign, sx: p.sx, sy: p.sy };
      }
    }
    return null;
  });
  let canvasPickOk = false;
  let canvasPickDetail = 'no visible unoccluded vessel found';
  if (visibleVessel) {
    await page.mouse.click(visibleVessel.sx, visibleVessel.sy);
    await page.waitForTimeout(250);
    const sel = await page.evaluate(() => window.__venice.selected());
    canvasPickOk = Boolean(sel && sel.kind === 'vessel' && sel.id === visibleVessel.id && (await page.isVisible('.inspector-card')));
    canvasPickDetail = `${visibleVessel.callsign} (#${visibleVessel.id}) at (${Math.round(visibleVessel.sx)}, ${Math.round(visibleVessel.sy)})`;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
  }
  await check('clicking a visible vessel on the canvas selects it in Inspector', canvasPickOk, canvasPickDetail);

  // Sestiere & Tide Map (M) — assert real settled camera movement to Dorsoduro!
  await page.keyboard.press('KeyM');
  await page.waitForTimeout(450);
  const mapOpen = await page.isVisible('.map-panel .venice-minimap');
  await check('M opens Sestiere & Tide minimap', mapOpen, '', true);
  const beforeMap = await page.evaluate(() => window.__venice.view());
  await page.click('[data-sestiere="dorsoduro"]');
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  const afterMap = await page.evaluate(() => window.__venice.view());
  const movedDist = Math.hypot(afterMap.x - beforeMap.x, afterMap.y - beforeMap.y);
  // Dorsoduro centre is ~(-523, -611) in local metres
  const distToDorsoduro = Math.hypot(afterMap.x - -523, afterMap.y - -611);
  await check(
    'clicking Dorsoduro on map moves camera to Dorsoduro',
    movedDist > 200 && distToDorsoduro < 120,
    `moved ${Math.round(movedDist)} m -> (${Math.round(afterMap.x)}, ${Math.round(afterMap.y)})`,
  );

  // Hide HUD (H) keeps OpenStreetMap ODbL credit visible
  await page.keyboard.press('KeyH');
  await page.waitForTimeout(200);
  const hiddenOk = !(await page.isVisible('#hud-top')) && !(await page.isVisible('.map-panel')) && (await page.isVisible('#hud-credit'));
  await check('H hides HUD panels while keeping ODbL credit visible', hiddenOk);
  await page.keyboard.press('KeyH');

  writeFileSync(join(outDir, 'controls-report.json'), `${JSON.stringify({ gpu, passed: results.filter((r) => r.ok).length, total: results.length, errors, results }, null, 2)}\n`);
  console.log(`controls: ${results.filter((r) => r.ok).length}/${results.length} passed`);
} catch (err) {
  errors.push(`controls fatal: ${err.message}`);
  exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}

prune(ARTIFACTS);
if (errors.length) {
  console.error(`errors (${errors.length}):\n  ${errors.join('\n  ')}`);
  exitCode = 1;
}
process.exit(exitCode);
