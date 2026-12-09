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
  // Device pixel ratio 2, as on the owner's displays: clicks and picking are in CSS pixels while the 3D view
  // is drawn at its own, changing, pixel ratio, and the two must not be confused
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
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
    // People are drawn only where the camera can see them: the opening view shows a few hundred of the crowd
    motion.dt > 0.5 &&
      motion.boatsMoved >= 15 &&
      motion.peopleMoved >= 100 &&
      motion.rendered.vessels >= 50 &&
      motion.rendered.people >= 200 &&
      motion.rendered.people + motion.rendered.crowd.culled >= 500,
    `${motion.boatsMoved} boats (${motion.rendered.vessels} drawn) & ${motion.peopleMoved}/${motion.totalPeople} people (${motion.rendered.people} drawn, ${motion.rendered.crowd.culled} out of view) in ${motion.dt.toFixed(1)} s`,
  );

  // Speed, Pause, Keyboard [ and ]
  await page.click('[data-speed="60"]');
  const s0 = await page.evaluate(() => window.__venice.time());
  await page.waitForTimeout(1000);
  const s1 = await page.evaluate(() => window.__venice.time());
  await check('60x advances clock smoothly', s1 - s0 > 25 && s1 - s0 < 180, `${Math.round(s1 - s0)} sim-s in 1 s`);

  // Trigger Caigo fog transition, render 1 frame mid-transition, pause via Space, and verify immediate-frame
  // AND 600 ms freeze across clock, fog/haze, strides, pedestrians, vessels, birds, and water (R17)!
  await page.click('[data-weather="caigo"]');
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
  await page.keyboard.press('Space');
  const p0 = await page.evaluate(() => ({ time: window.__venice.time(), audit: window.__venice.pauseAudit() }));
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
  const p1 = await page.evaluate(() => ({ time: window.__venice.time(), audit: window.__venice.pauseAudit() }));
  await page.waitForTimeout(600);
  const p2 = await page.evaluate(() => ({ time: window.__venice.time(), audit: window.__venice.pauseAudit() }));
  const samePauseSample = (a, b) =>
    b.time === a.time &&
    b.audit.speed === 0 &&
    b.audit.animSeconds === a.audit.animSeconds &&
    b.audit.interpAlpha === a.audit.interpAlpha &&
    b.audit.waterTime === a.audit.waterTime &&
    b.audit.haze === a.audit.haze &&
    b.audit.fogDensity === a.audit.fogDensity &&
    JSON.stringify(b.audit.sampleStrides) === JSON.stringify(a.audit.sampleStrides) &&
    JSON.stringify(b.audit.samplePeoplePos) === JSON.stringify(a.audit.samplePeoplePos) &&
    JSON.stringify(b.audit.sampleBirds) === JSON.stringify(a.audit.sampleBirds) &&
    JSON.stringify(b.audit.vesselsSample) === JSON.stringify(a.audit.vesselsSample);
  const pauseFrozen = p0.audit.speed === 0 && p0.audit.haze < 0.85 && samePauseSample(p0, p1) && samePauseSample(p0, p2);
  await check(
    'Space pauses clock and freezes fog transition, pedestrian strides, vessels, birds, and water immediately',
    pauseFrozen,
    `dt=${p2.time - p0.time}, haze=${p0.audit.haze.toFixed(4)}->${p1.audit.haze.toFixed(4)}->${p2.audit.haze.toFixed(4)}, fog=${p0.audit.fogDensity.toFixed(6)}->${p1.audit.fogDensity.toFixed(6)}->${p2.audit.fogDensity.toFixed(6)}, dAnim=${(p2.audit.animSeconds - p0.audit.animSeconds).toFixed(4)}`,
  );
  await page.keyboard.press('Space');
  await page.click('[data-weather="clear"]');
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

  // The crowd is posed and drawn only where the camera can see it: a close view leaves most of it out, the
  // overview nearly none, and between them everybody on foot is accounted for
  await page.waitForTimeout(200);
  const crowdNear = await page.evaluate(() => window.__venice.renderedInstances());
  await page.keyboard.press('Digit1');
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  await page.waitForTimeout(200);
  const crowdWide = await page.evaluate(() => window.__venice.renderedInstances());
  const onFootNear = crowdNear.people + crowdNear.crowd.culled;
  const onFootWide = crowdWide.people + crowdWide.crowd.culled;
  await check(
    'draws only the people the camera can see',
    crowdNear.people >= 20 &&
      crowdNear.crowd.culled > crowdNear.people &&
      crowdNear.crowd.solved > 0 &&
      crowdWide.people > crowdNear.people * 2 &&
      crowdWide.crowd.culled < crowdWide.people * 0.25 &&
      crowdNear.crowd.solved + crowdNear.crowd.cheap === crowdNear.people &&
      crowdWide.crowd.solved + crowdWide.crowd.cheap === crowdWide.people &&
      Math.abs(onFootNear - onFootWide) <= 0.1 * onFootWide,
    `Rialto: ${crowdNear.people} drawn (${crowdNear.crowd.solved} in full), ${crowdNear.crowd.culled} out of view; overview: ${crowdWide.people} drawn, ${crowdWide.crowd.culled} out of view`,
  );

  // Operations interventions: Acqua Alta + Lower MOSE -> visibly floods Piazza San Marco & deploys passerelle (F14)!
  // First sample dry Piazza San Marco center paving color from actual rendered screenshot at 11:30 clear
  await page.click('[data-preset="san-marco"]');
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  const samplePatchRgb = async (pngBuf, cx, cy) => {
    const b64 = pngBuf.toString('base64');
    return page.evaluate(
      ({ dataUrl, px, py }) =>
        new Promise((resolve) => {
          const img = new Image();
          img.onload = () => {
            const c = document.createElement('canvas');
            c.width = img.width;
            c.height = img.height;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const r0 = Math.max(0, Math.round(px) - 10);
            const y0 = Math.max(0, Math.round(py) - 10);
            const d = ctx.getImageData(r0, y0, 20, 20).data;
            let r = 0;
            let g = 0;
            let b = 0;
            const n = d.length / 4;
            for (let i = 0; i < d.length; i += 4) {
              r += d[i];
              g += d[i + 1];
              b += d[i + 2];
            }
            resolve({ r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) });
          };
          img.src = dataUrl;
        }),
      { dataUrl: `data:image/png;base64,${b64}`, px: cx, py: cy },
    );
  };
  // Piazza San Marco open stone basin center (45.4342, 12.3385 -> local ~468.5, -367.2)
  const smDryScreen = await page.evaluate(() => window.__venice.screenOfPoint(468.5, -367.2, 0.85));
  // One image pixel per CSS pixel, whatever the device pixel ratio: the patch is looked up in CSS pixels
  const dryBuf = await page.screenshot({ scale: 'css' });
  const dryRgb = smDryScreen?.onScreen ? await samplePatchRgb(dryBuf, smDryScreen.sx, smDryScreen.sy) : null;

  // Jump to the late-morning spring high water (11:30; it peaks at +0.77 m at 11:36), set Acqua Alta + MOSE lowered,
  // and advance an hour while the surge builds (> +120 cm)
  await page.click('[data-jump="day"]');
  await page.click('[data-preset="san-marco"]');
  await page.click('[data-weather="acqua-alta"]');
  await page.click('[data-mose="lowered"]');
  await page.evaluate(() => window.advanceTime(1 * 3600 * 1000));
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  await page.waitForTimeout(400);
  const floodState = await page.evaluate(() => JSON.parse(window.render_game_to_text()));
  const smFloodScreen = await page.evaluate((h) => window.__venice.screenOfPoint(468.5, -367.2, h), floodState.tideCm / 100);
  const floodBuf = await page.screenshot({ scale: 'css' });
  const floodRgb = smFloodScreen?.onScreen ? await samplePatchRgb(floodBuf, smFloodScreen.sx, smFloodScreen.sy) : null;
  const floodPixelDelta =
    dryRgb && floodRgb ? Math.hypot(floodRgb.r - dryRgb.r, floodRgb.g - dryRgb.g, floodRgb.b - dryRgb.b) : 0;
  const visiblyFlooded = Boolean(
    dryRgb &&
      floodRgb &&
      floodPixelDelta > 28 &&
      (floodRgb.b > floodRgb.r || floodRgb.g > floodRgb.r + 4) &&
      dryRgb.r >= dryRgb.b - 5,
  );
  await check(
    'Acqua Alta + MOSE lowered raises tide, deploys passerelle and visibly floods Piazza San Marco',
    floodState.weather === 'acqua-alta' && floodState.tideCm >= 110 && floodState.passerelleDeployed === true && visiblyFlooded,
    `tide +${floodState.tideCm} cm, passerelle=${floodState.passerelleDeployed}, San Marco rgb(${dryRgb?.r},${dryRgb?.g},${dryRgb?.b})->(${floodRgb?.r},${floodRgb?.g},${floodRgb?.b}) Δ=${Math.round(floodPixelDelta)}`,
    true,
  );

  // ACTV Vaporetto headway controls: exercise Peak, Reduced and Normal buttons via real clicks (F40)
  await page.click('[data-headway="peak"]');
  await page.waitForTimeout(120);
  const hwPeak = (await page.evaluate(() => JSON.parse(window.render_game_to_text()))).headwayMode;
  await page.click('[data-headway="reduced"]');
  await page.waitForTimeout(120);
  const hwReduced = (await page.evaluate(() => JSON.parse(window.render_game_to_text()))).headwayMode;
  await page.click('[data-headway="normal"]');
  await page.waitForTimeout(120);
  const hwNormal = (await page.evaluate(() => JSON.parse(window.render_game_to_text()))).headwayMode;
  await check(
    'ACTV headway buttons switch between Peak, Reduced and Normal service',
    hwPeak === 'peak' && hwReduced === 'reduced' && hwNormal === 'normal',
    `${hwPeak} -> ${hwReduced} -> ${hwNormal}`,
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
  // Restore normal clear midday operations
  await page.click('[data-regatta="toggle"]');
  await page.click('[data-weather="clear"]');
  await page.click('[data-mose="auto"]');
  await page.click('[data-jump="day"]');
  await page.waitForTimeout(300);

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

  // Real canvas click picks a visible unoccluded vessel chosen via independent raycast (NOT pickAt, F22!)
  await page.click('[data-preset="salute"]');
  await page.waitForFunction(() => window.__venice.settled(), null, { timeout: 20_000 });
  const visibleVessel = await page.evaluate(() => {
    const sim = window.__venice.sim();
    const projected = [];
    for (const v of sim.marine.vessels) {
      const p = window.__venice.screenOfVessel(v.id);
      if (!p || !p.onScreen || p.sx < 180 || p.sx > 1360 || p.sy < 140 || p.sy > 940) continue;
      projected.push({ v, sx: p.sx, sy: p.sy });
    }
    for (const item of projected) {
      if (!window.__venice.hasClearSightToVessel(item.v.id)) continue;
      // Ensure no other vessel projects right on top of this pixel so click target is unambiguous
      const crowded = projected.some((o) => o.v.id !== item.v.id && Math.hypot(o.sx - item.sx, o.sy - item.sy) < 34);
      if (crowded) continue;
      return { id: item.v.id, callsign: item.v.callsign, sx: item.sx, sy: item.sy };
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

  // A start-up that fails must say so on the loading card, whichever step fails: a card left standing on its
  // last progress line looks like a slow load. Each case opens the page afresh with one step made to fail from
  // outside (a start-up mark that throws, or an asset that never arrives) and reads the card.
  const FAILED_STARTS = [
    { name: 'the staged world build', mark: 'venice:static-world', says: /^Venice could not start: .*injected start-up failure/ },
    { name: 'the last step before the card lifts', mark: 'venice:warm', says: /^Venice could not start: .*injected start-up failure/ },
    { name: 'the arrival of an asset', abort: '**/data/buildings-e.json', says: /^Failed to load Venice assets: \S/ },
  ];
  for (const failure of FAILED_STARTS) {
    // Its own page: the errors it logs are the point of the case, not failures of the gate
    const failing = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
    if (failure.mark) {
      await failing.addInitScript((name) => {
        const real = performance.mark.bind(performance);
        performance.mark = (markName, ...rest) => {
          if (markName === name) throw new Error('injected start-up failure');
          return real(markName, ...rest);
        };
      }, failure.mark);
    }
    if (failure.abort) await failing.route(failure.abort, (route) => route.abort());
    await failing.goto(`http://127.0.0.1:${port}/?t=11:30&view=san-marco`);
    const card = await failing
      .waitForFunction(() => document.querySelector('#loading')?.classList.contains('is-failed') === true, null, { timeout: 120_000 })
      .then(() =>
        failing.evaluate(() => {
          const text = document.querySelector('#loading-text');
          const box = text.getBoundingClientRect();
          return {
            text: text.textContent ?? '',
            // On screen and readable: the card is up, and the line with the reason has a size inside the window
            shown: getComputedStyle(document.querySelector('#loading')).display !== 'none',
            readable: box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight,
            ready: window.__venice?.ready === true,
          };
        }),
      )
      .catch(() => null);
    await check(
      `a start-up that fails at ${failure.name} says so on the loading card`,
      card !== null && card.shown && card.readable && !card.ready && failure.says.test(card.text),
      card ? `"${card.text.slice(0, 90)}"` : 'the card never said that start-up had failed',
    );
    await failing.screenshot({ path: join(outDir, `failed-start-${failure.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`) });
    await failing.close();
  }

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
