// Capture the framebuffer from a fresh UltraAfterlight Wasm instance.
// Pipe stdout to a raw RGBA encoder. No drawing or resampling here.
import { readFileSync } from 'node:fs'
import { once } from 'node:events'

const { instance: { exports: film } } = await WebAssembly.instantiate(readFileSync(process.argv[2]))
const pixels = Number(film.web_open(2n))
for (let frame = 0n; frame < 600n; frame++) {
  if (film.web_seek(frame) !== frame) throw Error('Frame seek failed')
  const data = new Uint8Array(film.memory.buffer, pixels, 1280 * 720 * 4)
  if (!process.stdout.write(Buffer.from(data))) await once(process.stdout, 'drain')
}
