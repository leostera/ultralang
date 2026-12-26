# UltraOrbit

Touch down on the amber pad while both speed gauges are green. Steer with left and right, tap Space for thrust, or pulse the pointer toward your target.

Follow the demo for a gentle approach. Press the pointer or a movement key to take over from the starting position. Your first task is to slow the descent with short bursts of thrust. The lander starts moving to the right. To brake, nudge it left, or hold a point near the desired landing zone while firing the main engine. Green SIDE and DROP readings indicate a safe approach velocity.

Three impacts exhaust the hull. One high-speed impact can destroy it outright. Once you land or crash, press Space or tap to try again. R restarts the flight at any time. The 60-tick demo checksum is 1516572304.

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

A spherical depth field and wavy bands turn a flat disk into a planet.

### Pilot with pulses

Gravity pulls every tick and each thruster consumes the same limited fuel reserve.

### Protect the hull

Both feet must reach the platform while the sideways and downward speeds stay below their limits.

### Read the damage

Exhaust light reaches the ground as you descend and hard landings can break a leg.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Clear held inputs when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
