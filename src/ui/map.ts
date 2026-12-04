// Interactive Sestiere & Live Acqua Alta Tide Map Overlay (key M).

import type { Layout, SestiereId } from '../shared/layout.ts';
import { SESTIERI } from '../shared/sestieri.ts';
import type { Sim } from '../sim/sim.ts';

export interface MapPanel {
  el: HTMLElement;
  setVisible(open: boolean): void;
  isVisible(): boolean;
  update(sim: Sim): void;
}

export function createMapPanel(parent: HTMLElement, layout: Layout, onJumpSestiere: (x: number, y: number, id: SestiereId) => void): MapPanel {
  const el = document.createElement('aside');
  el.className = 'drawer map-panel';
  el.innerHTML = `
    <div class="drawer-head">
      <span class="drawer-title">Venice Sestieri &amp; Tide Map</span>
      <span class="drawer-hint">M</span>
    </div>
    <div class="drawer-body">
      <canvas class="venice-minimap" width="380" height="270"></canvas>
      <div class="map-legend">
        <span><i style="background:#eab534"></i>Vaporetto</span>
        <span><i style="background:#d96b43"></i>Cargo</span>
        <span><i style="background:#4db5ff"></i>Acqua Alta</span>
        <span><i style="background:#f5efe4"></i>Crowds</span>
      </div>
      <div class="btn-row">
        ${SESTIERI.map((s) => `<button class="chip-btn" data-sestiere="${s.id}">${s.label}</button>`).join('')}
      </div>
    </div>
  `;
  parent.appendChild(el);

  const canvas = el.querySelector<HTMLCanvasElement>('.venice-minimap')!;
  const ctx = canvas.getContext('2d')!;
  const [west, south, east, north] = layout.land.bounds;
  const spanX = east - west;
  const spanY = north - south;

  const toCanvas = (x: number, y: number): [number, number] => [
    ((x - west) / spanX) * canvas.width,
    canvas.height - ((y - south) / spanY) * canvas.height,
  ];

  el.querySelectorAll<HTMLButtonElement>('[data-sestiere]').forEach((b) => {
    b.addEventListener('click', () => {
      const meta = SESTIERI.find((s) => s.id === b.dataset.sestiere);
      if (meta) onJumpSestiere(meta.x, meta.y, meta.id);
    });
  });

  let lastDraw = 0;

  return {
    el,
    setVisible(open: boolean): void {
      el.classList.toggle('is-open', open);
      if (open) lastDraw = 0;
    },
    isVisible(): boolean {
      return el.classList.contains('is-open');
    },
    update(sim: Sim): void {
      if (!el.classList.contains('is-open')) return;
      const now = performance.now();
      if (now - lastDraw < 350) return;
      lastDraw = now;

      // Lagoon water background
      ctx.fillStyle = '#123942';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Draw real OSM islands
      ctx.fillStyle = '#c9a684';
      for (const isl of layout.land.islands) {
        const ring = isl.poly.outer;
        if (ring.length < 6) continue;
        ctx.beginPath();
        const [x0, y0] = toCanvas(ring[0], ring[1]);
        ctx.moveTo(x0, y0);
        for (let i = 2; i < ring.length; i += 2) {
          const [px, py] = toCanvas(ring[i], ring[i + 1]);
          ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
      }

      // Draw internal canals (Grand Canal & rii)
      ctx.fillStyle = '#15444e';
      for (const cut of layout.land.canalCutouts) {
        const ring = cut.outer;
        if (ring.length < 6) continue;
        ctx.beginPath();
        const [x0, y0] = toCanvas(ring[0], ring[1]);
        ctx.moveTo(x0, y0);
        for (let i = 2; i < ring.length; i += 2) {
          const [px, py] = toCanvas(ring[i], ring[i + 1]);
          ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
      }

      // Live Acqua Alta flooded campi overlay
      if (sim.tide.lagoonLevelM > 0.82) {
        ctx.fillStyle = 'rgba(77, 181, 255, 0.58)';
        for (const c of layout.places.campi) {
          if (sim.tide.lagoonLevelM > c.elevation) {
            const [cx, cy] = toCanvas(c.x, c.y);
            ctx.beginPath();
            ctx.arc(cx, cy, Math.max(4, (c.radius / spanX) * canvas.width * 1.4), 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Pedestrian crowd sample dots
      ctx.fillStyle = 'rgba(245, 239, 228, 0.55)';
      for (let i = 0; i < sim.people.people.length; i += 4) {
        const p = sim.people.people[i];
        const [px, py] = toCanvas(p.x, p.y);
        ctx.fillRect(px, py, 1.5, 1.5);
      }

      // Live vessels color-coded by class
      for (const v of sim.marine.vessels) {
        const [vx, vy] = toCanvas(v.x, v.y);
        ctx.fillStyle =
          v.kind === 'vaporetto'
            ? '#eab534'
            : v.kind === 'cargoBarge' || v.kind === 'wasteBarge'
              ? '#d96b43'
              : v.kind === 'emergency'
                ? '#4db5ff'
                : '#ffffff';
        ctx.beginPath();
        ctx.arc(vx, vy, v.kind === 'vaporetto' ? 2.6 : 1.9, 0, Math.PI * 2);
        ctx.fill();
      }
    },
  };
}
