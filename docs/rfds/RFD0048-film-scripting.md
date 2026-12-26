# RFD 0048 · Films authored in Ultra

## Decision

A short film can begin as an Ultra program. The [authoring library](../../pkg/UltraEngine/film/) builds the same `Film` the [desktop editor](RFD0044-studio-film.md) reads. A script can combine live keyed scenes, recorded gameplay, generated pictures, titles, captions and PCM cues. Ordinary functions and loops can generate variations. Building the program uses the normal Ultra compiler. The editor only opens data.

The reference workflow in [Bloodshot](https://github.com/anomalyco/bloodshot) motivated the fast path from parameter change to still to film. This implementation uses the existing Ultra edit clock, document format and [native renderer](RFD0047-native-movies.md). No external film runtime is needed.

## Contracts

- The engine film module imports the animation and runtime libraries. It never loads a window system or executes a CLI. Every picture advances the cursor. Absolute beat rounding avoids cumulative drift. An invalid cue stops assembly and the script keeps its first diagnostic. Resolving round-trips through the editor codec to detach the finished edit.
- Inserting a document snapshots its bytes immediately. Later procedural edits to the same object cannot change a previous shot. A video cue with a relative `.uestudio` source names the snapshot. Repeated cuts can refer to its name. The editor needs the new scene reader to play this source type.
- Each monitor or export owns one lazily allocated document and Metal viewport. Sampling seeks to the source trim plus local frame. Preview uses a single sample. Final rendering uses the cinema settings. Existing video, audio, grading and overlay behavior stays shared. There is no intermediate movie when sampling a scene.
- The native [director](../../pkg/UltraStudio/director/) validates integer controls, checks output paths and invokes the editor's batch operations. It can render straight from memory. Saving writes scenes before the timeline, with a fresh name for every destination. Each write is atomic. A storage failure midway through a multi-file save can leave completed scenes. GUI changes are independent of the program.
- Both [combat demonstrations](../../bench/showcases/native/) run the same simulation for play and scripted capture. They generate Metal kernels from Ultra and submit native 4K color buffers to the Studio encoder. An unsuccessful Metal completion must propagate before the writer queues a frame. The FPS models ammunition and outgoing hits. Enemy fire is visual. The RPG uses the first chamber of the existing simulation.

## Verification and scope

Exercise invalid timing, cross-cut sound, snapshot independence, scene reuse, seek recovery and command failure. Compare frames produced by a program with the same frames reopened from disk. Decode the games and final edit to verify frame counts, packet timing and movement. [Iris](../../examples/ultrafilm/main.ultra) needs no source movies. The [reel](../../bench/showcases/native/reel.ultra) uses six existing native masters by default. [Live scenes](RFD0049-fidelity.md) reduce this to four.

The current format uses a single picture track and supports one moving lens preset for inline scenes. Live sources use the editor's primitive shapes and animation keys. The engine authoring code is portable. Rendering these projects and playing the two native encounters currently require Apple silicon and Metal.
