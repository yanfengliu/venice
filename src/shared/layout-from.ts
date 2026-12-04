// Single canonical layout assembler: app, tests and tools all build Layout through here.

import { LAYOUT_FILES, type Layout, type LayoutSection, type RawLayout } from './layout.ts';

export { LAYOUT_FILES };

export function layoutFrom(raw: RawLayout): Layout {
  const buildings = [...raw['buildings-w'].buildings, ...raw['buildings-e'].buildings];
  return {
    land: raw.land,
    canals: raw.canals,
    streets: raw.streets,
    buildings,
    places: raw.places,
  };
}

export async function fetchRawLayout(
  readSection: (section: LayoutSection) => Promise<unknown>,
  onProgress?: (done: number, total: number) => void,
): Promise<Layout> {
  let done = 0;
  const total = LAYOUT_FILES.length;
  const entries = await Promise.all(
    LAYOUT_FILES.map(async (section) => {
      const value = await readSection(section);
      done += 1;
      onProgress?.(done, total);
      return [section, value] as const;
    }),
  );
  const raw = Object.fromEntries(entries) as unknown as RawLayout;
  return layoutFrom(raw);
}
