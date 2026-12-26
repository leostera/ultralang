# UltraAfterlight

A courier banks past a ringed planet, crosses an orbital gate and accelerates into the light. The three shots share one ten-second flight path. Drag across the image to scrub. Let go to continue.

Ultra generates the sky, mesh geometry, flight, camera, glow, depth and pixels. The web player requests a 640 × 360 surface and steps at 60 Hz. Frame 0 is black. The ship enters from the right in the first shot. The camera cuts at frames 180 and 360. Scrubbing does not advance the flight between samples.

## Capture at 1280 × 720

With the repository root as your working directory and an empty output directory, build the Wasm module and stream its 600 frames to an encoder.

```sh
ultrac build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib examples/ultraafterlight/main.ultra -o afterlight.wasm
node examples/ultraafterlight/capture.mjs afterlight.wasm | ffmpeg -f rawvideo -pixel_format rgba -video_size 1280x720 -framerate 60 -i - -c:v libx264 -crf 15 -pix_fmt yuv420p -movflags +faststart afterlight.mp4
```

The capture bridge calls `web_open(2)` once on a fresh instance. This doubles both dimensions before rasterization. `web_seek` samples a frame by index and wraps in either direction. The sequence has no audio track.
