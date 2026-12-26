# Scene hierarchy

Use `UltraEngine/world/scene` to keep objects attached to moving parents. A world stores rigid poses and optional mesh keys. It has no rendering dependency.

```ultra
use UltraEngine/world/scene

test moving_beacon
  w = world_create 16
  ship = world_spawn w 0
  beacon = world_spawn w ship
  world_set_mesh w beacon 42
  world_set w ship 100 50 0 1024 0 0
  world_set w beacon 0 0 20 0 0 0
  assert_eq (world_update w) 2
  lamp = world_pose w beacon
  assert_eq lamp.x 120
  assert_eq lamp.y 50
  assert_eq (world_update w) 0
end
```

## Update and draw

1. Create a world once. Capacity is clamped to 0 through 65,535. The constructor reserves every slot, pose and traversal buffer. Later operations require no allocation.
2. Pass zero to `world_spawn` for a root or a valid handle for a child. A zero result means the parent is invalid or the pool has no free slots.
3. Set local translation and yaw, pitch and roll with `world_set`. Use `world_set_position w id x y z` to move an object while preserving its rotation. One full turn is 4,096 units. Call `world_update` after changes and before reading poses. It returns the number of poses recomputed. Moving a parent updates its descendants. An unchanged frame takes constant time.
4. Walk positions `0..w.count` with `world_at w i`. Parents precede their children, and siblings retain insertion order. Structural edits invalidate positions. For direct children start at `world_first w parent` and follow `world_next w id` until zero. Pass parent zero for the roots.
5. Read `world_mesh w id` to look up a nonnegative mesh key in your asset table. The value `WORLD_NO_MESH` (−1) allows a node to act as a joint or a camera mount. Read `world_pose w id` for the object's cached pose. The pose belongs to the world. Keep the handle across updates and borrow the pose for drawing. Invalid handles return zero for a pose and −1 for a mesh.

## Edit a running scene

`world_parent w id` gives the parent handle or zero for a root. `world_attach w id parent` moves a subtree to the end of the new parent's children. `world_detach w id` makes the subtree a root. Both preserve local coordinates, so the object's world position can change. Reattaching to the same parent preserves order. Invalid handles and cycles return zero without changing the scene.

Use `world_attach_before w id parent next` to choose the insertion position, even within one sibling list. Pass a different child of the target parent as `next`, or zero to move to the end. Pass zero for `parent` to order roots.

`world_despawn w id` removes the entire subtree. Detach children first to keep them. A handle belongs to one world and fits in a positive signed 32-bit picking tag. Use `world_valid w id` on stored selections. Each reused slot advances its generation, and a slot retires before the generation could wrap.

Structural edits rebuild the traversal list once on the next `world_at` or `world_update`. Traversal, invalidation and subtree removal use iterative walks suitable for deep hierarchies.
