# UltraRift

Drag or use the arrow keys to fly through 13 of 18 rings and avoid the stone pillars. Follow the dotted guide until the cross turns cyan, then hold Space to boost.

The cross predicts where your current position lines up with the next ring. Amber means a miss, and red warns of a pillar. Three collisions end the run. Press Space or tap after a flight to try again, or press R at any time for a fresh start.

Each ring restores 28 ticks of boost and earns 100 points, doubled for a centred pass. A pass under boost adds 50 points. Consecutive passes add another 25 points per previous ring in the chain. A missed ring breaks the chain. The bar at the top records your route, and the finish screen shows your time.

## Run or build

From the UltraLang checkout, choose a fresh output path when rebuilding.

```sh
ultra check examples/ultrarift
ultra test examples/ultrarift --verify-opt
ultra run examples/ultrarift -- 120
ultra build examples/ultrarift --target wasm --strip -o ultrarift.wasm
```

The native command replays the demo and prints the final frame checksum. Supply an integer from 0 through 36,000 to change the run length. The demo checksum at 60 ticks is 1589041134 and at the default 120 ticks it is 466916411.

## Inside the game

All flight physics, the procedural sky, geometry and rendering run in Ultra. [UltraEngine](../../lib/UltraEngine/) supplies the camera, near-plane clipping, software depth buffer, input queue and HUD. The flight advances at 60 Hz in centimetres, with a gate every 35.4 metres.

### Bank into a turn

Velocity eases toward your input while the glider rolls into each turn.

### Score a crossing

The exact point where your trajectory crosses the gate plane determines a perfect hit, an ordinary pass, a miss or a collision with a pillar.

### Build a luminous arch

Three strips of triangles share endpoints to form a shining inner lip, a bevel and a bronze rim.

### Tilt the wings

Pitch and roll transform every local vertex before the engine draws the panel in world space.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Use `web_cancel()` when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
