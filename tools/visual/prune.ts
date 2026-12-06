// Rolling 100-image retention under artifacts/visual/: only prune the oldest 100 PNGs once
// the next 100 have accumulated (total >= 200), while always keeping the newest run whole.

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ARTIFACTS = join(root, 'artifacts');

export function sweepFolder(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function collectPngs(dir: string, out: { path: string; mtime: number }[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectPngs(full, out);
    else if (entry.name.endsWith('.png')) out.push({ path: full, mtime: statSync(full).mtimeMs });
  }
}

export function prune(base = ARTIFACTS, batch = 100): { kept: number; removed: number } {
  const visualDir = join(base, 'visual');
  const pngs: { path: string; mtime: number }[] = [];
  collectPngs(visualDir, pngs);
  if (pngs.length < batch * 2) return { kept: pngs.length, removed: 0 };
  pngs.sort((a, b) => a.mtime - b.mtime); // oldest first
  const newestDir = dirname(pngs[pngs.length - 1].path);
  let removed = 0;
  for (const item of pngs) {
    if (removed >= batch) break;
    if (dirname(item.path) === newestDir) continue;
    rmSync(item.path, { force: true });
    removed += 1;
  }
  return { kept: pngs.length - removed, removed };
}
