# UltraOrbit

Touch down on the amber pad while both speed gauges are green. Use left and right to steer and Space or Up to fire the main engine. On touchscreens, steer and brake with one finger.

Press the pointer or a movement key to take over from the starting position. Drag horizontally to set your target. Above the blue marks at the edges, the main engine fires. Drag below them to steer without lifting. Start by pressing the pad, then slide up briefly each time the descent speeds up.

The dotted line marks the ground beneath the lander. ALT measures clearance under the foot nearest the ground. Follow the PAD arrow until it reads LOCK, then keep SIDE and DROP green. The white notch on the vertical speed gauge marks the safe descent limit. Use short pulses and watch the fuel bar, which turns red below 20% capacity.

Three impacts exhaust the hull. One high-speed impact can destroy it outright. Once you land or crash, press Space or tap to try again. R restarts the flight at any time. The 60-tick demo checksum is 849325457.

## Run or build

From the UltraLang checkout, choose a fresh output path when rebuilding.

```sh
ultra check examples/ultraorbit
ultra test examples/ultraorbit --verify-opt
ultra run examples/ultraorbit -- 120
ultra build examples/ultraorbit --target wasm --strip -o ultraorbit.wasm
```

The native command replays the demo and prints the final frame checksum. The default is 120 ticks. Supply an integer from 0 through 36,000 to change the run length.

## Inside the game

### Light a gas giant

A spherical depth field and wavy bands turn a flat disk into a planet. Projecting the rings onto a tilted plane lets the far side disappear behind the planet.

### Pilot with pulses

Gravity pulls every tick. The main engine consumes three fuel units and a side jet uses one. The main burn takes priority. If less than three units remain, the last pulse produces proportionally less thrust.

### Protect the hull

Both feet must reach the platform while the sideways and downward speeds stay below their limits.

### Read the damage

Exhaust light reaches the ground as you descend and hard landings can break a leg.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Clear held inputs when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
