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

The native command replays the demo and prints the final frame checksum. Supply an integer from 0 through 36,000 to change the run length. The demo checksum at 60 ticks is 670787135 and at the default 120 ticks it is 2003614533.

## Inside the game

All flight physics, the procedural sky, geometry and rendering run in Ultra. [UltraEngine](../../lib/UltraEngine/) supplies the camera, near-plane clipping, software depth buffer, input queue and HUD. The flight advances at 60 Hz in centimetres, with a gate every 35.4 metres.

### Light the scene

A warm key light and cool sky light shade the metal, glass and stone. The engine calculates the light on each transformed surface, so banking changes the reflections on the canopy. A second pass uses the depth buffer to place scratches, darken creases and check whether a tower blocks the sun. Silhouette antialiasing smooths the edges, then wingtip vapour and turbine light feed the bloom filter before the instruments are drawn.

### Bank into a turn

Velocity eases toward your input while the glider rolls into each turn.

### Score a crossing

The exact point where your trajectory crosses the gate plane determines a perfect hit, an ordinary pass, a miss or a collision with a pillar.

### Build a luminous arch

The active arch joins 64 angular sections. The inner lip glows, alternating facets catch the sky light, and recessed lamps mark the rim. Distant arches use fewer sections.

### Tilt the wings

Pitch and roll transform every local vertex before the engine draws the panel in world space.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Use `web_cancel()` when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.

### Select a camera

Start a fresh flight with `web_open(1n)` at 640 × 360 or `web_open(6n)` at 3840 × 2160. To switch during a flight, use `web_resize(scale)`. Both calls return the active buffer address. Use the new address for subsequent frames. Each camera retains its display buffer across switches. Read the current physical dimensions with `web_width()` and `web_height()`, and pass pointer coordinates in those pixels. `web_4k_scale()` returns the supported high-resolution scale.

Both modes rasterize the 3D scene at the selected resolution. The 4K view uses a shared depth buffer with the still camera and keeps the instruments on their original logical grid. For slower displays, call `web_step(x, y, down)` once per elapsed simulation tick and `web_draw()` once per presentation. Both return the current tick count. Rendering at 4K requires more memory and takes substantially longer per frame. The default camera is intended for responsive play.

### Capture a frame

After starting the game, call `web_photo()` to render the same instant at 3840 × 2160 without instruments. It returns the address of a separate, reusable RGBA buffer. Use `web_photo_width()` and `web_photo_height()` for its dimensions. Capturing leaves live pixels, steering and flight time unchanged.

The first 4K request allocates camera resources. The first photo and first live 4K frame each allocate their own pixel buffer. Reacquire the typed array from the current Wasm memory buffer after any of those calls.

To export ten seconds of the demo without instruments, build the Wasm file above and pipe all 600 frames to an encoder.

```sh
node examples/ultrarift/capture.mjs ultrarift.wasm | ffmpeg -f rawvideo -pixel_format rgba -video_size 3840x2160 -framerate 60 -i - -c:v libx264 -crf 15 -pix_fmt yuv420p -movflags +faststart rift.mp4
```
