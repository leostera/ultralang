# UltraPixel

Animate a 20 × 20 sprite with six poses. Pick a swatch or X for transparency, then drag on the grid. Select a thumbnail to work on another pose. Onion Skin shows the previous frame, Copy Next overwrites the next frame and advances, and Clear erases the active frame. Reset restores the jellyfish.

The preview runs at six frames per second. Download the 120 × 20 transparent PNG and timing JSON before leaving. The browser only encodes the packed pixels and saves files. No edits are stored on a server.

Run `ultra run examples/ultrapixel -- 60` or `ultra test examples/ultrapixel --verify-opt` to check replay, stroke interpolation and the sheet layout.
