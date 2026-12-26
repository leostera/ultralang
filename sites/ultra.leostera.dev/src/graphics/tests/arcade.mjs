// Exercise only the public browser ABI on the Wasm served by the gallery.
// Replay both games in parallel. Rift presents the flight at each gate.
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
  // The first high-resolution capture can invalidate existing memory views.
  const pixel = (x, y) => new DataView(api.memory.buffer, Number(address)).getUint32(4 * (640 * y + x))
  let tick = 0
  function step(count = 1, x = -1, y = -1) {
    for (let i = 0; i < count; i++) {
      const result = api.web_frame(address, BigInt(x), BigInt(y), BigInt(x >= 0))
      assert.equal(result, BigInt(++tick), slug + ' simulation clock')
    }
  }
  // Keep every input tick while sampling the expensive flight renderer.
  function flyTo(end, x, y) {
    while (tick < end) {
      assert.equal(api.web_step(BigInt(x), BigInt(y), 1n), BigInt(++tick))
    }
    assert.equal(api.web_draw(), BigInt(tick), 'drawing must not advance time')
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
  return {api, address, step, flyTo, pixel, reset, tapSpace}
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

function testPhoto(api, liveAddress) {
  const width = Number(api.web_photo_width()), height = Number(api.web_photo_height())
  assert.deepEqual([width, height], [3840, 2160])
  const before = api.web_checksum()
  const address = api.web_photo()
  const size = width * height * 4
  assert(address > 0n && (address >= liveAddress + 640n * 360n * 4n ||
    address + BigInt(size) <= liveAddress), 'the photo and live frame must not overlap')
  const bytes = api.memory.buffer.byteLength
  // Compare scanlines instead of retaining additional 32 MiB frames.
  function sample() {
    const shot = Buffer.from(api.memory.buffer, Number(address), size)
    assert.equal(shot[3], 255)
    assert.equal(shot[size - 1], 255)
    return Buffer.concat([1, height / 2, height - 2].map(y => {
      const row = new Uint32Array(api.memory.buffer, Number(address) + y * width * 4, width)
      assert(new Set(row).size > 8, 'sky and terrain must replace both HUD bars')
      return shot.subarray(y * width * 4, (y + 1) * width * 4)
    }))
  }
  const captured = sample()
  assert.equal(api.web_photo(), address, 'reuse the camera target')
  assert.equal(api.memory.buffer.byteLength, bytes, 'no new memory for a second shot')
  assert(sample().equals(captured), 'two shots of the same instant match')
  assert.equal(api.web_checksum(), before, 'capturing a photo preserves the playing frame')
  return captured
}

function testRift() {
  const {api, address, step, flyTo, pixel, reset, tapSpace} = openGame('ultrarift')
  api.web_keys(2n)
  api.web_keys(0n)
  step()
  assert.equal(api.web_checksum(), 1696529139n, 'short right tap leaves the flight demo')
  const opening = testPhoto(api, address)
  api.web_keys(16n)
  api.web_cancel()
  step()
  assert.equal(api.web_checksum(), 836558410n, 'focus loss clears pending steering')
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
  for (const [gate, [end, x, y]] of route.entries()) {
    flyTo(end, x, y)
    assert.equal(pixel(190 + 15 * gate, 14), 0x4ac8c7ff, 'cleared gate ' + (gate + 1))
    if (gate === 6) assert(!testPhoto(api, address).equals(opening), 'camera tracks the flight')
  }
  assert.equal(pixel(90, 344), 0xff6e51ff, 'all three hull segments intact')
  assert.equal(api.web_checksum(), 1057598298n, '18 passes and 7425 points')
  step()
  assert.equal(api.web_checksum(), 1057598298n, 'releasing the pointer preserves the result')
  tapSpace()
  assert.equal(pixel(190, 14), 0xffcf74ff, 'Space restarts at the first ring')
  console.log('UltraRift passed steering cancellation, 4K photos, all 18 gates and restart')
}

if (isMainThread) {
  const putt = new Worker(new URL(import.meta.url))
  putt.on('exit', code => assert.equal(code, 0, 'UltraPutt replay worker'))
  testRift()
} else {
  testPutt()
}
