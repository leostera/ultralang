# RFD 0041 · A shared scene for games and film

**Implemented runtime subset, 2026-12-26**

## Decision

Keep the small imports in [RFD 0040](RFD0040-ultra-engine.md) available to existing examples. Add an opt-in [world](../../lib/UltraEngine/world/scene/) and [render pass](../../lib/UltraEngine/render/pipeline/) for projects that need many objects, more than one camera or both real-time simulation and frame-by-frame playback.

A single scene can now drive a game view, a scripted shot and a headless test. A creator can attach a camera to a moving object, move the object with the solver, cut to another camera, then pick the same object on either side of the cut. The [camera-cut test](../../lib/UltraEngine/runtime/play/lib.ultra) exercises that path over 16 frames, including a mesh round trip, perspective texturing, collisions and postprocessing.

## Boundaries

- `core` owns time, turn math and replay digests. `world/scene` owns a bounded hierarchy and generation-checked handles. A mesh key identifies a resource in a particular view. An entity handle identifies a moving object in one world. Neither is a pointer to the other.
- `animation/sequence` samples local transforms and camera cuts without touching a framebuffer. `physics` works in fixed ticks without knowing about the hierarchy. `runtime/play` links bodies to roots and cameras to views. A caller chooses the order of writes. Give each animated property one owner per tick.
- `assets/mesh` imports the mesh data layout. It validates a complete asset before replacing a mesh. Runtime texture and UV bindings live separately. A file never encodes process addresses.
- `render/pipeline` owns scratch memory, resource bindings and counters. CPU and GPU paths share bounds tests, detail selection, lighting, projection and clipping. Both store the entity handle for picking. The CPU path also handles textured geometry. The GPU path exposes packed triangles through a narrow device boundary. A host binds and draws the stream. It never walks the world.
- `runtime/input` stays independent of scene playback. [The dependency check](../../bench/showcases/check-layers.mjs) follows every module, rejects cycles and keeps engine layers separate.

The world and render pass use fixed capacities to avoid frame-time allocation. Each concurrent draw needs its own pass and view. World updates and pose projections write scratch fields. Finish the update and isolate mutable state before scheduling concurrent views. A seek can sample a shot directly. Rewinding physics still requires a saved state or replay from a known tick.

## Why two drawing paths

The [scene benchmark](../../bench/engine/) keeps an immediate reference and checks indexed rendering against color, depth and entity IDs. Indexed projection and span rasterization roughly halve software CPU time for the measured workload. Eight million pixels still cost more than a 60 Hz frame on the test host. Device rasterization moves that pixel cost off the calling thread while preserving the same scene input.

A stream uses 60 bytes per emitted triangle. It duplicates shared vertices during upload and leaves mesh transformation on the CPU. The benefit is a small device contract and a predictable fallback. At larger scales, retained mesh buffers and instancing should be measured against this baseline. A GPU frame may differ at shared edges and depth ties. Replay checks requiring exact byte identity use the software renderer.

## Capability map

The middle column describes the current implementation. The last column lists proposed acceptance tests for future work. These are open engineering tasks.

| Area | Available now | Next useful acceptance test |
| --- | --- | --- |
| Runtime and tools | Fixed ticks, buffered input, seeded replay checks, module dependency checks | Record a frame trace with allocations, jobs, task dependencies and per-pass timing on two hosts |
| World and levels | Parent and child transforms, dirty updates, safe handle reuse, mesh keys | Stream a level in cells, unload it, reload a prefab and reject old entity references |
| Assets | Indexed boxes, spheres and custom geometry, validated versioned mesh files | Import an authored scene, persist materials and UVs, hot-reload one resource without rebuilding other meshes |
| Software 3D | Visibility tests, distance proxies, depth, picking, flat lighting, perspective texture sampling, AA and bloom | Render a shadowed, normal-mapped material under moving lights and verify its reference frames |
| Device 3D | Opaque projected triangles, depth and signed picking on a WebGL2 target | Compare retained geometry and instancing, then add textured passes, shader variants, shadows, HDR lighting and dense geometry streaming |
| Animation and film | Rigid transform tracks, eased keys, camera cuts, seek and loop | Scrub a skinned character through a blended, retargeted animation and export synchronized picture and sound |
| Physics | Continuous sphere contacts, static bounds, root bindings, segment queries | Compare a broad phase to brute force, then test resting stacks, rotated convex bodies, friction, joints and character movement |
| Effects and audio | Surface effects, example-specific particles, host device boundary | Pool emitters, collide particles with depth, mix spatial sounds and check a deterministic offline capture |
| Gameplay and AI | Per-example controls and rules | Navigate a changing level, reroute around a blocked path and replay a behavior tree |
| Networking and persistence | Local input and frame digests | Restore a saved world and reconcile two clients after delay, loss and reordering |
| Editor and UI | Picking, HUD and standalone mesh inspection | Select, transform, undo, save and reopen a level with stable asset references |
| Shipping | Portable Ultra sources, native tests and browser replay | Package assets with a standalone player, exercise device loss and measure memory and frame pacing on desktop and mobile |

## Evidence required to extend the runtime

Keep one representative game or shot, a standalone import test, and a replay that exercises each new boundary. Report simulation cost, submission cost, completed frame time and presentation separately. Cross-compilation verifies emission. Runtime claims require execution on the named platform. Keep narrow example imports small enough that changing a scene feature does not rebuild unrelated games.
