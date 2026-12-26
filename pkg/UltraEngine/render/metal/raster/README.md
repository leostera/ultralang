# Metal raster passes

Import `UltraEngine/render/metal/raster` for a native Metal render encoder. Use the same `MetalCtx` and command buffer for compute and raster passes. End the previous encoder before drawing. The caller owns the frame's autorelease pool, commits the command buffer and checks for completion.

## Depth-tested triangles

Build a pipeline once from an existing Metal library. The vertex shader reads its buffers directly using `vertex_id` and `instance_id`. Both shader stages have independent buffer vectors. Element `i` binds to `buffer(i)` at byte offset zero. Pass zero for an unused slot or an empty stage.

```ultra
r = raster_open ctx library "mesh" "shade" width height RASTER_RGBA16_FLOAT
if r == 0; return 0; end
ok = raster_encode r cb vertex_buffers fragment_buffers indices index_count instances
```

Use an unsigned 32-bit index buffer or pass zero for consecutive vertex IDs. In either case the count must be a positive multiple of three. Each call starts a new triangle list, clears color to transparent black and depth to one, and retains the nearest fragment using a strict less-than depth test.

The result is available to a later encoder as `r.color` and `r.depth`. Both textures are private to the GPU. The color formats are `RASTER_RGBA8`, `RASTER_BGRA8`, `RASTER_RGBA16_FLOAT` and `RASTER_RG32_UINT`. Match the fragment output type to the format. Depth is a 32-bit float.

## Presentation

```ultra
output = raster_open_drawable ctx library "cover" "resolve"
if output == 0; return 0; end
ok = raster_drawable output cb drawable_texture 0 fragment_buffers
```

This pipeline draws a single full-screen triangle to a BGRA8 unorm texture. The vertex function must cover the whole viewport and the fragment function must write every covered pixel. There is no depth attachment. A framebuffer-only drawable is sufficient. The host schedules presentation.

Both encoding functions return one on success. Reuse the pass on one encoding thread and call `raster_close` before closing the context. The inline GPU test in [lib.ultra](lib.ultra) demonstrates indexed instancing, occlusion and direct texture reads by a compute encoder.
