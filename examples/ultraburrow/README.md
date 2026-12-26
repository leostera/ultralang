# UltraBurrow

Recover all four gold rotors and return to the ladder on the left before your air runs out. Each visit to the ladder refills the brace supply. Tap a tile to dig horizontally and then vertically, or use the arrow keys. The miner can climb any shaft. Tap the Brace button or press Space to plant one of five braces. Each brace pumps adjacent water and supports the cracked stones directly above and one tile to each side. Dry tunnels replenish air. A full tank lasts 3.5 seconds under water. Place a brace to refill it and keep pumping. The dotted route marks water in cyan and rockfall risks in amber. A rock falling onto your helmet costs air and briefly interrupts recovery. Press R to restart.

The mine is a 40 × 18 cellular simulation. A sweep every eight active ticks moves water and shale down, permits lateral water flow and exchanges falling stones with water. A moved-cell mask keeps each parcel to one move per sweep. The 60-tick idle checksum is `932799376`.

## Run and verify

From the repository root, use a bootstrapped Ultra CLI and a fresh Wasm output path.

```sh
ultra test examples/ultraburrow --verify-opt
ultra run examples/ultraburrow -- 60
ultra build examples/ultraburrow --target wasm --strip -o ultraburrow.wasm
```

Native replay defaults to 120 ticks and accepts 0 through 36,000. Each tick runs at 1/60 second. The zero-import Wasm build uses the same simulation and software renderer. Call `web_start()` once to obtain the address of a 640 × 360 RGBA image, then `web_keys(mask)` and `web_frame(address, x, y, held)` for each tick. Use −1 for absent coordinates. The key bits are left 1, right 2, Space 4, up 8, down 16 and R 32. Use `web_reset()` to replay from frame zero and `web_checksum()` to compare frames.
