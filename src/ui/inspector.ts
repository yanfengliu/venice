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

      if (selection.kind === 'vessel') {
        const v = sim.marine.vessels.find((item) => item.id === selection.id);
        if (!v) {
          el.classList.remove('is-open');
          return;
        }
        titleEl.textContent = v.callsign;
        subEl.textContent = `${v.kind}${v.line ? ` · ACTV Line ${v.line}` : ''} · ${v.state}`;
        const loadRow =
          v.kind === 'cargoBarge'
            ? `<div><span>Cargo</span><strong>${v.cargoCrates} crates (${v.cargoCommodity ?? 'mixed'})</strong></div>`
            : v.kind === 'wasteBarge'
              ? `<div><span>Refuse</span><strong>${v.wasteBins} bins</strong></div>`
              : `<div><span>Passengers</span><strong>${v.passengers} / ${v.maxPassengers}</strong></div>`;
        bodyEl.innerHTML = `
          <div class="kv-grid">
            <div><span>Ground speed</span><strong>${(v.groundSpeedMs * 3.6).toFixed(1)} km/h</strong></div>
            <div><span>Wake intensity</span><strong>${Math.round(v.wakeIntensity * 100)}%</strong></div>
            ${loadRow}
            <div><span>Heave / Roll</span><strong>${(v.heaveM * 100).toFixed(1)} cm / ${(v.rollRad * 57.3).toFixed(1)}°</strong></div>
            <div><span>Stops today</span><strong>${v.stopsCompleted}</strong></div>
            <div><span>Canal node</span><strong>#${v.nodeId}</strong></div>
          </div>
        `;
      } else if (selection.kind === 'person') {
        const p = sim.people.people.find((item) => item.id === selection.id);
        if (!p) {
          el.classList.remove('is-open');
          return;
        }
        titleEl.textContent = p.name;
        subEl.textContent = `${p.role} · ${p.state}`;
        const extra = p.cartTask
          ? `<div><span>Handcart</span><strong>${p.cartTask.crates} ${p.cartTask.commodity} crates</strong></div>`
          : `<div><span>Current goal</span><strong>${p.goal}</strong></div>`;
        bodyEl.innerHTML = `
          <div class="kv-grid">
            <div><span>Budget</span><strong>€${p.budgetEur.toFixed(0)}</strong></div>
            <div><span>Speed</span><strong>${p.speedMs.toFixed(2)} m/s</strong></div>
            ${extra}
            <div><span>Hunger / Fatigue</span><strong>${Math.round(p.hunger * 100)}% / ${Math.round(p.fatigue * 100)}%</strong></div>
            <div><span>Stops visited</span><strong>${p.stopsDone}</strong></div>
            <div><span>Elevation</span><strong>+${p.z.toFixed(2)} m</strong></div>
          </div>
        `;
      } else {
        const b = sim.economy.byId.get(selection.id);
        if (!b) {
          el.classList.remove('is-open');
          return;
        }
        titleEl.textContent = b.site.name;
        subEl.textContent = `${b.site.kind} · ${b.site.sestiere} · Tier ${b.site.priceTier}`;
        const profit = b.revenueEur - b.cogsEur - b.wagesEur - b.rentEur - b.porterFeesEur;
        bodyEl.innerHTML = `
          <div class="kv-grid">
            <div><span>Price</span><strong>€${b.currentPriceEur.toFixed(1)}</strong></div>
            <div><span>Stock</span><strong>${Math.round(b.stockUnits)} / ${b.maxStockUnits}</strong></div>
            <div><span>Served / Stockouts</span><strong>${b.customersServed} / ${b.stockouts}</strong></div>
            <div><span>Crates on order</span><strong>${b.cratesInOrder}</strong></div>
            <div><span>Daily revenue</span><strong>€${Math.round(b.revenueEur)}</strong></div>
            <div><span>Operating P&amp;L</span><strong>€${Math.round(profit)}</strong></div>
          </div>
        `;
      }
    },
  };
}
