// node bench/engine/gpu.mjs path/to/gpu.wasm > gpu.json
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'

const bytes = readFileSync(process.argv[2])
const adapter = 'data:text/javascript;base64,' + readFileSync(new URL('./webgl2.mjs', import.meta.url)).toString('base64')
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const config = { warmup: 8, samples: 48, verifyTicks: [24, 96, 165], maxColorError: .0015, maxPickError: .0001 }

async function measure({ adapter, encoded, scale, config }) {
  const width = 1280 * scale, height = 720 * scale, size = width * height
  function check(ok, message) {
    if (!ok) throw new Error(width + '×' + height + ' ' + message)
  }
  const module = await WebAssembly.compile(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
  check(!WebAssembly.Module.imports(module).length, 'Unexpected Wasm imports')
  const api = new WebAssembly.Instance(module).exports
  check(api.bench_init(BigInt(scale)) === 46656n && api.gpu_init() !== 0n, 'Initialization failed')
  const memory = api.memory.buffer
  const { createWebGL2 } = await import(adapter)
  const canvas = document.createElement('canvas')
  canvas.width = width / 2
  canvas.height = height / 2
  const gl = canvas.getContext('webgl2', { antialias: false })
  check(gl, 'WebGL2 unavailable')
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  const renderer = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2')
  const bridge = createWebGL2(gl, width, height, [13, 12, 15, 255])
  const pixel = new Uint8Array(4)
  const queries = timer ? Array.from({ length: config.samples }, () => gl.createQuery()) : []
  const packetMs = [], completeMs = [], vertices = []
  function draw(tick, sample) {
    const start = performance.now()
    const count = Number(api.gpu_frame(BigInt(tick)))
    const packed = performance.now()
    check(count > 0 && count % 3 === 0, 'Invalid vertex count at tick ' + tick)
    const address = Number(api.gpu_buffer())
    check(address > 0 && api.memory.buffer === memory, 'Invalid packet or Wasm growth')
    const packet = new Uint8Array(memory, address, count * 20)
    if (queries[sample]) gl.beginQuery(timer.TIME_ELAPSED_EXT, queries[sample])
    bridge.draw(packet)
    if (queries[sample]) gl.endQuery(timer.TIME_ELAPSED_EXT)
    // Sync every frame. This covers offscreen completion, excluding display.
    gl.readPixels(width/2, height/2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    const end = performance.now()
    check(!gl.isContextLost() && gl.getError() === gl.NO_ERROR, 'Draw failed at tick ' + tick)
    if (sample >= 0) {
      packetMs.push(packed - start)
      completeMs.push(end - start)
      vertices.push(count)
    }
  }
  for (let i = -config.warmup; i < config.samples; i++) draw((i + config.warmup) * 3, i)
  // A disjoint interval invalidates all GPU timestamps. Wall times stand alone.
  let gpuMs = null
  for (let i = 0; timer && i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    if (gl.getParameter(timer.GPU_DISJOINT_EXT)) break
    if (queries.every(q => gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE))) {
      gpuMs = queries.map(q => gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6)
      break
    }
  }

  const colors = new Uint32Array(size), ids = new Int32Array(size)
  function verify(tick) {
    draw(tick, -1)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(colors.buffer))
    gl.readBuffer(gl.COLOR_ATTACHMENT1)
    gl.readPixels(0, 0, width, height, gl.RED_INTEGER, gl.INT, ids)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    check(!gl.isContextLost() && gl.getError() === gl.NO_ERROR, 'Readback failed')
    check(api.bench_frame(BigInt(tick), 1n) > 0n && api.memory.buffer === memory, 'CPU replay failed')
    const reference = new Uint32Array(memory, Number(api.bench_buffer(0n)), size)
    const picks = new Int32Array(memory, Number(api.bench_buffer(2n)), size)
    let cpuPixels = 0, gpuPixels = 0, covered = 0, colorErrors = 0, pickErrors = 0
    for (let i = 0; i < size; i++) {
      if (picks[i] !== -1) cpuPixels++
      if (ids[i] !== -1) gpuPixels++
      if (picks[i] !== -1 || ids[i] !== -1) covered++
      if (reference[i] !== colors[i]) colorErrors++
      if (picks[i] !== ids[i]) pickErrors++
    }
    // Normalizing by the foreground union keeps large empty regions from masking errors.
    const result = { tick, cpuPixels, gpuPixels, covered, colorErrors, pickErrors,
      colorError: colorErrors / covered, pickError: pickErrors / covered }
    check(cpuPixels && gpuPixels && result.colorError <= config.maxColorError &&
      result.pickError <= config.maxPickError, 'Frame mismatch ' + JSON.stringify(result))
    return result
  }
  const verification = config.verifyTicks.map(verify)
  // Pick an asymmetric 2×2 patch so a missed flip fails regardless of
  // which corner the nearest-neighbor blit samples at half resolution.
  function checkPresentation() {
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const i = y * width + x, j = (height - y - 2) * width + x
        if (ids[i] === -1 || ids[j + width] === ids[i]) continue
        if (![0, 1, width, width + 1].every(d => colors[i + d] === colors[i] && colors[j + d] !== colors[i])) continue
        check(bridge.pick(x, y) === ids[i] && bridge.pick(-1, y) === -1, 'Incorrect picking')
        bridge.present()
        gl.readPixels(x / 2, canvas.height - 1 - y / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
        check(gl.getError() === gl.NO_ERROR && new Uint32Array(pixel.buffer)[0] === colors[i], 'Incorrect blit')
        return { x, y, id: ids[i], width: canvas.width, height: canvas.height }
      }
    }
    throw new Error('No suitable presentation sample')
  }
  const presentation = checkPresentation()
  bridge.dispose()
  return { width, height, renderer, memoryBytes: memory.byteLength, vertices,
    packetMs, completeMs, gpuMs, verification, presentation }
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b)
  const at = p => sorted[Math.ceil(sorted.length * p) - 1]
  return { p50: at(.5), p95: at(.95) }
}
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const report = { host: os.cpus()[0].model, platform: process.platform, arch: process.arch,
    node: process.version, chrome: browser.version(), sha256: createHash('sha256').update(bytes).digest('hex'),
    config, results: [] }
  for (const scale of [1, 3]) {
    const page = await browser.newPage()
    const row = await page.evaluate(measure, { adapter, encoded: bytes.toString('base64'), scale, config })
    await page.close()
    report.results.push({ ...row, packet: stats(row.packetMs), complete: stats(row.completeMs),
      gpu: row.gpuMs && stats(row.gpuMs) })
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser.close()
}
