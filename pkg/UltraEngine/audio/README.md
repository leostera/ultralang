# Stereo PCM mixer

`UltraEngine/audio` mixes signed 16-bit game audio into a fixed stereo output buffer. Give sounds a world position or play them directly in the listener's ears. The host supplies decoded samples and sends completed blocks to its audio device.

```ultra
use UltraEngine/audio

test sound_on_the_right
  pcm = ptr_cast(i16, buf_alloc 4)
  pcm[0] = 2000
  pcm[1] = -1000
  clip = audio_clip pcm 2 1 48000
  m = audio_create 48000 8 128
  audio_listener m 0 0 0 0
  id = audio_play m clip 0 AUDIO_UNITY
  assert_eq (audio_position m id 50 0 0 100) 1
  assert_eq (audio_mix m 128) 128
  assert_eq m.samples[0] 0
  assert_eq m.samples[1] 1000
  assert_eq m.samples[3] (-500)
  assert_eq m.samples[5] 0
  assert_eq (audio_active m id) 0
end
```

## Source and output

Create `audio_create rate capacity block_frames` once. It reserves the voices, 64-bit accumulation buffer and interleaved stereo output. `audio_clip samples frames channels rate` allocates a descriptor that borrows a `ptr i16`. Keep the source alive while any voice uses it. A mono frame occupies two bytes and a stereo frame occupies four bytes, left before right. Pass raw PCM without container headers. Storage must cover every declared frame.

| Parameter | Accepted range |
| --- | --- |
| Source and output rates | 8,000–192,000 Hz |
| Source channels | 1 or 2 |
| Source frames | 1–16,777,216 |
| Simultaneous voices | 1–256 |
| Maximum output block | 1–65,536 frames |
| Position per axis | −67,108,864 through 67,108,864 |
| Audible radius | 0–67,108,864 |

Invalid constructors return zero. Call `audio_mix m frames` with a positive size up to the reserved maximum. On success it returns that frame count and writes `2 * m.frames` samples into `m.samples`. Consume the first `4 * m.frames` bytes before mixing again. Invalid requests return zero and preserve the previous block and playback cursors. An empty mixer writes silence.

After construction the mixer allocates nothing. Apply controls between blocks on the same thread that mixes them. Each block uses one listener pose and one gain pair per voice. The mixer sums voices before applying master gain and saturating to the signed 16-bit range. `m.clipped` counts saturated channel samples in the last block. Lower the master gain to restore headroom.

## Playback

`audio_play m clip looping gain` starts at source frame zero. Pass 0 to play once or 1 to repeat the whole clip. A full pool rejects playback and returns zero. A positive ID refers to one generation of a voice in this mixer. Finished and stopped voices release their slots. Reusing a slot cannot let an old ID control its new sound.

- `audio_active m id` checks a handle. `m.active` includes paused and inaudible voices. `audio_stop m id` releases one immediately.
- `audio_gain m id gain` and `audio_master m gain` accept 0–4096. `AUDIO_UNITY` is 1024. Muting preserves playback speed.
- `audio_rate m id speed` accepts 0–8192. Zero pauses the cursor and silences the voice. Normal speed is 1024. Changing speed also changes pitch.
- `audio_cursor m id` gives the whole source frame at the next read position, or −1 for an inactive ID. `audio_seek m id frame` accepts indices from zero through the final source frame and clears the fractional position.

Controls return one on success and zero on rejection. The resampler keeps an exact rational position between blocks. Linear interpolation wraps from last to first on a loop and holds the final sample until a one-shot ends. There is no anti-aliasing filter for strong downsampling.

## Listener and sources

`audio_listener m x y z yaw` sets the listener pose. Y points up. At yaw zero, forward is +Z and right is +X. A full turn is 4,096 units. `audio_position m id x y z radius` sets the source in the same coordinate system.

A positive radius treats the source as a point. Stereo input is averaged to mono. Gain falls linearly with 3D distance to silence at the radius. The projection onto the listener's right axis attenuates the opposite ear. A source directly overhead is centered. Setting radius zero restores direct playback, preserving stereo separation. The mixer models yaw and distance only. It supplies no occlusion, propagation delay or reflections.
