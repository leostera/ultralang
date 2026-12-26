# Prefabs

`UltraEngine/world/prefab` copies a subtree into a portable asset. Place it under different parents in the same world or load it into a new one. Each copy has independent entity handles, local transforms and mesh keys. The receiving renderer supplies the meshes for those keys.

```ultra
use UltraEngine/world/prefab

test place_beacon
  source = world_create 2
  pole = world_spawn source 0
  lamp = world_spawn source pole
  world_set_position source lamp 0 120 0
  world_set_mesh source lamp 4
  beacon = prefab_capture source pole
  size = prefab_size beacon
  data = ptr_cast(u8, buf_alloc size)
  assert_eq (prefab_write beacon data size) size
  asset = prefab_load data size

  scene = world_create 5
  deck = world_spawn scene 0
  left = prefab_instance asset scene deck
  right = prefab_instance asset scene deck
  world_set_position scene left (-40) 0 0
  world_set_position scene right 40 0 0
  world_update scene
  light = world_first scene right
  pose = world_pose scene light
  assert_eq pose.x 40
  assert_eq pose.y 120
  assert_eq (world_mesh scene light) 4
end
```

## Capture and place

`prefab_capture w root` takes a live entity, including its local pose relative to its current parent. Capture reads the latest local edits directly. It needs no `world_update`. To capture multiple objects together, group them under one root. An invalid root returns zero.

`prefab_instance asset w parent` appends the subtree and returns its new root. Use parent zero to add a scene root. The operation checks the full asset, parent generation and free slots before spawning anything. Failure returns zero and leaves the world unchanged. Instancing uses no allocations. Update world poses before drawing.

## File format

UPFB version 1 stores little-endian integers. The 8-byte header holds four ASCII bytes `UPFB`, a 16-bit version and an unsigned 16-bit node count from 1 through 65,535. Each 58-byte record contains an unsigned 16-bit depth followed by seven signed 64-bit values in this order.

| Offset | Value |
| --- | --- |
| 0 | Depth in preorder |
| 2 | Mesh key, −1 for none |
| 10, 18, 26 | Local X, Y, Z |
| 34, 42, 50 | Local yaw, pitch, roll in 4,096 units per turn |

Only the root has depth zero. Each following record can descend by at most one level. A decrease closes subtrees. Sibling order follows file order. No pointers, entity IDs or cached matrices are serialized.

`prefab_valid data size` checks the exact byte count, version, shape and mesh key domain without allocating. `prefab_load data size` validates before copying into independent storage and returns zero on failure. Treat `asset.data` and `asset.count` as read-only. Write to a separate buffer of `prefab_size asset` bytes. `prefab_write` returns the number of bytes written, or zero without modifying a short destination.
