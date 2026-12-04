// Helper to load the committed Venice layout from disk through src/shared/layout-from.ts.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchRawLayout } from '../../src/shared/layout-from.ts';
import type { Layout, LayoutSection, Provenance } from '../../src/shared/layout.ts';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dataDir = join(repoRoot, 'public', 'data');

let cached: Layout | null = null;

export async function loadDiskLayout(): Promise<Layout> {
  if (cached) return cached;
  cached = await fetchRawLayout(async (section: LayoutSection) => JSON.parse(readFileSync(join(dataDir, `${section}.json`), 'utf8')));
  return cached;
}

export function loadProvenance(): Provenance {
  return JSON.parse(readFileSync(join(dataDir, 'provenance.json'), 'utf8')) as Provenance;
}
