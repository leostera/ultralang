# RFD 0047 · Native 4K movie export

**Implemented on Apple silicon, 2026-12-26**

## Scope

[UltraStudio](../../pkg/UltraStudio/) compiles directly to arm64. The scene editor uses UltraEngine and Metal. The film editor uses Ultra, AVFoundation, Core Graphics and CoreText. Both produce Photo JPEG QuickTime movies through the same native writer. The [flight capture tools](../../bench/showcases/native/) link the example code into native executables so film production can run with no browser, JavaScript, Wasm or external encoder.

## Image and clock

Keep 1080p as the default. The 4K option sets physical output to 3840 × 2160. Scene movies render eight seconds at 30 or 60 fps from the same 240-tick project. At 60 fps the second sample of each tick uses a 128/256 offset. A draft samples the exposure center once per pixel. Final retains the previous 16-sample fixed camera and 48-sample lens integration with HDR resolve. Still images of a scene always use final quality.

A film keeps its 30 Hz edit clock and 1,600 stereo PCM samples per tick at 48 kHz. A 2× backing store preserves the 1920 × 1080 design space while drawing titles and decoding pictures at full resolution. Source detail is limited by the original clip. A 60 fps source contributes every other frame at normal speed. Three independent AVFoundation requests can decode ahead within a 4K clip. Seeks and source changes drain those requests before reuse. One thread draws into the composition surface.

## Ownership

The [movie queue](../../pkg/UltraStudio/movie/queue.ultra) rotates up to four shared Metal color targets. Only the producer writes the shot parameters, depth, HDR and the movie file. Each worker owns a completed target until joined. For a film, the compositor copies the final image into one of three reusable buffers before drawing the next picture. Each worker owns its ImageIO destination, provider and autorelease pool. Worker creation failure falls back to inline compression.

Join and append in frame order. On cancellation or failure, join outstanding jobs and release their images before closing the encoder. Restore the viewport target and invalidate picking. A sibling staging file is renamed only after writing and verifying the final index. Video and audio choose 32-bit or 64-bit offsets independently. Each individual media atom and the final index must fit a 32-bit atom length.

## Verification

Run the native Studio tests, then time the [documented commands](../../pkg/UltraStudio/README.md) from process launch through exit. Inspect the actual dimensions, timestamps, sample counts and decoded motion. Compare a short timeline against a serial encode. Exercise a cut, a trim, an overlay, a fade and the end of the sound track. A movie's playback rate alone says nothing about render speed. Report draft, final, flight capture and film export separately.

## Color on reimport

The Photo JPEG sample description carries a QuickTime `colr` atom. Its `nclc` values specify BT.709 primaries, the sRGB transfer function and a BT.601 matrix (1, 13, 6). This keeps the display values stable when a game capture or a rendered shot returns to the timeline. In the [neutral ramp test](https://github.com/leostera/ultralang/issues/123), untagged video moved a gray level of 120 to 131 during import. The tagged track reproduced all 16 steps. This metadata applies to new native movie writes. Existing untagged clips keep their original interpretation.
