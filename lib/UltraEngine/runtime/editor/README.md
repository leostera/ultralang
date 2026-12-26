# Scene editing

`UltraEngine/runtime/editor` records reversible changes to one world. Use the same operations behind an inspector, a hierarchy view or a scripted editing tool.

```ultra
use UltraEngine/runtime/editor

test move_lamp
  scene = world_create 4
  desk = world_spawn scene 0
  shelf = world_spawn scene 0
  lamp = world_spawn scene desk
  book = world_spawn scene desk
  edits = editor_create scene 32
  assert_eq (editor_transform edits lamp 20 60 0 1024 0 0) 1
  assert_eq (editor_mesh edits lamp 9) 1
  assert_eq (editor_reparent edits lamp shelf) 1
  assert_eq (editor_undo edits) 1
  assert_eq (world_first scene desk) lamp
  assert_eq (world_next scene lamp) book
  assert_eq (editor_redo edits) 1
  world_update scene
  assert_eq (world_first scene shelf) lamp
end
```

## Commands

- `editor_transform edits id x y z yaw pitch roll` sets all six local channels. For a drag, keep the preview in the tool and submit the final transform once on release.
- `editor_mesh edits id key` binds a mesh key. Pass `WORLD_NO_MESH` to clear it.
- `editor_reparent edits id parent` moves a subtree to a new parent while preserving local coordinates. Pass zero to detach.
- `editor_place edits id parent next` inserts before a sibling, including moves within one list. Zero for `next` means last. Undo restores the original sibling position.

A change returns one. Invalid, cyclic or unchanged requests return zero with the undo and redo lists intact. Call `world_update` once after a batch of changes. To save an edited subtree, use [prefab capture](../../world/prefab/README.md).

## History and conflicts

The editor reserves a fixed number of commands at construction, clamped to 0 through 65,535. Zero disables editing. Writes, undo and redo require no new allocations. A full history drops its oldest command on the next edit. A successful edit after undo replaces the redo branch.

`edits.cursor` counts applied commands. `edits.count - edits.cursor` counts retained redo commands. `editor_undo` and `editor_redo` return zero at the end of the available history or when a stored edit conflicts with the live world. They leave the cursor and scene unchanged on failure.

Each command checks the original entity generation and the property it is replacing. A transform also checks its parent. Hierarchy edits check the parent and next sibling and validate the desired insertion point. A removed or reused handle cannot redirect a command to another object. If external changes invalidate a command, restore the expected state or call `editor_reset edits` to clear both lists while keeping the scene.

## Save the current transforms

Import [the snapshot module](snapshot/lib.ultra) and allocate `snapshot_create w` once. `snapshot_save s w` returns the number of bytes to copy from `s.data`. A zero means no snapshot was produced. To load, copy at most `s.capacity` bytes into that buffer and call `snapshot_apply s w length` with the actual length. Check for a return of 1 before calling `editor_reset` and `world_update`. A failed load leaves local transforms and history intact.

UESN version 1 stores a little-endian eight-byte header and 22 bytes per live entity. Each record has a parent row, mesh key and six local channels in the range −30,000 through 30,000. It verifies traversal shape and mesh keys before applying any changes. Identical siblings correspond by traversal order. A snapshot cannot create a new hierarchy. Use [prefabs](../../world/prefab/) to instantiate new objects.
