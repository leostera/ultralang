# RFD 0040 · UltraEngine libraries for games and film

**Implemented in the examples tree, 2026-12-26**

## Decision

Keep the shared code under [lib/UltraEngine](../../lib/UltraEngine/). Every layer has a small role. Games own their worlds, physics and rules. Films own their shot lists, subjects and art direction. Either can draw into the same view, or run a headless replay through the same data.

The first ten arcade games had independent copies of key state, bitmap type, shape drawing, fixed-step math and frame hashing. A tap could disappear between frames. A keyboard fix in one game left the others behind. The mesh inspector maintained a separate depth buffer that measured distance after projecting everything at a constant scale. Reusing its picker in a camera with perspective would give incorrect occlusion.

We extracted shared behavior where the examples already demonstrated a common contract. The new games and film exercise different combinations of those modules.

## Dependency boundaries

| Library | Responsibility | Allowed upstream libraries |
| --- | --- | --- |
| core | turn arithmetic, timebase and frame checksum | none |
| runtime/input | six-bit pad state, ordering and cancellation | core |
| world/space | rigid transforms and local attachments | core |
| animation | scalar tracks, cuts, seeking and playback | core |
| render | color, surface effects, text, shapes, camera, meshes and rasterization | core and world |

Each library has a small entry module or an importable leaf. The root module makes the entire tree discoverable. Leaf modules import the specific services they call. A camera can draw to any supported contiguous view size without importing the fixed-size HUD. A track samples one integer value without constructing a camera or starting a player. The scene renderer consumes world poses. Moving an object has no dependency on rendering.

Run `node bench/showcases/check-layers.mjs` to traverse package imports, detect cycles, check the boundary table and find modules missing from the root. Add an import to the nearest package when adding a new public leaf. Introduce another top-level dependency only with a concrete caller and a test.

## Frame contracts

1. The host queues inputs. On each 60 Hz tick the game consumes one transition and updates its own state. Blur discards pending actions. This makes quick presses repeatable across refresh rates. The queue is finite. If it fills, the latest physical state replaces its tail.
2. A sequence may instead sample an absolute integer frame. Cuts are held keys and scalar curves are independent of the transport. A seek directly evaluates the desired pose. The render function can therefore run in reverse or on an isolated export frame.
3. Resolve parent poses before local attachments. The current representation stores rigid transforms and deliberately leaves scaling and hierarchy ownership to callers. A ship mount can bank with its parent while its plume changes length independently.
4. Clear depth and face IDs, compose the background, submit geometry, then draw screen effects. Clip in camera space before dividing by depth. Use an integer edge convention shared by both windings and interpolate reciprocal depth with one final division. Picking uses the same winning sample as color.
5. The host copies RGBA pixels to the display or encoder. Input events, display scheduling, downloads, audio devices and local file handles live in the bridge. The renderer and simulations remain in Ultra. Capture at higher resolution reruns projection and shading at that size.

## Alternatives and costs

A single all-purpose import would be easy to teach, but the current Wasm compiler can retain public entry points after stripping. Narrow imports reduce the code shipped to small examples. A permanent object registry would require lifecycle and ordering rules that the current games do not share. Explicit pose composition keeps the caller in control of storage and update order.

The software view costs eight extra bytes per pixel for reciprocal depth and face ID. Its color buffer is caller-owned. The HUD and packed-color drawing helpers still assume a contiguous 640 × 360 target, while the camera and model code support both browser and larger export frames. Indexed mesh storage, skinning, scene streaming, general collision solving, editor tools and hardware rendering remain open work. Specialized terrain, cloth and water renderers retain their own raster paths.

## Evidence

* [UltraRift](../../examples/ultrarift/) tests steering, projected gates, collision timing and recovery. [UltraPutt](../../examples/ultraputt/) reuses one simulation for the aiming preview and the shot.
* [UltraAfterlight](../../examples/ultraafterlight/) samples three cameras, attached engines and a 600-frame flight. Revisit cut boundaries in reverse order to check for accumulated state.
* [Browser tests](../../sites/ultra.leostera.dev/src/graphics/tests/) play both games through to completion, test face picking and compare reset frames. [Benchmarks](../../bench/showcases/) retain host, compiler, program and per-frame evidence.

## Separating simulation from image cost

UltraRift and UltraAfterlight can render the same instant at two resolutions. A 4K image contains 36 times as many pixels as a 640 × 360 flight frame. A fixed clock still needs to advance when a camera takes longer than a tick to render.

Both programs expose a simulation step, a draw of the current pose and the original one-step frame function. The host can submit several fixed ticks before drawing. A photo samples the current pose without changing the playhead, score, input or visible frame. The 4K buffers are allocated on first use. The renderer shares lighting, silhouette filtering and highlight diffusion through separate scene and surface imports. The scene's tag storage may become antialias scratch only after its last reader has finished.

The interactive benchmark continues to measure single ticks at the default resolution. The [4K benchmark](../../bench/showcases/uhd.mjs) measures a separate workload with multiple ticks per draw. It checks the return to the original camera, photo bytes, stable memory and the canvas dimensions. The encoded 60 fps clips are offline renders. Their frame rate describes the file's timebase.
