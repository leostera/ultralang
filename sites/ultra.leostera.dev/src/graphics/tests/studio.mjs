// Exercise the interactive exports on the same Wasm files the gallery serves.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

function openStudio(slug) {
  const url = new URL('../../../wasm/examples/' + slug + '.wasm', import.meta.url)
  const module = new WebAssembly.Module(readFileSync(url))
  const api = new WebAssembly.Instance(module).exports
  const frame = api.web_start()
  const step = (x = -1, y = -1, down = false) =>
    api.web_frame(frame, BigInt(x), BigInt(y), BigInt(down))
  // DataView reads bytes in RGBA order, independent of host endianness.
  const view = new DataView(api.memory.buffer, Number(frame))
  const width = Number(api.web_width())
  const pixel = (x, y) => view.getUint32((y * width + x) * 4)
  return {api, step, pixel}
}

function testScope() {
  const {api, step, pixel} = openStudio('ultrascope')
  const rate = 48000
  const hz = 1500
  const audio = new Float32Array(api.memory.buffer, Number(api.web_input()), 8192)
  for (let i = 0; i < audio.length; i++) audio[i] = 0.68 * Math.sin(2 * Math.PI * hz * i / rate)
  assert.equal(api.web_load(BigInt(audio.length), BigInt(rate)), 1n)
  step(280, 80, true) // Center the FFT window in the recording.
  assert.notEqual(pixel(100, 72), pixel(100, 46), 'waveform must extend above the baseline')
  assert.equal(pixel(100, 72), pixel(100, 80))

  // Each FFT bin is a horizontal bar, with bin zero on the bottom row.
  let longest = 0
  let peak = -1
  for (let bin = 0; bin < 256; bin++) {
    const row = 387 - bin
    if ((row - 132) % 64 === 0) continue // Grid lines cover these bars.
    let length = 0
    while (length < 175 && pixel(568 + length, row) === pixel(568, row)) length++
    if (length > longest) {
      longest = length
      peak = bin
    }
  }
  assert.equal(peak, hz * 512 / rate, 'peak of imported 1.5 kHz tone')
}

function testPixel() {
  const {api, step} = openStudio('ultrapixel')
  assert.equal(api.web_sheet_width(), 120n)
  assert.equal(api.web_sheet_height(), 20n)
  assert.equal(api.web_frames(), 6n)
  assert.equal(api.web_fps(), 6n)
  step(20, 52, true)
  step(379, 52, true) // Sweep across the entire first row.
  step()
  step(530, 383, true) // Copy Next
  const sheet = new DataView(api.memory.buffer, Number(api.web_sheet()), 120 * 20 * 4)
  for (let x = 0; x < 40; x++) {
    assert.equal(sheet.getUint32(x * 4), 0x62f2e4ff, 'mint stroke across both poses')
  }
  assert.equal(sheet.getUint32(40 * 4), 0, 'the next unpainted pose stays transparent')
}

function testMesh() {
  const {api, pixel, step} = openStudio('ultramesh')
  const selected = 0xff8245ff
  assert.notEqual(pixel(235, 100), selected)
  step(235, 100, true)
  assert.equal(pixel(235, 100), selected, 'the visible triangle should be highlighted')
  const frozen = api.web_checksum()
  step()
  step()
  assert.equal(api.web_checksum(), frozen, 'picking stops rotation')
  step(650, 383, true) // Spin
  step()
  assert.notEqual(api.web_checksum(), frozen)
}

function testReplay() {
  const {api, step} = openStudio('ultrareplay')
  const trace = new Int32Array(api.memory.buffer, Number(api.web_trace()), 240 * 2)
  for (let i = 0; i < 240; i++) step(28 + i, 70, true)
  assert.deepEqual([...trace.slice(-2)], [239, 5])
  const revision = api.web_revision()
  step(145, 99, true)
  assert.deepEqual([...trace.slice(-2)], [239, 5], 'holding past four seconds must preserve tick 240')
  assert.equal(api.web_revision(), revision)
  step()
  step(145, 99, true)
  assert.deepEqual([...trace.slice(0, 2)], [117, 34], 'release allows another recording')

  const results = new BigInt64Array(api.memory.buffer, Number(api.web_results()), 480)
  results.fill(25n)
  assert.equal(api.web_compare(), -1n)
  results[240 + 105] += 1n << 53n
  assert.equal(api.web_compare(), 105n, 'comparison includes the upper checksum bits')
}

testScope()
testPixel()
testMesh()
testReplay()
console.log('Studio audio import, RGBA export, face picking and trace recording passed')
