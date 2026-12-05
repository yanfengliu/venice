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

      const mkRow = (
        cells: readonly string[],
        opts?: { head?: boolean; vesselId?: number; bizId?: string },
      ): HTMLElement => {
        const row = document.createElement('div');
        row.className = opts?.head ? 'board-row board-head' : 'board-row';
        if (opts?.vesselId !== undefined) row.dataset.vessel = String(opts.vesselId);
        if (opts?.bizId !== undefined) row.dataset.biz = opts.bizId;
        cells.forEach((text, idx) => {
          const cell = document.createElement(!opts?.head && idx === 0 ? 'strong' : 'span');
          if (!opts?.head && idx === cells.length - 1) cell.className = 'status';
          cell.textContent = text;
          row.appendChild(cell);
        });
        return row;
      };

      const frag = document.createDocumentFragment();
      if (tab === 'fleet') {
        frag.appendChild(mkRow(['Vessel', 'Class', 'Load', 'Status'], { head: true }));
        const rows = [...sim.marine.vessels]
          .sort((a, b) => (a.state === 'underway' ? 0 : 1) - (b.state === 'underway' ? 0 : 1) || a.id - b.id)
          .slice(0, 36);
        for (const v of rows) {
          const load =
            v.kind === 'cargoBarge'
              ? `${v.cargoCrates} cr`
              : v.kind === 'wasteBarge'
                ? `${v.wasteBins} bin`
                : `${v.passengers} pax`;
          const status = v.state === 'underway' ? `${(v.groundSpeedMs * 3.6).toFixed(1)} km/h` : v.state;
          frag.appendChild(mkRow([v.callsign, v.kind, load, status], { vesselId: v.id }));
        }
      } else if (tab === 'businesses') {
        frag.appendChild(mkRow(['Business', 'Kind', 'Stock', 'Revenue'], { head: true }));
        const rows = [...sim.economy.businesses].sort((a, b) => b.revenueEur - a.revenueEur).slice(0, 36);
        for (const b of rows) {
          const pct = Math.round((b.stockUnits / Math.max(1, b.maxStockUnits)) * 100);
          frag.appendChild(mkRow([b.site.name, b.site.kind, `${pct}%`, `€${Math.round(b.revenueEur)}`], { bizId: b.site.id }));
        }
      } else {
        frag.appendChild(mkRow(['Sestiere', 'Visits', 'Revenue', 'Profit'], { head: true }));
        const stats = sim.economy.sestiereStats();
        for (const s of SESTIERI) {
          const st = stats.get(s.id) ?? { revenueEur: 0, profitEur: 0, customers: 0, stockouts: 0, avgOcc: 0 };
          frag.appendChild(mkRow([s.label, String(st.customers), `€${Math.round(st.revenueEur)}`, `€${Math.round(st.profitEur)}`]));
        }
      }
      listEl.replaceChildren(frag);
    },
  };
}
