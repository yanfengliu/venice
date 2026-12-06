// Inspector Card for any clicked Vessel, Person/Porter or Business, with Follow (F) and Close (Esc).

import type { Selection } from '../app/inspect.ts';
import type { Sim } from '../sim/sim.ts';

export interface InspectorPanel {
  el: HTMLElement;
  update(sim: Sim, selection: Selection | null, following: boolean): void;
}

export function createInspectorPanel(parent: HTMLElement, onFollow: () => void, onClose: () => void): InspectorPanel {
  const el = document.createElement('div');
  el.className = 'inspector-card';
  el.innerHTML = `
    <div class="insp-head">
      <div>
        <div class="insp-title" id="insp-title"></div>
        <div class="insp-sub" id="insp-sub"></div>
      </div>
      <div class="insp-actions">
        <button class="chip-btn" id="insp-follow" data-action="follow">Follow (F)</button>
        <button class="chip-btn" id="insp-close" data-action="close">✕</button>
      </div>
    </div>
    <div class="insp-body" id="insp-body"></div>
  `;
  parent.appendChild(el);

  const titleEl = el.querySelector<HTMLElement>('#insp-title')!;
  const subEl = el.querySelector<HTMLElement>('#insp-sub')!;
  const bodyEl = el.querySelector<HTMLElement>('#insp-body')!;
  const followBtn = el.querySelector<HTMLButtonElement>('#insp-follow')!;

  followBtn.addEventListener('click', onFollow);
  el.querySelector<HTMLButtonElement>('#insp-close')!.addEventListener('click', onClose);

  return {
    el,
    update(sim, selection, following): void {
      if (!selection) {
        el.classList.remove('is-open');
        return;
      }
      el.classList.add('is-open');
      followBtn.classList.toggle('is-active', following);
      followBtn.style.display = selection.kind === 'business' ? 'none' : '';

      const renderKv = (pairs: readonly [string, string][]): void => {
        const grid = document.createElement('div');
        grid.className = 'kv-grid';
        for (const [k, val] of pairs) {
          const item = document.createElement('div');
          const sp = document.createElement('span');
          sp.textContent = k;
          const st = document.createElement('strong');
          st.textContent = val;
          item.append(sp, st);
          grid.appendChild(item);
        }
        bodyEl.replaceChildren(grid);
      };

      if (selection.kind === 'vessel') {
        const v = sim.marine.vessels.find((item) => item.id === selection.id);
        if (!v) {
          el.classList.remove('is-open');
          return;
        }
        titleEl.textContent = v.callsign;
        subEl.textContent = `${v.kind}${v.line ? ` · ACTV Line ${v.line}` : ''} · ${v.state}`;
        const loadPair: [string, string] =
          v.kind === 'cargoBarge'
            ? ['Cargo', `${v.cargoCrates} crates (${v.cargoCommodity ?? 'mixed'})`]
            : v.kind === 'wasteBarge'
              ? ['Refuse', `${v.wasteBins} bins`]
              : ['Passengers', `${v.passengers} / ${v.maxPassengers}`];
        renderKv([
          ['Ground speed', `${(v.groundSpeedMs * 3.6).toFixed(1)} km/h`],
          ['Wake intensity', `${Math.round(v.wakeIntensity * 100)}%`],
          loadPair,
          ['Heave / Roll', `${(v.heaveM * 100).toFixed(1)} cm / ${(v.rollRad * 57.3).toFixed(1)}°`],
          ['Stops completed', String(v.stopsCompleted)],
          ['Canal node', `#${v.nodeId}`],
        ]);
      } else if (selection.kind === 'person') {
        const p = sim.people.people.find((item) => item.id === selection.id);
        if (!p) {
          el.classList.remove('is-open');
          return;
        }
        titleEl.textContent = p.name;
        subEl.textContent = `${p.role} · ${p.state}`;
        const extraPair: [string, string] = p.cartTask
          ? ['Handcart', `${p.cartTask.crates} ${p.cartTask.commodity} crates`]
          : ['Current goal', p.goal];
        renderKv([
          ['Budget', `€${p.budgetEur.toFixed(0)}`],
          ['Speed', `${p.speedMs.toFixed(2)} m/s`],
          extraPair,
          ['Hunger / Fatigue', `${Math.round(p.hunger * 100)}% / ${Math.round(p.fatigue * 100)}%`],
          ['Stops visited', String(p.stopsDone)],
          ['Elevation', `+${p.z.toFixed(2)} m`],
        ]);
      } else {
        const b = sim.economy.byId.get(selection.id);
        if (!b) {
          el.classList.remove('is-open');
          return;
        }
        titleEl.textContent = b.site.name;
        subEl.textContent = `${b.site.kind} · ${b.site.sestiere} · Tier ${b.site.priceTier}`;
        const profit = b.revenueEur - b.cogsEur - b.wagesEur - b.rentEur - b.porterFeesEur;
        renderKv([
          ['Price', `€${b.currentPriceEur.toFixed(1)}`],
          ['Stock', `${Math.round(b.stockUnits)} / ${b.maxStockUnits}`],
          ['Served / Stockouts', `${b.customersServed} / ${b.stockouts}`],
          ['Crates on order', String(b.cratesInOrder)],
          ['Daily revenue', `€${Math.round(b.revenueEur)}`],
          ['Operating P&L', `€${Math.round(profit)}`],
        ]);
      }
    },
  };
}
