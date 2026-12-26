# UltraLensing

Watch the back of a rotating disk appear above and below a black hole. Move the pointer to tilt the disk and roll the camera. Hold to zoom. The scene is an illustration with an idealized thin disk, a non-spinning lens, procedural light and an invented palette.

The [renderer](main.ultra) runs entirely on the CPU. It precomputes light paths at 2,048 impact parameters and 512 angles. The inverse radius follows `u'' = 1.5 u² − u` in Schwarzschild radius units. Two crossings of the disk plane give the directly visible image and a second view of the underside. The renderer interpolates the path table, stores the geometry of each pixel, and reuses it until the viewpoint changes. Moving the camera costs extra work.

Every tick advances the angular phase of the gas, shades the two crossings, and filters their glow. The sky is procedural. The palette, brightness falloff and stylized photon ring are artistic choices. This is not a quantitative model of a telescope observation.

## Replay

From the repository root with a current Ultra toolchain, run

```sh
ultra test examples/ultralensing --verify-opt
ultra run examples/ultralensing -- 60
work=$(mktemp -d)
ultra build examples/ultralensing --target wasm --strip -o "$work/lens.wasm"
```

The native replay renders 1–36,000 frames (120 by default) and prints a 32-bit FNV-style checksum of the final RGBA words. Frame 1 gives `3219745672`. Frame 60 gives `3476016379`.

## Browser interface

The Wasm module has no imports. Use `web_start()` to get the persistent pixel address and `web_width()`, `web_height()` for its 768 × 432 dimensions. Call `web_frame(address, x, y, down)` once per 1/60 second. Pass integer pixel coordinates or −1 for both coordinates outside the canvas. Read the RGBA bytes directly from memory. `web_reset()` restores the initial observer and clock. Advance one tick to redraw. `web_checksum()` hashes the last rendered frame.
