# UltraEngine Studio

A native macOS editor for designing small 3D scenes, playing them and recording a shot. Open **UltraEngine Studio.app** on Apple silicon. Start with **Meridian** for animation or **Circuit** for game design. Neither project needs a browser or a server.

## Make a shot

1. Select **Animate**. Click a ring in the viewport or search for it in the Outliner. The inspector shows its keyed transform, material and motion curves.
2. Scrub the ruler to an empty frame. Drag an angle left or right to change the pose. For a static object, set the first key with **K**, move to another frame, then change its pose. Editing a keyed object records a key at the playhead.
3. Drag a diamond to retime a key. Occupied destinations keep the existing key. The first lane follows selection. Scroll the other lanes to reach more tracks.
4. Drag the background to orbit and scroll to zoom. In Move, Rotate or Scale, drag the object itself. Hold Option while dragging to orbit. Snap constrains position drags to five-unit increments. Select a field to type a value, then press Return. Colors take six hexadecimal digits.
5. Click **Save as** for a local `.uestudio` project. **PNG 4K** renders a 3840 × 2160 still. **Movie** samples all 240 frames at 30 fps into a silent 1920 × 1080 Photo JPEG QuickTime movie. Escape cancels the export. Both exports hide selection and the editor grid. The camera uses the current orbit for the entire shot and reframes for 16:9.

## Build a game

Open **Circuit** and press **Playtest**. Collect the three gold spheres and enter the green goal. Escape returns to authoring with the scene and history intact. Try changing the layout of the gates before replaying.

To start from scratch, choose **New** then **Game**. Add a sphere from **Content**, give it the **Player** role and position it clear of any walls. Add a second shape, move it aside and give it **Goal**. Add optional **Pickup** and **Wall** objects. Choose **Playtest**. The simulation needs one player, at least one goal and a clear spawn. Movement runs at 60 Hz on XZ. Gameplay objects use their starting footprints. Keyed scenery keeps moving.

| Input | Action |
| --- | --- |
| ⌘N, ⌘O, ⌘S, ⇧⌘S | New, open, save, save as |
| ⌘1, ⌘2, ⌘3 | Layout, Animate, Game |
| ⌘F, Return, Escape | Search by name, type or role, keep the filter, clear the filter |
| Q, W, E, R | Select, move, rotate, scale |
| ⌘D, Delete, Return | Duplicate, remove, rename selection |
| ⌘Z, ⇧⌘Z | Undo, redo |
| Space, ←, →, Shift + arrow | Play or pause, step, jump to either end |
| K, G, F, Tab | Toggle key, grid, reset view, solo viewport |
| ⌘E, ⇧⌘E | Render still, render movie |
| ⌘R, WASD or arrows, R, Escape | Playtest, move, restart, return to editing |

Click the project title to rename it. Save again after changing the playhead if you want that frame restored on open. The history holds 32 changes. The project stores up to 32 primitive objects, their names, roles, current frame, selection and animation tracks. Camera orbit, zoom, grid, tools and panel settings are session state. Names are 1–31 printable ASCII characters. Paths support Unicode.

The curve display is read-only. Drag keys in the sequencer or edit values in the inspector. The current editor previews a single scene, with a fixed eight-second duration and six primitive types. External mesh import, scripting, audio tracks in the editor, a general physics editor and standalone game packaging remain open.

## Rebuild on macOS ARM64

Use a verified native compiler and the repository's [confinement instructions](../ultraboot/ci/README.md). Run from the root with `ULTRAC` pointing to the compiler launcher and `RUN_NATIVE` pointing to the native execution launcher for a writable scratch root. The packaging helper emits the icon and property list with Ultra's native bundle library.

```sh
export ULTRA_LIB_PATH="$PWD/lib"
work=$(mktemp -d "$TMPDIR/Studio.XXXXXX")
app="$work/UltraEngine Studio.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
bin="$app/Contents/MacOS/UltraEngineStudio"
"$ULTRAC" build --native --deny-legacy-ptrs --strip --lib-dir lib tools/UltraEngineStudio/main.ultra -o "$bin"
"$ULTRAC" build --native --strip --lib-dir lib tools/UltraEngineStudio/pack/main.ultra -o "$work/pack"
"$RUN_NATIVE" "$work/pack" "$app/Contents/Info.plist" "$app/Contents/Resources/AppIcon.icns"
"$RUN_NATIVE" "$bin" --screenshot "$work/Studio.png" --save "$work/Meridian.uestudio"
"$RUN_NATIVE" "$bin" --open "$work/Meridian.uestudio" --frame 87 --png "$work/Still.png" --movie "$work/Shot.mov"
"$RUN_NATIVE" "$bin" --circuit --save "$work/Circuit.uestudio" --playtest --screenshot "$work/Playtest.png"
```

Use **Open** inside Studio to load a document. The app bundle is a local development build. The packaging helper does not install, notarize or publish it. The UI uses AppKit, CoreText and native file panels. [RFD 0043](../../docs/rfds/RFD0043-studio.md) describes the rendering and platform boundaries.
