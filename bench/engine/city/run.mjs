// node bench/engine/city/run.mjs path/to/city.wasm > city.json
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const binary = readFileSync(process.argv[2])
const moduleBytes = readFileSync(new URL('../foundry/webgl2.mjs', import.meta.url))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const config = { warmup: 8, samples: 48, tickStep: 3, shadowSize: 2048 }

async function measure({ encoded, adapter, config, width, height }) {
  const { createDevice } = await import(adapter)
  const module = await WebAssembly.compile(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
  function check(ok, message) {
    if (!ok) throw new Error(width + '×' + height + ' ' + message)
  }
  check(!WebAssembly.Module.imports(module).length, 'Unexpected Wasm imports')
  const api = new WebAssembly.Instance(module).exports
  check(api.studio_init() === 1n, 'Wasm initialization failed')
  const memory = api.memory.buffer
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const gl = canvas.getContext('webgl2', { antialias: false })
  check(gl, 'WebGL2 unavailable')
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  const renderer = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
  const device = createDevice(gl, api, config.shadowSize)
  const pixel = new Uint8Array(4)
  const color = new Uint32Array(width * height), ids = new Int32Array(width * height)
  const reference = new Uint32Array(width * height), selection = new Int32Array(width * height)
  const modes = ['shared','filtered']
  const frames = []
  const stat = i => Number(api.district_stat(BigInt(i)))
  function draw(tick, filter, capture) {
    const start = performance.now()
    const count = api.district_frame(BigInt(tick), BigInt(width), BigInt(height), BigInt(filter))
    const packed = performance.now()
    check(count > 0n && count <= 2704n, 'No submitted geometry')
    device.draw()
    gl.readPixels(width >> 1, height >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    const finish = performance.now()
    if (capture) {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(color.buffer))
      gl.readBuffer(gl.COLOR_ATTACHMENT1)
      gl.readPixels(0, 0, width, height, gl.RED_INTEGER, gl.INT, ids)
      gl.readBuffer(gl.COLOR_ATTACHMENT0)
    }
    check(api.memory.buffer === memory && !gl.isContextLost() && gl.getError() === gl.NO_ERROR, 'Device failure')
    check(stat(6) === 169 && stat(5) <= 225, 'Bad residency')
    check(filter ? count < 2704n : count === 2704n, 'Unexpected cull result')
    return { camera:stat(0), triangles:stat(1), shadowTriangles:stat(2), bytes:device.stats.bytes,
      packetMs:packed-start, completeMs:finish-start }
  }
  // Alternate which mode pays for crossing a cell boundary. Both modes
  // consume the same live handles and geometry on every sampled pair.
  for (let i=0; i < config.warmup+config.samples; i++) {
    const tick=i*config.tickStep, first=i&1
    const keep=i>=config.warmup
    const row={tick, first:modes[first]}
    row[modes[first]]=draw(tick, first, keep)
    if (keep) {
      reference.set(color)
      selection.set(ids)
    }
    row[modes[1-first]]=draw(tick, 1-first, keep)
    if (!keep) continue
    let opaque=0, changed=0, replaced=0
    for (let j=0;j<ids.length;j++) {
      if(ids[j]>0) opaque++
      if(color[j]!==reference[j]) changed++
      if(ids[j]!==selection[j]) replaced++
    }
    check(opaque>width*height/12 && !changed && !replaced, JSON.stringify({tick,opaque,changed,replaced}))
    frames.push({...row,opaque,changed,replaced,loaded:stat(3),evicted:stat(4),resident:stat(5)})
  }
  device.dispose()
  return {width,height,renderer,memoryBytes:memory.byteLength,frames}
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b)
  const at = p => sorted[Math.ceil(sorted.length * p) - 1]
  return { p50: at(.5), p95: at(.95) }
}
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const report = { host: os.cpus()[0].model, platform: process.platform, arch: process.arch,
    node: process.version, chrome: browser.version(), sha256: hash(binary), adapterSha256: hash(moduleBytes),
    config, results: [] }
  for (const scale of [1]) {
    const page = await browser.newPage()
    const row = await page.evaluate(measure, { encoded: binary.toString('base64'),
      adapter: 'data:text/javascript;base64,' + moduleBytes.toString('base64'),
      config, width: 1280 * scale, height: 720 * scale })
    await page.close()
    const summary={}
    for (const mode of ['shared','filtered']) {
      summary[mode]={}
      for (const k of Object.keys(row.frames[0][mode])) {
        summary[mode][k]=stats(row.frames.map(f=>f[mode][k]))
      }
    }
    report.results.push({...row,summary})
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser.close()
}
