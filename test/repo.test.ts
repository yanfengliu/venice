// Repository invariants: tracked file size limits, simulation/browser isolation, pure behaviour
// library, single layout assembler and erasable TypeScript with explicit .ts extensions.

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean)
  .filter((file) => existsSync(join(repoRoot, file)) && !statSync(join(repoRoot, file)).isDirectory());

const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|pdf|zip|gz|woff2?|ttf|otf|mp4|webm|wasm|glb|bin|ktx2|hdr|exr|mp3|wav|ogg)$/i;

function isBinary(file: string): boolean {
  if (BINARY.test(file)) return true;
  const fd = openSync(join(repoRoot, file), 'r');
  try {
    const head = Buffer.alloc(8192);
    const read = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, read).includes(0);
  } finally {
    closeSync(fd);
  }
}

const stripComments = (file: string): string =>
  readFileSync(join(repoRoot, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

describe('tracked files', () => {
  it('stay under 1 MiB, and binaries under 512 KiB', () => {
    const over: string[] = [];
    for (const file of tracked) {
      const size = statSync(join(repoRoot, file)).size;
      const limit = isBinary(file) ? 512 * 1024 : 1024 * 1024;
      if (size > limit) over.push(`${file}: ${(size / 1024).toFixed(0)} KiB`);
    }
    expect(over).toEqual([]);
  });

  it('do not include task output or build artifacts', () => {
    expect(tracked.filter((f) => f.startsWith('artifacts/') || f.startsWith('dist/') || f.startsWith('node_modules/'))).toEqual([]);
  });
});

describe('layout assembly', () => {
  const readers = tracked.filter((f) => /^(src|tools|test)\/.*\.ts$/.test(f) && !f.startsWith('tools/osm/'));

  it('assembles RawLayout in src/shared/layout-from.ts only', () => {
    expect(readers.filter((f) => /Object\.fromEntries\(\s*entries\s*\)\s*as\s+unknown\s+as\s+RawLayout/.test(stripComments(f)))).toEqual([
      'src/shared/layout-from.ts',
    ]);
  });
});

describe('simulation boundary', () => {
  const sources = tracked.filter((f) => /^src\/(sim|shared)\/.*\.ts$/.test(f));

  it('has simulation and shared sources to check', () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  it('imports neither three.js nor render/ui/app, and touches no browser globals or wall clock', () => {
    const offenders: string[] = [];
    const loads = (pattern: string): RegExp => new RegExp(`(?:from\\s+|import\\s*\\(\\s*|import\\s+|require\\s*\\(\\s*)['"]${pattern}`);
    for (const file of sources) {
      const code = stripComments(file);
      if (loads('three').test(code)) offenders.push(`${file}: imports three`);
      if (loads(`[^'"]*\\/(render|ui|app)\\/`).test(code)) offenders.push(`${file}: imports render/ui/app`);
      if (/\b(document|window|navigator|requestAnimationFrame|performance)\s*[.(]/.test(code)) offenders.push(`${file}: uses browser global`);
      if (/\bMath\.random\s*\(/.test(code) || /\bcrypto\s*\./.test(code)) offenders.push(`${file}: uses unseeded randomness`);
      if (/\bDate\.now\s*\(|\bnew Date\s*\(|\bDate\s*\(/.test(code)) offenders.push(`${file}: reads wall clock`);
      if (/\b(setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/.test(code)) offenders.push(`${file}: uses timer`);
    }
    expect(offenders).toEqual([]);
  });

  it('keeps src/sim/behaviour/ self-contained with zero external imports', () => {
    const library = tracked.filter((f) => f.startsWith('src/sim/behaviour/'));
    expect(library.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of library) {
      if (!file.endsWith('.ts')) offenders.push(`${file}: not TypeScript`);
      const text = readFileSync(join(repoRoot, file), 'utf8');
      if (/^\s*\/\/\/\s*<reference\b/m.test(text)) offenders.push(`${file}: has reference directive`);
      const code = stripComments(file);
      if (/\bimport\s*\(|\brequire\s*\(/.test(code)) offenders.push(`${file}: dynamic load`);
      for (const match of code.matchAll(/\b(?:from|import)\s*['"`]([^'"`]+)['"`]/g)) {
        const target = match[1].startsWith('.') ? posix.normalize(posix.join(posix.dirname(file), match[1])) : match[1];
        if (!target.startsWith('src/sim/behaviour/')) offenders.push(`${file}: loads ${target}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('uses explicit extensions on relative imports', () => {
    const offenders: string[] = [];
    for (const file of tracked.filter((f) => /^(src|tools|test)\/.*\.ts$/.test(f))) {
      const code = stripComments(file);
      for (const match of code.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
        if (!/\.(ts|mjs|json|css)$/.test(match[1])) offenders.push(`${file}: import ${match[1]} lacks extension`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('builds dynamic HUD tables and inspector panels with safe DOM nodes rather than interpolated innerHTML (F26)', () => {
    const uiFiles = ['src/ui/boards.ts', 'src/ui/ops.ts', 'src/ui/inspector.ts'];
    const offenders: string[] = [];
    for (const file of uiFiles) {
      const code = stripComments(file);
      for (const m of code.matchAll(/\.innerHTML\s*[+]?=\s*(`[\s\S]*?`|'[^']*'|"[^"]*"|[^\n;]+)/g)) {
        const rhs = m[1];
        if (rhs.includes('${') || !/^(`|'|")/.test(rhs)) {
          offenders.push(`${file}: dynamic innerHTML assignment`);
        }
      }
      const updateIdx = code.lastIndexOf('update(');
      if (updateIdx !== -1 && /\.innerHTML\s*[+=]/.test(code.slice(updateIdx))) {
        offenders.push(`${file}: innerHTML used inside update()`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
