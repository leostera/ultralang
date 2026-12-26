# UltraFlux

Two luminous inks and 2,400 drifting particles reveal the same moving fluid. Move the pointer to stir it. Press and drag to add alternating plumes of hot and cold dye. Six moving jets keep the scene alive when you let go.

The [single Ultra source](main.ultra) includes the simulation, rendering, input handling, reset, checksum and two regression tests. It needs no assets or libraries.

## Run headless

From the repository root, with a current native `ultra` on your path, run the deterministic replay or its tests.

```sh
ultra run examples/ultraflux -- 60
ultra test examples/ultraflux --verify-opt
```

The optional argument selects 0–36,000 simulation ticks after a fixed 34-tick warm-up. The default is 60. A run at 60 ticks prints `UltraFlux frames=60 checksum=815382941`. The final checksum covers every displayed pixel.

## Embed in a browser

Build with `ultra build examples/ultraflux --target wasm --strip -o ultraflux.wasm`. The module needs no imports. The host schedules ticks, sends input and copies RGBA bytes to the canvas. The integer arguments and return values use JavaScript `BigInt`.

| Export | Behavior |
| --- | --- |
| `web_start()` | Allocate buffers once, seed the scene, draw frame zero and return the pixel address. Subsequent calls restart in place. |
| `web_width()`, `web_height()` | Return 480 and 270. Read four bytes per pixel from exported memory in RGBA order, starting at the top left. |
| `web_frame(pixels, x, y, down)` | Advance 1/60 second, render and return the tick count. Pass the address from `web_start`, coordinates in image pixels and 1 while pressed. Use −1 for both coordinates when outside. |
| `web_reset()` | Restore the initial image and tick count without reallocating. |
| `web_checksum()` | Compute the same checksum as the native replay. |

Use an elapsed-time accumulator for the fixed simulation tick. Display the newest image after stepping. An autonomous replay should yield these checksums on both targets.

| Ticks | Checksum |
| ---: | ---: |
| 0 | 1116543997 |
| 1 | 2085117169 |
| 60 | 815382941 |
| 600 | 1743473537 |

## How it works

The 240 × 135 velocity grid uses semi-Lagrangian advection. Vorticity confinement restores some of the small eddies lost through interpolation. Six Jacobi iterations approximate the pressure field before its gradient is subtracted from velocity.

The 480 × 270 dye grid stores two 15-bit pigment concentrations in independent lanes of a single integer. Backtracing samples the two dyes together. The particles travel forward through that velocity field. A lookup table colors the mixture, and local concentration differences reveal the ridges. Fixed-point coordinates keep the native and Wasm replays in sync.
