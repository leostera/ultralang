# UltraColony

Keep all four workers fed and the fire lit for six days. Tap a worker in the village or the roster to inspect their current route, cargo and food. Tap Fish, Log or Stoke to assign a job and start the clock. Watch the dotted path and the progress bar for the selected worker. A receipt appears at the lodge or stove on delivery. Use up and down to select, left and right to change jobs and Space to start or pause. You can issue orders while paused. R resets the season.

The outpost starts without a fire tender. Fishing yields two meals per trip and logging brings home one piece of wood. Tending the fire uses one piece of wood for up to 23 heat. A reassigned worker first returns to the lodge with any cargo. Workers eat from the common pantry when they come home hungry. Watch the food bars as well as the pantry. A worker who runs out of food on the road ends the expedition.

One day lasts 720 ticks. The fire cools faster at night, and blizzards on the third and sixth nights slow harvesting. Try assigning Finn to the furnace first, then build a wood reserve before the last storm. The 60-tick idle checksum is `1833836214`.

## Run and verify

From the repository root, use a bootstrapped Ultra CLI and a fresh Wasm output path.

```sh
ultra test examples/ultracolony --verify-opt
ultra run examples/ultracolony -- 60
ultra build examples/ultracolony --target wasm --strip -o ultracolony.wasm
```

Native replay defaults to 120 ticks and accepts 0 through 36,000. Each tick runs at 1/60 second. The zero-import Wasm build uses the same simulation and software renderer. Call `web_start()` once to obtain the address of a 640 × 360 RGBA image, then `web_keys(mask)` and `web_frame(address, x, y, held)` for each tick. Use −1 for absent coordinates. The key bits are left 1, right 2, Space 4, up 8, down 16 and R 32. Use `web_reset()` to replay from frame zero and `web_checksum()` to compare frames.
