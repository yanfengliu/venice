// Operations & Municipal Policy Panel (key O): live lagoon tide & MOSE telemetry, weather &
// barrier interventions, Access Fee & anti-wake enforcement controls, city ledger and event log.

import { formatClock } from '../shared/sun.ts';
import type { HeadwayMode, SpeedEnforcement } from '../sim/marine/marine.ts';
import type { Sim } from '../sim/sim.ts';
import type { MoseMode } from '../sim/water/tide.ts';
import { WEATHER_PRESETS, type WeatherPresetId } from '../sim/water/weather.ts';

export interface OpsCallbacks {
  onWeather: (id: WeatherPresetId) => void;
  onMose: (mode: MoseMode) => void;
  onAccessFee: (eur: number) => void;
  onHeadway: (mode: HeadwayMode) => void;
  onEnforce: (mode: SpeedEnforcement) => void;
  onRegatta: () => void;
}

export interface OpsPanel {
  el: HTMLElement;
  setVisible(open: boolean): void;
  isVisible(): boolean;
  update(sim: Sim): void;
}

const fmtEur = (v: number): string => `€${Math.round(v).toLocaleString('en-US')}`;

export function createOpsPanel(parent: HTMLElement, cb: OpsCallbacks): OpsPanel {
  const el = document.createElement('aside');
  el.className = 'drawer ops-panel';
  el.innerHTML = `
    <div class="drawer-head">
      <span class="drawer-title">Venice Operations &amp; Policy</span>
      <span class="drawer-hint">O</span>
    </div>
    <div class="drawer-body">
      <section class="ops-sec">
        <div class="sec-label">Lagoon Tide &amp; MOSE Floodgates</div>
        <div class="kv-grid">
          <div class="kv"><span>Lagoon level</span><strong data-stat="tide">+34 cm</strong></div>
          <div class="kv"><span>Adriatic sea</span><strong data-stat="sea">+34 cm</strong></div>
          <div class="kv"><span>Tidal current</span><strong data-stat="current">0.00 m/s</strong></div>
          <div class="kv"><span>MOSE gates</span><strong data-stat="mose">0%</strong></div>
        </div>
        <div class="btn-row">
          <button class="chip-btn" data-mose="auto">MOSE Auto</button>
          <button class="chip-btn" data-mose="raised">Raise MOSE</button>
          <button class="chip-btn" data-mose="lowered">Lower MOSE</button>
        </div>
      </section>

      <section class="ops-sec">
        <div class="sec-label">Weather &amp; Lagoon Conditions</div>
        <div class="btn-row" id="ops-weather-row"></div>
      </section>

      <section class="ops-sec">
        <div class="sec-label">Governance &amp; Tourism Policy</div>
        <div class="sub-label">Day-Tripper Access Fee (Contributo di Accesso)</div>
        <div class="btn-row" id="ops-fee-row"></div>
        <div class="sub-label">ACTV Vaporetto Service</div>
        <div class="btn-row">
          <button class="chip-btn" data-headway="normal">Normal</button>
          <button class="chip-btn" data-headway="peak">Peak</button>
          <button class="chip-btn" data-headway="reduced">Reduced</button>
        </div>
        <div class="sub-label">Canal Wake Enforcement &amp; Events</div>
        <div class="btn-row">
          <button class="chip-btn" data-enforce="standard">Wake: Standard</button>
          <button class="chip-btn" data-enforce="strict">Wake: Strict</button>
          <button class="chip-btn" data-regatta="toggle">Regatta Rialto</button>
        </div>
      </section>

      <section class="ops-sec">
        <div class="sec-label">City Economy, Logistics &amp; Treasury</div>
        <div class="kv-grid">
          <div class="kv"><span>City GDP</span><strong data-stat="gdp">€0</strong></div>
          <div class="kv"><span>Treasury</span><strong data-stat="treasury">€250,000</strong></div>
          <div class="kv"><span>Access fees</span><strong data-stat="accessFees">€0</strong></div>
          <div class="kv"><span>Transit fares</span><strong data-stat="transitFares">€0</strong></div>
          <div class="kv"><span>Wake erosion</span><strong data-stat="wakeCost">€0</strong></div>
          <div class="kv"><span>Speed fines</span><strong data-stat="fines">€0</strong></div>
          <div class="kv"><span>Crates delivered</span><strong data-stat="crates">0 / 0</strong></div>
          <div class="kv"><span>Porter trips</span><strong data-stat="porters">0</strong></div>
          <div class="kv"><span>Active people</span><strong data-stat="people">0</strong></div>
          <div class="kv"><span>Boats underway</span><strong data-stat="boats">0</strong></div>
        </div>
      </section>

      <section class="ops-sec">
        <div class="sec-label">Event Log</div>
        <div class="ops-log" data-stat="log"></div>
      </section>
    </div>
  `;
  parent.appendChild(el);

  const weatherRow = el.querySelector<HTMLElement>('#ops-weather-row')!;
  for (const w of WEATHER_PRESETS) {
    const btn = document.createElement('button');
    btn.className = 'chip-btn';
    btn.dataset.weather = w.id;
    btn.textContent = w.label;
    weatherRow.appendChild(btn);
  }
  const feeRow = el.querySelector<HTMLElement>('#ops-fee-row')!;
  for (const f of [0, 5, 10, 20]) {
    const btn = document.createElement('button');
    btn.className = 'chip-btn';
    btn.dataset.fee = String(f);
    btn.textContent = `€${f}`;
    feeRow.appendChild(btn);
  }

  el.querySelectorAll<HTMLButtonElement>('[data-weather]').forEach((b) =>
    b.addEventListener('click', () => cb.onWeather(b.dataset.weather as WeatherPresetId)),
  );
  el.querySelectorAll<HTMLButtonElement>('[data-mose]').forEach((b) =>
    b.addEventListener('click', () => cb.onMose(b.dataset.mose as MoseMode)),
  );
  el.querySelectorAll<HTMLButtonElement>('[data-fee]').forEach((b) =>
    b.addEventListener('click', () => cb.onAccessFee(Number(b.dataset.fee))),
  );
  el.querySelectorAll<HTMLButtonElement>('[data-headway]').forEach((b) =>
    b.addEventListener('click', () => cb.onHeadway(b.dataset.headway as HeadwayMode)),
  );
  el.querySelectorAll<HTMLButtonElement>('[data-enforce]').forEach((b) =>
    b.addEventListener('click', () => cb.onEnforce(b.dataset.enforce as SpeedEnforcement)),
  );
  el.querySelector<HTMLButtonElement>('[data-regatta]')?.addEventListener('click', () => cb.onRegatta());

  const stat = (name: string): HTMLElement => el.querySelector<HTMLElement>(`[data-stat="${name}"]`)!;

  return {
    el,
    setVisible(open: boolean): void {
      el.classList.toggle('is-open', open);
    },
    isVisible(): boolean {
      return el.classList.contains('is-open');
    },
    update(sim: Sim): void {
      if (!el.classList.contains('is-open')) return;
      const t = sim.tide;
      const e = sim.economy;
      const m = sim.marine;
      const tideCm = Math.round(t.lagoonLevelM * 100);
      const seaCm = Math.round(t.seaLevelM * 100);
      stat('tide').textContent = `${tideCm >= 0 ? '+' : ''}${tideCm} cm${t.passerelleDeployed ? ' (Passerelle)' : ''}`;
      stat('sea').textContent = `${seaCm >= 0 ? '+' : ''}${seaCm} cm`;
      stat('current').textContent = `${t.currentSpeedMs >= 0 ? '+' : ''}${t.currentSpeedMs.toFixed(2)} m/s`;
      stat('mose').textContent = `${Math.round(t.moseElevation * 100)}% (${t.moseMode})`;

      stat('gdp').textContent = fmtEur(e.totalCityGdpEur());
      stat('treasury').textContent = fmtEur(e.treasuryEur);
      stat('accessFees').textContent = fmtEur(e.accessFeeRevenueEur);
      stat('transitFares').textContent = fmtEur(e.transitFareRevenueEur);
      stat('wakeCost').textContent = fmtEur(e.wakeHeritageExpEur);
      stat('fines').textContent = fmtEur(e.speedFineRevenueEur);
      stat('crates').textContent = `${e.cratesDeliveredToBusiness} / ${e.cratesOrdered}`;
      stat('porters').textContent = String(sim.people.totalPorterDeliveries);
      stat('people').textContent = `${sim.people.people.length} (${sim.people.totalVaporettoBoardings} rides)`;
      stat('boats').textContent = `${m.vessels.filter((v) => v.state === 'underway').length} / ${m.vessels.length}`;

      el.querySelectorAll<HTMLButtonElement>('[data-weather]').forEach((b) =>
        b.classList.toggle('is-active', b.dataset.weather === t.weather.id),
      );
      el.querySelectorAll<HTMLButtonElement>('[data-mose]').forEach((b) =>
        b.classList.toggle('is-active', b.dataset.mose === t.moseMode),
      );
      el.querySelectorAll<HTMLButtonElement>('[data-fee]').forEach((b) =>
        b.classList.toggle('is-active', Number(b.dataset.fee) === e.accessFeeEur),
      );
      el.querySelectorAll<HTMLButtonElement>('[data-headway]').forEach((b) =>
        b.classList.toggle('is-active', b.dataset.headway === m.headwayMode),
      );
      el.querySelectorAll<HTMLButtonElement>('[data-enforce]').forEach((b) =>
        b.classList.toggle('is-active', b.dataset.enforce === m.speedEnforcement),
      );
      el.querySelector<HTMLButtonElement>('[data-regatta]')?.classList.toggle('is-active', m.regattaClosure);

      const logEl = stat('log');
      const entries = sim.eventLog.slice(-6).reverse();
      const frag = document.createDocumentFragment();
      if (entries.length === 0) {
        const row = document.createElement('div');
        row.className = 'log-row';
        const ts = document.createElement('span');
        ts.textContent = '--:--';
        row.append(ts, document.createTextNode('Lagoon operations nominal'));
        frag.appendChild(row);
      } else {
        for (const item of entries) {
          const row = document.createElement('div');
          row.className = 'log-row';
          const ts = document.createElement('span');
          ts.textContent = formatClock(item.timeS);
          row.append(ts, document.createTextNode(item.text));
          frag.appendChild(row);
        }
      }
      logEl.replaceChildren(frag);
    },
  };
}
