# RFD 0055 · Reducing GPU work at native 4K

## Decision

Keep the [browser and native scene contract](RFD0053-browser-games.md). At 3840 × 2160, reduce repeated shading work without changing the camera, simulation rate, particle count, motion blur, pixel grid or sample count. Share two operations between the Metal and WebGPU emitters. Keep the bounds that depend on a particular scene in the game.

## Value noise

The [material library](../../pkg/UltraEngine/render/material/noise.ultra) caches the four corner hashes of each cell. The old 2048² table occupied 64 MiB. A 768² table uses 9 MiB. The hash and interpolation outside the table stay the same. Test bounds before converting large projected coordinates to integers.

For four octaves, accept the fast path when both input coordinates have absolute value below 33. The highest frequency then stays below 33 × 11.6 = 382.8, within the range from −384 through 383 after flooring. Other inputs test each octave independently. Only call the unchecked helper for bounded domains. In [Vesper](../../bench/showcases/native/fps/metal.ultra) the largest input there is the sun shaft coordinate. A unit direction bounds its magnitude by 17 × √(1 + 0.63²), below 21. The time term stays below 2.7 over 900 ticks.

Keep the two geometry passes separate. Combining them increased GPU time on the M1 Ultra. Avoid evaluating smoke outside its maximum radius and shafts at zero intensity. Retain exponential light tails. For repeated structures, check the ray segment in both Z directions, including rays near the edges of a wide view.

## Soft shadows

[UltraEngine lighting](../../pkg/UltraEngine/render/lighting/tiles.ultra) tests a tile against the whole widening shadow of a caster. Expand the projected radius by the tile's world-space half diagonal and include the maximum possible growth over the tile. Keep an exact per-pixel visibility test for each surviving caster.

[Ashfall](../../bench/showcases/native/rpg/pose.ultra) uses the existing bin pass and stores four lamp masks in the spare upper halves of two geometry summaries. Each lamp has a byte for up to seven enemies. The hero is evaluated separately. Iterate the bits in ascending order to preserve multiplication order. Keep direct evaluation for supersampled film frames.

## Verification

Use the [benchmark instructions](../../bench/showcases/native/README.md#measure-gpu-time-and-compare-images). Collect repeated timings with the original command boundaries. Use split passes to identify costs and separate readback runs for image comparisons. Record the reference assets, per-frame errors and simulation ticks. A GPU timestamp alone cannot establish that a frame reached the display within 16.67 ms.

Track [native frame pacing](https://github.com/leostera/ultralang/issues/122) separately from [ray bounds](https://github.com/leostera/ultralang/issues/130).
