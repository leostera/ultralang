# RFD 0046 · Live 4K flight cameras

**Implemented for UltraRift and UltraAfterlight, 2026-12-26**

## Decision

A 60 Hz camera has 16.67 ms per frame. In [#119](https://github.com/leostera/ultralang/issues/119), a single simulation tick plus a software 4K draw and Canvas upload took 378.8 ms at p95 in UltraRift and 174.2 ms in UltraAfterlight on an M1 Ultra. Advancing the clock more often preserved speed but left large gaps between pictures.

Keep one simulation and two ways to draw its current pose. UltraEngine can now record the triangles that reach its rasterizer. Ultra still handles projection, near clipping, visibility, material selection and lights. Its shader graph emits the GPU programs. A WebGL2 bridge binds the buffers, runs those programs and presents the image. The original software cameras remain available for preview, offline capture, PNGs and fallback.

## Frame contract

- [SceneStream](../../pkg/UltraEngine/render/stream/) owns bounded, reusable storage. A recording camera allocates no 4K software color or depth image. Each draw resets the lists without advancing time.
- The Wasm32 packet starts with 16 signed 32-bit words followed by 64 parameter words. Its version, dimensions, array offsets, element counts and borrowed image descriptors describe one draw. Use typed pointers on native hosts. Consume the packet before the next draw and refresh views after Wasm memory growth.
- Each vertex carries pixel coordinates, reciprocal depth, packed color and a signed material tag. Rift allows 131,072 triangles and Afterlight allows 40,960. Each camera can add up to 4,096 eight-word light instances. Overflow invalidates the whole packet so the host can redraw the same pose in software.
- [The bridge](../../sites/ultra.leostera.dev/assets/flight-gpu.js) keeps buffers across frames, uploads static sky and grain once per texture and streams changed geometry, light lists and the cockpit overlay. It clears depth to zero and accepts greater reciprocal depths. It releases GPU resources when the camera closes.

## Image and timing

Geometry, depth, material tags, scene shading and final color use 3840 × 2160 targets. Only the soft bloom maps (240 × 135), optional shafts (161 × 91) and logical instruments use smaller grids. There is no pixel readback during live playback. The browser copies the rendered surface into the visible canvas. Input stays in the simulation's preview coordinates. The film can seek and the player can steer in either mode.

The GPU and software images need not match byte for byte. Verify the GPU drawing buffer size, changing visible content, repeated poses, input and loss of graphics context. The [replay](../../bench/showcases/realtime.mjs) measures one tick per animation callback over the flight and separately waits for a GPU fence after each draw. Neither measure establishes that a physical display showed every frame. Report hardware, sample count and missed 60 Hz slots with the results.
