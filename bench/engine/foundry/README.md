# Observatory

An editable armillary sphere with 801 mesh instances. [Ultra](main.ultra) builds [the instrument and its textures](observatory.ultra), samples the shot and emits the device programs. Browser modules bind WebGL2, schedule frames and handle UI and local files.

## Build and open

Use a verified Ultra compiler and a fresh output directory in its [native confinement](../../../tools/ultraboot/ci/README.md). From the repository root, set `ULTRAC` to the compiler launcher and `TMPDIR` to writable scratch space.

```sh
export ULTRA_LIB_PATH="$PWD/lib"
out=$(mktemp -d "$TMPDIR/foundry.XXXXXX")
"$ULTRAC" build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib bench/engine/foundry/main.ultra -o "$out/foundry.wasm"
node bench/engine/foundry/pack.mjs "$out/foundry.wasm" "$out/Observatory.html"
```

Open the resulting HTML in a hardware-accelerated browser with WebGL2. It runs offline. The checked-in `viewer.html` is the input template.

- Drag to orbit and scroll to zoom. Pause on any frame or step with the arrow keys.
- Click a part to select its world handle. Change its local position or heading and use Undo or Redo. The carrier nodes animate independently of edits to their children.
- Save pose downloads a UESN file. Open pose restores transforms to a matching hierarchy and clears the old edit history. Malformed or mismatched files leave the scene intact. The timeline continues to drive the animated parents. Camera and light settings stay in the viewer.
- Move the light or disable shadows to see how the same objects respond. The resolution selector changes the actual render targets.

## Measure

With Chrome and Playwright installed, run the following command. Set `PLAYWRIGHT_MODULE` to the package directory if needed.

```sh
node bench/engine/foundry/run.mjs "$out/foundry.wasm" > "$out/results.json"
```

[Results](results.json) on an Apple M1 Ultra, Chrome 159 over ANGLE Metal. Each resolution uses eight warmup frames including the first draw, followed by 48 timed samples. The geometry contains 149,904 source triangles per camera pass. Twenty-four resource groups draw in the camera pass and 21 in a 2048 × 2048 directional shadow map.

| Resolution | Ultra preparation p50 | Device query p50 | Completed p50 | Completed p95 |
| --- | ---: | ---: | ---: | ---: |
| 1280 × 720 | 0.1 ms | 0.46 ms | 1.2 ms | 2.0 ms |
| 3840 × 2160 | 0.1 ms | 0.87 ms | 1.7 ms | 2.8 ms |

The first 4K draw took 9.2 ms and uploaded 5,229,484 bytes. Each measured draw reused all 24 meshes and sent 51,520 bytes of instance and uniform data. Byte counts cover explicit API payloads. Driver overhead, internal mip generation and the initial fallback texel are excluded. Wall time includes Wasm updates, binding, both render passes and a synchronous one-pixel read. Shader compilation, initial asset creation, full-frame verification, final blit and display scheduling are outside the interval. This benchmark does not establish a sustained display frame rate.

At 4K, disabling shadows changed 625,524 colors and zero picking IDs. Moving the selected globe changed 409,646 colors and 147,985 IDs. Undo and redo restored their respective attachments byte for byte. The benchmark also checks animation, memory stability, half-size presentation and loss and recreation of the graphics context.

The [earlier stream benchmark](../README.md) has different geometry and materials. Use these figures as a baseline for subsequent changes to this scene.

## Capture a loop

The shot samples a 16-second orbit at 30 frames per second. It is silent. With a Chrome build that supports WebCodecs H.264 at 3840 × 2160 and FFmpeg with the `setts` bitstream filter, use the same `out` directory as above.

```sh
node bench/engine/foundry/capture.mjs "$out/foundry.wasm" > "$out/shot.h264"
ffmpeg -r 30 -i "$out/shot.h264" -c:v copy -bsf:v 'setts=pts=N:dts=N:duration=1:time_base=1/30' -video_track_timescale 30000 -movflags +faststart "$out/Observatory.mp4"
ffprobe -v error -show_entries stream=width,height,nb_frames,r_frame_rate,duration "$out/Observatory.mp4"
```

The capture uses a 4096 × 4096 shadow map. The host checks the timestamps and frame count before returning success. The muxer supplies the 30 Hz clock explicitly because raw Annex B timing varies across encoders. Check for 480 frames, 30/1 fps and a 16-second duration.
