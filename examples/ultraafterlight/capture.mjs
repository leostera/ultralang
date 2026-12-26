// A fresh Ultra instance renders all 600 frames. Pipe its RGBA bytes to an encoder.
import { readFileSync } from 'node:fs'
import { once } from 'node:events'

const { instance: { exports: film } } = await WebAssembly.instantiate(readFileSync(process.argv[2]))
const pixels = Number(film.web_open(film.web_4k_scale()))
if (film.web_width() !== 3840n || film.web_height() !== 2160n) throw Error('Expected a 4K framebuffer')
for (let frame = 0n; frame < 600n; frame++) {
  if (film.web_seek(frame) !== frame) throw Error('Frame seek failed')
  const data = new Uint8Array(film.memory.buffer, pixels, 3840 * 2160 * 4)
  if (!process.stdout.write(Buffer.from(data))) await once(process.stdout, 'drain')
}
