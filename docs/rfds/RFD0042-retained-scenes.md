# RFD 0042 · Retained rendering, editable scenes and playback

**Implemented subset, 2026-12-26**

## Decision

Keep the [software and streaming paths](RFD0041-ultra-engine-runtime.md) for deterministic replay and small programs. Add a [retained device](../../lib/UltraEngine/render/device/) for scenes with repeated geometry. Give every instance one entity handle and a 64-byte record. Cache geometry, indices and texture storage by slot, resource identity and revision. Group the instances by slot in stable traversal order. Replacing a mesh or refreshing a deformation increments the upload work only for affected slots.

The [Observatory scene](../../bench/engine/foundry/) is the acceptance workload. A viewer can move the light, edit a part while its parent is animated, reverse the edit, save a pose and recover the whole scene after device loss. A capture host can evaluate exactly the same world at a specified frame. The programs, layout and semantics of existing games stay independent.

## Ownership and budgets

- Ultra generates mesh data, normals, UVs, shot motion, projection, shadow transforms, materials, shader expressions, entity IDs, animation and commands. WebGL2 compiles the generated GLSL ES programs. The [browser bridge](../../bench/engine/foundry/webgl2.mjs) owns the context, buffers, texture objects, bindings, instanced calls and readback. The host supplies UI events, local file access and video encoding.
- Each camera uses its own instance storage. The light pass can see shadow casters outside the camera frustum. This first device path submits all bound instances and relies on hardware clipping. Spatial partitioning and independent visibility lists per pass remain useful next steps.
- Geometry setup precomputes area-weighted smooth normals or splits flat corners. Smooth geometry uses a single face color and optional sampled albedo. A material combines analytic sky light, directional lighting, shadow comparisons, a metallic and roughness model, emission, tone mapping and distance fog. Surface parameters are per resource. Poses are per entity.
- A device loss invalidates all GPU objects. The scene remains in Ultra memory. The editor pauses, invalidates the selection and waits for a replacement adapter. Picking a lost, disposed or uninitialized target returns −1. A new device uploads every live mesh once.
- The user can save transforms separately from geometry. A [prefab](../../lib/UltraEngine/world/prefab/) constructs new objects. An [editor snapshot](../../lib/UltraEngine/runtime/editor/snapshot/lib.ultra) applies to matching live topology only. Validate the entire file before changing any local channel. Old undo commands cannot follow a reused entity slot.

## Other shared systems

| System | Current contract | Validation and limits |
| --- | --- | --- |
| Animation | [Skeleton clips](../../lib/UltraEngine/animation/skeleton/) and [four-weight CPU skinning](../../lib/UltraEngine/runtime/play/skin/) | Sample from rest, blend shortest angular channels, recompute bounds. A collapsed triangle rejects the new pose. [Native and Wasm replay](../../bench/engine/skin/) tests a deformed mesh. GPU skinning and retargeting remain open. |
| Physics | [Swept candidate index](../../lib/UltraEngine/physics/) with an exhaustive fallback | [The replay](../../bench/engine/physics/) checks identical contact order and body state. Dense contacts can still exhaust a tick budget. Rotated convex bodies, friction and constraints need a larger solver. |
| Navigation | [Weighted A*](../../lib/UltraEngine/navigation/) with a bounded search and route invalidation | Elevation limits and blocked corners are explicit. One walkable height per grid column excludes overpasses. Navigation meshes, crowds and behavior trees remain open. |
| Effects | [Pooled emitters](../../lib/UltraEngine/effects/) with deterministic bursts, drag and floor contact | Fixed slots reuse world nodes. Expired nodes become invisible. No fluid simulation or GPU particle simulation. |
| Audio | [Stereo PCM mixer](../../lib/UltraEngine/audio/) with rate control, distance, panning and looping | The host supplies decoded samples and the output device. Environmental acoustics and decoding remain open. |
| Tools | [Transform history](../../lib/UltraEngine/runtime/editor/) and an offline viewport | The current inspector edits local position and yaw. General level creation, asset browsing, material authoring and timeline editing need more tools. |

Runtime modules connect otherwise separate subsystems. Navigation and audio can depend on core. Effects can depend on core and world. The [dependency check](../../bench/showcases/check-layers.mjs) enforces those edges. The [detour test](../../lib/UltraEngine/runtime/play/lib.ultra) moves one object along a computed route, updates its stereo position and publishes an attached particle burst through the device.

## Evidence and next gates

[Device samples](../../bench/engine/foundry/results.json) include the first upload, steady-state timings and readback checks at both resolutions. The tested scene submits 149,904 camera triangles in 24 groups and a further 21 groups for shadows. Explicit upload volume falls from 5,229,484 bytes to 51,520 per subsequent frame. Compare future changes using the same workload and GPU. An offscreen draw time cannot predict frame pacing under full gameplay load.

Next gates include streaming a larger authored level while preserving entity references, rendering skinned crowds with retained buffers, synchronizing a movie with mixed sound and recovering a replicated world after network loss. Multiplayer replication, a full content pipeline and a general-purpose editor are still open projects.
