# Drawing an indexed world

A world owns transforms and integer mesh keys. A render pass maps keys to geometry and materials. Two cameras can render the same world at different detail levels without changing any entities.

```ultra
use UltraEngine

test indexed_box
  w = world_create 1
  id = world_spawn w 0
  world_set w id 0 0 480 0 0 0
  world_set_mesh w id 0
  mesh = mesh_create 8 12
  assert_eq (mesh_box mesh 0 0 0 60 60 60 0xda8f32 0) 1
  pass = render_create 1 8
  assert_eq (render_bind pass 0 mesh 140) 1
  pixels = ptr_cast(u32, buf_alloc (640*360*4))
  view = scene_create pixels 640 360
  scene_begin view 0 0 0 0 0 0 360
  assert_eq (render_world pass view w) 1
  assert_eq (scene_pick view 320 180) id
end
```

## Setup

- Allocate one pass per concurrent view. The first argument to `render_create` is the number of resource slots. The second is the maximum vertex count of any one mesh, including proxies. Scratch storage for the two vertex arrays is 48 bytes per vertex. A pass reuses that memory for every instance.
- `render_bind pass key mesh gloss` borrows the mesh. Keep it alive and within the vertex budget while bound. Pass −1 for unlit face colors or 0 through 256 for gloss. Configure `pass.light` with `light_set`. Rebinding a slot drops its paint and detail threshold.
- For a textured mesh, use `paint_create texture vertex_count level`, then `paint_uv paint index u v` per vertex and `render_paint pass key paint`. Duplicate vertices at UV seams. Each axis repeats every 65,536 units. Select a prepared mip level explicitly. The sampler filters four texels and the pass draws opaque surfaces. Keep texture and paint alive. See [texture sampling](../material/).
- Use `render_lod pass key proxy distance` to switch when the entity origin reaches that depth along the camera's forward axis. The proxy uses its own face colors. Check the return value of every binding call. A zero means the binding failed.

## Drawing

Begin the camera with `scene_begin` or `sequence_view`. This clears depth and IDs. Fill the color buffer or draw the background. Call `render_world` once per view. It updates the hierarchy, skips entities without mesh keys, rejects meshes outside the camera and projects shared vertices once per instance. Clipped faces carry their UVs through each cut. Depth, color and entity ID are written together. Read `scene_pick` before reusing the ID buffer for postprocessing.

`render_world` returns the number of submitted instances. Counters reset each call.

| Field | Meaning |
| --- | --- |
| `drawn` | Instances submitted, including fully occluded geometry |
| `rejected` | Instances rejected by the visibility test |
| `missing` | Entities requesting unbound or out-of-range slots |
| `proxies` | Proxy selections before visibility testing |
| `vertices`, `faces` | Submitted source counts before clipping |
| `fallback` | Faces sent to the clipping path |

Use [the camera-cut test](../../runtime/play/lib.ultra) for an end-to-end scene. [The benchmark](../../../../bench/engine/) compares the immediate and indexed paths. The older `scene_tri` path clamps extreme projections. Use the indexed path for large faces near the eye, where clipping against the projection guard planes matters.

## Submit to a GPU

Use `gpu_create width height max_faces` to allocate an opaque triangle stream and a camera with no software attachments. Both dimensions must be between 1 and 16,384. The face budget is 1 through 1,048,576 **after clipping**. A clipped input face can generate several output triangles. Check the device's maximum renderbuffer size too.

1. Use `scene_begin stream.camera` with the same camera arguments as the software view, or pass that camera to `sequence_view`.
2. Call `gpu_world stream pass world`. A nonnegative result counts vertices, including zero for an empty draw. Upload exactly `count * 20` bytes at `stream.words`. They remain valid until the stream is reused.
3. On −1, discard the draw and inspect `stream.error`. Increase storage for `GPU_FULL`, supply the missing binding for `GPU_MISSING`, or rerun the scene in a software view for `GPU_TEXTURE`. The GPU stream supports flat colors and per-face lighting. Texture sampling, software wireframes and postprocessing require a software view.

The camera's dimensions are set during projection only. Never read its pixel buffers. The device owns color, depth and entity IDs. Vertices contain little-endian fields in this order.

| Byte offset | Data |
| ---: | --- |
| 0 | Three float32 coordinates in normalized device space with W equal to one |
| 12 | Four normalized RGBA bytes |
| 16 | Signed 32-bit entity handle |

Use a depth clear of zero and a strict greater-than test. Target row zero represents the top of the picture. This keeps horizontal edges consistent between renderers. Flip Y only on display. Use a signed integer attachment cleared to −1 for picking.

The [WebGL2 bridge](../../../../bench/engine/webgl2.mjs) takes a dedicated, non-multisampled WebGL2 context. Create it with `createWebGL2(gl, width, height, clearRGBA)` using byte colors. Call `draw(packet)` with a Uint8Array over the live Wasm bytes. Call `pick(x, y)` with top-left target coordinates, `present()` to scale to the canvas, and `dispose()` before replacing the adapter. Picking reads back synchronously. Use [the browser harness](../../../../bench/engine/gpu.mjs) for a complete example.
