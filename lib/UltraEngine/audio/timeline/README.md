# Audio timeline

Schedule sounds in video frames and render signed 16-bit stereo PCM in blocks. The timeline uses the [UltraEngine mixer](../README.md) for sample-rate conversion, spatial gain and clipping. It has no device, file or renderer dependency.

## Place and preview a cue

This test uses two numeric samples to mark the exact cut. The first video frame is silent. A looping cue starts on the second frame, plays through the third and stops before the fourth. Previewing a frame keeps the playback position intact.

```ultra
use UltraEngine/audio/timeline

test cue_at_picture_cut
  t = timeline_create 48000 30000 1001 4 8 2 1602
  pcm = ptr_cast(i16, buf_alloc 4)
  pcm[0] = 60
  pcm[1] = -40
  clip = audio_clip pcm 2 1 48000
  cue = timeline_cue t clip 1 3 0 1 AUDIO_UNITY AUDIO_UNITY
  assert (cue > 0)

  assert_eq (timeline_scrub t 1) 1602
  assert_eq t.cursor 0
  assert_eq t.samples[0] 60
  assert_eq t.samples[2] (-40)

  assert_eq (timeline_mix t 1602) 1602
  assert_eq t.samples[2*1600] 0
  assert_eq t.samples[2*1601] 60
  assert_eq (timeline_seek t 3) 1
  assert_eq (timeline_mix t 128) 128
  assert_eq t.samples[0] 0
end
```

## Clock and storage

Create one track with `timeline_create rate fps_num fps_den duration cues voices block_frames`. Duration counts video frames. Rate counts stereo PCM frames per second. One stereo frame contains a left and a right sample.

| Argument | Accepted range |
| --- | --- |
| Output rate | 8,000–192,000 Hz |
| Video rate fraction | Both terms 1–1,000,000 with a ratio of 1–1,000 fps |
| Duration | 1–2,147,483,647 video frames |
| Cue slots | 1–4,096 total |
| Voice slots | 1–256 simultaneous sounds |
| Block capacity | 1–65,536 stereo frames |

The constructor returns zero for invalid settings. It reserves all cues, two event indices per cue, the live voice list, the mixer and one output block. PCM working storage uses 24 bytes per block frame including the mixer's accumulator. Memory use stays independent of film duration. Cue insertion, seeking and rendering allocate nothing.

`timeline_boundary t f` returns the output frame index at the start of video frame `f`. It evaluates `floor(f × rate × fps_den / fps_num)` directly. The end boundary at `t.duration` equals `t.length`. Out-of-range indices return −1. For 48 kHz and 30000/1001 fps, the first five frame lengths are 1,601, 1,602, 1,601, 1,602 and 1,602. They total exactly 8,008 stereo frames.

## Cues

`timeline_cue t clip first end_frame source looping gain speed` returns a positive cue ID or zero on rejection. Keep each clip and its PCM buffer alive and unchanged for the lifetime of the timeline.

- Video frame indices start at zero. The interval includes `first` and excludes `end_frame`. Both must be within the film and the interval must be nonempty.
- `source` is a zero-based **input PCM frame** within the clip. Set `looping` to 0 for one pass or 1 to repeat. A loop starts at the trim offset on its first pass and wraps to sample zero on later passes.
- `gain` ranges from 0 through 4,096. `speed` ranges from 1 through 8,192. Both use 1,024 for unity. Changing speed also changes pitch.
- `timeline_position t cue x y z radius` sets a point source for that cue. A radius of zero restores direct mono or stereo playback. Use `audio_listener t.mixer x y z yaw` and `audio_master t.mixer gain` for listener and bus controls. The timeline exclusively manages mixer voices.

Insert cues in any order between renders. Rejected edits preserve the schedule. A one-shot ends when the source runs out or the cut arrives, whichever comes first. Stops precede starts at a shared boundary. A cue that would exceed the available simultaneous voices is rejected during insertion, including when its gain is zero. Authoring checks and inserts in linear time in the cue count.

## Export, play and seek

For offline export, start at zero. Call `timeline_mix t block_frames` until it returns zero. After each positive return `n`, write exactly `4*n` bytes from `t.samples` to your stereo PCM destination. The final block may be short. The same calls work for playback with varying block sizes. `t.cursor` is the next output frame index. `t.frames` and `t.clipped` describe the latest valid block, including every cue change inside it. Requests beyond capacity or below one return zero without moving the cursor.

`timeline_seek t f` jumps to a video frame. `timeline_seek_sample t n` jumps to an output PCM frame. The end boundary is valid for both. Success returns one and an invalid target returns zero without moving playback. The next render rebuilds the active list from scheduled events and computes each fractional source position directly. No skipped audio needs to be mixed.

`timeline_scrub t f` previews one complete video frame in the same output buffer and returns its PCM frame count. Consume earlier output first. The playback cursor stays put. If the frame is invalid or too large for one block, the function returns zero and preserves the prior block. For longer video frames, seek and render smaller chunks up to the next boundary.
