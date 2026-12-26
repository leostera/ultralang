# RFD 0053 · Native-resolution browser encounters

## Decision

Run [Vesper](../../bench/showcases/native/fps/web.ultra) and [Ashfall](../../bench/showcases/native/rpg/web.ultra) through the same Ultra simulation, camera, animation and surface definitions as the [native games](RFD0051-native-game-rendering.md). Keep input, GPU submission and presentation in the browser host. Each page owns one import-free Wasm instance. Restart resets its scene while keeping the same allocations.

## Frame contract

Advance combat at 60 Hz. Ultra writes two adjacent snapshots of 512 signed 32-bit words. The earlier pose contributes to motion blur only when history is valid. Skip presentation when the GPU is busy, cap queued submissions at two, and pause live play when the player loses focus. Refresh rate depends on the browser, device and load.

Ultra describes buffer sizes, dispatch dimensions, kernel names and which temporary buffer to clear. Split the surface cache across two bindings. Each half at 3840 × 2160 uses 132,710,400 bytes and fits in a 128 MiB storage binding. Vesper prepares the foundry once and updates its fragment lists, surfaces, details and lighting. Ashfall prepares the chapel once, poses the characters and bins the resulting shapes into screen tiles before shading. Both run the full-size shutter and grain pass. A changed scene or device requires new GPU resources.

Ultra emits both the native Metal program and a portable form of each compute shader. Slang translates the latter into WGSL offline. The [display pass](../../pkg/UltraEngine/render/webgpu/) emits WGSL directly. Generated assets live with the site so neither the browser nor a normal site build needs Slang.

## Availability and verification

If adapter selection, device creation, shader compilation or allocation fails, keep the controls for a clearly identified 4K recording and remove gameplay controls. Retain the old Ashfall Wasm URL for the Classic example. Replays are muted 300-frame native renders.

Use [the browser checks](../../bench/showcases/arena.mjs) to test controls, orientation, recorded fallback and lossless 4K readback. Compare equal ticks with native Metal at one sample per pixel. Integer scene snapshots should match exactly. Driver arithmetic, edge coverage and shading can yield small RGB differences, so report pixel comparisons separately from simulation parity.
