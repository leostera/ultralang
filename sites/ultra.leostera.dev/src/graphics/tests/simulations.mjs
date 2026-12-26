// Use the same byte streams sent to a visitor. All simulation and shading
// happens in these modules. Compare native golden outputs, including reset.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const root = new URL('../../../', import.meta.url)
for (const [slug,width,height,expected] of [
  ['ultraswarm',640,360,2031575146n],
  ['ultrabreach',640,360,399152147n],
  ['ultraburrow',640,360,1852220444n],
  ['ultrasiege',640,360,1460470186n],
  ['ultraorbit',640,360,1516572304n],
  ['ultrafoundry',640,360,360018229n],
  ['ultravault',640,360,1304285374n],
  ['ultrapulse',640,360,1366902274n],
  ['ultracolony',640,360,937065650n],
  ['ultraglass',640,360,237607146n],
  ['ultraember',640,360,947321915n],
  ['ultraocean',640,360,1992570918n],
  ['ultracity',640,360,86364557n],
  ['ultrascope',768,432,486378686n],
  ['ultrapixel',768,432,1304352441n],
  ['ultramesh',768,432,753876878n],
  ['ultrareplay',768,432,412370287n],
  ['ultradrift',640,360,206351475n],
  ['ultradusk',640,360,1326009491n],
  ['ultrasilk',576,324,1745697300n],
  ['ultralensing',768,432,3476016379n],
  ['ultraflux',480,270,815382941n]
]) {
  const bytes = readFileSync(new URL('wasm/examples/' + slug + '.wasm', root))
  const mod = new WebAssembly.Module(bytes)
  assert.deepEqual(WebAssembly.Module.imports(mod), [])
  const api = new WebAssembly.Instance(mod).exports
  const address = api.web_start()
  assert.equal(api.web_width(), BigInt(width))
  assert.equal(api.web_height(), BigInt(height))
  assert(address > 0n && Number(address) + width * height * 4 <= api.memory.buffer.byteLength)
  const size = api.memory.buffer.byteLength
  for (let repeat = 0; repeat < 2; repeat++) {
    for (let t = 1; t <= 60; t++) {
      assert.equal(api.web_frame(address,-1n,-1n,0n), BigInt(t))
    }
    assert.equal(api.web_checksum(), expected)
    api.web_frame(address,0n,BigInt(height - 1),1n)
    api.web_frame(address,BigInt(width - 1),0n,1n)
    assert.notEqual(api.web_checksum(), expected)
    api.web_reset()
    assert.equal(api.memory.buffer.byteLength, size)
  }
  console.log(slug, 'matched native checksum at 60 frames, pointer input and reset passed')
}
