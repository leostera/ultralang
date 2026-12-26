// Exercise only the public browser ABI on the Wasm served by the gallery.
// Every tick draws a real frame. The two independent courses run in parallel.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {isMainThread, Worker} from 'node:worker_threads'

function openGame(slug) {
  const url = new URL('../../../wasm/examples/' + slug + '.wasm', import.meta.url)
  const module = new WebAssembly.Module(readFileSync(url))
  assert.deepEqual(WebAssembly.Module.imports(module), [])
  const api = new WebAssembly.Instance(module).exports
  const address = api.web_start()
  assert.equal(api.web_width(), 640n)
  assert.equal(api.web_height(), 360n)
  const frame = new DataView(api.memory.buffer, Number(address), 640 * 360 * 4)
  const pixel = (x, y) => frame.getUint32(4 * (640 * y + x))
  let tick = 0
  function step(count = 1, x = -1, y = -1) {
    for (let i = 0; i < count; i++) {
      const result = api.web_frame(address, BigInt(x), BigInt(y), BigInt(x >= 0))
      assert.equal(result, BigInt(++tick), slug + ' simulation clock')
    }
  }
  function reset() {
    api.web_reset()
    tick = 0
  }
  // A quick key press can begin and end before the next animation frame.
  function tapSpace() {
    api.web_keys(4n)
    api.web_keys(0n)
    step(2)
  }
  return {api, step, pixel, reset, tapSpace}
}

function testPutt() {
  const {api, step, pixel, tapSpace} = openGame('ultraputt')
  const right = 2n, left = 1n, up = 8n, down = 16n
  function hold(keys, ticks) {
    api.web_keys(keys)
    step(ticks)
  }
  function pull() {
    step(1, 320, 180)
    step(1, 398, 255)
  }

  // Losing focus must abandon a charged shot. The next release should
  // sink the first putt and leave exactly one stroke on the scorecard.
  pull()
  api.web_cancel()
  step()
  assert.equal(api.web_checksum(), 1439500818n, 'canceled pull leaves the ball on the tee')
  pull()
  step(112)
  assert.equal(pixel(253, 155), 0x8af1cbff, 'Breakwater hole-in-one banner')

  // Lay up to the right, climb the ramp to the left, then finish.
  tapSpace()
  hold(down | right, 2)
  hold(right, 14)
  tapSpace()
  step(87)
  hold(up | left, 3)
  hold(left, 22)
  tapSpace()
  step(145)
  tapSpace()
  step(91)
  assert.equal(pixel(261, 155), 0x8af1cbff, 'Sunset Rise in the cup')

  // A 70-power shot catches the gap between the rotating blades.
  tapSpace()
  hold(up, 9)
  tapSpace()
  step(152)
  assert.equal(pixel(200, 190), 0xfff6ddff, 'final scorecard')
  assert.equal(api.web_checksum(), 583790773n, 'five strokes for three holes')
  console.log('UltraPutt passed pointer cancellation, short key presses and a five-stroke round')
}

function testRift() {
  const {api, step, pixel, reset, tapSpace} = openGame('ultrarift')
  api.web_keys(2n)
  api.web_keys(0n)
  step()
  assert.equal(api.web_checksum(), 1990326359n, 'short right tap leaves the flight demo')
  api.web_keys(16n)
  api.web_cancel()
  step()
  assert.equal(api.web_checksum(), 417016949n, 'focus loss clears pending steering')
  reset()

  // Replay one held drag. Each row gives the inclusive end tick
  // and pointer position at a gate. No assistance from the flight model.
  const route = [
    [115, 320, 180], [229, 508, 136], [340, 446, 70],
    [450, 256, 177], [557, 234, 276], [665, 398, 227],
    [769, 463, 206], [873, 290, 141], [974, 109, 61],
    [1075, 182, 169], [1174, 400, 256], [1272, 456, 230],
    [1368, 302, 232], [1463, 212, 146], [1556, 351, 58],
    [1650, 514, 161], [1740, 434, 234], [1831, 202, 232]
  ]
  let previous = 0
  for (const [gate, [end, x, y]] of route.entries()) {
    step(end - previous, x, y)
    assert.equal(pixel(190 + 15 * gate, 14), 0x4ac8c7ff, 'cleared gate ' + (gate + 1))
    previous = end
  }
  assert.equal(pixel(90, 344), 0xff6e51ff, 'all three hull segments intact')
  assert.equal(api.web_checksum(), 36443363n, '18 passes and 7425 points')
  step()
  assert.equal(api.web_checksum(), 36443363n, 'releasing the pointer preserves the result')
  tapSpace()
  assert.equal(pixel(190, 14), 0xffcf74ff, 'Space restarts at the first ring')
  console.log('UltraRift passed steering cancellation, all 18 gates and restart')
}

if (isMainThread) {
  const putt = new Worker(new URL(import.meta.url))
  putt.on('exit', code => assert.equal(code, 0, 'UltraPutt replay worker'))
  testRift()
} else {
  testPutt()
}
