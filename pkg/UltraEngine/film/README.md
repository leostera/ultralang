# Write a film in Ultra

Start with [Iris](../../../examples/ultrafilm/main.ultra) for a moving 3D sculpture or [the six-shot reel](../../../bench/showcases/native/reel.ultra) for an edit of recorded gameplay. This example needs no source media.

```ultra
use UltraStudio/director

fn main () effects(io,state,trap)
  s = film_script "Contact"
  d = director s
  length = director_int d "length" 90 60 210
  film_clip s "#orbit" 0 length
  film_fade s 8 12
  film_title s "CONTACT" 0 length 0 460 100 FILM_PARTICLES 0xffffff
  film_clip s "#black" 0 (film_seconds 2)
  film_title s "getultra.dev" length 60 0 500 48 FILM_TERMINAL 0xffbd75
  return director_run d
```

## Try the 3D example

On an Apple silicon Mac, use the [verified native toolchain](../../../tools/ultraboot/ci/README.md) from the repository root. Set `ULTRAC` to the compiler launcher, `RUN_NATIVE` to the native execution launcher and `TMPDIR` to their writable scratch directory. Build once, then change the sculpture from the command line.

```sh
export ULTRA_LIB_PATH="$PWD/lib"
out=$(mktemp -d "$TMPDIR/iris.XXXXXX")
"$ULTRAC" build --native --deny-legacy-ptrs --strip --lib-dir lib \
  examples/ultrafilm/main.ultra -o "$out/iris"
"$RUN_NATIVE" "$out/iris" "$out/Iris.ufilm" --set bands 7 --set twist 2450 \
  --check --draft --frame 51 --png "$out/Sketch.png"
"$RUN_NATIVE" "$out/iris" "$out/Iris.ufilm" --check --save --4k \
  --frame 51 --png "$out/Still.png" --movie "$out/Iris.mov"
```

The first argument gives the project location and anchors relative media paths. Put `--set NAME INTEGER` pairs immediately after it. The program reads each declared parameter once per run. Omitted values use the defaults in source. Unknown names, duplicates and out-of-range values fail. Use fresh output paths in existing folders.

- `--check` samples the first and last frame of every clip, measures text against the design frame and checks the sound mix for clipping. It can miss errors inside a clip.
- `--save` writes the ordinary editable `.ufilm` and each embedded `.uestudio` scene. Referenced external clips stay in place. Each file is written atomically. Keep new takes in separate folders.
- `--frame N --png FILE` samples one frame. `--movie FILE` always renders the whole edit. The default is 1080p. Use `--4k` for 3840 × 2160. Add `--draft` for faster 3D scene sampling. `--clean` hides captions.
- Open the saved film in [UltraStudio](../../UltraStudio/README.md) to scrub, adjust cues and export. Open the scene separately to move parts or edit keys. Reopen the film to reload a changed scene. Changes made in the editor stay in the project files. Rebuilding from source starts a new take.

## Compose a timeline

Import `UltraEngine/film` alone to build, test or serialize on the CPU. `UltraStudio/director` brings in the same constructors and the native host. A script remembers its first error in `s.error`. Check the result of `film_resolve s` before using the detached `Film` with `film_write`. The director does this automatically.

| Call | Result |
| --- | --- |
| `film_script name` | Start at frame zero. Read `s.cursor` to mark the next cut. |
| `film_clip s path trim frames` | Append a movie, a previously defined scene, or a built-in background. Advance by the clip length. |
| `film_scene s path doc trim frames` | Snapshot a keyed scene under a new relative `.uestudio` path and append it. |
| `film_title s text at frames x y size style rgb` | Draw on a 1920 × 1080 design frame. Use x = 0 to center. |
| `film_caption s text at frames` | Add a centered, removable subtitle. |
| `film_sound s path at trim frames gain` | Mix a 48 kHz signed 16-bit little-endian stereo PCM file. Unity gain is 1000. |
| `film_fade s attack release` | Fade the most recently added cue. Both durations must fit. |
| `film_seconds n` and `film_beat bpm index` | Convert whole seconds or an absolute beat position to an edit frame. Out-of-range results return −1. |

Picture advances time. Sound and lettering can overlap and cross cuts. Frame zero is the start and the end is exclusive. The clock is 30 fps, including trims of 60 fps footage. An edit holds at most 5,400 frames and 256 cues. A scene holds 32 objects and 240 keyed frames. The scene camera follows Studio’s dolly preset.

Built-in pictures are `#black`, `#field`, `#orbit` and `#grid`. Text styles are `FILM_REGULAR`, `FILM_BOLD`, `FILM_MONO`, `FILM_TERMINAL`, `FILM_PARTICLES` and `FILM_LABEL`. Particle and terminal titles accept printable ASCII. For a custom 3D source, use [the document primitives](../runtime/editor/document/) and key the poses before inserting the scene.
