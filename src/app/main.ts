// Main Venice application entry point: loads real OSM geometry & 3D models, runs the deterministic
// Venice simulation, wires full Operations/Boards/Map/Inspector controls and exposes automation hooks.

import * as THREE from 'three';
import { MapCamera } from '../render/camera.ts';
import { BirdsLayer } from '../render/dynamic/birds-layer.ts';
import { CameraCrowdView, PeopleLayer } from '../render/dynamic/people-layer.ts';
import { VesselLayer } from '../render/dynamic/vessel-layer.ts';
import { assertRequiredModels, loadModels, type Models } from '../render/models/library.ts';
import { loadHumanoidMotions, type HumanoidMotionAtlas } from '../render/models/motions.ts';
import { Stage } from '../render/stage.ts';
import { buildStreetLife } from '../render/static/street-life.ts';
import { buildStaticWorldStaged } from '../render/world.ts';
import { formatClock } from '../shared/sun.ts';
import { CONFIG } from '../sim/config.ts';
import { isOnStreet } from '../sim/people/people.ts';
import type { Sim } from '../sim/sim.ts';
import { WARM_UP_S, coldSimAt, settleSim } from '../sim/start.ts';
import type { MoseMode } from '../sim/water/tide.ts';
import { WEATHER_PRESETS, type WeatherPresetId } from '../sim/water/weather.ts';
import { createBoardsPanel } from '../ui/boards.ts';
import { SPEEDS, createHud, type Speed } from '../ui/hud.ts';
import { createInspectorPanel } from '../ui/inspector.ts';
import { createMapPanel } from '../ui/map.ts';
import { createOpsPanel } from '../ui/ops.ts';
import { firstOpaqueOccluderDist, pickEntity, positionOfSelection, screenOf, type Selection } from './inspect.ts';
import { loadLayout } from './layout-loader.ts';
import { PRESETS, presetById } from './presets.ts';
import { createBreather, warmUpInSlices } from './warm-up.ts';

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
  // A failure stays on the card: assets still arriving after one has failed report their progress too
  if (loading.classList.contains('is-failed')) return;
  loadingFill.style.width = `${Math.round(fraction * 100)}%`;
  loadingText.textContent = text;
};


/**
 * Says on the loading card that Venice is not coming, and why. The first message stands: the step that failed
 * knows best what went wrong, and the catch at the end of start-up must not write over it.
 */
const showFailure = (text: string): void => {
  if (!loading.classList.contains('is-failed')) {
    loadingFill.style.width = '0%';
    loadingText.textContent = text;
  }
  loading.classList.add('is-failed');
  loading.classList.remove('is-hidden');
};

/** Hands the thread back to the browser for one turn so it can paint the progress bar, then resumes. */
const breathe = createBreather();

/** Longest stretch of simulation warm-up run before the thread is handed back (ms). */
const WARM_SLICE_MS = 40;

/** Start-up stage marks (ms since navigation start), read by the load gate in tools/visual/. */
const mark = (name: string): void => {
  performance.mark(`venice:${name}`);
};

/**
 * Shader programs held at three points of start-up, read by the load gate: when the background compile
 * finished, when the loading card lifted, and after the first frame the viewer sees. A first frame that has to
 * build programs freezes, so the last two must be equal.
 */
const startup = { programsCompiledAhead: 0, programsAtReady: 0, programsAfterFirstFrame: 0 };

async function start(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
  const hudRoot = document.querySelector<HTMLElement>('#hud')!;

  mark('start');
  // Captures are taken at the display's full density; otherwise the 3D resolution follows the frame rate,
  // unless ?ratio= pins it
  const ratioParam = Number(params.get('ratio'));
  const stage = new Stage({
    canvas,
    preserveDrawingBuffer: params.has('capture'),
    pixelRatio: ratioParam > 0 ? ratioParam : params.has('capture') ? 'display' : 'auto',
  });
  const camera = new MapCamera(stage.camera, canvas);
  mark('stage');

  let layout;
  let provenance;
  let models: Models;
  let motionAtlas: HumanoidMotionAtlas;
  try {
    const modelsPromise = loadModels();
    const motionsPromise = loadHumanoidMotions();
    const loaded = await loadLayout((done, total) => setProgress((done / total) * 0.5, 'Loading Venice OSM geometry…'));
    layout = loaded.layout;
    provenance = loaded.provenance;
    [models, motionAtlas] = await Promise.all([modelsPromise, motionsPromise]);
    assertRequiredModels(models);
  } catch (err: unknown) {
    stage.dispose();
    const msg = err instanceof Error ? err.message : String(err);
    showFailure(`Failed to load Venice assets: ${msg}`);
    throw err;
  }
  mark('assets');
  setProgress(0.68, 'Building palazzi, canals, bridges & lagoon water…');
  await breathe();

  mark('build-begin');
  // The city is built a part at a time, with the thread handed back between parts
  const STAGE_PROGRESS = { ground: 0.72, buildings: 0.76, bridges: 0.78, props: 0.8 } as const;
  const world = await buildStaticWorldStaged(layout, models, (built) => {
    setProgress(STAGE_PROGRESS[built], 'Building palazzi, canals, bridges & lagoon water…');
    return breathe();
  });
  mark('static-world');
  const streetLife = buildStreetLife(layout, models);
  await breathe();
  const pickOccluders: THREE.Object3D[] = [...world.occluders, streetLife.group];
  const vesselLayer = new VesselLayer(models, motionAtlas);
  const peopleLayer = new PeopleLayer(models, layout, motionAtlas);
  // What the camera sees, read afresh for every frame: people outside it are neither posed nor drawn, and
  // people too far away to show the difference are placed without the fine solving
  const crowdView = new CameraCrowdView();
  const birdsLayer = new BirdsLayer();
  stage.scene.add(world.group, streetLife.group, vesselLayer.group, peopleLayer.group, birdsLayer.group);
  stage.bindReflectiveMaterials(stage.scene);
  mark('layers');
  // What the water's mirror leaves out
  const reflectionHidden: THREE.Object3D[] = [
    ...stage.reflectionHidden,
    ...world.reflectionHidden,
    streetLife.group,
    peopleLayer.group,
    birdsLayer.group,
  ];
  // Every shader program a frame needs starts compiling now, on the GPU's own threads, while this thread
  // goes on to warm the simulation up. Drawing them cold instead froze the first frame for over a second.
  const programsReady = Promise.all([
    stage.compileAsync(),
    world.compileAsync(stage.renderer, stage.scene, stage.camera, reflectionHidden),
  ]).then(() => {
    mark('programs');
    startup.programsCompiledAhead = stage.programCount;
  });

  const [west, south, east, north] = layout.land.bounds;
  camera.area = { west: west + 150, south: south + 150, east: east - 150, north: north - 150 };

  const seed = Number(params.get('seed') ?? 7) || 7;
  const startClock = parseClock(params.get('t'), 11.5 * 3600);
  const startWeather = (WEATHER_PRESETS.some((w) => w.id === params.get('weather')) ? params.get('weather') : 'clear') as WeatherPresetId;
  const startMose = (['auto', 'raised', 'lowered'].includes(params.get('mose') ?? '') ? params.get('mose') : 'auto') as MoseMode;

  /** A simulation that starts WARM_UP_S before `clockS`, not yet warmed up (the studies start it the same way). */
  const coldSimFor = (clockS: number, weatherId: WeatherPresetId, mose: MoseMode, feeEur?: number): Sim =>
    coldSimAt(layout, { seed, clockS, weather: weatherId, moseMode: mose, accessFeeEur: feeEur });
  /** The last second of warm-up, taken in 10 Hz sub-steps so the layers have a previous pose to draw from. */
  const settle = (fresh: Sim): Sim =>
    settleSim(fresh, () => {
      // The previous pose is recorded right before the final sub-step, so the first frame opens mid-stride.
      vesselLayer.resetInterpolation();
      peopleLayer.resetInterpolation();
      peopleLayer.update(fresh.people.people, 0, fresh.tide.passerelleDeployed, 1, CONFIG.dtMove, crowdView.read(stage.camera));
      vesselLayer.capturePrev(fresh.marine.vessels);
      peopleLayer.capturePrev();
    });
  const createSimAt = (clockS: number, weatherId: WeatherPresetId, mose: MoseMode, feeEur?: number): Sim => {
    const fresh = coldSimFor(clockS, weatherId, mose, feeEur);
    fresh.warmUp(WARM_UP_S - 1);
    return settle(fresh);
  };

  setProgress(0.82, 'Warming up Grand Canal marine traffic & city economy…');
  await breathe();

  mark('sim-begin');
  // Start-up takes the same warm-up in short slices, handing the thread back between them. The steps and
  // their order are the same as in one run, so the simulation that results is identical.
  const cold = coldSimFor(startClock, startWeather, startMose);
  mark('sim-built');
  await breathe();
  await warmUpInSlices(cold, WARM_UP_S - 1, WARM_SLICE_MS, (done) => {
    setProgress(0.82 + 0.14 * done, 'Warming up Grand Canal marine traffic & city economy…');
    return breathe();
  });
  let sim = settle(cold);
  mark('sim');
  const rawSpeed = params.has('speed') ? Number(params.get('speed')) : 1;
  let speed: Speed = (SPEEDS.includes(rawSpeed as Speed) ? rawSpeed : 1) as Speed;
  let activePreset = presetById(params.get('view')).id;
  camera.setView(presetById(activePreset).view, true);

  let selection: Selection | null = null;
  let activePanel: 'ops' | 'boards' | 'map' | null = params.get('ops') === '0' || params.has('capture') ? null : 'ops';

  let owed = 0;
  let animSeconds = 0;
  let fpsSmoothed = 60;
  let lastStepDt: number = CONFIG.dtMove;
  let renderedFrames = 0;
  let lastFrameCalls = 0;
  let lastFrameTriangles = 0;

  const renderedSelectionPos = (sel: Selection): { x: number; y: number; h: number } | null => {
    if (sel.kind === 'vessel') return vesselLayer.renderedPositionOf(sel.id) ?? positionOfSelection(sim, sel);
    if (sel.kind === 'person') return peopleLayer.renderedPositionOf(sel.id) ?? positionOfSelection(sim, sel);
    return positionOfSelection(sim, sel);
  };

  const selectAndFrame = (next: Selection | null, follow = false): void => {
    selection = next;
    if (!next) {
      camera.follow(null);
      return;
    }
    const p = renderedSelectionPos(next);
    if (follow && next.kind !== 'business') {
      camera.follow(() => (selection ? renderedSelectionPos(selection) : null), next.kind === 'vessel' ? 120 : 65);
    } else if (p) {
      camera.setView({ x: p.x, y: p.y, h: p.h, distance: next.kind === 'business' ? 160 : 130, tilt: 32, bearing: camera.view().bearing }, false);
    }
  };

  const setPanel = (next: 'ops' | 'boards' | 'map' | null): void => {
    activePanel = next;
    opsPanel.setVisible(activePanel === 'ops' && !hud.isHidden());
    boardsPanel.setVisible(activePanel === 'boards' && !hud.isHidden());
    mapPanel.setVisible(activePanel === 'map' && !hud.isHidden());
    hud.setActivePanel(activePanel);
  };

  const hud = createHud(hudRoot, PRESETS, `${provenance.attribution} (ODbL)`, {
    onSpeed(next): void {
      speed = next;
    },
    onJump(seconds): void {
      const w = sim.tide.weather.id;
      const m = sim.tide.moseMode;
      const hw = sim.marine.headwayMode;
      const enf = sim.marine.speedEnforcement;
      const reg = sim.marine.regattaClosure;
      const fee = sim.economy.accessFeeEur;
      sim = createSimAt(seconds, w, m, fee);
      sim.setHeadwayMode(hw);
      sim.setSpeedEnforcement(enf);
      if (reg) sim.setRegattaClosure(true);
      owed = 0;
      selection = null;
      camera.follow(null);
    },
    onPreset(id): void {
      activePreset = id;
      camera.setView(presetById(id).view, false);
    },
    onTogglePanel(id): void {
      setPanel(activePanel === id ? null : id);
    },
  });

  const opsPanel = createOpsPanel(hudRoot, {
    onWeather: (id) => sim.setWeather(id),
    onMose: (mode) => sim.setMoseMode(mode),
    onAccessFee: (eur) => sim.setAccessFee(eur),
    onHeadway: (mode) => sim.setHeadwayMode(mode),
    onEnforce: (mode) => sim.setSpeedEnforcement(mode),
    onRegatta: () => sim.setRegattaClosure(!sim.marine.regattaClosure),
  });

  const boardsPanel = createBoardsPanel(
    hudRoot,
    (vesselId) => selectAndFrame({ kind: 'vessel', id: vesselId }, true),
    (bizId) => selectAndFrame({ kind: 'business', id: bizId }, false),
  );

  const mapPanel = createMapPanel(hudRoot, layout, (x, y) => {
    activePreset = '';
    camera.setView({ x, y, h: 10, distance: 420, tilt: 34, bearing: 20 }, false);
  });

  const inspectorPanel = createInspectorPanel(
    hudRoot,
    () => {
      if (!selection || selection.kind === 'business') return;
      if (camera.isFollowing) camera.follow(null);
      else camera.follow(() => (selection ? renderedSelectionPos(selection) : null), selection.kind === 'vessel' ? 120 : 65);
    },
    () => selectAndFrame(null),
  );

  setPanel(activePanel);

  camera.onClick = (clientX, clientY) => {
    const picked = pickEntity(
      sim,
      stage.camera,
      clientX,
      clientY,
      canvas.clientWidth,
      canvas.clientHeight,
      pickOccluders,
      vesselLayer.group,
      peopleLayer.group,
    );
    selectAndFrame(picked, false);
  };

  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if (k === ' ') {
      e.preventDefault();
      speed = speed === 0 ? 1 : 0;
    } else if (k === '[') {
      const i = SPEEDS.indexOf(speed);
      speed = SPEEDS[Math.max(1, i - 1)];
    } else if (k === ']') {
      const i = SPEEDS.indexOf(speed);
      speed = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(1, i + 1))];
    } else if (k === 'h') {
      const nextHidden = !hud.isHidden();
      hud.setHidden(nextHidden);
      opsPanel.setVisible(!nextHidden && activePanel === 'ops');
      boardsPanel.setVisible(!nextHidden && activePanel === 'boards');
      mapPanel.setVisible(!nextHidden && activePanel === 'map');
      if (nextHidden) inspectorPanel.el.classList.remove('is-open');
    } else if (k === 'o') {
      setPanel(activePanel === 'ops' ? null : 'ops');
    } else if (k === 'b') {
      setPanel(activePanel === 'boards' ? null : 'boards');
    } else if (k === 'm') {
      setPanel(activePanel === 'map' ? null : 'map');
    } else if (k === 'f') {
      if (selection && selection.kind !== 'business') {
        if (camera.isFollowing) camera.follow(null);
        else camera.follow(() => (selection ? renderedSelectionPos(selection) : null), selection.kind === 'vessel' ? 120 : 65);
      }
    } else if (k === 'escape') {
      if (selection) selectAndFrame(null);
      else if (activePanel) setPanel(null);
    } else {
      const preset = PRESETS.find((p) => p.key === k);
      if (preset) {
        activePreset = preset.id;
        camera.setView(preset.view, false);
      }
    }
  });

  const renderStateText = (): string => {
    const underway = sim.marine.vessels.filter((v) => v.state === 'underway').length;
    return JSON.stringify({
      clock: formatClock(sim.secondsOfDay, true),
      speed,
      weather: sim.tide.weather.id,
      tideCm: Math.round(sim.tide.lagoonLevelM * 100),
      seaCm: Math.round(sim.tide.seaLevelM * 100),
      moseMode: sim.tide.moseMode,
      moseElevation: Math.round(sim.tide.moseElevation * 100) / 100,
      passerelleDeployed: sim.tide.passerelleDeployed,
      vesselsTotal: sim.marine.vessels.length,
      vesselsUnderway: underway,
      stopsCompleted: sim.marine.totalStopsCompleted,
      cargoCratesDelivered: sim.marine.totalCargoCratesDelivered,
      closedCanalEdges: sim.marine.closedEdges.size,
      headwayMode: sim.marine.headwayMode,
      speedEnforcement: sim.marine.speedEnforcement,
      wakeEnergy: Math.round(sim.marine.totalWakeEnergy * 10) / 10,
      activePeople: sim.people.people.length,
      // Out of doors and not aboard: the people the crowd layer is given to draw (see `isOnStreet`)
      peopleOnStreet: sim.people.people.reduce((n, p) => n + (isOnStreet(p) ? 1 : 0), 0),
      vaporettoBoardings: sim.people.totalVaporettoBoardings,
      porterDeliveries: sim.people.totalPorterDeliveries,
      cityGdpEur: Math.round(sim.economy.totalCityGdpEur()),
      treasuryEur: Math.round(sim.economy.treasuryEur),
      accessFeeEur: sim.economy.accessFeeEur,
      selection,
      following: camera.isFollowing,
      view: camera.view(),
    });
  };

  window.render_game_to_text = renderStateText;
  window.advanceTime = (ms: number): void => {
    const secs = Math.max(0, ms / 1000);
    if (secs >= 2.0 && sim.substepIndex === 0 && Math.abs(secs - Math.round(secs)) < 1e-6) {
      sim.run(secs);
    } else {
      sim.runMove(secs);
    }
    animSeconds += secs;
    owed = 0;
    vesselLayer.resetInterpolation();
    peopleLayer.resetInterpolation();
    stage.forceShadowUpdate();
  };
  const handle: Record<string, unknown> = {
    // True once the loading card has lifted: the tools wait on it before they look at or time anything
    ready: false,
    startup,
    gpu: stage.gpuName,
    stage,
    world,
    layers: { vesselLayer, peopleLayer, birdsLayer, streetLife },
    sim: () => sim,
    camera,
    view: () => camera.view(),
    settled: () => camera.settled(),
    fps: () => fpsSmoothed,
    time: () => sim.secondsOfDay,
    selected: () => selection,
    following: () => camera.isFollowing,
    screenOfVessel: (id: number) => {
      const v = sim.marine.vessels.find((b) => b.id === id);
      return v ? screenOf(stage.camera, v.x, v.y, sim.tide.lagoonLevelM + 1.0, canvas.clientWidth, canvas.clientHeight) : null;
    },
    screenOfPoint: (x: number, y: number, h: number) =>
      screenOf(stage.camera, x, y, h, canvas.clientWidth, canvas.clientHeight),
    /** Raw Three.js raycast LOS check against world occluders (independent of pickEntity, F22). */
    hasClearSightToVessel: (id: number) => {
      const v = sim.marine.vessels.find((b) => b.id === id);
      if (!v) return false;
      stage.camera.updateMatrixWorld();
      const target = new THREE.Vector3(v.x, sim.tide.lagoonLevelM + 1.0, -v.y);
      const dir = target.clone().sub(stage.camera.position);
      const dist = dir.length();
      if (dist < 1) return true;
      dir.multiplyScalar(1 / dist);
      const rc = new THREE.Raycaster(stage.camera.position, dir, 0.5, dist - 0.5);
      return firstOpaqueOccluderDist(rc, pickOccluders, layout) === Infinity;
    },
    renderInfo: () => ({
      frame: renderedFrames,
      calls: lastFrameCalls,
      triangles: lastFrameTriangles,
      pixelRatio: stage.pixelRatio,
      pixelRatioAuto: stage.pixelRatioIsAuto,
      gpuMs: stage.gpuFrameMs,
    }),
    renderedInstances: () => ({
      vessels: vesselLayer.renderedCount(),
      ...peopleLayer.renderedCount(),
      // Of the people on foot: posed in full, placed on the far pose, and left out as outside the view
      crowd: peopleLayer.viewCounts(),
    }),
    pauseAudit: () => {
      const sampleStrides: [number, number][] = [];
      const samplePeoplePos: [number, number, number][] = [];
      const m4 = new THREE.Matrix4();
      for (const pMesh of peopleLayer.crowdMeshes) {
        const stride = pMesh.geometry.getAttribute('aStride') as THREE.InstancedBufferAttribute | undefined;
        if (!stride) continue;
        for (let i = 0; i < pMesh.count && sampleStrides.length < 16; i += 1) {
          sampleStrides.push([stride.getX(i), stride.getY(i)]);
          pMesh.getMatrixAt(i, m4);
          samplePeoplePos.push([m4.elements[12], m4.elements[13], m4.elements[14]]);
        }
        if (sampleStrides.length >= 16) break;
      }
      const bMesh = birdsLayer.group.children[0] as THREE.InstancedMesh | undefined;
      const sampleBirds: [number, number, number][] = [];
      if (bMesh) {
        const lim = Math.min(bMesh.count, 8);
        for (let i = 0; i < lim; i += 1) {
          bMesh.getMatrixAt(i, m4);
          sampleBirds.push([m4.elements[12], m4.elements[13], m4.elements[14]]);
        }
      }
      const waterMesh = world.group.getObjectByName('venice-lagoon-water') as THREE.Mesh | undefined;
      const waterTime = waterMesh ? Number((waterMesh.material as THREE.ShaderMaterial).uniforms?.uTime?.value ?? 0) : 0;
      const vesselsSample = sim.marine.vessels.slice(0, 8).map((v) => vesselLayer.renderedPositionOf(v.id));
      return {
        speed,
        animSeconds,
        interpAlpha: Math.min(1, Math.max(0, owed / lastStepDt)),
        waterTime,
        haze: stage.haze,
        fogDensity: stage.fog.density,
        sampleStrides,
        samplePeoplePos,
        sampleBirds,
        vesselsSample,
      };
    },
    pickAt: (clientX: number, clientY: number) =>
      pickEntity(
        sim,
        stage.camera,
        clientX,
        clientY,
        canvas.clientWidth,
        canvas.clientHeight,
        pickOccluders,
        vesselLayer.group,
        peopleLayer.group,
      ),
  };
  window.__venice = handle;

  /** Poses every layer from the simulation as it stands, `dt` seconds of wall time after the last frame. */
  const poseFrame = (dt: number): number => {
    const interpAlpha = Math.min(1, Math.max(0, owed / lastStepDt));
    const simDt = speed > 0 ? dt : 0;
    camera.update(dt);
    const v = camera.view();
    stage.updateAtmosphere(sim.secondsOfDay, sim.tide.weather, v.x, v.y, v.distance, simDt);
    const nightStrength = Math.max(0, Math.min(1, 1 - stage.day * 1.15 + stage.golden * 0.35));
    const wakes = vesselLayer.update(sim.marine.vessels, sim.tide.lagoonLevelM, nightStrength, animSeconds, v.x, v.y, stage.camera, interpAlpha);
    peopleLayer.update(sim.people.people, animSeconds, sim.tide.passerelleDeployed, interpAlpha, lastStepDt, crowdView.read(stage.camera));
    streetLife.update(sim.tide.lagoonLevelM);
    birdsLayer.update(animSeconds, stage.day);
    world.update(animSeconds, sim.tide, stage.day, stage.golden, stage.haze, stage.fog.color, stage.fog.density, wakes);
    return Math.max(0, Math.min(1, (1 - stage.day * 1.15) + stage.golden * 0.25));
  };
  const REFLECTION_STRIDE = 4;
  const drawMirror = (): { calls: number; triangles: number } =>
    world.renderReflection(stage.renderer, stage.scene, stage.camera, reflectionHidden, REFLECTION_STRIDE);
  const drawWakes = (): { calls: number; triangles: number } => world.renderWakes(stage.renderer, stage.camera);

  // The first frame uploads every vertex buffer and texture and builds what is left of the programs. It is
  // drawn here, behind the loading card and a pass at a time, and the card lifts only when the GPU has caught
  // up, so Venice appears already moving instead of frozen on its first frame.
  setProgress(0.97, 'Raising the curtain on the lagoon…');
  await programsReady;
  await breathe();
  mark('warm-begin');
  for (let pass = 0; pass < 2; pass += 1) {
    const warmBloom = poseFrame(1 / 60);
    drawMirror();
    await breathe();
    drawWakes();
    stage.render(warmBloom);
    await breathe();
  }
  await stage.whenGpuDone();
  startup.programsAtReady = stage.programCount;
  mark('warm');

  setProgress(1, 'Ready');
  loading.classList.add('is-hidden');
  handle.ready = true;
  mark('ready');

  let lastFrame = performance.now();
  const loop = (now: number): void => {
    const cpuStart = performance.now();
    const dt = Math.min(0.1, Math.max(0.001, (now - lastFrame) / 1000));
    lastFrame = now;
    fpsSmoothed = fpsSmoothed * 0.9 + (1 / dt) * 0.1;

    if (speed > 0) {
      owed += dt * speed;
      if (speed <= 5) {
        // Live 1x & 5x play: step genuine 10 Hz physical movement (dtMove = 0.1 s) for silky curves & bridge steps
        lastStepDt = CONFIG.dtMove;
        const maxMoveSteps = 120;
        let ran = 0;
        if (owed >= CONFIG.dtMove) {
          vesselLayer.capturePrev(sim.marine.vessels);
          peopleLayer.capturePrev();
        }
        while (owed >= CONFIG.dtMove && ran < maxMoveSteps) {
          sim.stepMove();
          owed -= CONFIG.dtMove;
          ran += 1;
        }
        if (ran === maxMoveSteps) owed = 0;
      } else {
        // Fast-forward 15x & 60x: align to second boundary then advance whole 1-second batches (10x stepMove inside step())
        lastStepDt = CONFIG.dt;
        const maxSteps = 120;
        let ran = 0;
        if (owed >= CONFIG.dt || (sim.substepIndex !== 0 && owed >= CONFIG.dtMove)) {
          vesselLayer.capturePrev(sim.marine.vessels);
          peopleLayer.capturePrev();
        }
        while (sim.substepIndex !== 0 && owed >= CONFIG.dtMove) {
          sim.stepMove();
          owed -= CONFIG.dtMove;
        }
        while (owed >= CONFIG.dt && ran < maxSteps) {
          sim.step();
          owed -= CONFIG.dt;
          ran += 1;
        }
        if (ran === maxSteps) owed = 0;
      }
      animSeconds += dt * Math.min(speed, 12);
    }

    const nightBloom = poseFrame(dt);
    stage.frameBegin();
    const reflStats = drawMirror();
    const wakeStats = drawWakes();
    const mainStats = stage.render(nightBloom);
    stage.frameEnd(dt * 1000, performance.now() - cpuStart);
    renderedFrames += 1;
    if (renderedFrames <= 3) {
      mark(`frame-${renderedFrames}`);
      if (renderedFrames === 1) {
        startup.programsAfterFirstFrame = stage.programCount;
        void stage.whenGpuDone().then(() => mark('frame-1-shown'));
      }
    }
    lastFrameCalls = reflStats.calls + wakeStats.calls + mainStats.calls;
    lastFrameTriangles = reflStats.triangles + wakeStats.triangles + mainStats.triangles;

    const underway = sim.marine.vessels.filter((b) => b.state === 'underway').length;
    const gdpK = (sim.economy.totalCityGdpEur() / 1000).toFixed(1);
    hud.update(sim.secondsOfDay, sim.tide, speed, activePreset, `${underway} boats · ${sim.people.people.length} people · €${gdpK}k GDP`);
    opsPanel.update(sim);
    boardsPanel.update(sim);
    mapPanel.update(sim);
    if (!hud.isHidden()) inspectorPanel.update(sim, selection, camera.isFollowing);

    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

// Start-up is a long chain of steps (assets, the staged build, the simulation's warm-up, shader compilation,
// the first frames), and any of them can fail. Whichever does, the viewer is told: a card left standing on its
// last progress line looks like a slow load, and they wait for a city that is not coming.
start().catch((err: unknown) => {
  showFailure(`Venice could not start: ${err instanceof Error ? err.message : String(err)}`);
  console.error(err);
});
