# UltraPutt

Play three holes of miniature golf on the Lantern Islands. Par for the round is eight strokes.

Drag anywhere on the canvas, pulling away from the direction you want the ball to travel. Pull farther for more power, then release to putt. Return to the starting point before releasing to cancel. With a keyboard, use left and right to aim, up and down to change power, and Space to putt. Tap or press Space after sinking a putt to continue. R restarts the round.

The dotted line predicts the shot. Amber dots follow a bank, orange dots follow a blade strike, and the ring marks the predicted resting place. Watch for **On target** to time a shot through the moving sails.

- **Breakwater, par 2.** Start with a clear line between the two bumpers. Too much speed can carry the ball over the cup.
- **Sunset Rise, par 3.** Lay up to the right of the first bumper, then climb the ramp to the left of the second one. The slope can send a weak shot back down.
- **Night Mill, par 3.** Put enough power behind the shot to crest the ridge, then wait until the gap between the blades lines up with the ball.

## How it works

The ball keeps eight fractional bits of position and speed in a world measured in centimetres. The game and preview both run the same 60 Hz update for rolling resistance, gravity along the slope, rebounds, rotating blades and cup capture. The camera transforms a screen drag back into a direction on the green. UltraEngine draws the islands, tapered lighthouse, windmill and moving sails with depth-tested triangles. Ultra also draws the sea, guide and scorecard. There are no asset downloads or host drawing calls.

## Run and verify

From the repository root, use a bootstrapped Ultra CLI and a fresh Wasm output path.

```sh
ultra test examples/ultraputt --verify-opt
ultra run examples/ultraputt -- 60
ultra build examples/ultraputt --target wasm --strip -o ultraputt.wasm
```

The idle checksum after 60 ticks is `1872879786`. Native replay defaults to 120 ticks and accepts 0 through 36,000. The tests include a five-stroke keyboard replay of all three holes and a pointer shot on Breakwater.

The zero-import Wasm module exports `web_start()` for the 640 × 360 RGBA image address. Submit keyboard transitions with `web_keys(mask)` and advance a tick with `web_frame(address, x, y, held)`. Pass −1 for absent coordinates. Key bits are left 1, right 2, Space 4, up 8, down 16 and R 32. Use `web_cancel()` on lost focus, `web_reset()` to return to tick zero, and `web_checksum()` to compare frames.
