# UMSH mesh bytes

Import `UltraEngine/assets/mesh` to save or restore a triangle mesh. The codec uses caller-provided byte ranges. Supply the actual size and keep these buffers separate from the mesh arrays.

```ultra
use UltraEngine/assets/mesh

fn roundtrip (model:Mesh) -> Mesh effects(read,write,alloc)
  size = mesh_asset_size model
  if size == 0; return 0; end
  data = ptr_cast(u8, buf_alloc size)
  if (mesh_asset_write model data size) != size; return 0; end
  return mesh_asset_load data size
```

- `mesh_asset_write model dst capacity` returns bytes written, or 0 without modifying the destination on failure.
- `mesh_asset_valid src length` returns 1 for a valid asset. `mesh_asset_vertices` and `mesh_asset_faces` take the same arguments and return the validated counts. Each scans the whole asset. All three return 0 for invalid input.
- `mesh_asset_load src length` validates before allocation and returns an independent mesh or 0.
- `mesh_asset_read model src length` reuses existing storage. It returns 1 on success. Invalid input or insufficient capacity returns 0 and leaves the model unchanged.

## Version 1

All integers use little-endian byte order. Signed fields use two's complement. There is no alignment padding.

| Offset | Size | Value |
| --- | --- | --- |
| 0 | 4 | ASCII `UMSH` |
| 4 | 4 | Unsigned version 1 |
| 8 | 4 | Unsigned vertex count V, 3–262,144 |
| 12 | 4 | Unsigned face count F, 1–524,288 |
| 16 | 9V | Signed 24-bit X, Y and Z per vertex within ±1,048,576 |
| 16 + 9V | F × (3W + 7) | Face records in draw order |

Each face contains three zero-based unsigned vertex indices of width W, one byte each of red, green and blue, then a signed 32-bit picking tag. W is 1 for up to 256 vertices, 2 for up to 65,536 vertices, and 3 otherwise. Indices must reference existing vertices and span a triangle with nonzero area.

The byte count must match the header exactly. Decoding rebuilds local bounds and preserves vertex order, triangle order, winding and materials. The file contains no runtime pointers, capacities, transforms or camera data.
