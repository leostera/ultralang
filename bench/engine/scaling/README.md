# Native CPU scaling

![CPU throughput by lane count](scaling.svg)

[Trials and output checks](results.json) · [Latency and throughput](summary.csv) · [Separate indexed control](indexed.csv) · [Decision and findings](../../../docs/rfds/RFD0052-cpu-jobs.md)

## What the axes mean

A lane is a thread available for work, including the caller. There is no affinity or assumption about which cores the OS schedules. A point is the inverse of the median of three trial means. The band spans the fastest and slowest trial. Each trial uses a fresh process. Test the original engine first and unconfigured selection last. In between, visit all budgets in ascending, descending and alternating low/high order across the three passes.

The CSV pools individual samples for nearest-rank percentiles and maximum. Rates count completed operations and the logical output size of one RGBA frame, XYZ array or integer position/velocity array. These byte rates exclude scratch traffic. The peak counts participating threads in a single dispatch including warm-up. The one-lane code includes the same kernel changes as multicore mode. Use it to isolate scheduling gains. Use stock to measure the whole change.

## Timed operations

- **Surface** alternates two 3840 × 2160 captures. Apply edge antialiasing and bloom at strength 160 with changing grain. Discard two warm-up frames, then measure twelve. Check each full RGBA digest. Metal rendering, display and copying the inputs are outside this measurement.
- **Skin** moves one joint and updates the skeleton, deforms 196,608 vertices with two varying weights each and validates 131,072 faces. Discard four poses, measure 48 and check all XYZ words by digest plus bounds.
- **Physics** runs two 24-tick replays with 512 bodies. Discard the first replay. Check integer motion digests and contact counts at every tick. The default starts with a parallel pair search, then uses a swept index after the first impact. A tick with 64 impacts tests this transition. Examine the maximum as well as the mean. The [indexed control](../physics/) separately checks fractional state and reports time per entire replay.

Timing uses `clock_ns` inside the [same Ultra workload](cases.ultra) for both engines. Dispatch and synchronization are included. Construction, pool startup, hashing, reporting and cleanup are excluded. These are isolated operation costs. The benchmark does not measure game frame rates, process startup or multiple producers.

## Reproduce

Use a clean checkout and the [verified native launchers](../../../tools/ultraboot/ci/README.md) under `WORK`. Node 22+ orchestrates the sweep. Set `ULTRAC_PATH` to the verified S3 compiler behind `uc` so the runner can fingerprint it. Use an unused scratch directory visible to the confined launchers. Record any different machine, compiler or frame hashes when comparing.

```sh
set -eu
export ULTRA_LIB_PATH="$PWD/lib"
export ULTRAC_PATH="$WORK/proof/bootstrap/stages/S3" RUN_NATIVE="$WORK/native"
dest=$(mktemp -d "$WORK/language/scaling.XXXXXX")
base="$dest/stock-tree"
src=bench/engine/scaling
mkdir -p "$base/bench/engine"
git archive 84c906c463e7dd68d0b86ef53fc71b9382ff527b lib pkg/UltraEngine | tar -xf - -C "$base"
cp -R "$src" "$base/bench/engine/"
(cd "$base" && ULTRA_LIB_PATH="$PWD/lib" "$WORK/uc" build --native --strip --deny-legacy-ptrs --lib-dir lib "$src/stock.ultra" -o "$dest/stock")
"$WORK/uc" build --native --strip --deny-legacy-ptrs --lib-dir lib "$src/main.ultra" -o "$dest/current"
```

On Apple silicon, follow the [native game replay instructions](../../showcases/native/) at the stock revision. Capture `shooter --4k --frame 118` to `$dest/vesper.png` and `dungeon --4k --frame 157` to `$dest/ashfall.png` with default single sampling. Bring those two PNGs to any other host for CPU testing.

```sh
for f in vesper ashfall
do
  ffmpeg -nostdin -hide_banner -loglevel error -threads 1 -i "$dest/$f.png" -frames:v 1 -pix_fmt rgba -f rawvideo "$dest/$f.rgba"
done
node "$src/run.mjs" "$dest/stock" "$dest/current" "$dest/vesper.rgba" "$dest/ashfall.rgba" "$dest/results.json"
node "$src/summary.mjs" "$dest/results.json" "$dest"
"$WORK/uc" build --native --strip --deny-legacy-ptrs --lib-dir lib bench/engine/physics/main.ultra -o "$dest/control"
"$RUN_NATIVE" "$dest/control" > "$dest/indexed.csv"
```

The driver fails on a missing trial, timeout, unexpected worker configuration, process error, bad sample or mismatching digest or event. To redraw the archived chart without building the engine, run `node bench/engine/scaling/summary.mjs bench/engine/scaling/results.json /tmp`.
