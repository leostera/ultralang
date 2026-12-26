# UltraEngine scene benchmark

This benchmark asks how much time an indexed scene saves while producing the same image and pick results. The frame code is [Ultra](scene.ultra). [Node](run.mjs) times an import-free WebAssembly build and checks the output. The second harness measures [WebGL2](gpu.mjs) in Chrome using the same Wasm file.

The [Observatory workload](foundry/) measures retained, textured geometry and dynamic shadows. Separate benchmarks cover [skinning](skin/) and [indexed collision checks](physics/). Each includes source, host details and recorded samples.

## Reproduce

From a clean checkout with the verified compiler and Node 26 on PATH, use a fresh output directory. The native executable should run in the project's [native confinement](../../tools/ultraboot/ci/README.md).

```sh
export ULTRA_LIB_PATH="$PWD/lib"
out=$(mktemp -d)
ultrac build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib bench/engine/scene.ultra -o "$out/scene.wasm"
ultrac build --native --strip --deny-legacy-ptrs --lib-dir lib bench/engine/scene.ultra -o "$out/native"
"$out/native" > "$out/native.csv"
node bench/engine/run.mjs "$out/scene.wasm" "$out/native.csv" > "$out/results.json"
```

Omitting the CSV runs only the two Wasm paths. The report marks that run with `nativeVerified: false`. Use `ultra build bench/engine/scene.ultra --target all -o "$out/bench"` to check cross-compilation separately.

## Workload

A moving camera sees 48 rotating instances of a 490-vertex mesh with 972 triangles each. The immediate path sends all 46,656 faces through `model_tri`. The indexed path rejects offscreen instances, reuses projected vertices and walks covered spans. These changes are measured together. On average the indexed path submitted 37,301 faces at 720p and 37,220 at 4K in the recorded run.

Each path uses its own Wasm instance. Order alternates every frame. Timings include transform edits, world update, camera setup, color and depth and ID clears, and opaque unlit drawing. Texture sampling, lighting, simulation, antialiasing, bloom and presentation are excluded. Each resolution has eight warmup and 48 timed poses per path.

Outside the timed section, the harness checks that linear memory did not grow and compares every byte of color, reciprocal depth and picking IDs across both paths. The native run additionally supplies eight 720p replay rows with face counts and frame digests. Any discrepancy fails the run.

## Software results

Apple M1 Ultra, macOS arm64, Node v26.13.0. Values are in milliseconds per frame. CPU time is for the calling thread. Wall time includes scheduling delays. [Raw samples, machine load and Wasm SHA-256](results.json) accompany this run.

| Resolution | Path | CPU median | CPU p95 | Wall median | Wall p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| 1280 × 720 | Immediate | 21.40 | 25.22 | 21.90 | 38.23 |
| 1280 × 720 | Indexed | 10.75 | 11.61 | 10.76 | 13.93 |
| 3840 × 2160 | Immediate | 133.79 | 149.36 | 134.65 | 152.83 |
| 3840 × 2160 | Indexed | 67.24 | 75.87 | 67.52 | 107.79 |

The ratio of median CPU times was 1.99× at both resolutions. A 60 Hz display has 16.67 ms for a complete frame. The software draw alone exceeds that budget at 4K. The result applies to this geometry, visibility pattern and host. Measure textured scenes and end-to-end frame delivery separately before predicting game performance.

## GPU results

Use a local Chrome installation and Playwright. If Playwright is outside the module search path, set `PLAYWRIGHT_MODULE` to its absolute package directory.

```sh
node bench/engine/gpu.mjs "$out/scene.wasm" > "$out/gpu-results.json"
```

Chrome 159, ANGLE Metal, same Apple M1 Ultra and Wasm SHA-256 as the software run. The [browser bridge](webgl2.mjs) uploads the stream, binds the position, color and integer picking ID and issues one draw. Its shaders forward attributes unchanged. The harness synchronizes every frame by reading a pixel. The completed time includes the Ultra packet, upload, clears, hardware rasterization and readback. GPU timer queries measure the device interval separately when supported. The screen blit and browser compositor are outside the timed section.

| Resolution | Packet median | Device median | Completed median | Completed p95 |
| --- | ---: | ---: | ---: | ---: |
| 1280 × 720 | 1.0 ms | 0.16 ms | 2.0 ms | 2.9 ms |
| 3840 × 2160 | 1.0 ms | 0.33 ms | 2.1 ms | 3.2 ms |

The device path uses hardware rasterization and a 24-bit depth attachment. The CPU truncates interpolated reciprocal depth to integers. Edge ownership and close depth ties can differ. After timing, the harness replays ticks 24, 96 and 165 in both renderers and reads both complete attachments. It fails above 0.15% color or 0.01% ID disagreement, relative to the union of covered pixels. It also checks public picking and presentation to a half-size canvas.

- At 720p the worst color difference was 0.067%. All entity IDs matched.
- At 4K the worst color difference was 0.028%. Three IDs differed at tick 24 among 4,250,431 covered pixels. The other two frames matched every ID.

[Raw device samples and per-frame comparisons](gpu-results.json) include the browser, renderer name and verification results. Both runs exercise the same untextured, unlit scene. Separate runtimes and clocks make a direct device-to-Node speed ratio misleading. These measurements exclude gameplay, material sampling and display pacing.
