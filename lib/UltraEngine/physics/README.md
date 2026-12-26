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
| `physics_step p` | Advances one tick without allocating and returns the new tick number. Read positions from `p.x[id]`, `p.y[id]` and `p.z[id]`. |

[Bounds and velocity setters](bodies.ultra#L112) return 1 on success and 0 on rejection. Set `p.gravity` in units per tick squared, negative for downward acceleration. It defaults to zero. Restitution `p.bounce` ranges from 0 to 1024 and defaults to 512.

The [solver](step.ultra#L236) sweeps to each impact, then continues through the remaining time. A tick rounds final positions and velocities to integers, so small motions can disappear. Avoid spawning overlapping bodies. Two separation passes can leave crowded scenes interpenetrating. Each impact search checks all pairs. At [64 + body count impacts](step.ultra#L272), the tick still advances but `p.clipped` becomes 1 and the remaining movement is discarded.

## Query contacts

- `physics_overlap p a b` includes touching spheres. `physics_limits p id` returns a bitmask combining the six [wall flags](queries.ultra#L3).
- `physics_ray p ax ay az bx by bz` returns the closest sphere ID along the [closed segment](queries.ultra#L65), or −1. Walls are excluded. Starting inside counts even for a zero-length segment. Lower IDs win ties.

## Drive a world

Import `UltraEngine/runtime/play/physics`. Create links with `physics_links world p` and call `physics_bind links body entity` for each root. Use `physics_tick links` for one step and sync, or batch several steps before `physics_sync links`. Finish other edits before `world_update world`. [Rotation and child transforms](../runtime/play/physics.ultra#L63) stay under caller control.

Bindings keep the entity generation so a [reused slot](../runtime/play/physics.ultra#L93) cannot inherit motion. Sync drops stale and parented handles. Explicitly release a link with `physics_unbind links body`. The sphere remains active in either case.
