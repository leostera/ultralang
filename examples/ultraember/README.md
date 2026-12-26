# UltraEmber

[Play in the browser](https://ultra.leostera.dev/examples/ultraember/) · [Read the source](main.ultra)

Drag a line from top to bottom ahead of the fire to protect the village, moving up or down to steer the wind. Select the flame at lower left to paint fire, or the green bar to cut another break.

The cyan tool clears a continuous strip. The arrow indicator shows the wind. If the fire reaches the village, its lights go dark and a red line appears below it. A cyan line there means the fire has burned out before reaching the town. Reset to try again.

The fire advances on a 160 × 90 grid every nine ticks. Fresh cells can ignite, burning cells turn to ash, and firebreaks stay empty until painted over. This arcade model uses a fixed random sequence. It is unsuitable for predicting real wildfires.

## Run locally

From the repository root, run the native tests or replay the scene without input. The argument counts ticks, defaults to 120 and accepts values from 0 to 36,000.

```sh
ultra test examples/ultraember --verify-opt
ultra run examples/ultraember -- 60
ultra build examples/ultraember --target wasm --strip -o ultraember.wasm
```

| Ticks | Native and Wasm checksum |
| ---: | ---: |
| 0 | 1055669986 |
| 60 | 947321915 |
| 120 | 682643381 |

## How it works

### Advance the fire

Each fresh cell checks the previous grid, weighting neighbors by the current wind.

### Cut a continuous line

A swept brush fills gaps between pointer positions, even in a fast stroke.

### Soften the glow

A separable filter diffuses heat across the smaller grid before it lights the full image.

### Lift sparks on the wind

Burning fuel controls the height of the flames and the gusts carry sparks across the trees.

## Host interface

The Wasm module has no imports. Ultra handles the entire simulation and writes every pixel. Use `web_start()` to obtain the address of the 640 × 360 RGBA image. Call `web_frame(address, x, y, down)` 60 times per second. Coordinates are in pixels, measured from the upper left. Pass 1 while pressed, or −1 for both coordinates without a pointer. The return value counts ticks since reset. Integer parameters and results use JavaScript `BigInt`.

Use `web_width()` and `web_height()` for the dimensions, `web_checksum()` for a replay check and `web_reset()` to restore tick zero without allocating new storage.
