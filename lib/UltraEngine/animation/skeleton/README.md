# Skeletal animation

Use one skeleton per independently animated actor. Define joints in parent-first order. Each joint stores a rest transform in its parent’s frame and a separate current transform. The composed pose is in model space, ready for attachments or [CPU skinning](../../runtime/play/skin/README.md).

```ultra
use UltraEngine/animation/skeleton

fn forearm_pose (frame, weight) -> Pose effects(alloc,trap)
  rig = skeleton_create 2
  elbow = skeleton_joint rig (-1) 0 0 0 0 0 0
  wrist = skeleton_joint rig elbow 32 0 0 0 0 0
  idle = skeleton_clip rig 24
  bend = skeleton_clip rig 24
  arm = skeleton_track bend elbow 2
  skeleton_key arm 0 0 0 0 0 0 0 TRACK_EASE
  skeleton_key arm 24 0 0 0 0 0 1024 TRACK_HOLD
  if !(skeleton_blend idle 0 bend frame weight); return 0; end
  return skeleton_pose rig wrist
```

At frame 24, weight 0 leaves the wrist at (32, 0, 0). Weight 1024 turns the forearm a quarter turn and puts the wrist at (0, 32, 0). In a loop, allocate the skeleton, clips and keys once and call only the blend and pose lookup each frame.

## Authoring

- `skeleton_create capacity` accepts 1–256 joints. `skeleton_joint rig parent x y z yaw pitch roll` appends a joint and returns its zero-based index. Pass −1 for a root. A failed append returns −1. Parent chains are limited to 64 joints and each local translation component to ±1,048,576. One turn is 4,096 angle units.
- The first clip or skin seals the joint hierarchy. `skeleton_clip rig duration` takes a positive duration. `skeleton_track clip joint capacity` reserves up to 65,536 keys for a joint. Supply at most one track per joint per clip.
- `skeleton_key` takes a track, frame, absolute local transform and curve. Frames must strictly increase from within the interval 0 through duration. The curve controls travel to the next key. Use `TRACK_HOLD`, `TRACK_LINEAR` or `TRACK_EASE`. Unkeyed joints retain their rest locals.

## Playback

- `skeleton_sample clip frame` supports direct seeks, including reverse playback. Each track holds its first or last value beyond its key range. Explicit rotation keys can describe multiple turns.
- `skeleton_blend a frame_a b frame_b weight` crossfades two samples on the same rig with weight 0–1,024. It blends translations and takes the shorter arc on each local Euler axis before composing the hierarchy.
- `skeleton_local rig joint x y z yaw pitch roll` sets an absolute local transform for procedural animation. Batch edits and call `skeleton_update rig` once to compose. `skeleton_rest rig` restores and composes all rest transforms.
- `skeleton_pose rig joint` returns a borrowed pose. Sampling updates it in place. Treat transforms and track arrays as read-only. Constructors and pose lookups return 0 on failure. Edits, sampling and blending return 1 on success or 0 on failure.
