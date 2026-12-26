# Streaming district

This benchmark follows a moving camera across a grid of prefabs with 16 nodes per block. A 13 × 13 square is visible to the game, with a one-block warm border. Each loaded block instantiates from one of eight resident prefab assets. The host never reads a file in the timed loop. Every frame combines streaming, transforms, draw preparation, the camera pass and a 2048 × 2048 light pass.

The [raw samples](results.json) compare a shared draw list to separate camera and light lists on an Apple M1 Ultra, Chrome 159, ANGLE Metal. The first mode to run alternates so that both modes take turns paying for residency changes. The comparison checks the exact same live scene at every tick. A one-pixel synchronous read completes each timed draw. Full-frame comparisons run outside the timing interval.

| 1280 × 720, 48 measured pairs after 8 warmup pairs | Shared | Filtered |
| --- | ---: | ---: |
| Median camera instances | 2,704 | 663 |
| Median camera triangles | 288,132 | 69,456 |
| Median light triangles | 286,104 | 26,700 |
| Median bytes submitted | 173,312 | 57,728 |
| Median Ultra preparation | 0.2 ms | 0.5 ms |
| Median wall time | 1.9 ms | 2.0 ms |
| 95th percentile wall time | 2.6 ms | 3.5 ms |

Every measured frame matched in RGBA and picking ID at all 921,600 pixels. The run loaded 596 cells and evicted 402. The filter reduces triangle and upload volume. For these small meshes the added CPU cost outweighed the draw savings. Choose the shared path by default and measure both paths for expensive scenes. The numbers exclude display composition, input latency and external asset I/O.

With Chrome, Playwright, and a verified compiler in native confinement, use a fresh output directory. Set `PLAYWRIGHT_MODULE` to the installed Playwright directory if needed.

```sh
out=$(mktemp -d "$TMPDIR/district.XXXXXX")
"$ULTRAC" build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib bench/engine/city/main.ultra -o "$out/city.wasm"
node bench/engine/city/run.mjs "$out/city.wasm" > "$out/results.json"
```
