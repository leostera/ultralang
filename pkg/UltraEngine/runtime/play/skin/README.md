# Linear blend skinning

Bind an indexed mesh to a [skeleton](../../../animation/skeleton/README.md), set joint weights and update the mesh after sampling the animation. The renderer can keep the same mesh handle as the model moves.

```ultra
use UltraEngine/runtime/play/skin

fn skin_demo () effects(io,state)
  model = mesh_create 3 1
  mesh_vertex model (-8) (-8) 0
  mesh_vertex model 8 (-8) 0
  mesh_vertex model 0 8 0
  mesh_face model 0 1 2 0xefa456 73
  rig = skeleton_create 2
  root = skeleton_joint rig (-1) 0 0 0 0 0 0
  arm = skeleton_joint rig root 0 0 0 0 0 0
  skin = skin_create rig model
  skin_weight skin 0 root 1
  skin_weight skin 1 arm 1
  skin_weight skin 2 root 1
  skin_weight skin 2 arm 1
  clip = skeleton_clip rig 8
  motion = skeleton_track clip arm 2
  skeleton_key motion 0 0 0 0 0 0 0 TRACK_LINEAR
  skeleton_key motion 8 16 0 0 0 0 0 TRACK_HOLD

  view = scene_create (ptr_cast(u32, buf_alloc (64*64*4))) 64 64
  pose = pose_create
  pose_set pose 0 0 32 0 0 0
  scratch = mesh_scratch 3
  for frame in 0..9
    skeleton_sample clip frame
    if !(skin_update skin); return -1; end
    scene_begin view 0 0 0 0 0 0 32
    for i in 0..(64*64)
      view.pixels[i] = 0xff100d0a
    end
    mesh_draw view pose skin.mesh scratch
  end
  return scene_pick view 40 32
```

This returns the triangle’s picking tag, 73. The left corner stays fixed. The right corner moves 16 units and the top corner, equally weighted between both joints, moves eight.

- `skin_create rig model` snapshots the source mesh and its materials. It returns 0 for an empty rig, invalid mesh or unusable bind transform. One rig can drive several skins.
- `skin_weight skin vertex joint weight` sets one relative influence. Each vertex accepts four distinct joints. Weights range from 1 to 1,024. Setting an existing weight to zero removes it. The function returns 1 on success or 0 for invalid input or a full vertex. Unweighted vertices stay at their rest positions.
- `skin_update skin` transforms each original vertex by the current joint poses and inverse bind matrices. It normalizes weights before rounding to integer model coordinates. Successful updates refresh positions and local bounds in `skin.mesh`. Read positions through that handle each frame because its position buffer alternates with staging storage.
- If any vertex exceeds the mesh coordinate limit, any triangle collapses or the transform exceeds the supported numeric range, the update returns 0 and preserves the previous mesh. Keep the output topology fixed. The skin reuses its staging buffers between frames.

The default `skin_update` requires `effects(io,state)`. Use `skin_update_serial skin` for the same validation, positions and bounds on the caller with `effects(write,trap)`.

The default update distributes meshes of at least 8,192 vertices across the engine worker pool in 1,024-vertex blocks. Each block produces a bounding box. Once all positions are ready, meshes with at least 16,384 faces also validate their triangles in parallel. Smaller passes run on the caller. Keep a skin and its rig under one owner during each update.
