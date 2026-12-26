# UltraVault

Collect the three pink prisms and return to the green OUT tile on the left. Tap to follow a shortest path or move manually with the arrows. Bright amber light raises the alarm, blue reflections raise it more slowly, and striped shadows give cover unless a guard is standing beside you. Staying out of sight lets the alarm cool down.

Spend one of four coins by tapping Coin and then a landing spot. Space tosses a coin toward the pointer, or in your last direction of travel when the pointer is outside the gallery. Dotted lines mark your path, and amber dots warn of exposure. Guards nearby stop and look toward that sound for a little over 2.5 seconds. R restarts the heist.

A software light map controls both color and detection. Each mirror flips the incident component once. The same cell map supplies walls for breadth-first pathfinding. The 60-tick idle checksum is `1502347850`.

## Run and verify

From the repository root, use a bootstrapped Ultra CLI and a fresh Wasm output path.

```sh
ultra test examples/ultravault --verify-opt
ultra run examples/ultravault -- 60
ultra build examples/ultravault --target wasm --strip -o ultravault.wasm
```

Native replay defaults to 120 ticks and accepts 0 through 36,000. Each tick runs at 1/60 second. The zero-import Wasm build uses the same simulation and software renderer. Call `web_start()` once to obtain the address of a 640 × 360 RGBA image, then `web_keys(mask)` and `web_frame(address, x, y, held)` for each tick. Use −1 for absent coordinates. The key bits are left 1, right 2, Space 4, up 8, down 16 and R 32. Use `web_reset()` to replay from frame zero and `web_checksum()` to compare frames.
