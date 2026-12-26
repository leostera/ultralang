# RFD 0051 · Native 4K scene rendering

## Goal

Keep the simulation at 60 Hz and shade one sample for every pixel of a 3840 × 2160 surface, including in live play. The existing encounters work as a pair of reference scenes. Vesper has extensive layered lighting and moving debris. Ashfall has detailed articulated geometry, moving fabric and fire. The stage timings at [9bd4e864](https://github.com/leostera/ultralang/issues/122#issuecomment-8099090593) pointed to the cost of the scene itself. The final shutter and grain pass accounted for about a millisecond. Much of the work in the scene kernel was repeated across neighboring pixels.

This supersedes the default resolution choice in [RFD 0050](RFD0050-live-reconstruction.md). The lower resolution option remains available explicitly with `--scaled`.

## Decision

Use the [portable plan](../../pkg/UltraEngine/render/metal/plan.ultra) to specify resource sizes, initialization and per-frame dispatches. Keep shader construction portable. Native clients opt into [the Metal backend](../../pkg/UltraEngine/render/metal/native.ultra) which owns reusable bindings and pipeline states and borrows its caller's Metal context. The portable package root has no dependency on the platform FFI.

A serial compute encoder runs the scheduled passes in order on one command buffer. Buffers 0–4 carry current and previous frame parameters, the offline output, packed color and velocity, then the two history slots. At native resolution each history slot is a four-byte placeholder and no history samples are used. Scene-specific buffers start at index 5. Initialization uses a separate command buffer and finishes before the first frame.

- [Vesper](../../bench/showcases/native/fps/metal.ultra) caches procedural noise lattice values with a direct evaluation fallback, computes debris once per tick, and splits actors and foundry intersections from material and light evaluation.
- [Ashfall](../../bench/showcases/native/rpg/pose.ultra) prepares static and moving shapes outside the pixel loop. It bins their projected bounds into 16 × 16 tiles. Pixels test candidates in source order, preserving depth ties. Surface data feeds the lighting and effects pass.
- Both games use full-resolution surface buffers. Compressed normal and material fields can introduce small numerical differences. The analytic shape tests preserve their silhouette detail. Multiple samples per pixel take the continuous shading path for each tap so they retain subpixel coverage.

[Hardware rasterization](../../pkg/UltraEngine/render/metal/raster/) supports depth-tested triangles, indexed draws and instances. Live game presentation uses a covering triangle. For native shading the fragment shader reads the color and velocity at its pixel, applies the directional shutter and grain and writes the drawable. For scaled rendering the last compute pass also produces temporal history. Offline rendering uses the same exposure function through a compute kernel and waits before reading pixels. Movie encoding rotates the output slot only after its previous worker finishes.

## Timing and verification

The interactive loop keeps separate CPU and submitted parameter blocks. Each submission waits for completion before overwriting the submitted block. GPU work can overlap the next simulation step. The window initializes its layer and warms the first pose offscreen before starting the game clock. Setup and drain times are recorded separately. Display size and refresh rate remain properties of the host.

For each [native game](../../bench/showcases/native/) use `--profile 3840` for the 300-tick offscreen measurement, then `--trace-ms 10000` to exercise actual presentation. Inspect both the GPU duration and the presentation timestamps. Missing timestamps stay zero, and the loop reports skipped submissions. Compare stills from the same tick at one sample per pixel. Check shadows, silhouettes, reflections, emission, motion and UI, including the nova and the muzzle flash. Also exercise the scaled path and offline 4×, 8× and 16× exports. A movie file's playback rate is independent of the GPU's ability to present live frames.
