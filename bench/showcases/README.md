# Can a Wasm scene fit a 60 Hz frame budget?

![UltraDrift, UltraDusk and UltraSilk frame times and native process medians](frames.svg)

[Measurements at a0ecd545](results/2026-12-26T01-03-13-471Z-a0ecd545.json) cover the same 360 warmed frames per interaction on an M1 Ultra in headless Chrome 159. Every tested frame fit the 16.67 ms budget. We compared the measured Wasm files and sources against the website copies byte for byte.

| Program | Resolution | Idle p95 | Drag p95 | 120 native ticks, median |
| --- | --- | ---: | ---: | ---: |
| [UltraDrift](https://ultra.leostera.dev/examples/ultradrift/) | 640 × 360 | 0.8 ms | 0.8 ms | 566 ms |
| [UltraDusk](https://ultra.leostera.dev/examples/ultradusk/) | 640 × 360 | 4.6 ms | 4.7 ms | 748 ms |
| [UltraSilk](https://ultra.leostera.dev/examples/ultrasilk/) | 576 × 324 | 4.3 ms | 4.7 ms | 566 ms |

The race runs on autopilot when idle. Dragging takes the wheel and engages the drift. In UltraDusk the same drag steers the camera and accelerates the flight. In UltraSilk it pulls the fabric. The games and simulations perform all of this work in Ultra.

## Games, graphics and interactive tools

The seventeen additions took 12,240 measured frames across the two input modes. Each tick plus Canvas submission fit within 16.67 ms on this machine. Audio playback, file decoding, downloads and the optional comparison of imported modules run outside the measured tick. Each final idle checksum matched a native 120-tick run.

| Program | Resolution | Idle p95 | Drag p95 | 120 native ticks, median | Samples |
| --- | --- | ---: | ---: | ---: | --- |
| [UltraSwarm](https://ultra.leostera.dev/examples/ultraswarm/) | 640 × 360 | 3.8 ms | 3.8 ms | 250 ms | [87abdb0e](results/2026-12-26T01-25-33-586Z-87abdb0e.json) |
| [UltraBreach](https://ultra.leostera.dev/examples/ultrabreach/) | 640 × 360 | 3.6 ms | 3.0 ms | 246 ms | [c1ec0bc2](results/2026-12-26T01-19-28-935Z-c1ec0bc2.json) |
| [UltraBurrow](https://ultra.leostera.dev/examples/ultraburrow/) | 640 × 360 | 3.3 ms | 3.4 ms | 216 ms | [c1ec0bc2](results/2026-12-26T01-19-28-935Z-c1ec0bc2.json) |
| [UltraSiege](https://ultra.leostera.dev/examples/ultrasiege/) | 640 × 360 | 3.3 ms | 3.3 ms | 257 ms | [3e447691](results/2026-12-26T01-29-41-581Z-3e447691.json) |
| [UltraOrbit](https://ultra.leostera.dev/examples/ultraorbit/) | 640 × 360 | 0.9 ms | 1.0 ms | 192 ms | [af562f5a](results/2026-12-26T01-20-54-098Z-af562f5a.json) |
| [UltraFoundry](https://ultra.leostera.dev/examples/ultrafoundry/) | 640 × 360 | 2.4 ms | 2.5 ms | 355 ms | [597640b8](results/2026-12-26T01-26-49-747Z-597640b8.json) |
| [UltraVault](https://ultra.leostera.dev/examples/ultravault/) | 640 × 360 | 6.7 ms | 6.6 ms | 445 ms | [87abdb0e](results/2026-12-26T01-25-33-586Z-87abdb0e.json) |
| [UltraPulse](https://ultra.leostera.dev/examples/ultrapulse/) | 640 × 360 | 3.1 ms | 3.1 ms | 218 ms | [82110fcc](results/2026-12-26T01-30-59-441Z-82110fcc.json) |
| [UltraColony](https://ultra.leostera.dev/examples/ultracolony/) | 640 × 360 | 2.6 ms | 2.5 ms | 197 ms | [82110fcc](results/2026-12-26T01-30-59-441Z-82110fcc.json) |
| [UltraGlass](https://ultra.leostera.dev/examples/ultraglass/) | 640 × 360 | 6.5 ms | 6.1 ms | 361 ms | [c1ec0bc2](results/2026-12-26T01-19-28-935Z-c1ec0bc2.json) |
| [UltraEmber](https://ultra.leostera.dev/examples/ultraember/) | 640 × 360 | 5.3 ms | 3.7 ms | 540 ms | [87abdb0e](results/2026-12-26T01-25-33-586Z-87abdb0e.json) |
| [UltraOcean](https://ultra.leostera.dev/examples/ultraocean/) | 640 × 360 | 6.6 ms | 6.6 ms | 417 ms | [af562f5a](results/2026-12-26T01-20-54-098Z-af562f5a.json) |
| [UltraCity](https://ultra.leostera.dev/examples/ultracity/) | 640 × 360 | 5.0 ms | 4.6 ms | 647 ms | [3e447691](results/2026-12-26T01-29-41-581Z-3e447691.json) |
| [UltraScope](https://ultra.leostera.dev/examples/ultrascope/) | 768 × 432 | 0.6 ms | 0.6 ms | 503 ms | [3e447691](results/2026-12-26T01-29-41-581Z-3e447691.json) |
| [UltraPixel](https://ultra.leostera.dev/examples/ultrapixel/) | 768 × 432 | 2.3 ms | 2.4 ms | 194 ms | [597640b8](results/2026-12-26T01-26-49-747Z-597640b8.json) |
| [UltraMesh](https://ultra.leostera.dev/examples/ultramesh/) | 768 × 432 | 6.2 ms | 6.6 ms | 405 ms | [597640b8](results/2026-12-26T01-26-49-747Z-597640b8.json) |
| [UltraReplay](https://ultra.leostera.dev/examples/ultrareplay/) | 768 × 432 | 0.6 ms | 0.6 ms | 189 ms | [3e447691](results/2026-12-26T01-29-41-581Z-3e447691.json) |

We use the latest complete run for each program. We repeated the three programs from [7ce0f962](results/2026-12-26T01-23-30-959Z-7ce0f962.json) because fresh executable launches took several seconds even with a zero-frame workload. The table includes process startup in the native column. UltraScope and UltraReplay were retested after their input fixes. The samples contain the commit, source and Wasm digests, host details, timings and all checksums.

## UltraLensing optimization

![Chrome tick and Canvas submission time before and after optimizing UltraLensing. Native process medians below.](lensing-comparison.svg)

On an Apple M1 Ultra in headless Chrome 159, **UltraLensing drag p95 fell from 17.2 to 12.4 ms** after the camera remap began exploiting symmetry. The [baseline](results/2026-12-26T00-05-51-158Z-06b99332.json) exceeded 16.67 ms on 303 of 360 drag ticks. The [second run](results/2026-12-26T00-08-26-894Z-0450e352.json) had zero overruns. Idle p95 held at 5.2 ms. Final checksums matched across revisions for both inputs.

UltraFlux served as a control. Its identical Wasm bytes yielded idle p95s of 7.1 and 6.5 ms. Small differences can come from host variability. The native results cover whole autonomous runs and tell us little about camera motion.

## Workload

Each scene runs alone at its own resolution. Idle animation uses no pointer. Drag holds the pointer down for one figure eight over 120 ticks. Each mode gets one warm-up and three measured replays, alternating order and resetting between replays. The chart shows nearest-rank percentiles across 360 samples. The vertical line marks one 60 Hz interval. Numeric columns show the second run.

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
