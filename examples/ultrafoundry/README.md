# UltraFoundry

Run two shifts at the copper mill. Send eight finished billets to each dock per shift. The orange source feeds raw ore, hot presses turn ore into green billets, and the docks accept finished goods. Maintenance blocks two runs on the second shift. Build detours using the empty rows.

Tap Splitter and place it at the first flashing cell. Tap Belt, then tap tiles to lay tracks or rotate them clockwise. Lift clears a tile and its load. The arrow keys move the cursor. Space always returns to Belt and cycles the highlighted cell, even after using a pointer tool. Drag across cells with Belt to draw a connected run, or drag with Lift to clear one. A tap with Belt cycles east, south, west, north, vertical splitter, horizontal splitter, then empty. Press R to restart.

Green rails trace the order with fewer deliveries. The red outline marks where to inspect a gap, blocked output, cycle or wrong destination. A split prioritizes alternating exits, using the other one whenever its first choice is full. Each storage slot holds one item and a press takes 44 ticks, so queues can back up to the hopper. The 60-tick idle checksum is `64273272`.

## Run and verify

From the repository root, use a bootstrapped Ultra CLI and a fresh Wasm output path.

```sh
ultra test examples/ultrafoundry --verify-opt
ultra run examples/ultrafoundry -- 60
ultra build examples/ultrafoundry --target wasm --strip -o ultrafoundry.wasm
```

Native replay defaults to 120 ticks and accepts 0 through 36,000. Each tick runs at 1/60 second. The zero-import Wasm build uses the same simulation and software renderer. Call `web_start()` once to obtain the address of a 640 × 360 RGBA image, then `web_keys(mask)` and `web_frame(address, x, y, held)` for each tick. Use −1 for absent coordinates. The key bits are left 1, right 2, Space 4, up 8, down 16 and R 32. Use `web_reset()` to replay from frame zero and `web_checksum()` to compare frames.
