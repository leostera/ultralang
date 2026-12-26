# Indexed meshes

Build a mesh once and draw it from different poses. Reserve one scratch buffer for the largest mesh drawn in sequence. A concurrent draw needs its own scratch, pose and scene.

```ultra
use UltraEngine/render/mesh

fn mesh_demo (view:Scene3D) effects(read,write,alloc,trap)
  model = mesh_create 512 1024
  if !(mesh_sphere model 0 0 0 120 32 16 0x40a0cf 31); return 0; end
  if !(mesh_box model 20 30 0 130 10 10 0xa40f14 11); return 0; end
  pose = pose_create
  scratch = mesh_scratch 512
  pose_set pose 0 0 320 380 190 52
  return mesh_draw view pose model scratch
```

## Build

- `mesh_create vertices faces` accepts 3–262,144 vertices and 1–524,288 triangles. Invalid sizes produce a zero-capacity mesh. `mesh_clear` empties it and retains storage.
- `mesh_vertex m x y z` returns a zero-based index or −1. Each integer coordinate must lie within ±1,048,576. The local bounds cover all vertices, including unreferenced ones.
- `mesh_face m a b c rgb tag` appends one nondegenerate triangle. `mesh_material m index rgb tag` replaces one face's material. Both return 1 on success or 0 on failure. Colors use `0xRRGGBB`. Tags are signed 32-bit integers. Picking reserves −1 for background.
- `mesh_box m x y z hx hy hz rgb tag` takes a center and positive half extents. It adds eight vertices and twelve triangles.
- `mesh_sphere m x y z radius segments rings rgb tag` takes 3–1,024 longitude segments and 2–512 latitude intervals. With `n = (rings-1)*segments`, it adds `n+2` vertices and `2*n` triangles. The poles and seams share indices. Increase the radius or reduce subdivisions if integer rounding collapses a face.
- Both builders use outward winding and append atomically. Failure returns 0 and preserves the previous geometry and bounds. Read the packed `xyz` and `indices` triples and per-face `colors` and `tags` via the mesh. Use the builder functions to modify them.

## Draw

`mesh_visible view pose model` projects conservative bounds. A zero result skips the object. A positive result still needs per-triangle clipping and depth tests. It uses the pose and camera projection registers as scratch.

`mesh_draw view pose model scratch` returns the submitted face count, zero for an empty or rejected object, or −1 if the scratch capacity is too small. It restores the scene tag. It uses the same clipper, depth and picking buffers as `scene_tri`.

Each draw resets `scratch.culled` (whole-object rejection), `transformed` (shared vertices), `submitted` (source faces) and `triangles` (raster submissions after clipping, including occluded triangles). Neither visibility nor drawing allocates memory.

## Turn a profile around the Y axis

Import `UltraEngine/render/mesh/revolve` for [torus and cylinder generation](revolve/lib.ultra). Both calls append to an existing mesh and return 1 on success. They leave prior geometry and bounds intact on rejection.

- `mesh_torus m x y z radius tube segments sides rgb tag` uses `segments * sides` vertices and twice as many faces. It joins both seams. The major radius must exceed the tube radius.
- `mesh_cylinder m x y z radius half_height segments rgb tag` reserves `4 * segments + 2` vertices and `4 * segments` faces. Its cap rings are separate from its smooth side.

Positions are integer world units. A small radius with too many segments can collapse two vertices or turn a face inward. Both cases reject the build. Increase the modeling scale or reduce the subdivision count.
