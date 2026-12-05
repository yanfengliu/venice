// Desktop Venetian HUD: top clock/tide/speed/day-jump bar, bottom camera preset strip,
// hide-HUD toggle (H) and persistent OpenStreetMap ODbL attribution.

import type { CameraPreset } from '../app/presets.ts';
import { formatClock } from '../shared/sun.ts';
import type { TideSim } from '../sim/water/tide.ts';

export const SPEEDS = [0, 1, 5, 15, 60] as const;
export type Speed = (typeof SPEEDS)[number];

export const DAY_JUMPS: readonly { id: string; label: string; seconds: number }[] = [
  { id: 'dawn', label: 'Dawn', seconds: 6.5 * 3600 },
  { id: 'day', label: 'Day', seconds: 11.5 * 3600 },
  { id: 'dusk', label: 'Dusk', seconds: 18.4 * 3600 },
  { id: 'night', label: 'Night', seconds: 21.5 * 3600 },
];

export interface HudCallbacks {
  onSpeed: (speed: Speed) => void;
  onJump: (seconds: number, id: string) => void;
  onPreset: (id: string) => void;
  onTogglePanel?: (id: 'ops' | 'boards' | 'map') => void;
}

export interface HudHandle {
  update(secondsOfDay: number, tide: TideSim, speed: Speed, activePreset: string, extraSummary?: string): void;
  setHidden(hidden: boolean): void;
  isHidden(): boolean;
  setActivePanel(id: 'ops' | 'boards' | 'map' | null): void;
}

export function createHud(root: HTMLElement, presets: readonly CameraPreset[], attribution: string, cb: HudCallbacks): HudHandle {
  let hidden = false;

  root.innerHTML = `
    <div class="hud-top" id="hud-top">
      <div class="hud-brand">
        <span class="brand-name">VENEZIA</span>
        <span class="brand-clock" id="hud-clock">11:30</span>
      </div>
      <div class="hud-group" id="hud-jumps">
        ${DAY_JUMPS.map((j) => `<button class="hud-btn" data-jump="${j.id}">${j.label}</button>`).join('')}
      </div>
      <div class="hud-group" id="hud-speeds">
        ${SPEEDS.map((s) => `<button class="hud-btn" data-speed="${s}">${s === 0 ? '❚❚' : `${s}×`}</button>`).join('')}
      </div>
      <div class="hud-pill" id="hud-tide">Tide +34 cm</div>
      <div class="hud-pill hud-summary" id="hud-summary">Lagoon calm</div>
      <div class="hud-group" id="hud-panels">
        <button class="hud-btn" data-panel="ops" title="Operations & Policy (O)">Ops</button>
        <button class="hud-btn" data-panel="boards" title="Transit & Economy Boards (B)">Boards</button>
        <button class="hud-btn" data-panel="map" title="Sestieri & Tide Map (M)">Map</button>
      </div>
    </div>
    <div class="hud-bottom" id="hud-bottom">
      <div class="hud-presets">
        ${presets.map((p) => `<button class="hud-btn" data-preset="${p.id}"><span class="k">${p.key}</span>${p.label}</button>`).join('')}
      </div>
    </div>
    <div class="hud-credit" id="hud-credit">${attribution}</div>
  `;

  const topEl = root.querySelector<HTMLElement>('#hud-top')!;
  const bottomEl = root.querySelector<HTMLElement>('#hud-bottom')!;
  const clockEl = root.querySelector<HTMLElement>('#hud-clock')!;
  const tideEl = root.querySelector<HTMLElement>('#hud-tide')!;
  const summaryEl = root.querySelector<HTMLElement>('#hud-summary')!;

  root.querySelectorAll<HTMLButtonElement>('[data-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const jump = DAY_JUMPS.find((j) => j.id === btn.dataset.jump);
      if (jump) cb.onJump(jump.seconds, jump.id);
    });
  });

  const speedBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-speed]')];
  const presetBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-preset]')];
  const panelBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-panel]')];
  let lastClock = '';
  let lastTide = '';
  let lastAlert = false;
  let lastSummary = '';
  let lastSpeed: Speed | -1 = -1;
  let lastPreset = '\0';

  for (const btn of speedBtns) {
    btn.addEventListener('click', () => {
      cb.onSpeed(Number(btn.dataset.speed) as Speed);
    });
  }

  for (const btn of presetBtns) {
    btn.addEventListener('click', () => {
      if (btn.dataset.preset) cb.onPreset(btn.dataset.preset);
    });
  }

  for (const btn of panelBtns) {
    btn.addEventListener('click', () => {
      const id = btn.dataset.panel as 'ops' | 'boards' | 'map';
      cb.onTogglePanel?.(id);
    });
  }

  return {
    update(secondsOfDay, tide, speed, activePreset, extraSummary): void {
      const clockText = formatClock(secondsOfDay);
      if (clockText !== lastClock) {
        lastClock = clockText;
        clockEl.textContent = clockText;
      }
      const cm = Math.round(tide.lagoonLevelM * 100);
      const sign = cm >= 0 ? '+' : '';
      const arrow = tide.trend === 'rising' ? '↑' : tide.trend === 'falling' ? '↓' : '•';
      const mose = tide.moseElevation > 0.35 ? ' · MOSE UP' : '';
      const alert = tide.lagoonLevelM >= 0.85;
      const tideText = `Tide ${sign}${cm} cm ${arrow}${mose}`;
      if (tideText !== lastTide) {
        lastTide = tideText;
        tideEl.textContent = tideText;
      }
      if (alert !== lastAlert) {
        lastAlert = alert;
        tideEl.classList.toggle('is-alert', alert);
      }
      const summaryText = extraSummary ?? `${tide.weather.label}${tide.passerelleDeployed ? ' · Passerelle out' : ''}`;
      if (summaryText !== lastSummary) {
        lastSummary = summaryText;
        summaryEl.textContent = summaryText;
      }
      if (speed !== lastSpeed) {
        lastSpeed = speed;
        for (const btn of speedBtns) btn.classList.toggle('is-active', Number(btn.dataset.speed) === speed);
      }
      if (activePreset !== lastPreset) {
        lastPreset = activePreset;
        for (const btn of presetBtns) btn.classList.toggle('is-active', btn.dataset.preset === activePreset);
      }
    },
    setHidden(next: boolean): void {
      hidden = next;
      topEl.style.display = hidden ? 'none' : '';
      bottomEl.style.display = hidden ? 'none' : '';
    },
    isHidden(): boolean {
      return hidden;
    },
    setActivePanel(id): void {
      for (const btn of panelBtns) btn.classList.toggle('is-active', btn.dataset.panel === id);
    },
  };
}
