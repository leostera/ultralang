# UltraDrift

Race the Aster coast at sunset. The car drives itself until you press the track or a driving key, then your timed run starts at the line. Stay off the shoulders, charge a drift through a bend and release to boost. Beat the cyan ghost of your fastest lap.

## Drive

- Move the pointer left or right of center to steer. The farther from the center, the harder you turn. Hovering alone keeps the demo running. Press R to return to the starting line. On a touchscreen, drag to steer.
- Hold the pointer down or press Space to drift. Turn in the direction of the gold chevrons. When the orange meter reaches the white notch, release for a burst of speed. Countersteer to catch a slide.
- On a keyboard, use the arrow keys or A and D to steer. The car accelerates automatically. Steering on keys takes priority until the pointer moves again. Release the wheel at low speed to ease back onto the road.
- The top bar tracks your position around the course. Its white marker tracks your best run. The lap clock starts over at each crossing, with your fastest time on the right. Reset clears the ghost and returns to the demo.

## Replay on the CPU

From the UltraLang checkout, run these commands with the native CLI.

```sh
ultra check examples/ultradrift
ultra test examples/ultradrift --verify-opt
ultra run examples/ultradrift -- 60
ultra build examples/ultradrift --target wasm --strip -o ultradrift.wasm
```

The command line runs the same demo headlessly, taking a tick count from 0 through 36,000. The default is 120. At 60 ticks the frame checksum is `1104491683`. At 120 it is `366894293`.

## How it works

All gameplay and drawing live in [main.ultra](main.ultra). The skyline and ridges are a procedural panorama. Each row below the horizon maps to a road distance by inverse depth. Eight samples of the bends ahead determine the curve of each strip. The same projection places the rear axle, ghost, lights, palms and corner signs. The skyline turns as the accumulated heading changes. The solver combines steering, lateral inertia and speed-dependent cornering forces. A slide trades some top speed for extra steering and stored boost.

At each tick the game packs forward distance and signed lateral offset into one 32-bit sample. When you improve your best time, the current and record buffers swap. On later laps a cyan silhouette appears whenever the recorded car is ahead and close enough to see. Timing and replay use fixed 60 Hz ticks, so a slow display can present every few ticks without changing the simulation.

## Browser bridge

The Wasm module requires no imports. The host forwards input and copies a 640 × 360 RGBA image. The scalar arguments and results are 64-bit integers, represented by JavaScript `BigInt`.

| Export | Behavior |
| --- | --- |
| `web_start()` | Allocate buffers on first use, reset, draw and return the pixel address. |
| `web_width()`, `web_height()` | Return the dimensions in pixels. |
| `web_keys(mask)` | Set held inputs. Use bit 1 for left, 2 for right and 4 for drift. Clear the mask on focus loss. |
| `web_frame(address, x, y, down)` | Advance one tick and return the tick count. Use −1 for both coordinates when the pointer is outside. Only horizontal position affects steering. |
| `web_reset()` | Restore the demo and draw the first image in place. |
| `web_checksum()` | Return the digest of the most recent frame. |
