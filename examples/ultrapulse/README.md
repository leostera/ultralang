# UltraPulse

Tap the lane with the bright gate as it reaches the glowing line. Use left arrow, Space and right arrow, or tap the matching third of the screen.

Press once to start. There are four beats of count-in before the first gate. The first eight gates arrive on alternate beats, then one arrives every beat. Tap separately for each of the 40 gates. The timing window extends eight ticks each way, with a perfect hit within three ticks. The first correct early tap locks in, even if another pad is pressed. An early or late label means the hit still counted. Seven misses end the run. Tap or press Space to retry after the results screen. Press R for a fresh start.

The sound is an original synthesized drum pattern at 120 beats per minute. Immediately after each tick, `web_audio()` returns the address of 800 signed 16-bit mono samples at 48 kHz. Copy or queue them before the next tick. No audio file or browser oscillator is involved. The 60-tick demo checksum is 724437489.

## Run or build

From the UltraLang checkout, choose a fresh output path when rebuilding.

```sh
ultra check examples/ultrapulse
ultra test examples/ultrapulse --verify-opt
ultra run examples/ultrapulse -- 120
ultra build examples/ultrapulse --target wasm --strip -o ultrapulse.wasm
```

The native command replays the demo and prints the final frame checksum. The default is 120 ticks. Supply an integer from 0 through 36,000 to change the run length.

## Inside the game

### Build the beat

One block of 800 mono samples fills each 60 Hz tick at 48 kHz.

### Grade a tap

A hit within three ticks of the gate earns double points and a longer combo increases the score.

### See the percussion

The halo reads 64 groups of samples from the same audio block the browser plays.

### Project a gate

A quadratic depth curve places every gate on the hit line at its scheduled beat.

## Browser controls

The host calls `web_start()` to allocate the 640 × 360 RGBA framebuffer and get its address. Each `web_frame(address, x, y, down)` advances 1/60 second and returns the tick count. Send pointer coordinates in image pixels, both −1 when outside, and 1 while pressed. Call `web_keys(mask)` on key changes, with left = 1, right = 2, Space = 4, up = 8, down = 16 and R = 32. Clear held inputs when the window loses focus.

`web_reset()` returns to the demo. `web_checksum()` digests the current frame. Use JavaScript `BigInt` for integer inputs and outputs. The Wasm module requires no imports.
