# Particle emitters

A pool simulates 3D points at 60 ticks per second. One emitter can produce a continuous stream and immediate bursts at the same time. Simulation and scene synchronization reuse their setup storage.

## A fountain of sparks

This example binds one small mesh to every slot. The device receives one batch containing the visible instances. In an application, run the simulation once per fixed tick and synchronize once before drawing each frame.

```ultra
use UltraEngine/effects
use UltraEngine/render/device

fn spark_fountain () effects(alloc)
  p = particles_create 128 441
  particles_origin p 0 8 400
  particles_velocity p 0 130 0 48
  particles_lifetime p 36 84
  particles_forces p 12 (-320) 0 4
  particles_floor p 0 600
  particles_rate p 48

  spark = mesh_create 8 12
  mesh_box spark 0 0 0 1 3 1 0xff9236 0
  material = device_mesh spark 0 0
  device_surface material 40 640 1800 0
  device = device_create 1 128
  device_bind device 0 material
  world = world_create 128
  links = particles_attach world p 0 0
  particles_spin links 17 7 51

  particles_burst p 24
  for frame in 0..180
    particles_tick p
    visible = particles_sync links
    if (device_frame device world 640 360) != visible; return -1; end
  end
  return device.count
```

The example builds device instance data. The host presents it through the [resident device renderer](../render/device/README.md). The effects module itself needs only core and world.

## Control time and motion

- `particles_create capacity seed` accepts 1–65,535 slots and uses the low 32 bits of the seed. Invalid capacity returns 0. The default emitter is stationary at the origin, has a 60-tick lifetime and emits only on request.
- `particles_origin p x y z` and `particles_velocity p vx vy vz spread` affect future births. Velocity is in units per second. Each axis gets an independent integer offset from −spread to +spread.
- `particles_lifetime p min max` chooses an inclusive lifetime from 1–36,000 ticks. A particle born at tick T with lifetime N is visible from T through T + N − 1.
- `particles_forces p ax ay az drag` applies acceleration in units per second squared to all live particles. Use negative Y for gravity. Each tick adds acceleration to velocity, removes a fraction of velocity given by drag divided by 1,024 and advances position.
- `particles_floor p y bounce` enables a horizontal floor. Restitution 0 stops downward motion, 1,024 preserves impact speed and −1 disables collisions. A rebound too small to overcome the next gravity step settles on the floor.
- Coordinates, launch speed components, acceleration components and spread are bounded in magnitude by 1,048,576. Spread must be nonnegative. Drag ranges from 0 through 1,024. Configuration functions return 1 on success and 0 on invalid input.

## Emit and replay

`particles_burst p amount` returns the number born immediately, or −1 for an invalid count. `particles_rate p count` requests births per second, up to 60 times pool capacity. Setting the rate to zero clears fractional credit and leaves live particles alone.

`particles_tick p` expires old particles, advances survivors and emits newly due particles. It returns the active count. Excess births are dropped without replacing live particles or advancing the random stream. Counters include `p.ticks`, `p.born`, `p.dropped` and `p.impacts`.

Use `particles_slot p i` with indices from zero to `p.count-1` to visit only active slots. Slot order can change on death. `particles_age p slot` returns −1 for inactive slots. Raw positions in `p.x`, `p.y` and `p.z` store 3,600 subdivisions per unit. Use `particles_units p.x[slot]` to round once for display. Raw velocities store 60 subdivisions per unit per second.

`particles_reset p seed` clears live slots, counters and fractional credit while retaining configuration. Repeat the same setup and event sequence with the same seed to reproduce births, trajectories and slot assignment.

## World ownership

`particles_attach world pool parent mesh_key` reserves one node per slot. Use parent 0 for roots. A parent makes positions and forces local to that parent. Failure returns 0. `particles_spin links yaw pitch roll` sets angle increments per tick in units of 1/4,096 turn.

`particles_sync links` publishes the live poses, assigns mesh −1 to inactive slots and returns the visible count. Call `world_update` before reading the resulting poses directly. Device submission already does this. `particles_entity links slot` returns the current handle or 0.

A deleted, recycled or reparented node is skipped and counted in `links.stale`. Use `particles_repair links slot` to request a replacement before the next sync. It returns the new handle or 0. `particles_detach links` releases the owned nodes and rejects teardown if it would also delete an application-owned child. A released binding returns −1 from sync.
