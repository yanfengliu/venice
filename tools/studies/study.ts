// What every study shares. A study follows the real simulation step by step from the moment the app would open at a
// seed and clock time (the app and the studies both start it with src/sim/start.ts), and reports what nobody in real
// Venice does, in the numbers a person who knows the place would use. The same moment opens in the app at
// `?seed=<seed>&t=<hh:mm>`, so anything a study reports can be looked at.
//
// Usage: node tools/studies/<study>.ts [--seed 7] [--t 11:30] [--minutes 10]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchRawLayout } from '../../src/shared/layout-from.ts';
import type { Layout, LayoutSection } from '../../src/shared/layout.ts';
import type { Sim } from '../../src/sim/sim.ts';
import { simAt } from '../../src/sim/start.ts';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface StudyArgs {
  seed: number;
  /** The clock time the app opens at, in seconds after midnight. */
  clockS: number;
  /** How long to follow the simulation after it opens. */
  minutes: number;
}

/** "11:30" → seconds after midnight, as the app reads its `t` parameter. */
export function parseClockS(text: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) throw new Error(`clock time "${text}" is not hh:mm`);
  return (Number(m[1]) % 24) * 3600 + Number(m[2]) * 60;
}

export function formatClockS(seconds: number): string {
  const s = ((Math.round(seconds) % 86_400) + 86_400) % 86_400;
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}

export function parseStudyArgs(argv: readonly string[], defaults: Partial<StudyArgs> = {}): StudyArgs {
  const value = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const clock = value('t');
  return {
    seed: Number(value('seed') ?? defaults.seed ?? 7),
    clockS: clock !== undefined ? parseClockS(clock) : (defaults.clockS ?? 11.5 * 3600),
    minutes: Number(value('minutes') ?? defaults.minutes ?? 10),
  };
}

let cachedLayout: Layout | null = null;

/** The committed layout, assembled by layoutFrom from public/data as the app assembles it. */
export async function loadStudyLayout(): Promise<Layout> {
  if (cachedLayout) return cachedLayout;
  const dataDir = join(repoRoot, 'public', 'data');
  cachedLayout = await fetchRawLayout(async (section: LayoutSection) => JSON.parse(readFileSync(join(dataDir, `${section}.json`), 'utf8')));
  return cachedLayout;
}

/** The simulation as the app first shows it at the study's seed and clock time. */
export async function startStudy(args: StudyArgs): Promise<Sim> {
  return simAt(await loadStudyLayout(), { seed: args.seed, clockS: args.clockS });
}

/** Writes a study's report as JSON under the ignored artifacts/studies/ and returns its path. */
export function writeReport(name: string, args: StudyArgs, report: unknown): string {
  const dir = join(repoRoot, 'artifacts', 'studies');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}-seed${args.seed}-${formatClockS(args.clockS).replace(':', '')}.json`);
  writeFileSync(path, `${JSON.stringify({ study: name, ...args, clock: formatClockS(args.clockS), report }, null, 2)}\n`);
  return path;
}
