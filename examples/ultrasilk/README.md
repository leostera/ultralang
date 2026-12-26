# UltraSilk

Drag across the cloth to lift a fold. Release it and watch the gold stitching settle back into the wind. The 576 × 324 animation runs on the CPU. Ultra computes every vertex and pixel, including the embroidered hem.

## Run a replay

From the repository root, with a bootstrapped Ultra CLI and its library available, run the following commands.

```sh
ultra test examples/ultrasilk --verify-opt
ultra run examples/ultrasilk -- 60
ultra run --bench 4 examples/ultrasilk -- 120
ultra build examples/ultrasilk --target wasm --strip -o ultrasilk.wasm
```

The native program runs 120 ticks by default. The optional frame count accepts 0 through 36,000. The benchmark times a complete headless process, including setup and the final checksum. For the build, choose a fresh output path.

| Ticks without input | RGBA checksum |
|---:|---:|
| 0 | 1176666526 |
| 1 | 896014840 |
| 60 | 1745697300 |
| 120 | 958703952 |

## How it works

The [solver and renderer](main.ultra) share one fixed step of 1/60 second. The cloth has 6,897 nodes in a 121 × 57 grid. Damped Verlet integration preserves momentum as travelling gusts move the fabric. Each step relaxes stretched warp and weft links. A drag picks one node and distributes the pull over a patch with a smooth falloff.

The renderer projects 13,440 triangles, interpolates surface normals and resolves overlapping folds with a depth buffer. Each pixel looks up the satin finish by normal direction. The embroidery uses coordinates attached to the cloth, so the diamonds follow the moving hem. A horizontal pass across the depth buffer estimates shadows. This is a stylized cloth model with prescribed wind and no self-collision.

## Browser interface

The Wasm module has no imports. Its integer parameters and return values use JavaScript `BigInt`. Call `web_start()` once and keep the returned byte address. Read `web_width()` × `web_height()` pixels as four consecutive RGBA bytes each.

Each call to `web_frame(address, x, y, down)` advances one tick and returns its number. Use image coordinates from the top left, pass 1 while held, and send −1 for both coordinates outside the image. Use a fixed-step accumulator on displays with other refresh rates. `web_reset()` restores frame zero in place, and `web_checksum()` reads the current image digest.
