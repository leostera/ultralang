# UltraEngine frame times

![Interactive frame times for the two flight cameras](cinematic.svg)

The table combines the [latest flight run](results/2026-12-26T10-27-36-026Z-763157f1.json) with the [previous measurements for the other 21 examples](results/2026-12-26T09-51-53-773Z-e6f5fb51.json). Both used Chrome 159 on an Apple M1 Ultra. Two of 1,440 new frames exceeded 16.67 ms. A separate video encode was running during part of this measurement. The default cameras keep a smaller working set for interactive play.

| Program | Resolution | Idle p95 | Drag p95 | Frames over budget out of 720 | 120 native ticks, median |
| --- | --- | ---: | ---: | ---: | ---: |
| [UltraRift](https://ultra.leostera.dev/examples/ultrarift/) | 640 × 360 | 13.5 ms | 13.0 ms | 1 | 1394 ms |
| [UltraPutt](https://ultra.leostera.dev/examples/ultraputt/) | 640 × 360 | 8.2 ms | 8.2 ms | 0 | 593 ms |
| [UltraDrift](https://ultra.leostera.dev/examples/ultradrift/) | 640 × 360 | 3.0 ms | 3.2 ms | 0 | 1318 ms |
| [UltraSwarm](https://ultra.leostera.dev/examples/ultraswarm/) | 640 × 360 | 3.8 ms | 3.5 ms | 0 | 233 ms |
| [UltraBreach](https://ultra.leostera.dev/examples/ultrabreach/) | 640 × 360 | 3.6 ms | 3.7 ms | 0 | 218 ms |
| [UltraBurrow](https://ultra.leostera.dev/examples/ultraburrow/) | 640 × 360 | 3.4 ms | 3.6 ms | 0 | 252 ms |
| [UltraSiege](https://ultra.leostera.dev/examples/ultrasiege/) | 640 × 360 | 3.6 ms | 3.7 ms | 0 | 254 ms |
| [UltraOrbit](https://ultra.leostera.dev/examples/ultraorbit/) | 640 × 360 | 1.0 ms | 1.2 ms | 0 | 175 ms |
| [UltraFoundry](https://ultra.leostera.dev/examples/ultrafoundry/) | 640 × 360 | 2.3 ms | 2.6 ms | 0 | 194 ms |
| [UltraVault](https://ultra.leostera.dev/examples/ultravault/) | 640 × 360 | 6.2 ms | 6.7 ms | 0 | 371 ms |
| [UltraPulse](https://ultra.leostera.dev/examples/ultrapulse/) | 640 × 360 | 2.7 ms | 2.9 ms | 0 | 242 ms |
| [UltraColony](https://ultra.leostera.dev/examples/ultracolony/) | 640 × 360 | 2.8 ms | 3.0 ms | 0 | 191 ms |
| [UltraAfterlight](https://ultra.leostera.dev/examples/ultraafterlight/) | 960 × 540 | 15.0 ms | 15.0 ms | 1 | 2454 ms |
| [UltraDusk](https://ultra.leostera.dev/examples/ultradusk/) | 640 × 360 | 5.1 ms | 5.3 ms | 0 | 705 ms |
| [UltraSilk](https://ultra.leostera.dev/examples/ultrasilk/) | 576 × 324 | 4.8 ms | 5.3 ms | 0 | 560 ms |
| [UltraGlass](https://ultra.leostera.dev/examples/ultraglass/) | 640 × 360 | 1.9 ms | 1.9 ms | 0 | 429 ms |
| [UltraEmber](https://ultra.leostera.dev/examples/ultraember/) | 640 × 360 | 3.7 ms | 5.2 ms | 0 | 530 ms |
| [UltraOcean](https://ultra.leostera.dev/examples/ultraocean/) | 640 × 360 | 6.5 ms | 6.2 ms | 0 | 463 ms |
| [UltraCity](https://ultra.leostera.dev/examples/ultracity/) | 640 × 360 | 5.1 ms | 5.4 ms | 0 | 4220 ms |
| [UltraScope](https://ultra.leostera.dev/examples/ultrascope/) | 768 × 432 | 2.1 ms | 1.9 ms | 0 | 3644 ms |
| [UltraPixel](https://ultra.leostera.dev/examples/ultrapixel/) | 768 × 432 | 2.1 ms | 2.2 ms | 0 | 2913 ms |
| [UltraMesh](https://ultra.leostera.dev/examples/ultramesh/) | 768 × 432 | 5.4 ms | 5.2 ms | 0 | 3053 ms |
| [UltraReplay](https://ultra.leostera.dev/examples/ultrareplay/) | 768 × 432 | 1.7 ms | 1.7 ms | 0 | 2917 ms |

The table measures the simulation and Canvas submission. It excludes startup, device audio and display latency. The native column includes process startup. Fresh executable launch times vary on this host, so these numbers should not be interpreted as a direct runtime comparison.

UltraAfterlight samples the first two seconds in idle mode and scrubs through multiple shots in drag mode. UltraPutt shows the aiming preview while the pointer is held. The separate [playthrough tests](../../sites/ultra.leostera.dev/src/graphics/tests/arcade.mjs) exercise release, impact, finishing and restart. Run `node bench/showcases/check-layers.mjs` to verify the library dependency graph.

## Native movie sources

On Apple silicon, compile either flight directly into an executable that writes a 3840 × 2160 Photo JPEG QuickTime movie. Both drivers use UltraStudio's native writer. The `web_*` functions are ordinary Ultra functions compiled for arm64. They render on the CPU, so these are offline source captures. The browser benchmark and Studio's Metal scenes use separate renderers.

From the repository root, set `WORK` as described under Reproduce, then run

```sh
out=$(mktemp -d "$WORK/language/film.XXXXXX")
for scene in rift afterlight; do
  "$WORK/uc" build --native --strip --deny-legacy-ptrs --lib-dir lib "bench/showcases/native/$scene.ultra" -o "$out/$scene"
  "$WORK/native" "$out/$scene" "$out/$scene.mov"
done
```

Each movie has 600 frames at 60 fps. Import it in UltraStudio with ⌘I. Use the timeline's 4K setting to preserve the source resolution. The film timeline samples 30 times per second.

## Live 4K

Run from the repository root with Playwright and a hardware-accelerated Chromium. For the interaction test, serve `sites/ultra.leostera.dev` on port 8764 or supply its URL in `ORIGIN`.

```sh
node bench/showcases/realtime.mjs > realtime.json
FRAMES=36 SOFTWARE=1 node bench/showcases/realtime.mjs > software.json
GPU=1 ORIGIN=http://127.0.0.1:8764 node sites/ultra.leostera.dev/src/graphics/tests/resolution.mjs
```

The [live replay](realtime.mjs) uses the shipped Wasm and bridge. It checks the hardware renderer and 3840 × 2160 drawing buffer, warms up for 30 frames, then advances exactly one autonomous tick per callback for 600 frames. It checks frame identity and stable Wasm memory. The software diagnostic uses four warmups. Use the same `FRAMES` value in both runs to compare the same poses.

Read `intervalStatsUs` and `missedSlots` for browser cadence, and `submitStatsUs` for simulation through Canvas submission. A second hardware replay waits for WebGL completion after each draw. Its `fenceStatsUs` includes submission, flush and polling. These are separate measurements. Neither measures physical display latency. See [RFD 0046](../../docs/rfds/RFD0046-live-flight-rendering.md) for render target sizes and fallback behavior.

## Software 4K cameras

The [4K run](uhd-763157f1.json) sampled 36 frames of each flight at 3840 × 2160. Each measurement includes 16 fixed ticks, the final draw and the Canvas upload. The player can advance simulation without drawing intermediate frames. These software renders suit shot inspection. The 4K60 recordings use every tick and are encoded offline.

| Program | Median | p95 |
| --- | ---: | ---: |
| UltraRift | 284.1 ms | 373.2 ms |
| UltraAfterlight | 193.9 ms | 220.9 ms |

With the Chrome and Playwright settings below, run `node bench/showcases/uhd.mjs > uhd.json`. This verifies camera dimensions, capture bytes, stable memory and a return to the original frame. The [baseline chart](frames.svg) shows all 23 original cameras before these two upgrades.

## UltraLensing optimization

![Chrome tick and Canvas submission time before and after optimizing UltraLensing. Native process medians below.](lensing-comparison.svg)

On an Apple M1 Ultra in headless Chrome 159, **UltraLensing drag p95 fell from 17.2 to 12.4 ms** after the camera remap began exploiting symmetry. The [baseline](results/2026-12-26T00-05-51-158Z-06b99332.json) exceeded 16.67 ms on 303 of 360 drag ticks. The [second run](results/2026-12-26T00-08-26-894Z-0450e352.json) had zero overruns. Idle p95 held at 5.2 ms. Final checksums matched across revisions for both inputs.

UltraFlux served as a control. Its identical Wasm bytes yielded idle p95s of 7.1 and 6.5 ms. Small differences can come from host variability. The native results cover whole autonomous runs and tell us little about camera motion.

## Workload

Each scene runs alone at its own resolution. Idle animation uses no pointer. Drag holds the pointer down for one figure eight over 120 ticks. UltraColony begins on the fire task at (390, 337) so the drag changes the simulation. Each mode gets one warm-up and three measured replays, alternating order and resetting between replays. The chart shows nearest-rank percentiles across 360 samples. The vertical line marks one 60 Hz interval. Numeric columns show the second run.

Chrome times one Wasm tick per animation callback with `performance.now()`. The chart includes synchronous `putImageData`. Raw data separates compute time. Download, startup, DOM events, catch-up ticks, compositing and display latency are excluded. These timings describe one device and cannot guarantee displayed frame rate.

The page verifies the loaded module's SHA-256, tick numbers, final memory size, Canvas bytes and repeatable checksums. Idle must match the native checksum. `ultra run --bench 4` times four fresh 120-tick processes. We discard the first and report the median of the other three. Spawn, initialization, rendering, checksum, printing and exit are timed. Compilation and executable preparation are excluded.

## Reproduce

Use Node 22.16 or newer, Playwright and Chrome. From the repository root, set `WORK` to the private macOS [bootstrap workspace](../../tools/ultraboot/ci/README.md). The driver expects two local launchers under native confinement, `$WORK/uc` for `$WORK/proof/bootstrap/stages/S3` and `$WORK/ultra` for the S3-built `$WORK/language/ultra`. Both must forward arguments, use this checkout's library and keep network and source writes disabled. Scratch files go in `$WORK/language`. Set `PLAYWRIGHT_MODULE` to the package directory if Playwright is outside Node's search path.

```sh
export CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export ULTRA_LIB_PATH="$PWD/lib"
node bench/showcases/run.mjs bench/showcases/results ultradrift ultradusk ultrasilk
node bench/showcases/report.mjs
```

The run accepts an output directory followed by optional app names. The report charts the newest result by default. To compare two runs of the same harness, host and inputs, use `node bench/showcases/report.mjs after.json frames.svg before.json`. The console JSON also gives per-repeat p95s, overruns and submission rates. Site and benchmark edits set the recorded dirty flag. The runner requires clean example, CLI, compiler and library inputs.
