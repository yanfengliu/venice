// The load gate's verdict on its runs, kept apart from the browser that takes the measurements so that it
// can be tested without one (test/load-gate.test.ts).

export interface LoadLimits {
  firstFrameMs: number;
  longestTaskMs: number;
  longestFrameMs: number;
}

/** What one run of the load gate measured, in milliseconds. */
export interface LoadRun {
  firstFrameMs: number;
  longestTaskMs: number;
  longestFrameMs: number;
}

export interface LoadVerdict {
  /** The worst value of each measure over the runs: what the verdict is on. */
  worst: LoadRun;
  /** The median of each measure, reported beside the worst to show how far apart the runs were. */
  median: LoadRun;
  failures: string[];
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const MEASURES: readonly { key: keyof LoadRun; says: (ms: number, limit: number) => string }[] = [
  { key: 'firstFrameMs', says: (ms, limit) => `first frame after ${ms} ms (limit ${limit})` },
  { key: 'longestTaskMs', says: (ms, limit) => `a main-thread task of ${ms} ms (limit ${limit})` },
  { key: 'longestFrameMs', says: (ms, limit) => `a frame of ${ms} ms after loading (limit ${limit})` },
];

/**
 * Judges the runs of the load gate: every run must meet every limit.
 *
 * The criterion is that no task and no frame exceeds its limit, and a viewer who gets the slow load one time
 * in three has a slow load. The gate once compared the median of its runs with each limit, under which a run
 * with a 1.2 s freeze passed beside two clean ones. A run that measured nothing (a missing or non-numeric
 * value) fails as well: nothing was shown to be fast.
 */
export function loadVerdict(runs: readonly LoadRun[], limits: LoadLimits): LoadVerdict {
  const failures: string[] = [];
  const pick = (key: keyof LoadRun): number[] => runs.map((r) => r[key]);
  const worstOf = (key: keyof LoadRun): number => {
    const values = pick(key);
    // One unmeasured value makes the worst unknown, not the largest of the others
    return values.length > 0 && values.every((v) => Number.isFinite(v)) ? Math.max(...values) : Number.NaN;
  };
  const medianOf = (key: keyof LoadRun): number => {
    const values = pick(key).filter((v) => Number.isFinite(v));
    return values.length > 0 ? median(values) : Number.NaN;
  };
  if (runs.length === 0) failures.push('no run was measured');
  runs.forEach((run, i) => {
    for (const { key, says } of MEASURES) {
      const value = run[key];
      if (!Number.isFinite(value)) failures.push(`run ${i + 1}: ${key} was not measured`);
      else if (!(value <= limits[key])) failures.push(`run ${i + 1}: ${says(value, limits[key])}`);
    }
  });
  return {
    worst: { firstFrameMs: worstOf('firstFrameMs'), longestTaskMs: worstOf('longestTaskMs'), longestFrameMs: worstOf('longestFrameMs') },
    median: { firstFrameMs: medianOf('firstFrameMs'), longestTaskMs: medianOf('longestTaskMs'), longestFrameMs: medianOf('longestFrameMs') },
    failures,
  };
}
