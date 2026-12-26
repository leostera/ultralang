# UltraReplay

Drag in a panel to record up to four seconds at 60 Hz. Releasing early holds the last position for the rest of the trace. Scrub the timeline or jump to the first differing tick. The demo compares two variants of the same simulation. One loses energy on impact.

Choose two trusted local Wasm builds with the gallery ABI to run your recording against them. Modules must have no imports and export web_start, web_width, web_height, web_frame and web_checksum. Build each revision with `ultra build examples/ultrabreach --target wasm --strip -o "$work/revision.wasm"` using distinct output paths. Both builds receive the same normalized pointer trace with the primary button held. New recordings restore the demo until you compare again.

The browser supplies a worker for isolated execution and file access. Ultra compares all 64 bits of each checksum. The plots show the low 16 bits, counters the low 32. Equal checksums cannot prove equality of hidden state.

Run `ultra run examples/ultrareplay -- 60` or `ultra test examples/ultrareplay --verify-opt` for deterministic replay and first-mismatch tests.
