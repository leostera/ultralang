# Studio projects

[Meridian](meridian.ultra) animates a brass astrolabe. [Circuit](circuit.ultra) is a playable maze built entirely from editable primitives. Both are ordinary documents.

```ultra
use UltraEngine/runtime/editor/document

test edit_a_key
  d = document_create
  document_meridian d
  document_seek d 15
  gem = document_object d d.selected
  old_y = gem.y
  document_begin d
  gem.y += 6
  document_commit d
  assert_eq (document_has_key d d.selected 15) 1
  document_undo d
  assert_eq gem.y old_y
end
```

## Editing

A document has 32 slots. `document_add d kind` and `document_duplicate d id` select and return a slot, or −1 on failure. `document_delete d id` releases a slot. `document_object d id` returns zero for an invalid or empty slot. Deleted slots can be reused. Reacquire the object after structural changes.

Call `document_begin d` before a drag or direct property change. Finish with `document_commit d` or `document_cancel d`. Commands join an open transaction or create their own. Invalid edits roll back. Undo and redo restore the project, frame, selection and revision token. Compare `d.revision` to the last saved token to detect edits. The history retains 32 changes and discards redo only on a new change.

| Property | Range and meaning |
| --- | --- |
| `name` | 1–31 printable ASCII bytes for each object and project |
| `x, y, z` | integer world units from −4096 to 4096, Y up |
| `yaw, pitch, roll` | 4096 units per turn, signed 16-bit angles, larger edits wrap on commit |
| `size` | 1–1024, box or plane half extent, sphere or crystal radius, torus major radius, cylinder radius |
| `minor` | 1–1024, torus tube radius or cylinder half height |
| `rgb, metal, glow` | 0xRRGGBB, metal and glow from 0 to 255 |
| `role` | 0 Scenery, 1 Player, 2 Wall, 3 Pickup, 4 Goal |

Use `document_seek d frame` outside edits for frames 0–239 at 30 fps. `document_key d id` captures all numeric properties except kind and role. Subsequent edits update or insert the current key. Sampling interpolates across the loop seam, using short angular arcs and separate RGB channels. `document_unkey d id` resamples from remaining keys or leaves the last pose static.

## Playtest

Create `g = play_create`, then call `play_start g d` and render `g.scene`. The copy starts at the authored frame. A valid level requires one player, a clear spawn and at least one goal. Call `play_step g dx dz` at 60 Hz. Map A/D or left/right to −1/+1 X and S/W or down/up to −1/+1 Z, using zero for released axes. Collect every pickup and touch a goal to set `g.won`. Call `play_reset g` to restart or `play_stop g` to return to the untouched authoring document.

Gameplay uses the XZ plane. The player moves as a disc in one-unit steps. Boxes and planes use yawed square footprints, cylinders use projected capsules, and other shapes use their outer radii. Gameplay bodies use the pose at launch. Scenery tracks keep playing. Treat the playtest scene and its reset buffer as read-only.

## Files

Choose **Globe** in the Meshes shelf for a planet surface. **Sphere** stays a plain sphere at every radius and camera setting. Both use the same radius controls. When Studio opens an older project named `Atlas`, it upgrades the sphere named `Globe` to the explicit globe kind. The next save preserves that choice through renaming, duplication and animation.

`document_save d` returns the byte length to write from `d.data`, or zero on failure. For a **.uestudio** file, check the input fits `d.capacity` before copying into this buffer, then call `document_load d length`. Invalid input leaves the project and history intact. Successful loads reset undo history.

[Version 1](project.ultra) stores little-endian 32-bit words with a UESD header, sorted slot records, bounded names and sparse animation rows. A static object has one row with frame code zero. Animation rows use one-based frame codes. Each document reserves about 13 MiB up front for the maximum project and undo history. No allocation is required during editing or play.

The [executable tests](lib.ultra) cover full capacity, rejected files, undo rollover, animation at the loop seam and a complete Circuit playthrough.
