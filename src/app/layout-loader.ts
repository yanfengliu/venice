// Browser layout loader calling src/shared/layout-from.ts and loading OSM provenance.

import { fetchRawLayout } from '../shared/layout-from.ts';
import type { Layout, LayoutSection, Provenance } from '../shared/layout.ts';

export async function loadLayout(onProgress?: (done: number, total: number) => void): Promise<{ layout: Layout; provenance: Provenance }> {
  const base = `${import.meta.env.BASE_URL}data/`;
  const [layout, provenance] = await Promise.all([
    fetchRawLayout(async (section: LayoutSection) => {
      const res = await fetch(`${base}${section}.json`);
      if (!res.ok) throw new Error(`Could not load ${section}.json (${res.status})`);
      return res.json();
    }, onProgress),
    fetch(`${base}provenance.json`).then(async (res) => {
      if (!res.ok) throw new Error(`Could not load provenance.json (${res.status})`);
      return (await res.json()) as Provenance;
    }),
  ]);
  return { layout, provenance };
}
