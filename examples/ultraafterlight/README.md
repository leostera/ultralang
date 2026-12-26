# UltraAfterlight

A courier banks past a ringed planet, crosses a broken orbital gate and accelerates into the light. Drag to scrub the ten-second film. Release to resume. The three camera shots sample one flight path, with cuts on frames 180 and 360.

The default 960 × 540 view favors responsive playback. Choose **4K** for a 3840 × 2160 rendering of the current shot. A software render at this size can take several simulation ticks. The player advances the clock in fixed 1/60 second steps and draws the most recent pose. **Save PNG** always renders the current shot at 4K without advancing time.

Ultra builds the sky, rotating gate, fractured rocks and courier. A directional light shades the transformed geometry. A second pass uses reciprocal depth and surface tags to add dust, shadows and seams. Antialiasing borrows the finished tag buffer before the camera diffuses highlights. Both resolutions reuse the same sky, poses and flight tracks.

## Capture all 600 frames at 4K

From the repository root, choose fresh output paths and stream the Ultra framebuffer to a video encoder.

```sh
ultrac build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib examples/ultraafterlight/main.ultra -o afterlight.wasm
node examples/ultraafterlight/capture.mjs afterlight.wasm | ffmpeg -f rawvideo -pixel_format rgba -video_size 3840x2160 -framerate 60 -i - -c:v libx264 -crf 15 -pix_fmt yuv420p -movflags +faststart afterlight.mp4
```

The capture bridge requests a fresh 4K view. Each call to `web_seek` samples one frame by index. Frame zero is black, and seeking wraps in either direction. The sequence is silent.
