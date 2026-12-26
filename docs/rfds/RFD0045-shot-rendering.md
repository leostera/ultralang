# RFD 0045 · Sampling a scene for film

**Implemented subset, 2026-12-26**

## Decision

Preserve the 30 Hz project clock. Let a renderer ask for an object or camera between ticks. An editor seek previously rounded the pose and camera distance before projection. On slow pushes toward a small object this held the image still, then advanced several pixels. Sampling the same integer poses more often repeats those pauses.

The [document sampler](../../pkg/UltraEngine/runtime/editor/document/motion.ultra) reads fractional time in 1/256 ticks without changing the document or its history. It wraps object tracks, follows the shortest rotation and bounds interpolation between neighboring keys. Manual movie exports use linear tracks. Dolly and Macro use monotone cubic interpolation. The [shot encoder](../../pkg/UltraEngine/runtime/editor/shot/) computes each camera pose directly at the requested time. Camera moves have endpoints, so repeating an export can cut at the join.

## Exposure

A 30 fps movie steps by one tick and a 60 fps movie by half a tick. A 180° shutter covers half the output interval, or 1/120 second at 60 fps. Divide this exposure into 16 intervals and evaluate each midpoint. An interval may extend before tick zero. Zero shutter and stills use one instant. The 30 fps film timeline, audio block size and project duration remain unchanged.

The host supplies space for up to 16 snapshots. Each snapshot contains 16 signed 32-bit header words followed by 32 slots of 20 words each. Positions, sizes and camera angles have 12 fractional bits and basis vectors have 20. A turn is 4096 units. Keep the [Metal layout](../../pkg/UltraEngine/render/metal/surface.ultra) synchronized with the encoder. A globe uses sphere intersections and an explicit surface flag. Old Atlas projects upgrade a sphere named Globe on load. That exact legacy name pair is ambiguous.

## Rendering boundary

Ultra builds the poses and the shader source. [Studio](../../pkg/UltraStudio/viewport/) owns native Metal compilation, buffers and dispatch on Apple silicon. The GPU runs Metal Shading Language. The editor uses one or four samples. Final renders use 16 rays per pixel for manual framing or 48 for a moving camera, distributed across the shutter. A second pass diffuses scene-linear half-float highlights before tone mapping and display conversion. Sampling patterns are independent of render order.

The light rig is procedural. A secondary ray can see other scene objects. Glass follows up to nine internal interfaces including refraction, internal reflection and absorption. Contact shadows, distant lens blur and the cloud layer are approximations. The renderer supports the editor primitives and a single bounded reflection path. General triangle-mesh path tracing, recursive global illumination and HDR delivery remain open.

## Verification

The [shot tests](../../pkg/UltraEngine/runtime/editor/shot/) check buffer capacity, positive and negative times, both output rates and the explicit globe tag. The [native workflow test](../../pkg/UltraStudio/workflow.ultra) clicks the controls, checks that a half-tick changes the rendered image, then seeks back and compares every pixel. Verify exports on a Metal host with both camera presets. Expect 240 or 480 frames at 1920 × 1080 and exactly eight seconds.

The browser examples use the separate [software rasterizer](../../pkg/UltraEngine/render/scene/triangles.ultra). Its scanline bounds preserve the original edge tests and depth convention. Compare against the scalar reference before measuring live canvas frame time with the [showcase harness](../../bench/showcases/README.md). Offline movie frame rates say nothing about interactive performance.
