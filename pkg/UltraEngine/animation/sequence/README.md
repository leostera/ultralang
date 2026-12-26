# Sequence

Use `UltraEngine/animation/sequence` to animate a hierarchy at an integer frame. A shot selects a camera entity. Its pose comes from the same hierarchy as the objects in the shot.

```ultra
use UltraEngine/animation/sequence

test follow_the_ship
  w = world_create 3
  ship = world_spawn w 0
  wide = world_spawn w 0
  chase = world_spawn w ship
  world_set_position w chase 0 40 (-100)

  s = sequence_create w 120 1 2
  move = sequence_bind s ship 2
  sequence_key move 0 0 0 0 0 0 0 TRACK_LINEAR
  sequence_key move 120 0 0 600 0 0 0 TRACK_HOLD
  sequence_cut s 0 wide
  sequence_cut s 60 chase

  sequence_seek s 60
  p = world_pose w (sequence_camera s)
  assert_eq p.z 200
  sequence_step s (-1)
  assert_eq (sequence_camera s) wide
end
```

## Author a shot

`sequence_create world duration actors cuts` reserves a transport, binding list and cut track. Use `sequence_bind sequence entity keys` to allocate a motion with room for that many transform keys. A duplicate writer, stale entity, nonpositive key count or full binding list returns zero.

Add keys in increasing frame order. Each key stores local X, Y, Z, yaw, pitch, roll and the interpolation toward the next key. Use `TRACK_HOLD`, `TRACK_LINEAR` or `TRACK_EASE`. An angle of 4,096 units is a complete turn. A key at the duration can supply the endpoint for a loop.

Add cuts in increasing frame order strictly before the duration. A cut is active on its frame. Zero clears the camera. Before the first cut or after the selected camera is removed, `sequence_camera` returns zero.

## Play or scrub

`sequence_seek s frame` and `sequence_step s delta` return the wrapped frame. Both apply all live motions before updating the hierarchy. Bindings with no keys leave the entity alone. Stale bindings are ignored and can be replaced by a new binding.

Read `s.changed` for the number of poses recomputed and `s.clock.wraps` for signed loop crossings during the last step. Seeking clears the wrap count. Neither operation allocates memory.
