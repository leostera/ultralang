# Retained meshes and instanced drawing

Use [the Observatory program](../../../../bench/engine/foundry/) to see the complete browser path. This module holds geometry on the device across frames. Ultra prepares geometry, instance records, camera and shadow transforms, material programs and entity IDs. A WebGL2 adapter binds the resulting buffers and executes two passes.

```ultra
use UltraEngine/render/device

test two_instruments
  w = world_create 2
  d = device_create 1 2
  m = mesh_create 8 12
  mesh_box m 0 0 0 40 40 40 0xc18746 0
  plain:MeshPaint = 0
  r = device_mesh m plain 0
  assert_eq (device_surface r 900 300 0 1) 1
  assert_eq (device_bind d 0 r) 1
  for i in 0..2
    item = world_spawn w 0
    world_set_mesh w item 0
    world_set w item (i*120-60) 0 480 0 0 0
  end
  scene_begin d.camera 0 0 0 0 0 0 360
  assert_eq (device_frame d w 640 360) 2
  assert_eq d.calls 1
  assert_eq d.faces 24
end
```

## Resource lifetime

Create one device per view. The first capacity counts resource slots. The second counts all renderable entities, including off-camera shadow casters. `device_frame` updates world transforms and groups instances in stable traversal order within each mesh slot. It returns the number of instances. A return of −1 discards every draw range. Inspect `d.error` for a missing binding, invalid viewport or capacity overflow. A visible world can have zero instances.

- `device_mesh m paint smooth` borrows a mesh and optional [paint with vertex UVs](../pipeline/). Keep them alive. Smooth mode 1 shares indices, weights normals by face area and requires a single base color. Use mode 0 for flat geometry with distinct face colors. Duplicate UV seams or hard edges explicitly.
- `device_surface resource metallic roughness emission casts` takes metallic and roughness from 0 to 1024. Emission accepts 0 through 16384. A nonzero cast flag of 1 enables the shadow pass. Changing surface values updates the instance stream without uploading the mesh.
- After changing geometry, UVs or texture bytes, call `device_refresh resource` and check for success. A successful refresh increments its revision. The bridge caches a resource by slot, identity and revision. For a new vertex or face budget, bind a new resource. [Skinned meshes](../../runtime/play/skin/) can refresh a stable allocation each tick.
- Set the camera with `scene_begin d.camera` or `sequence_view`. The camera has no software framebuffer. `device_sun` aims an orthographic shadow cube along local +Z and takes the cube center, half extent, yaw, pitch, intensity and exposure. `device_air` sets display fog color, falloff distances, fog strength, ambient and sky reflection strength. Strengths use 1024 for unity.

## Device boundary

The Wasm32 table stores twelve unsigned words per slot. In order they are vertex address and count, index address and count, texture address and dimensions, revision, resource identity, cast flag, first instance and count. Ignore rows with a zero instance count. Each vertex has eight float32 values for XYZ, normal and UV, then four RGBA bytes. Indices are unsigned 32-bit. The first texture level is a contiguous RGBA image. The bridge builds mip levels and supplies a white texel for untextured draws.

Each 64-byte instance has three float32 affine rows, three float32 surface parameters and a signed world handle. The 48 view floats hold two column-major matrices and four vectors for the eye, sunlight, fog and environment. Native callers access resources through `device_resource`. Only Wasm32 bridges use the address table.

[Ultra's shader generator](shading/) emits GLSL ES 3.00 programs for the WebGL2 target. The fragment program combines albedo, gloss, direct illumination, a filtered depth map, analytic sky light and fog. It uses a GGX distribution, Schlick masking and Fresnel, a filmic curve and an approximate square-law transfer. The result is opaque. Transparent compositing, normal maps, global illumination and HDR output remain open.

## Browser integration

[The adapter](../../../../bench/engine/foundry/webgl2.mjs) needs a dedicated WebGL2 context with antialiasing disabled. Draw into the current canvas size, pick in top-left render-target pixels, then present. A readback can synchronize the GPU. Reserve it for clicks and measurements. The scene uses conventional hardware depth and projected subpixel positions. Differences from the integer software rasterizer are expected at edges.

On context loss, prevent the default event, suspend playback and input, and clear the selection. When the context returns, recreate the adapter against the same Wasm instance. The first draw repopulates every live slot. [The benchmark](../../../../bench/engine/foundry/run.mjs) exercises this recovery when the browser exposes the test extension.
