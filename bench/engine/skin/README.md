# Skeletal replay benchmark

[Ultra source](main.ultra) builds a torus and a capped cylinder with 3,266 shared vertices and 6,336 triangles. Two joints influence every vertex. A 60-frame loop samples an eased child transform, skins the original vertices, validates the triangles and updates the mesh bounds. Each frame also rebuilds the smooth device buffers, clears and draws a 160 × 90 software viewport, checks the cylinder’s picking tag and hashes the image.

This measures the combined CPU workload. It excludes setup, compilation, GPU upload, hardware drawing and presentation. The small viewport keeps most of the work in geometry processing.

## Reproduce

From the repository root, use the verified compiler and [native confinement](../../../tools/ultraboot/ci/README.md). Supply the confined launchers as `ULTRAC` and `NATIVE`. Set `TMPDIR` to an authorized scratch directory. The timing harness requires Node.

```sh
export ULTRA_LIB_PATH="$PWD/lib"
out=$(mktemp -d "$TMPDIR/skin.XXXXXX")
"$ULTRAC" build --native --strip --deny-legacy-ptrs --lib-dir lib bench/engine/skin -o "$out/native"
"$NATIVE" "$out/native" > "$out/native.txt"
"$ULTRAC" build --native --target wasm --strip --deny-legacy-ptrs --lib-dir lib bench/engine/skin -o "$out/scene.wasm"
node bench/engine/skin/run.mjs "$out/scene.wasm" "$out/native.txt" > "$out/results.json"
cat "$out/results.json"
```

The [timing harness](run.mjs) initializes one Wasm scene and replays it twice to warm up. It then times eight 60-frame loops. Every loop must match native digest 1868200745 and keep linear memory at the original byte count. The Ultra test also checks the second replay on the same scene.

## Recorded run

On an Apple M1 Ultra with Node v26.13.0, the median loop took 58.56 ms, or **0.976 ms per frame**. This is the median of loop averages. Individual frames were not timed. The [raw measurements](results.json) include both warmups, all eight elapsed wall times in milliseconds and the unchanged Wasm memory size.
