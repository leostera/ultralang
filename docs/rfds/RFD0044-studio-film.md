# RFD 0044 · Workspace packages and film editing

**Implemented subset, 2026-12-26**

## Decision

Place [UltraEngine](../../pkg/UltraEngine/) and [UltraStudio](../../pkg/UltraStudio/) in sibling package directories. Retain the existing `use UltraEngine/…` imports for games. The [loader](../../lib/compiler/loader.ultra) searches the workspace library directory before its sibling package directory. Explicit cache isolation still applies. Aliases of a source file share a single module. Distinct files with the same leaf name in separate workspaces must stay distinct.

Moving the engine must not change the import paths inside an offline installation. The [archive builder](../../tools/release/build-pkgs.mjs) includes the engine under the original standard package layout. Its test inventory now has a separate engine root. Historical release metrics count both roots together. Studio has a separate native build and an explicit dependency on the engine. Neither manifest implies independent publication.

## Two project types

A scene stores editable geometry and animation tracks. Render a scene to a movie to use it in a film. A film stores a timeline of references to media and generated graphics. The two documents have independent save paths and undo history. Opening the project browser or a film should not require a Metal viewport.

[Film cues](../../pkg/UltraEngine/animation/edit/) use half-open intervals at 30 fps. One frame maps to 1,600 stereo sample pairs at 48 kHz. A picture occupies one lane. Titles composite in file order, and captions may be hidden. The [mixer](../../pkg/UltraEngine/audio/mix/) combines overlapping sound cues before the final amplitude clamp. Absolute paths, parent traversal, overlapping pictures and cues beyond the end fail validation.

## Preview and delivery

[Studio](../../pkg/UltraStudio/film/) uses the same frame sampler for the monitor, stills and export. Interactive playback follows elapsed time and may skip a picture. Offline export requests every frame in order. The movie writer stages a sibling file and records an index for JPEG pictures and PCM sound. The 32-bit offsets cap output at 4 GiB. A captured view of the editor uses the actual workspace with the playhead advancing. Use a prior edit as the source of that screen recording to avoid a circular dependency.

Ultra owns timing, composition, mixing, UI state and container writing. macOS supplies AppKit, CoreText, media decoding, bitmap codecs, audio playback and Metal. The scene viewport uses a Metal shader. Browser examples remain independent Ultra programs with Wasm host bridges.

## Acceptance

- Open a saved scene, export a shot, cut it next to captured game footage and place timed speech, effects and captions.
- Scrub across a cut, change the text, save and reopen. Export with captions on and off. Verify picture count and PCM length are identical.
- Move the project with its media and render it again. A missing source must fail export without replacing the destination.
- Keep 4K stills, offline movie capture and interactive frame times separate in reports.

The initial format limits films to 180 seconds and 256 cues. Imported movies contribute picture only. Sound sources are prepared as PCM files. Live scene links, general multitrack video and independent package publication remain open.
