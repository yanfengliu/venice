# Lessons evidence

War stories and anchors for rules in [lessons.md](lessons.md). Entries leave when their gate lands and is proven red in [gate-proofs.md](gate-proofs.md).

## Boat traffic liveness

**What happened.** In Work Unit 3's first milestone, the new tide pushed the 24-hour marine test over its 180 s limit at seed 53 (193 s). The first fixes passed all three test seeds, yet:
- full queue priority at the Bacino junction held seed 19 for 486 s;
- candidate A, the berth taken on the approach to San Zaccaria, cleared two lock-ups the unchanged tree had on other days. It still locked up on nine of 25 held-out days, five of them days the unchanged tree got through.

**The mechanism.** On `main` itself, 15 of 44 held-out days lock up somewhere in the city, at six or more sites. Any change to traffic timing moves which days hit them. On top of that, the test's maxima are counted per episode and reset when a craft creeps or changes state:
- two water taxis yielding to each other inside a zone for 20 minutes never pass 40 s of yielding;
- a gondola at a rio mouth falls back to docked after 90 s and its wait is not counted.

So a three-seed test cannot tell a harmless change from one that adds deadlocks.

**What was done.** The candidate was judged on 44 held-out days against `main` and the unchanged tree:
- lock-ups were counted by merged span of 300 s or more;
- every cluster was classified through the queue chain against a touched set written from the diff before the results were seen;
- an independent reviewer checked the instrument and the verdict.

The record is in [the design document](../design/architecture-and-realism.md#8-keeping-boat-traffic-moving) and in the outcome of [work unit 3](../work/3_venice-life-realism/plan.md).

**Anchor.** The `life-realism` commit `5f8d5599b2ec983e7603514266c8a6d9be4775e842c9e102e965ec77a5643f1e` and its message. Gate it waits for: a multi-day liveness test in the next boats milestone that counts lock-ups by merged span. It must be shown red by reverting one of that milestone's deadlock fixes.
