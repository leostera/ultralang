# Sphere physics

Import `UltraEngine/physics` for frictionless spheres inside an axis-aligned box. The solver handles translation only. Choose a fixed tick duration and a fine integer unit such as a millimeter. Positive Y points up. At 60 ticks per second, a velocity of 100 millimeters per tick moves a body 6 meters per second.

## Set up and step

| Call | Behavior |
| --- | --- |
| `physics_create capacity` | Allocates a `Physics3D` with 1–1,024 slots and bounds of ±1,000,000 on each axis. |
| `physics_bounds p x0 y0 z0 x1 y1 z1` | Sets all six walls within that range. Every sphere diameter must be smaller than every box dimension. |
| `physics_floor p y` | Moves only the lower Y wall. |
| `physics_sphere p x y z radius mass` | Returns a stable zero-based body ID or −1 on failure. The center must be inside the box. Radius must be positive. Mass ranges from 0 to 1,000,000. Zero pins the body. |
| `physics_velocity p id vx vy vz` | Sets velocity on a movable body. Each component can range from −1,000,000 to 1,000,000. |
| `physics_step p` | Advances one tick and returns the new tick number. Read positions from `p.x[id]`, `p.y[id]` and `p.z[id]`. |

[Bounds and velocity setters](bodies.ultra#L112) return 1 on success and 0 on rejection. Set `p.gravity` in units per tick squared, negative for downward acceleration. It defaults to zero. Restitution `p.bounce` ranges from 0 to 1024 and defaults to 512.

The [solver](step.ultra) sweeps to each impact, then continues through the remaining time. A tick rounds final positions and velocities to integers, so small motions can disappear. Avoid spawning overlapping bodies. Two separation passes can leave crowded scenes interpenetrating. At [64 + body count impacts](step.ultra#L410), the tick still advances but `p.clipped` becomes 1 and the remaining movement is discarded.

## Accelerate larger scenes

At 192 or more spheres, `physics_step p` uses the [shared worker pool](../core/jobs/lib.ultra) to check initial penetration and find the next pair impact. Each worker reads a stable pose and writes disjoint rows. The caller resolves ties in body order. The first impact starts a swept index from the new fractional pose. Further impacts update affected paths. If more than a quarter of rows overflow, the solver returns to parallel exhaustive searches. A large world reserves four bytes per slot for candidates and lazily allocates the index on its first hit. Smaller worlds stay on the caller. Both `physics_step` and `physics_tick` require `effects(io,state)`.

Use `physics_step_exhaustive p` to keep searching all pairs in parallel without creating the index. Use `physics_step_serial p` for the same exhaustive solve on the caller with `effects(write)`. For many separated bodies, allocate `s = physics_broadphase p.capacity` once and use `physics_step_indexed p s` for each tick. The index reserves 120 bytes per slot plus a header. Reuse it across ticks or sequential worlds. The indexed path stays serial and avoids scanning most pairs in sparse scenes. Both serial APIs reuse existing storage.

The [sweep](broadphase.ultra) bounds each sphere’s whole path, including the radius, and sorts intervals along the most spread-out axis. A bounce or overlap correction refreshes the affected paths. Candidate IDs stay in ascending order to preserve [simultaneous impact decisions](lib.ultra#L15).

Dense scenes can cost more with the index. A body with more than 32 higher-ID candidates gets an exhaustive row. An undersized index or more than four refreshes per body on average switches the entire search to exhaustive checks. [Overflow](lib.ultra#L59) never drops candidates. Read `s.fallbacks` for the number of exhaustive rows on the last tick. This is independent of the solver’s impact cap.

### Serial replay measurements before multicore support

| Spheres | Impacts | Exhaustive | Indexed | Speedup |
| ---: | ---: | ---: | ---: | ---: |
| 256 | 45 | 45.31 ms | 1.23 ms | 37× |
| 512 | 94 | 280.57 ms | 3.85 ms | 73× |
| 1,024 | 181 | 1,806.11 ms | 11.84 ms | 153× |

Each time covers **24 ticks** of the [sparse swarm](../../../bench/engine/physics/main.ultra) on an Apple M1 Ultra. For each size, a native test timed both step calls with `clock_ns`, alternating which ran first between replays. The table gives medians of five runs after one warmup, excluding setup and comparison. Every tick matched in integer and fractional positions and velocities, contact count, tick and clipping status. No rows fell back and no ticks clipped. The [raw samples](../../../bench/engine/physics/results.csv) include the warmup. [Reproduction instructions](../../../bench/engine/physics/README.md) also cover the adversarial replay with mixed masses, extreme speeds and crowded scenes.

## Query contacts

- `physics_overlap p a b` includes touching spheres. `physics_limits p id` returns a bitmask combining the six [wall flags](queries.ultra#L3).
- `physics_ray p ax ay az bx by bz` returns the closest sphere ID along the [closed segment](queries.ultra#L72), or −1. Walls are excluded. Starting inside counts even for a zero-length segment. Lower IDs win ties.
- `physics_cast p ax ay az bx by bz radius ignore` sweeps a [sphere with clearance](queries.ultra#L90) against the current body positions. Pass the owner’s ID to skip it or −1 to include all bodies. Radius accepts 0 through 1,000,000. Both invalid inputs and misses return −1.

## Drive a world

Import `UltraEngine/runtime/play/physics`. Create links with `physics_links world p` and call `physics_bind links body entity` for each root. Use `physics_tick links` for one step and sync, or batch several calls to `physics_step_indexed` before `physics_sync links`. Finish other edits before `world_update world`. [Rotation and child transforms](../runtime/play/physics.ultra#L63) stay under caller control.

Bindings keep the entity generation so a [reused slot](../runtime/play/physics.ultra#L93) cannot inherit motion. Sync drops stale and parented handles. Explicitly release a link with `physics_unbind links body`. The sphere remains active in either case.
