# RFD 0049 · Sampling fine detail in native movies

## Decision

Use two paths for two different sources of flicker. The [game captures](../../bench/showcases/native/) can sample several points inside a pixel while keeping the simulation fixed. The [Studio camera](../../pkg/UltraEngine/render/metal/camera.ultra) already samples a lens and shutter. It uses the spread of those samples to estimate which pixels need help from their neighbors.

## Game capture

The [Metal generator](../../pkg/UltraEngine/render/metal/sampling.ultra) takes a function of the frame parameters, integer pixel and offset in pixel units. The function returns display RGB after tone mapping. A fixed pattern visits each horizontal and vertical stratum once. Its centroid stays at the pixel center. The 16-point pattern also covers every cell of a 4 × 4 grid. The same offsets on every frame make a static edge reproducible. One sample bypasses the averaging step.

Decode the display transfer function before averaging, then encode and quantize once. This approximates the light emitted by the display. It cannot recover clipped highlights. A half-covered white edge against black should read as 188 in an eight-bit sRGB channel. A Metal test checks this on a 13 × 7 output with a partial thread group. All samples write one pixel through one dispatch. No full-resolution scratch images or changes to the simulation clock are required.

## Studio camera

Final shots retain linear HDR color and track variance across their lens samples. A bounded 5 × 5 neighborhood can smooth noisy highlights without averaging equally across hard edges. The resolve uses the current frame only, so jumping straight to a shot in Studio produces the same result as a sequential render. The cost is extra work for the final pass, and fine out-of-focus texture can soften. The draft path keeps its single sample.

## Review

Keep the [six-shot edit](../../bench/showcases/native/reel.ultra) at 600 frames. Compare game ticks at fixed resolution and input across all sample counts. A 16-sample image is a useful comparison point, with its own residual error. Inspect the motion at playback speed as well. For inline scenes, save and reopen the project and compare pixels at the same frame. Keep interactive timing, offline throughput and presentation frame rate separate.
