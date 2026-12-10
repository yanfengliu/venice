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

## Sampled checks on a moved day

**What happened.** In Work Unit 3's first milestone, a repair to the bridge-landing join (review finding F0) regenerated the walking network. The full suite then failed three checks unrelated to the repair:
- the 24-hour marine test locked up on seed 53 for 8,288 s;
- R17 found one walker lurching between sub-frames;
- F24 picked person 1108 where it expected person 153.

**The mechanism.** A change to the walks changes every walk, so the city's whole day moves, and each sampled check sees different moments. All three classes were already on `main`:
- On `main`, 15 of 44 days lock up (see the previous entry). The seed-53 lock-up is the recorded gondola wedge at node 230, at the same site and hours as seeds 23 and 27 in R1's boat study.
- Over 120 ticks from R17's start, `main` has 163 lurching walker-ticks and R1 21. R17 looks at one tick.
- F24's expected person is the frontmost by the rest-pose mesh, while the picker and the GPU pose the figures. A neighbour's swinging limb rightly wins.

A census of the class over many days or ticks, on `main` and on the change, told these apart from regressions in under an hour. Before the census, each failure looked like a defect the repair had caused.

**What was done.** The repair was held back to R2, which removes the lock-up class first and makes R17 count over many ticks and F24's expectation posed. The census tools and their results are in the ignored `artifacts/wu3-r1-boat-liveness/moved-day/` of the primary checkout: a copy of R17's criterion run over 120 ticks, and the lock-up scanner's run on the repair (the scanner is in `../lockscan/`).

**Anchor.** The `life-realism` commit `40ba17546e01e920955645a7de6e8dce6de5e2ca8bec31f4ecf4620c257b707f` and its message, and `docs/work/3_venice-life-realism/reviews/1_implementation.md`. Gate it waits for: R2's multi-day liveness gate, plus R17 and F24 rewritten to judge a class rather than a sample. Each must be shown red by reintroducing one instance of its class.
