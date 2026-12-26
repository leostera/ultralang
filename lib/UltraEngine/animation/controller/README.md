# Playing skeletal clips

Build clips on a single rig and register them before starting playback. The controller writes the live local channels and world poses on that rig. After each simulation step, call `skin_update` once per attached [skin](../../runtime/play/skin/) to refresh its mesh.

This triangle slides 32 units, then returns to its rest pose. The first two ticks move it eight units because the target is halfway through its motion at half weight.

```ultra
use UltraEngine/animation/controller
use UltraEngine/runtime/play/skin

test controller_skin_demo
  rig = skeleton_create 1
  root = skeleton_joint rig (-1) 0 0 0 0 0 0
  model = mesh_create 3 1
  mesh_vertex model (-8) (-8) 0
  mesh_vertex model 8 (-8) 0
  mesh_vertex model 0 8 0
  mesh_face model 0 1 2 0xefa456 73
  skin = skin_create rig model
  for i in 0..3
    skin_weight skin i root 1
  end

  rest = skeleton_clip rig 8
  slide = skeleton_clip rig 4
  motion = skeleton_track slide root 2
  skeleton_key motion 0 0 0 0 0 0 0 TRACK_LINEAR
  skeleton_key motion 4 32 0 0 0 0 0 TRACK_HOLD

  c = controller_create rig 2
  idle = controller_state c rest 1
  moving = controller_state c slide 0
  controller_on c idle 1 moving 4
  controller_on c moving CONTROLLER_END idle 2
  controller_play c idle
  controller_send c 1
  controller_step c 2
  skin_update skin
  assert_eq skin.mesh.xyz[0] 0
  controller_step c 2
  skin_update skin
  assert_eq c.state idle
  assert_eq skin.mesh.xyz[0] 24
  controller_step c 2
  skin_update skin
  assert_eq skin.mesh.xyz[0] (-8)
end
```

## Timing and interruptions

- `controller_create rig capacity` accepts a populated rig and 1–256 states. It seals the skeleton and reserves a transition table and one pose capture. Playback allocates nothing. Give each independently animated character its own rig and keep the registered clips unchanged.
- `controller_state c clip looping` returns a zero-based ID or −1. Use 1 to repeat frames in `[0, duration)` or 0 to hold the final frame at `duration`. A terminal one-shot sets `c.finished` even if a fade is still running.
- `controller_on c from event to ticks` defines one transition per state and event. Send events 1–31 with `controller_send c event`. Reserve `CONTROLLER_END` for automatic transitions out of one-shots. These edges cannot form cycles, so one large step processes at most one completion per registered state. External events can loop freely.
- `controller_play c state` cuts to frame zero. `controller_fade c state ticks` directly starts a transition, bypassing the event table. Fade durations range from 0 (cut) to 2,147,483,647 ticks. The first play or fade starts immediately and closes registration.
- `controller_step c ticks` advances by a nonnegative integer in the clip's time units. Both clips advance during a fade. The target owns events from the start, with `c.state`, `c.frame` and linear `c.weight` (0–1024) describing its progress. An interruption freezes the visible local transforms as the new source. Rotation blends use the shorter arc on each axis.

Creation returns zero on invalid input. Transition registration and playback commands return 1 on success or 0 on rejection, including unhandled events. See the [playback tests](lib.ultra) for interruption, wraparound and completion cases.
