# UltraSwarm

Move with the arrow keys and aim with the pointer while your cannon fires automatically. Drag to fly with auto-aim, or hold Space for target lock, and escape the danger circle before it detonates.

Survive 45 seconds on five hull points. Start with a key or a press. The cannon fires continuously. Use the pointer for direct aim while the arrows control the ship. For one-handed play, drag without the arrows to steer toward your pointer and track the nearest target. Holding Space also locks onto the nearest target.

Every pink crosshair predicts an incoming strike. Fly away, then draw the swarm into it. The marker counts down in tenths of a second. A hull hit gives you a short shield, shown by the shrinking blue ring. The timer stops when your ship is lost. Press Space or tap after a run to play again, or R to restart. The 60-tick demo checksum is 1852290307.

## Run or build

From the UltraLang checkout, choose a fresh output path when rebuilding.

```sh
ultra check examples/ultraswarm
ultra test examples/ultraswarm --verify-opt
ultra run examples/ultraswarm -- 120
ultra build examples/ultraswarm --target wasm --strip -o ultraswarm.wasm
```

The native command replays the demo and prints the final frame checksum. The default is 120 ticks. Supply an integer from 0 through 36,000 to change the run length.

## Inside the game

### Group nearby drones

Five numbers per grid cell capture the count, positions and velocities of its occupants.

### Steer the swarm

Each drone blends pursuit with neighboring momentum and pulls away from dense clusters.

### Clear a path

A blast removes nearby drones and sends replacements toward the arena.

### Escape the marker

A timed strike at the player’s last known position can also catch approaching enemies.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Clear held inputs when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
