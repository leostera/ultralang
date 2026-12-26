# UltraBreach

Clear three walls with a ricocheting ball and trigger electric chain reactions. Press to start, then drag the paddle or steer with the arrow keys.

Blue glass shatters in one hit. The yellow bars count the hits left in a concrete block. Pink cells can destroy whole clusters, and every block they break is worth triple points. You have three lives across all three waves.

A chevron predicts the incoming ball’s landing point. Catch it closer to the edge to change its direction. When three blocks remain, the yellow center of your paddle steers a clean catch toward the nearest block. After a miss, move into position and press Space or tap to launch before the countdown runs out.

Keep a chain going by breaking another block within 85 ticks. Every four consecutive breaks raise the score multiplier, up to five times the base award. Watch the bar under the multiplier for the time remaining.

Press the pointer or Space after a win or loss to play again. R starts a fresh run at any time. The 60-tick demo checksum is 1465033685.

## Run or build

From the UltraLang checkout, choose a fresh output path when rebuilding.

```sh
ultra check examples/ultrabreach
ultra test examples/ultrabreach --verify-opt
ultra run examples/ultrabreach -- 120
ultra build examples/ultrabreach --target wasm --strip -o ultrabreach.wasm
```

The native command replays the demo and prints the final frame checksum. The default is 120 ticks. Supply an integer from 0 through 36,000 to change the run length.

## Inside the game

### Build a shield

Each wave lays out a mirrored grid of glass, concrete and charged cells.

### Trigger a chain reaction

An electric cell sends a delayed pulse two grid steps in every direction.

### Aim the rebound

Four short steps per tick catch impacts and steer the ball according to where it hits the paddle.

### Draw the materials

Highlights, cracks and bolts tell you how a block will react before you hit it.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Clear held inputs when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
