# UltraScope

Scrub a four-second frequency sweep or open a local recording. The top trace shows peak amplitude, the lower plot shows frequency against time, and the right-hand bars show the selected spectrum. The frequency readout is the strongest non-DC bin, rounded down to whole Hz.

The browser supplies up to 2,097,152 decoded samples of the first channel. A 512-point fixed-point FFT with a Hann window runs entirely in Ultra. At the default 24 kHz each bin spans 46.875 Hz. The heat map uses a logarithmic brightness approximation. It samples 512 windows over the track, so brief transients can fall between columns. Reset restores the generated test signal.

Run `ultra run examples/ultrascope -- 120` for a native replay or `ultra test examples/ultrascope --verify-opt` to check the spectrum and replay.
