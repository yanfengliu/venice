// Crowd study: follows everyone on foot for a while from the moment the app opens and reports what nobody in a real
// Venetian crowd does, in the numbers a person who knows the place would use:
//   - people standing on one another: standing people closer than 0.35 m to someone else, and the worst heaps;
//   - one walking pace for everyone: how many distinct speeds the walkers have, and the share at the commonest one;
//   - turning on the spot: how often someone's heading swings by more than 45° within one 0.1 s step;
//   - sliding: the furthest anyone on foot moves in one 0.1 s step;
//   - how full the famous places are: people in Piazza San Marco, and the campi ranked by how many are in them.
// It counts what a viewer can see: people aboard boats and people indoors are not in the street.
// Run: node tools/studies/crowd.ts [--seed 7] [--t 11:30] [--minutes 10]

import type { CampoPlace } from '../../src/shared/layout.ts';
import { PIAZZA_SAN_MARCO_RING } from '../../src/shared/sestieri.ts';
import { pointInFlatRing } from '../../src/shared/geo.ts';
import { isOnStreet, type Person } from '../../src/sim/people/people.ts';
import { parseStudyArgs, startStudy, writeReport } from './study.ts';

/** Closer than this, two standing people are on top of each other (airport's measure of a stacked crowd). */
export const STACKED_M = 0.35;
/** A heading change bigger than this within one 0.1 s step is a turn on the spot. */
export const SNAP_TURN_RAD = Math.PI / 4;

export function isRiding(p: Person): boolean {
  return p.state === 'riding-vaporetto' || p.state === 'riding-taxi' || p.state === 'riding-gondola';
}

/** In the street and moving. */
export function isWalking(p: Person): boolean {
  return isOnStreet(p) && p.speedMs > 0.15;
}

/** In the street and standing still (waiting, looking round, idle). */
export function isStanding(p: Person): boolean {
  return isOnStreet(p) && p.speedMs <= 0.15;
}

export interface Heap {
  x: number;
  y: number;
  people: number;
  states: Record<string, number>;
}

export interface Stacking {
  standing: number;
  /** Standing people with someone else closer than STACKED_M. */
  stacked: number;
  /** Pairs of standing people closer than STACKED_M. */
  pairs: number;
  /** The largest heaps of standing people within STACKED_M of each other (linked), biggest first. */
  heaps: Heap[];
}

/** Standing people closer than `apartM` to one another, linked into heaps. */
export function measureStacking(people: readonly Person[], apartM = STACKED_M): Stacking {
  const standing = people.filter(isStanding);
  const cell = new Map<string, number[]>();
  const key = (x: number, y: number): string => `${Math.floor(x / apartM)},${Math.floor(y / apartM)}`;
  standing.forEach((p, i) => {
    const k = key(p.x, p.y);
    const list = cell.get(k);
    if (list) list.push(i);
    else cell.set(k, [i]);
  });
  const parent = standing.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  let pairs = 0;
  const touched = new Set<number>();
  standing.forEach((a, i) => {
    const cx = Math.floor(a.x / apartM);
    const cy = Math.floor(a.y / apartM);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (const j of cell.get(`${cx + dx},${cy + dy}`) ?? []) {
          if (j <= i) continue;
          const b = standing[j];
          if (Math.hypot(a.x - b.x, a.y - b.y) >= apartM) continue;
          pairs += 1;
          touched.add(i).add(j);
          parent[find(i)] = find(j);
        }
      }
    }
  });
  const groups = new Map<number, number[]>();
  for (const i of touched) {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(i);
    else groups.set(r, [i]);
  }
  const heaps = [...groups.values()]
    .map((members): Heap => {
      const states: Record<string, number> = {};
      let x = 0;
      let y = 0;
      for (const i of members) {
        const p = standing[i];
        states[p.state] = (states[p.state] ?? 0) + 1;
        x += p.x;
        y += p.y;
      }
      return { x: Math.round(x / members.length), y: Math.round(y / members.length), people: members.length, states };
    })
    .sort((a, b) => b.people - a.people || a.x - b.x || a.y - b.y);
  return { standing: standing.length, stacked: touched.size, pairs, heaps: heaps.slice(0, 8) };
}

export interface Pace {
  walkers: number;
  /** Distinct walking speeds, to the centimetre per second. */
  distinct: number;
  /** Share of walkers at the commonest speed. */
  commonestShare: number;
  p10: number;
  p50: number;
  p90: number;
}

export function measurePace(people: readonly Person[]): Pace {
  const speeds = people.filter(isWalking).map((p) => p.speedMs).sort((a, b) => a - b);
  const counts = new Map<string, number>();
  for (const v of speeds) counts.set(v.toFixed(2), (counts.get(v.toFixed(2)) ?? 0) + 1);
  const at = (q: number): number => (speeds.length ? Number(speeds[Math.min(speeds.length - 1, Math.floor(q * speeds.length))].toFixed(3)) : 0);
  return {
    walkers: speeds.length,
    distinct: counts.size,
    commonestShare: speeds.length ? Math.max(...counts.values()) / speeds.length : 0,
    p10: at(0.1),
    p50: at(0.5),
    p90: at(0.9),
  };
}

/** Follows everyone in the street step to step: how fast they turn, and how far they move in one step. */
export class TurnMeter {
  private readonly last = new Map<number, { h: number; x: number; y: number }>();
  walkerSteps = 0;
  snapTurns = 0;
  /** The fastest heading change seen, in degrees per second. */
  fastestDegS = 0;
  /** The furthest anyone in the street moved in one step (m), and who. */
  longestStepM = 0;
  longestStepId = -1;

  observe(people: readonly Person[], dtS: number): void {
    const seen = new Set<number>();
    for (const p of people) {
      if (!isOnStreet(p)) continue;
      seen.add(p.id);
      const before = this.last.get(p.id);
      this.last.set(p.id, { h: p.heading, x: p.x, y: p.y });
      if (before === undefined) continue;
      this.walkerSteps += 1;
      const turn = Math.abs(Math.atan2(Math.sin(p.heading - before.h), Math.cos(p.heading - before.h)));
      if (turn > SNAP_TURN_RAD) this.snapTurns += 1;
      this.fastestDegS = Math.max(this.fastestDegS, (turn * 180) / Math.PI / dtS);
      const moved = Math.hypot(p.x - before.x, p.y - before.y);
      if (moved > this.longestStepM) {
        this.longestStepM = moved;
        this.longestStepId = p.id;
      }
    }
    // Someone who went aboard or indoors starts afresh when they are next seen.
    for (const id of this.last.keys()) if (!seen.has(id)) this.last.delete(id);
  }
}

export function peopleInSanMarco(people: readonly Person[]): number {
  let n = 0;
  for (const p of people) if (isOnStreet(p) && pointInFlatRing(p.x, p.y, PIAZZA_SAN_MARCO_RING)) n += 1;
  return n;
}

/** The named campi ranked by how many people are in the street within each one's radius, busiest first. */
export function campoCrowds(people: readonly Person[], campi: readonly CampoPlace[]): { id: string; people: number }[] {
  return campi
    .map((c) => {
      let n = 0;
      for (const p of people) if (isOnStreet(p) && Math.hypot(p.x - c.x, p.y - c.y) <= c.radius) n += 1;
      return { id: c.id, people: n };
    })
    .sort((a, b) => b.people - a.people || a.id.localeCompare(b.id));
}

if (import.meta.main) {
  const args = parseStudyArgs(process.argv.slice(2));
  const sim = await startStudy(args);
  const people = sim.people.people;
  const opening = {
    people: people.length,
    riding: people.filter(isRiding).length,
    inStreet: people.filter(isOnStreet).length,
    sanMarco: peopleInSanMarco(people),
    campi: campoCrowds(people, sim.layout.places.campi),
    stacking: measureStacking(people),
    pace: measurePace(people),
  };
  const turns = new TurnMeter();
  const dt = 0.1;
  let worstStacked = opening.stacking.stacked;
  for (let step = 0; step < args.minutes * 600; step += 1) {
    sim.stepMove();
    turns.observe(people, dt);
    if (step % 600 === 599) worstStacked = Math.max(worstStacked, measureStacking(people).stacked);
  }
  const report = {
    opening,
    followed: {
      minutes: args.minutes,
      walkerSteps: turns.walkerSteps,
      snapTurns: turns.snapTurns,
      snapTurnsPerWalkerMinute: Number(((turns.snapTurns / Math.max(1, turns.walkerSteps)) * 600).toFixed(3)),
      fastestTurnDegS: Math.round(turns.fastestDegS),
      longestStepM: Number(turns.longestStepM.toFixed(3)),
      longestStepId: turns.longestStepId,
      worstStackedAtAMinuteMark: worstStacked,
      campiAtEnd: campoCrowds(people, sim.layout.places.campi),
    },
  };
  console.log(JSON.stringify(report, null, 1).slice(0, 3000));
  console.log(`report: ${writeReport('crowd', args, report)}`);
}
