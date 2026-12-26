# RFD 0043 · Native Studio and large scenes

**Implemented subset, 2026-12-26**

## Decision

Build the authoring app in [tools/UltraEngineStudio](../../tools/UltraEngineStudio/). Keep editable data, timeline sampling, undo history and fixed-step play in [the portable runtime](../../lib/UltraEngine/runtime/editor/document/). Use the same data and sampler for inspection, playtest, stills and movies. The desktop target owns its window, file dialogs, system fonts and device lifetime. It can launch entirely offline.

### Project boundary

The document owns primitive slots with typed shapes, role and per-object key rows. A transaction saves an undo point before an edit. A drag is one transaction. Validation precedes loading a replacement. A corrupt file leaves the current document untouched. A successful open invalidates camera and selection rendering, including when several batch operations share one process. A playtest takes a private copy so movement and pickups cannot leak into the editable project.

UI and input are local to Studio. A resizable window hosts a Metal viewport, search, thumbnail shelf, compact inspector, sequencer, viewport tools and keyboard shortcuts. The host opts into reusable AppKit events. Event references are borrowed through the current poll. The regular UI queue retains its independent allocation semantics. Screen-space drags approximate translation at the selected view's target distance.

### Rendering and film

The editor uses a dedicated analytic primitive renderer. Ultra packs the document into Metal buffers and generates the shading program. Apple's Metal runtime compiles and executes it. An integer ID attachment supports picking. The current editor has a different renderer and material model from the [retained triangle device](RFD0042-retained-scenes.md). A general mesh asset workflow across both devices is a future milestone.

The interactive view samples wall time. Recording explicitly seeks each frame, hides editor marks and restores the previous frame on exit. The QuickTime writer stages a sibling file and publishes it after building the frame index. Native bitmap services encode JPEG and PNG. A 32-bit offset table limits output to under 4 GiB. The current movie path is silent. The separate [audio scheduler](../../lib/UltraEngine/audio/timeline/) places PCM cues at rational frame boundaries, ready for later integration.

### Game and world runtime

The first game authoring model is one player with walls, pickups and goals on the XZ plane. Scenery can be animated. The separate [animation controller](../../lib/UltraEngine/animation/controller/) schedules and blends skeletal clips and preserves pose continuity on interruption. Neither skeletal import nor multiplayer is in the desktop workflow.

A [world stream](../../lib/UltraEngine/world/stream/) accepts budgeted requests and validates completion tickets against the current camera region. The extra ring keeps hidden cells available for cheap reentry. The application supplies prefab data. The streamer owns residency and generation-safe retirement.

The retained triangle renderer offers an opt-in second index list with independent visibility for camera and shadow casters. Clip planes come from the actual float32 matrices. Bounds belong to the last successfully uploaded revision. Offscreen casters survive and partial intersections still reach the hardware clipper. A split device reserves up to two instance records per object. The bridge uses the combined count for upload and separate stable draw ranges per pass. A [paired benchmark](../../bench/engine/city/) measured substantially less geometry and a small wall-time cost on the reference machine. The shared device stays the default.

### Next evidence

Before connecting the streaming or skeletal paths to the desktop workflow, exercise loading authored meshes and their materials in both devices, preserve object identity during editing and compare replays. Future changes to level scale, audio, constraints and export should include runnable projects covering their full authoring cycle.
