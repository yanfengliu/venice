// Live Transit, Logistics & Economy Boards drawer (key B): clickable rows jump and inspect vessels & businesses.

import { SESTIERI } from '../shared/sestieri.ts';
import type { Sim } from '../sim/sim.ts';

export type BoardTab = 'fleet' | 'businesses' | 'sestieri';

export interface BoardsPanel {
  el: HTMLElement;
  setVisible(open: boolean): void;
  isVisible(): boolean;
  setTab(tab: BoardTab): void;
  update(sim: Sim): void;
}

export function createBoardsPanel(
  parent: HTMLElement,
  onPickVessel: (id: number) => void,
  onPickBusiness: (id: string) => void,
): BoardsPanel {
  let tab: BoardTab = 'fleet';
  let lastRenderAt = 0;

  const el = document.createElement('aside');
  el.className = 'drawer boards-panel';
  el.innerHTML = `
    <div class="drawer-head">
      <span class="drawer-title">Venice Boards</span>
      <span class="drawer-hint">B</span>
    </div>
    <div class="tabs">
      <button class="tab-btn is-active" data-tab="fleet">Marine Fleet</button>
      <button class="tab-btn" data-tab="businesses">Businesses</button>
      <button class="tab-btn" data-tab="sestieri">Sestieri</button>
    </div>
    <div class="drawer-body board-list" id="board-rows"></div>
  `;
  parent.appendChild(el);

  const listEl = el.querySelector<HTMLElement>('#board-rows')!;
  const setTab = (next: BoardTab): void => {
    tab = next;
    lastRenderAt = 0;
    el.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tab));
  };

  el.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) =>
    b.addEventListener('click', () => setTab(b.dataset.tab as BoardTab)),
  );

  listEl.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-vessel],[data-biz]');
    if (!row) return;
    if (row.dataset.vessel) onPickVessel(Number(row.dataset.vessel));
    else if (row.dataset.biz) onPickBusiness(row.dataset.biz);
  });

  return {
    el,
    setVisible(open: boolean): void {
      el.classList.toggle('is-open', open);
      if (open) lastRenderAt = 0;
    },
    isVisible(): boolean {
      return el.classList.contains('is-open');
    },
    setTab,
    update(sim: Sim): void {
      if (!el.classList.contains('is-open')) return;
      const now = performance.now();
      if (now - lastRenderAt < 450) return;
      lastRenderAt = now;

      if (tab === 'fleet') {
        const rows = [...sim.marine.vessels]
          .sort((a, b) => (a.state === 'underway' ? 0 : 1) - (b.state === 'underway' ? 0 : 1) || a.id - b.id)
          .slice(0, 36);
        listEl.innerHTML =
          `<div class="board-row board-head"><span>Vessel</span><span>Class</span><span>Load</span><span>Status</span></div>` +
          rows
            .map((v) => {
              const load =
                v.kind === 'cargoBarge'
                  ? `${v.cargoCrates} cr`
                  : v.kind === 'wasteBarge'
                    ? `${v.wasteBins} bin`
                    : `${v.passengers} pax`;
              const status = v.state === 'underway' ? `${(v.groundSpeedMs * 3.6).toFixed(1)} km/h` : v.state;
              return `<div class="board-row" data-vessel="${v.id}"><strong>${v.callsign}</strong><span>${v.kind}</span><span>${load}</span><span class="status">${status}</span></div>`;
            })
            .join('');
      } else if (tab === 'businesses') {
        const rows = [...sim.economy.businesses].sort((a, b) => b.revenueEur - a.revenueEur).slice(0, 36);
        listEl.innerHTML =
          `<div class="board-row board-head"><span>Business</span><span>Kind</span><span>Stock</span><span>Revenue</span></div>` +
          rows
            .map((b) => {
              const pct = Math.round((b.stockUnits / Math.max(1, b.maxStockUnits)) * 100);
              return `<div class="board-row" data-biz="${b.site.id}"><strong>${b.site.name}</strong><span>${b.site.kind}</span><span>${pct}%</span><span class="status">€${Math.round(b.revenueEur)}</span></div>`;
            })
            .join('');
      } else {
        const stats = sim.economy.sestiereStats();
        listEl.innerHTML =
          `<div class="board-row board-head"><span>Sestiere</span><span>Visits</span><span>Revenue</span><span>Profit</span></div>` +
          SESTIERI.map((s) => {
            const st = stats.get(s.id) ?? { revenueEur: 0, profitEur: 0, customers: 0, stockouts: 0, avgOcc: 0 };
            return `<div class="board-row"><strong>${s.label}</strong><span>${st.customers}</span><span>€${Math.round(st.revenueEur)}</span><span class="status">€${Math.round(st.profitEur)}</span></div>`;
          }).join('');
      }
    },
  };
}
