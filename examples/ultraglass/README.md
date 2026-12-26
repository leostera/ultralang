# UltraGlass

[Play in the browser](https://ultra.leostera.dev/examples/ultraglass/) · [Read the source](main.ultra)

Move up or down to tilt the prism until the white tick on the right meets the colored ring. Hold there to lock each of the three colors.

Start with cyan, then aim red and violet. A flash marks each capture. The lock needs 24 ticks inside its tolerance. A brighter flash signals a full cycle. The prism uses a stylized linear model for color dispersion. Its angles are tuned for the game.

## Run locally

From the repository root, run the native tests or replay the scene without input. The argument counts ticks, defaults to 120 and accepts values from 0 to 36,000.

```sh
ultra test examples/ultraglass --verify-opt
ultra run examples/ultraglass -- 60
ultra build examples/ultraglass --target wasm --strip -o ultraglass.wasm
```

| Ticks | Native and Wasm checksum |
| ---: | ---: |
| 0 | 227654027 |
| 60 | 237607146 |
| 120 | 1110613177 |

## How it works

### Mix the spectrum

Piecewise color ramps connect forty-one spectral samples.

### Turn the glass

Rotating three vertices around a common center changes the entry and exit faces of the beam.

### Paint the beam

A fractional center and soft halo let adjacent rays overlap without gaps.

### Read the target

The white tick marks the selected ray while the ring shows how long it has stayed on target.

## Host interface

The Wasm module has no imports. Ultra handles the entire simulation and writes every pixel. Use `web_start()` to obtain the address of the 640 × 360 RGBA image. Call `web_frame(address, x, y, down)` 60 times per second. Coordinates are in pixels, measured from the upper left. Pass 1 while pressed, or −1 for both coordinates without a pointer. The return value counts ticks since reset. Integer parameters and results use JavaScript `BigInt`.

Use `web_width()` and `web_height()` for the dimensions, `web_checksum()` for a replay check and `web_reset()` to restore tick zero without allocating new storage.
