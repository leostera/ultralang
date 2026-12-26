// Stream a ten-second autonomous flythrough. Ultra renders the 4K frames.
import { readFileSync } from 'node:fs'
import { once } from 'node:events'

const { instance: { exports: flight } } = await WebAssembly.instantiate(readFileSync(process.argv[2]))
flight.web_start()
if (flight.web_photo_width() !== 3840n || flight.web_photo_height() !== 2160n) throw Error('Expected a 4K camera')
for (let i = 0n; i < 600n; i++) {
  if (flight.web_step(-1n, -1n, 0n) !== i + 1n) throw Error('Flight step failed')
  const pixels = Number(flight.web_photo())
  const data = new Uint8Array(flight.memory.buffer, pixels, 3840 * 2160 * 4)
  if (!process.stdout.write(Buffer.from(data))) await once(process.stdout, 'drain')
}
