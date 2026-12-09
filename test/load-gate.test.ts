// The load gate's verdict (tools/visual/load-verdict.ts).
//
// The gate times several loads and has to turn them into one pass or fail. It once compared the median of the
// runs with each limit, so one load with a 1.2 s freeze passed beside two clean ones, against a criterion
// that says no task exceeds a second (found in review 0 of work unit 2). The class held here: an aggregate
// must not hide a run that breaks a limit, whichever measure and whichever run it is, and a run that measured
// nothing is not a pass.

import { describe, expect, it } from 'vitest';
import { loadVerdict, type LoadRun } from '../tools/visual/load-verdict.ts';

const LIMITS = { firstFrameMs: 3000, longestTaskMs: 1000, longestFrameMs: 250 };
const CLEAN: LoadRun = { firstFrameMs: 2400, longestTaskMs: 80, longestFrameMs: 40 };
const MEASURES = ['firstFrameMs', 'longestTaskMs', 'longestFrameMs'] as const;

describe('load gate verdict', () => {
  it('passes when every run meets every limit, and at the limits themselves', () => {
    expect(loadVerdict([CLEAN, CLEAN, CLEAN], LIMITS).failures).toEqual([]);
    expect(loadVerdict([{ ...LIMITS }], LIMITS).failures).toEqual([]);
  });

  it('fails on a single run over any limit, wherever it falls among the runs', () => {
    for (const measure of MEASURES) {
      for (let bad = 0; bad < 3; bad += 1) {
        const runs = [CLEAN, CLEAN, CLEAN].map((r, i) => (i === bad ? { ...r, [measure]: LIMITS[measure] + 1 } : r));
        const verdict = loadVerdict(runs, LIMITS);
        // The median of these runs is clean: it is the worst run that is judged
        expect(verdict.median[measure], measure).toBe(CLEAN[measure]);
        expect(verdict.worst[measure], measure).toBe(LIMITS[measure] + 1);
        expect(verdict.failures.length, `${measure} in run ${bad + 1}`).toBe(1);
        expect(verdict.failures[0]).toContain(`run ${bad + 1}:`);
        expect(verdict.failures[0]).toContain(String(LIMITS[measure] + 1));
      }
    }
  });

  it('is the case the review named: one 1200 ms task beside two runs under 100 ms', () => {
    const runs = [
      { ...CLEAN, longestTaskMs: 90 },
      { ...CLEAN, longestTaskMs: 1200 },
      { ...CLEAN, longestTaskMs: 70 },
    ];
    const verdict = loadVerdict(runs, LIMITS);
    expect(verdict.median.longestTaskMs).toBe(90);
    expect(verdict.worst.longestTaskMs).toBe(1200);
    expect(verdict.failures).toEqual(['run 2: a main-thread task of 1200 ms (limit 1000)']);
  });

  it('names every failing run and measure, not only the first', () => {
    const runs = [
      { firstFrameMs: 3400, longestTaskMs: 1100, longestFrameMs: 40 },
      CLEAN,
      { firstFrameMs: 2400, longestTaskMs: 80, longestFrameMs: 300 },
    ];
    const failures = loadVerdict(runs, LIMITS).failures;
    expect(failures.length).toBe(3);
    expect(failures.filter((f) => f.startsWith('run 1:')).length).toBe(2);
    expect(failures.filter((f) => f.startsWith('run 3:')).length).toBe(1);
  });

  it('does not pass a run that measured nothing, or no runs at all', () => {
    expect(loadVerdict([], LIMITS).failures).toEqual(['no run was measured']);
    for (const measure of MEASURES) {
      for (const missing of [undefined, Number.NaN, null, Number.POSITIVE_INFINITY, '120']) {
        const runs = [CLEAN, { ...CLEAN, [measure]: missing } as unknown as LoadRun, CLEAN];
        const verdict = loadVerdict(runs, LIMITS);
        expect(verdict.failures, `${measure} = ${String(missing)}`).toEqual([`run 2: ${measure} was not measured`]);
        // The worst is unknown then, not the largest of the runs that did measure
        expect(Number.isNaN(verdict.worst[measure])).toBe(true);
      }
    }
  });
});
