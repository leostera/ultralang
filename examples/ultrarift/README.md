# UltraRift

Drag or use the arrow keys to fly through 13 of 18 rings and avoid the stone pillars. Follow the dotted guide until the cross turns cyan, then hold Space to boost.

The cross predicts where your current position lines up with the next ring. Amber means a miss, and red warns of a pillar. Three collisions end the run. Press Space or tap after a flight to try again, or press R at any time for a fresh start.

Each ring restores 28 ticks of boost and earns 100 points, doubled for a centred pass. A pass under boost adds 50 points. Consecutive passes add another 25 points per previous ring in the chain. A missed ring breaks the chain. The bar at the top records your route, and the finish screen shows your time.

## Run or build

From the UltraLang checkout, include both the standard library and engine packages. Choose a fresh output path when rebuilding.

```sh
export ULTRA_LIB_PATH="$PWD/lib:$PWD/pkg"
ultra check examples/ultrarift
ultra test examples/ultrarift --verify-opt
ultra run examples/ultrarift -- 120
ultra build examples/ultrarift --target wasm --strip -o ultrarift.wasm
```

The native command replays the demo and prints the final frame checksum. Supply an integer from 0 through 36,000 to change the run length. The demo checksum at 60 ticks is 1009753914 and at the default 120 ticks it is 299675459.

## Inside the game

All flight physics, the procedural sky, geometry and rendering run in Ultra. [UltraEngine](../../pkg/UltraEngine/) supplies the camera, near-plane clipping, software depth buffer, input queue and HUD. The flight advances at 60 Hz in centimetres, with a gate every 35.4 metres.

### Fly through the skyline

The course passes between floating basalt islands. Each island grows from rings of broken rock into a district of spires, suspended bridges and narrow lit windows. A fixed seed keeps every district in place as the camera moves. The 4K camera adds smaller towers, denser rock facets and more architectural detail to the same course.

### Light the scene

The eclipsed sun casts warm light across the spires. A cool fill from the sky brings out the shadowed sides. A pass over the depth buffer reconstructs surface positions for weathered stone and metal. The glider’s panel seams use its own coordinate system so they follow the craft through a bank.

For each point on a 161 × 91 grid, the renderer samples the depth buffer toward the sun. A tower in front of the sun interrupts the light. Interpolating between samples softens the shafts, and the valleys fill with mist. Antialiasing and bloom finish the picture before the instruments appear.

### Read a gate

Each active arch has 64 segments with stepped bands, rotating gear teeth and recessed lamps. The inner lip turns green after a hit and red after a miss. The exact point where your trajectory crosses the gate plane determines the result.

### Bank into a turn

Velocity eases toward your input. The wings, turbine vanes and canopy roll together while the ailerons move with the turn. Boost stretches the glowing exhaust behind each turbine.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Use `web_cancel()` when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.

### Select a camera

Start a fresh flight with `web_open(1n)` at 640 × 360 or `web_open(6n)` at 3840 × 2160. To switch during a flight, use `web_resize(scale)`. Both calls return the active buffer address. Use the new address for subsequent frames. Each camera retains its display buffer across switches. Read the current physical dimensions with `web_width()` and `web_height()`, and pass pointer coordinates in those pixels. `web_4k_scale()` returns the supported high-resolution scale.

On the website, choose **4K** to steer live at 3840 × 2160. The [GPU camera](../../docs/rfds/RFD0046-live-flight-rendering.md) records the current pose with `web_gpu_draw()`. It keeps the instruments and input on the original logical grid. **Watch 4K60** plays a separate recording.

If WebGL2 is unavailable or the context is lost, the browser switches to the slower 4K software view. It shares a depth buffer with the still camera. Call `web_step(x, y, down)` once per elapsed simulation tick and `web_draw()` once per software presentation. Both return the current tick count.

### Capture a frame

After starting the game, call `web_photo()` to render the same instant at 3840 × 2160 without instruments. It returns the address of a separate, reusable RGBA buffer. Use `web_photo_width()` and `web_photo_height()` for its dimensions. Capturing leaves live pixels, steering and flight time unchanged.

The first photo and the first software 4K frame each allocate a separate pixel buffer. Reacquire the typed array from the current Wasm memory buffer after any of those calls.

For Studio on Apple silicon, [build the native QuickTime capture](../../bench/showcases/README.md#native-movie-sources). It writes a 4K60 source movie directly from the native Ultra executable.

To export ten seconds of the demo without instruments, build the Wasm file above and pipe all 600 frames to an encoder.

```sh
node examples/ultrarift/capture.mjs ultrarift.wasm | ffmpeg -f rawvideo -pixel_format rgba -video_size 3840x2160 -framerate 60 -i - -c:v libx264 -crf 15 -pix_fmt yuv420p -movflags +faststart rift.mp4
```
