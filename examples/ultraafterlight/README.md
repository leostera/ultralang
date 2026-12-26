# UltraAfterlight

A courier banks past a ringed planet, crosses a broken orbital gate and accelerates into the light. Drag to scrub the ten-second film. Release to resume. The three camera shots sample one flight path, with cuts on frames 180 and 360.

The default 960 × 540 view favors responsive playback. Choose **4K** to play or scrub the current shot at 3840 × 2160 with the [WebGL2 camera](../../docs/rfds/RFD0046-live-flight-rendering.md). **Watch 4K60** opens a separate recording. If the GPU camera is unavailable, the software fallback can take several ticks per draw. The player advances the clock in fixed 1/60 second steps and draws the most recent pose. **Save PNG** always renders the current shot at 4K without advancing time.

Ultra builds the ringed planet, dust lanes, rotating gate, fractured rocks and courier procedurally. Each hull section carries its center and taper in the material tag. The lighting pass uses that shape to recover a smooth surface normal for each visible pixel. It shades the canopy, painted metal and turbine housings separately.

To keep scrubbing responsive, adjacent faces share projected vertices. The renderer keeps their original 3D positions for lighting and for triangles that cross the camera’s near plane. It also skips gate sections outside the camera’s field of view and stops each exhaust sample where its contribution rounds to zero. These shortcuts work at both resolutions.

The renderer reconstructs positions from reciprocal depth and transforms them back into the courier’s local coordinates. Panel seams, rivets and wear therefore stay attached to the ship as it rolls. Each engine draws a tapered plume along its thrust axis, testing each sample against scene depth. Antialiasing reuses the material buffer before the camera diffuses highlights. Both resolutions share the same sky, poses and flight tracks.

## Capture all 600 frames at 4K

For Studio on Apple silicon, [build the native QuickTime capture](../../bench/showcases/README.md#native-movie-sources). It writes a 4K60 source movie directly from the native Ultra executable.

From the repository root, choose fresh output paths and stream the Ultra framebuffer to a video encoder.

```sh
ultrac build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib examples/ultraafterlight/main.ultra -o afterlight.wasm
node examples/ultraafterlight/capture.mjs afterlight.wasm | ffmpeg -f rawvideo -pixel_format rgba -video_size 3840x2160 -framerate 60 -i - -c:v libx264 -crf 15 -pix_fmt yuv420p -movflags +faststart afterlight.mp4
```

The capture bridge requests a fresh 4K view. Each call to `web_seek` samples one frame by index. Frame zero is black, and seeking wraps in either direction. The sequence is silent.
