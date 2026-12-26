# UltraDusk

Fly through a mountain pass at sunset. Move left or right to turn the view, move up to climb and hold the pointer down to accelerate. Leave the image to settle back into the river's path.

[Fly in the browser](https://ultra.leostera.dev/examples/ultradusk/) · [Read the renderer](main.ultra)

## Reproduce the flight

Run from the repository root with Ultra on your path. The native program runs a deterministic flight offscreen and prints its framebuffer checksum. It accepts a tick count from 0 to 36,000 and defaults to 120 ticks.

```sh
ultra test examples/ultradusk --verify-opt
ultra run examples/ultradusk -- 60
ultra build examples/ultradusk --target wasm --strip -o ultradusk.wasm
```

| Ticks without input | Native and Wasm checksum |
| ---: | ---: |
| 0 | 1235245109 |
| 1 | 626859408 |
| 60 | 1330957930 |
| 120 | 1379907191 |

## How a frame is made

The CPU draws the entire scene in Ultra. A fixed seed supplies all the landscape and sky detail. A winding channel through a repeating 1,024 × 1,024 height field gives the camera a continuous path. Several scales of noise form the ridges. Each terrain cell stores its elevation and a lighting index derived from slope and snow cover.

Steering shifts the camera across the river and rotates its forward and right vectors. Each depth slice follows those vectors to sample terrain in both world axes before projecting the height onto the screen. It draws the nearest banks first. Each column records the top of the visible terrain, so a ridge hidden behind a closer peak costs no further pixel writes. Depth intervals grow from a quarter of a world unit to two units as the slices move farther away.

A color table blends the terrain into sunset haze with distance. A sky strip supplies the stars, sun and three distant silhouettes. For the lake, rays from the same camera intersect the water plane. Two scales of waves sampled at those world positions displace a reflection of the visible sky and mountains. This screen-space approximation only reflects objects in view.

## Host interface

The Wasm module has no imports. Call `web_start()` once for the address of the 640 × 360 RGBA buffer, then call `web_frame(address, x, y, down)` at 60 fixed ticks per second. The coordinates start at the upper left. Pass −1 for both coordinates without a pointer and 1 for `down` while pressing. The return value counts ticks since reset. Use JavaScript `BigInt` for integer parameters and results.

`web_width()` and `web_height()` report the buffer dimensions. `web_reset()` redraws the initial frame using the same storage. `web_checksum()` reads the entire current image for replay checks.
