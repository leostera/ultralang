# UltraOcean

[Play in the browser](https://ultra.leostera.dev/examples/ultraocean/) · [Read the source](main.ultra)

Move left and right to steer the boat, then hold to accelerate. Watch the wake bend behind each turn as the sun catches the wave crests.

The sea is a projected plane. A lookup table of wave slopes controls water color, and the projected sun breaks up across the waves. A chase camera pulls back as the boat accelerates. The hull and the foamy wake use the same projection as the water. These are visual approximations for a live scene, with no fluid solver running beneath the surface.

## Run locally

From the repository root, run the native tests or replay the scene without input. The argument counts ticks, defaults to 120 and accepts values from 0 to 36,000.

```sh
ultra test examples/ultraocean --verify-opt
ultra run examples/ultraocean -- 60
ultra build examples/ultraocean --target wasm --strip -o ultraocean.wasm
```

| Ticks | Native and Wasm checksum |
| ---: | ---: |
| 0 | 378940527 |
| 60 | 1373240202 |
| 120 | 472051879 |

## How it works

### Light the coastline

Three overlapping silhouettes create a hazy coastline beneath a procedural sunrise.

### Record the boat’s path

Two circular buffers store the last 256 lateral positions and distances traveled. Interpolating the boat’s position at each depth lets the wake keep its shape through changes of speed.

### Cross the waves

Projecting each row onto the sea plane lets different wave directions interfere as the boat advances.

### Bank into a turn

Steering builds lateral momentum and tips the mast and rails. The swell under the stern lifts the hull. Prop wash joins the boat to the older wake.

## Host interface

The Wasm module has no imports. Ultra handles the entire simulation and writes every pixel. Use `web_start()` to obtain the address of the 640 × 360 RGBA image. Call `web_frame(address, x, y, down)` 60 times per second. Coordinates are in pixels, measured from the upper left. Pass 1 while pressed, or −1 for both coordinates without a pointer. The return value counts ticks since reset. Integer parameters and results use JavaScript `BigInt`.

Use `web_width()` and `web_height()` for the dimensions, `web_checksum()` for a replay check and `web_reset()` to restore tick zero without allocating new storage.
