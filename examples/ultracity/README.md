# UltraCity

[Play in the browser](https://ultra.leostera.dev/examples/ultracity/) · [Read the source](main.ultra)

Move left and right to explore the street, or up and down to look around. Hold to walk faster under passing trains and through the neon reflections.

The camera follows an endless avenue with two lanes of traffic. Move toward the top to take in the skyline or toward the bottom to study the changing puddles. A fixed seed controls the window lights and building heights. Passing trains and traffic move independently of the camera.

The walk is constrained to the street. A pinhole projection sets each building’s scale, and smaller details use screen-space lighting and reflections. The distant skyline is an environment strip with slower parallax.

## Run locally

From the repository root, run the native tests or replay the scene without input. The argument counts ticks, defaults to 120 and accepts values from 0 to 36,000.

```sh
ultra test examples/ultracity --verify-opt
ultra run examples/ultracity -- 60
ultra build examples/ultracity --target wasm --strip -o ultracity.wasm
```

| Ticks | Native and Wasm checksum |
| ---: | ---: |
| 0 | 1835446329 |
| 60 | 86364557 |
| 120 | 1972825907 |

## How it works

### Trace the street canyon

Each screen column intersects a side wall to locate the windows and the storefronts.

### Run the elevated railway

Project the passing train, rails and lamps with a common depth scale.

### Break up the reflections

Each puddle samples a displaced reflection while road markings move in perspective.

### Move the traffic

Opposing lanes use separate depths to bring headlights closer and send taillights away.

## Host interface

The Wasm module has no imports. Ultra handles the entire simulation and writes every pixel. Use `web_start()` to obtain the address of the 640 × 360 RGBA image. Call `web_frame(address, x, y, down)` 60 times per second. Coordinates are in pixels, measured from the upper left. Pass 1 while pressed, or −1 for both coordinates without a pointer. The return value counts ticks since reset. Integer parameters and results use JavaScript `BigInt`.

Use `web_width()` and `web_height()` for the dimensions, `web_checksum()` for a replay check and `web_reset()` to restore tick zero without allocating new storage.
