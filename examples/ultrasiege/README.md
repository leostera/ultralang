# UltraSiege

Drag to aim the blue cannon and release to fire, or use the arrow keys and Space. Watch the wind meter and adjust for the craters left by earlier shots.

Your battery is on the left. Move the pointer farther right for more horizontal speed and higher for more lift. The POWER and LIFT bars show the launch settings. The dotted guide predicts up to the first 87 ticks of the shot, stopping at the first collision. A cyan reticle on the ground marks your previous impact. A yellow wind marker to the right of center means the shell accelerates east. With the keyboard, adjust aim with the arrows, then press Space to fire.

Damage falls off with distance from the blast and applies to both sides. A direct hit can take 47 of 100 health points. The number above a vehicle shows how much damage it took. Splash damage from hitting the terrain and self damage have separate indicators. Press R to reset the terrain and start another duel. After a win or loss, Space or a tap starts a fresh duel without spending your first shot. The 60-tick demo checksum is 1428713834.

## Run or build

From the UltraLang checkout, choose a fresh output path when rebuilding.

```sh
ultra check examples/ultrasiege
ultra test examples/ultrasiege --verify-opt
ultra run examples/ultrasiege -- 120
ultra build examples/ultrasiege --target wasm --strip -o ultrasiege.wasm
```

The native command replays the demo and prints the final frame checksum. The default is 120 ticks. Supply an integer from 0 through 36,000 to change the run length.

## Inside the game

### Estimate the enemy shot

The opposing gunner solves for a fixed flight time and improves its range estimate after every turn.

### Trace each shell

Each tick applies gravity and wind before four smaller steps check for terrain and vehicle collisions.

### Excavate the valley

A circular cut through the height field leaves the next shot with different terrain.

### Visualize the arc

Aim markers use the same discrete acceleration and four collision checks per tick as the shell in flight. Wind streaks, drifting smoke and the arrow in the top bar all show the same wind direction.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Clear held inputs when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
