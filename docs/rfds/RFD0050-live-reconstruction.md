# RFD 0050 · Live game rendering at 4K

## Budget and output

The [native encounters](../../bench/showcases/native/) have 16.67 ms for each 60 Hz step, draw and presentation. Before this change, the one-sample 3840 × 2160 offscreen benchmark on an M1 Ultra measured 51.48 ms per frame for Vesper and 85.52 ms for Ashfall. The simulation averaged under 6 µs per tick. [Issue 122](https://github.com/leostera/ultralang/issues/122) tracks full-resolution shading separately from reconstructed output.

Keep the simulation deterministic and the drawable at 3840 × 2160. Budget the first pass separately for each game. A resizable window presents the image on the available monitor. Choose native shading explicitly for offline rendering or measurement. Recorded input and the live game use the same rendering code. Actual presentation depends on the display and GPU.

## Two passes

The first pass shades the geometry and particles. Each sample has a display color and a half-precision two-component motion vector. In the shared parameter buffer, words 0–511 describe the current tick, the next 512 describe the preceding tick. The velocity convention is current normalized screen position minus previous position. Each encounter supplies its own motion function. The camera and actor transforms approximate the motion of objects, so transparency, occlusions and untracked secondary animation can produce errors.

The second pass runs at display resolution. A nine-phase jitter pattern moves the sample sites when reconstructing. Reproject the last sharp image, bound it against the current neighborhood and lower its influence when the colors disagree. Alternate two private history buffers. Never reuse history on a cut, restart or nonconsecutive tick. Integrate the shutter along the local velocity using the current color image, with a cap on large turns. Keep motion blur and film grain out of history. Full-size shading skips jitter and history but retains the shutter. A direct full-resolution still advances the simulation through the previous tick so that its shutter matches the same frame in a movie.

## Presentation and proof

The display and compute passes share a Metal command queue. The output slot stays fixed during play. Movie capture may rotate that slot without rotating the history pair. The Metal presentation path validates texture size and checks command completion. The bitmap fallback has a different cost. Only the windowed run can measure presentation. Track simulation ticks, submissions, GPU completions and observed presentations separately. Compare the first and last observed presentation timestamps over a long replay. Use the per-frame profile to check throughput and repeated inputs, and decode native exports to check cadence and image content.
