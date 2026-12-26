# Texture sampling

Create storage once, fill the base image and build the smaller levels. Sampling and rebuilding the mip chain reuse that storage.

```ultra
use UltraEngine/render/material

fn checker_texture () -> Texture2D effects(read,write,alloc,trap)
  t = texture_create 2 2
  t.pixels[0] = 0xff0000ff
  t.pixels[1] = 0xffff0000
  t.pixels[2] = 0xffff0000
  t.pixels[3] = 0xff0000ff
  texture_mips t
  return t
```

- `texture_create width height` accepts either axis from 1 through 4,096 and returns 0 outside those limits. The base image starts transparent black. Each pixel is a little-endian RGBA word, written as `0xAABBGGRR`. The base index is `y*width+x`.
- `texture_sample t u v level` returns a packed RGBA word. Both axes repeat every 65,536 signed coordinate units. Positive U moves right and positive V moves down. Level zero is the original image. Level requests clamp to initialized levels.
- `texture_mips t` regenerates the full chain after edits and returns the number of levels including the base. Until the first call only the base is available. Later base edits take effect at level zero immediately. Rebuild before sampling coarser levels.
- `t.levels` counts reserved levels, `t.ready` counts initialized levels and `t.offsets[i]` is a texel offset into `t.pixels`. Each next level halves both dimensions, rounding down and keeping at least one texel on each axis. A complete chain ends at 1×1.

On the checker above, `texture_sample t 16384 16384 0` reads the center of the red upper-left texel. At `0 0`, the filter blends all four neighbors across the repeat seams. The result is `0xff800080`, also the color of the checker’s 1×1 mip.

Bilinear filtering rounds once per channel using both fractional coordinates. Mips use area-weighted box filtering, so odd dimensions retain their final row and column. Both filters operate on the stored channel values independently, including alpha. Supply premultiplied colors if the downstream blend expects them.
