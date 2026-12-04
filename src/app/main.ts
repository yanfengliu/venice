// Main Venice application entry point: loads real OSM geometry, constructs the 3D Venetian world,
// drives the deterministic simulation clock and exposes automation hooks for GPU visual verification.

import { MapCamera } from '../render/camera.ts';
import { Stage } from '../render/stage.ts';
import { buildStaticWorld } from '../render/world.ts';
import { formatClock } from '../shared/sun.ts';
import { CONFIG } from '../sim/config.ts';
import { Sim } from '../sim/sim.ts';
import type { MoseMode } from '../sim/water/tide.ts';
import { WEATHER_PRESETS, type WeatherPresetId } from '../sim/water/weather.ts';
import { SPEEDS, createHud, type Speed } from '../ui/hud.ts';
import { loadLayout } from './layout-loader.ts';
import { PRESETS, presetById } from './presets.ts';

declare global {
  interface Window {
    __venice?: Record<string, unknown>;
    render_game_to_text?: () => string;
    advanceTime?: (ms: number) => void;
  }
}

const params = new URLSearchParams(window.location.search);

function parseClock(value: string | null, fallback: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value ?? '');
  if (!m) return fallback;
  return (Number(m[1]) % 24) * 3600 + Number(m[2]) * 60;
}

const loading = document.querySelector<HTMLElement>('#loading')!;
const loadingFill = document.querySelector<HTMLElement>('#loading-fill')!;
const loadingText = document.querySelector<HTMLElement>('#loading-text')!;

const setProgress = (fraction: number, text: string): void => {
  loadingFill.style.width = `${Math.round(fraction * 100)}%`;
  loadingText.textContent = text;
};

const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

async function start(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
  const hudRoot = document.querySelector<HTMLElement>('#hud')!;

  const stage = new Stage({ canvas, preserveDrawingBuffer: params.has('capture') });
  const camera = new MapCamera(stage.camera, canvas);

  const { layout, provenance } = await loadLayout((done, total) => setProgress((done / total) * 0.55, 'Loading Venice OSM geometry…'));
  setProgress(0.7, 'Building palazzi, canals & lagoon water…');
  await nextFrame();

  const world = buildStaticWorld(layout);
  stage.scene.add(world.group);

  const [west, south, east, north] = layout.land.bounds;
  camera.area = { west: west + 150, south: south + 150, east: east - 150, north: north - 150 };

  const seed = Number(params.get('seed') ?? 7) || 7;
  const startClock = parseClock(params.get('t'), 11.5 * 3600);
  const startWeather = (WEATHER_PRESETS.some((w) => w.id === params.get('weather')) ? params.get('weather') : 'clear') as WeatherPresetId;
  const startMose = (['auto', 'raised', 'lowered'].includes(params.get('mose') ?? '') ? params.get('mose') : 'auto') as MoseMode;

  setProgress(0.9, 'Starting Venice tide & simulation clock…');
  await nextFrame();

  let sim = new Sim(layout, { seed, startTime: startClock, weather: startWeather, moseMode: startMose });
  let speed: Speed = (SPEEDS.includes(Number(params.get('speed')) as Speed) ? Number(params.get('speed')) : 1) as Speed;
  let activePreset = presetById(params.get('view')).id;
  camera.setView(presetById(activePreset).view, true);

  let owed = 0;
  let animSeconds = 0;
  let fpsSmoothed = 60;

  const hud = createHud(hudRoot, PRESETS, `${provenance.attribution} (ODbL)`, {
    onSpeed(next): void {
      speed = next;
    },
    onJump(seconds): void {
      sim = new Sim(layout, { seed, startTime: seconds, weather: sim.tide.weather.id, moseMode: sim.tide.moseMode });
      owed = 0;
    },
    onPreset(id): void {
      activePreset = id;
      camera.setView(presetById(id).view, false);
    },
  });

  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if (k === ' ') {
      e.preventDefault();
      speed = speed === 0 ? 1 : 0;
    } else if (k === '[') {
      const i = SPEEDS.indexOf(speed);
      speed = SPEEDS[Math.max(0, i - 1)];
    } else if (k === ']') {
      const i = SPEEDS.indexOf(speed);
      speed = SPEEDS[Math.min(SPEEDS.length - 1, i + 1)];
    } else if (k === 'h') {
      hud.setHidden(!hud.isHidden());
    } else {
      const preset = PRESETS.find((p) => p.key === k);
      if (preset) {
        activePreset = preset.id;
        camera.setView(preset.view, false);
      }
    }
  });

  const renderStateText = (): string =>
    JSON.stringify({
      clock: formatClock(sim.secondsOfDay, true),
      speed,
      weather: sim.tide.weather.id,
      tideCm: Math.round(sim.tide.lagoonLevelM * 100),
      seaCm: Math.round(sim.tide.seaLevelM * 100),
      moseMode: sim.tide.moseMode,
      moseElevation: Math.round(sim.tide.moseElevation * 100) / 100,
      passerelleDeployed: sim.tide.passerelleDeployed,
      buildings: layout.buildings.length,
      bridges: layout.streets.bridges.length,
      piers: layout.canals.piers.length,
      businesses: layout.places.businesses.length,
      view: camera.view(),
    });

  window.render_game_to_text = renderStateText;
  window.advanceTime = (ms: number): void => {
    const secs = Math.max(0, ms / 1000);
    sim.run(secs);
    animSeconds += secs;
  };
  window.__venice = {
    ready: true,
    gpu: stage.gpuName,
    sim: () => sim,
    camera,
    view: () => camera.view(),
    settled: () => camera.settled(),
    fps: () => fpsSmoothed,
    time: () => sim.secondsOfDay,
    renderInfo: () => ({
      calls: stage.renderer.info.render.calls,
      triangles: stage.renderer.info.render.triangles,
    }),
  };

  setProgress(1, 'Ready');
  loading.classList.add('is-hidden');

  let lastFrame = performance.now();
  const loop = (now: number): void => {
    const dt = Math.min(0.1, Math.max(0.001, (now - lastFrame) / 1000));
    lastFrame = now;
    fpsSmoothed = fpsSmoothed * 0.9 + (1 / dt) * 0.1;

    if (speed > 0) {
      owed += dt * speed;
      const maxSteps = 120;
      let ran = 0;
      while (owed >= CONFIG.dt && ran < maxSteps) {
        sim.step();
        owed -= CONFIG.dt;
        ran += 1;
      }
      if (ran === maxSteps) owed = 0;
      animSeconds += dt * Math.min(speed, 12);
    } else {
      animSeconds += dt * 0.25;
    }

    camera.update(dt);
    const v = camera.view();
    stage.updateAtmosphere(sim.secondsOfDay, sim.tide.weather, v.x, v.y, v.distance, dt);
    world.update(animSeconds, sim.tide, stage.sunDir, stage.day, stage.golden, stage.haze, stage.fog.color, stage.fog.density);
    stage.renderer.render(stage.scene, stage.camera);
    hud.update(sim.secondsOfDay, sim.tide, speed, activePreset);

    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

void start();
