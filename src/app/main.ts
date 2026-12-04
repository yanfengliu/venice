// Venice entry point (M0 layout bootstrap; full 3D world lands in M1).

import { fetchRawLayout } from '../shared/layout-from.ts';
import type { LayoutSection } from '../shared/layout.ts';

async function boot(): Promise<void> {
  const fill = document.querySelector<HTMLElement>('#loading-fill');
  const text = document.querySelector<HTMLElement>('#loading-text');
  const base = `${import.meta.env.BASE_URL}data/`;
  const layout = await fetchRawLayout(
    async (section: LayoutSection) => {
      const res = await fetch(`${base}${section}.json`);
      if (!res.ok) throw new Error(`Failed to load ${section}.json (${res.status})`);
      return res.json();
    },
    (done, total) => {
      if (fill) fill.style.width = `${Math.round((done / total) * 100)}%`;
      if (text) text.textContent = `Loading Venice layout (${done}/${total})…`;
    },
  );
  if (text) text.textContent = `Loaded ${layout.buildings.length} buildings, ${layout.streets.bridges.length} bridges, ${layout.canals.piers.length} piers.`;
}

void boot();
