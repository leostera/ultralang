# RFD 0052 · Parallel CPU work in UltraEngine

## Decision

Give the engine a [single-owner job pool](../../pkg/UltraEngine/core/jobs/). Use the available CPU budget by default. Make this explicit in Ultra's effect signatures and retain serial entry points. Keep the game loop, GPU command submission and presentation on their owners. Rendering a Metal frame already uses GPU parallelism. CPU measurements for a software filter cannot establish the frame rate of a game.

## Work and ordering

* A producer publishes a borrowed context and nonoverlapping output chunks. Each lane drains its own range and takes work from the others using atomic cursors spaced 128 bytes apart. The caller is lane zero. A late worker cannot prolong a completed batch. Under the mutex, the owner closes admission after scanning every queue and waits for everyone already admitted. It can then reuse or free the context.
* Darwin uses Ultra threads and dynamically resolved system mutexes and conditions. Idle workers sleep. OS objects have separate aligned storage slots. An unavailable gate falls back to spawn and join. Avoid pthread assumptions for Linux runtime threads. Failed worker creation reduces capacity or returns its work to the caller. Shut down and join before releasing the gate.
* A reusable graph groups up to 63 stages by prerequisite depth. A barrier separates waves. Workers can fail a wave without exposing partially finished dependencies to later stages. Job callbacks must obey the documented lifetime and ownership rules. Effects alone cannot prevent overlapping raw pointer writes.
* Antialiasing snapshots the input before filtering independent rows. Bloom extracts light in stripes, prepares its small blurred buffers in order, then blends independent rows. Use a target of 16,384 pixels per chunk and keep up to 65,536 pixels inline.
* Skinning stages 1,024 vertices and bounds per block. Validate faces after positions are complete. Publish only after validation and a fixed-order reduction. Start parallel work at 8,192 vertices or 16,384 faces.
* At 192 spheres and above, pair short and long rows in the exhaustive search. Resolve ties and apply each impact on the caller in the original order. Recompute the affected candidates after every impact. A parallel overlap check skips unnecessary projection. Retain the indexed solver for sparse scenes. Its separate index has a storage and maintenance cost.

## Verification

The [benchmark](../../bench/engine/scaling/) compares the previous implementation at `84c906c463e7dd68d0b86ef53fc71b9382ff527b`, forced one-lane execution, every budget through the host limit and automatic selection. Require matching checksums and event counts for every sample and target at least twice the one-lane throughput for each large workload. Unit tests exercise uneven partitions, simultaneous impacts, contact clipping, invalid poses, graph failure and shutdown.

## First M1 Ultra sweep

The [measured code](https://github.com/leostera/ultralang/commit/9c075d61ec0411f0a8e86ed5dd2927c6b7eeef72) ran three trials per setting on a 20-core M1 Ultra. All 5,544 samples matched the stock digest and event sequences. Each workload reached 20 productive lanes during at least one dispatch. The [first sweep](https://github.com/leostera/ultralang/tree/2fdd06c8/bench/engine/scaling) separates the original engine, forced budgets and unconfigured selection.

At 20 lanes the median trial averaged 4.83 ms per software 4K frame, 0.612 ms per pose and 2.16 ms per exhaustive tick. One lane averaged 48.22, 4.62 and 9.97 ms respectively. Each clears the throughput target. Gains flatten at different points. The fastest observed settings were 15, 13 and 9 lanes respectively. Three trials on one machine do not establish universal optimal counts. Keep a configurable budget and avoid spinning idle workers.

The 64-impact tick took up to 26.59 ms at 20 lanes. Repeated barriers and ordered impact resolution remain on the critical path. The [separate sparse control](https://github.com/leostera/ultralang/blob/2fdd06c8/bench/engine/scaling/indexed.csv) measured median times of 68.43 ms exhaustive and 3.77 ms indexed for all 24 ticks at 512 bodies. Use the index for sparse scenes. Algorithm selection matters more here than adding workers. No conclusion about GPU frame time or non-Darwin scaling follows from these measurements.

## Avoid another all-pairs dispatch on every impact

[Issue 124](https://github.com/leostera/ultralang/issues/124) records the slowest tick. After the first contact in a tick, build a swept index from the current fractional pose. A unit interval conservatively contains the remaining motion. Refresh only the paths changed by an impulse. If more than a quarter of the rows overflow, resume parallel exhaustive search. The index costs 120 bytes per body slot plus a header. Allocate it on demand and reuse it across ticks. Applications with a tight memory budget can call `physics_step_exhaustive` to retain the original parallel search. The indexed control still calls both algorithms explicitly.

Compare the same workloads again, including the full 64-impact spike. Require matching trajectories and worst measured auto and 20-lane ticks below 16.67 ms on this host. Tests compare fractional state against the serial exhaustive solver across an entire replay, a dense fallback and a clipped cascade.

## Follow-up sweep

[4ec92611](https://github.com/leostera/ultralang/commit/4ec92611e6911c593a8030dc3156b7c3e99dba51) repeated all 5,544 samples on the same host. The [new results](../../bench/engine/scaling/results.json) agree with both previous and stock replay checksums and event counts. The 64-impact tick fell from a worst 26.59 ms to 1.41 ms at 20 lanes and from 26.76 to 1.52 ms on automatic selection. No auto or 20-lane physics sample exceeded that budget. Physics dispatches over warm-up and measurement fell from 284 to 96. The new physics time includes both the algorithm change and the multicore work. Compare one and 20 lanes on the same revision to separate them.

The [chart](../../bench/engine/scaling/scaling.svg) and [sample summary](../../bench/engine/scaling/summary.csv) cover every budget. At 20 lanes one software frame took 5.15 ms, a pose 0.602 ms and a tick 0.738 ms. With one lane these took 48.12, 4.60 and 2.24 ms. All exceed the original twofold throughput target. Up to 20 lanes contributed to a frame or pose and 19 to a physics dispatch. The best observed mean was at 16, 15 and 14 lanes respectively. Trial spread and the change in peak locations between sweeps argue against hardcoding those settings. For known sparse worlds, the explicitly indexed path continues to save work even before the first collision.
