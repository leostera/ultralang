// node bench/showcases/realtime.mjs [ultrarift] [ultraafterlight] > realtime.json
// SOFTWARE=1 selects the same one-tick replay with the Wasm framebuffer.
// FRAMES=60 runs a short diagnostic. Use 600 to exercise the whole flight.
// WASM_DIR, CHROME and PLAYWRIGHT_MODULE work as in uhd.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const site = path.join(root, 'sites/ultra.leostera.dev')
const { CHROME, PLAYWRIGHT_MODULE = 'playwright', WASM_DIR, FRAMES = '600', SOFTWARE = '0' } = process.env
const supported = ['ultrarift', 'ultraafterlight']
const apps = process.argv.length > 2 ? process.argv.slice(2) : supported
for (const app of apps) assert(supported.includes(app), 'Unknown 4K showcase: ' + app)
assert(['0', '1'].includes(SOFTWARE), 'SOFTWARE must be 0 or 1')
const frames = Number(FRAMES)
assert(Number.isInteger(frames) && frames > 0 && frames <= 600, 'FRAMES must be 1..600')
const software = SOFTWARE === '1'
const args = ['--enable-gpu']
if (process.platform === 'darwin') args.push('--use-angle=metal')
const config = {
  width: 3840, height: 2160, frames, software, warmup: software ? 4 : 30, args,
  workload: 'One autonomous step and one draw per callback starting at tick 1. No catch-up or frame dropping.',
  timing: 'Submission includes simulation, drawing and visible Canvas 2D submission. Cadence spans one RAF interval per draw.',
  missedSlots: 'Sum of missing 60 Hz slots after rounding each RAF interval to its closest slot count.',
  fence: software ? null : 'Separate replay through WebGL completion. Includes submission, flush and poll latency. Neither replay measures physical scanout or confirms compositor delivery.'
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const sha = data => createHash('sha256').update(data).digest('hex')
const bridge = software ? null : readFileSync(path.join(site, 'assets/flight-gpu.js'))

function stats(samples) {
  const xs = [...samples].sort((a, b) => a - b)
  const rank = p => xs[Math.ceil(xs.length * p / 100) - 1]
  return { count: xs.length, p50: rank(50), p95: rank(95), p99: rank(99), max: xs.at(-1) }
}

async function replay({ width, height, frames, software, warmup, app }) {
  const check = (ok, reason) => { if (!ok) throw new Error(app + ': ' + reason) }
  const bytes = await (await fetch('/app.wasm')).arrayBuffer()
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const sim = instance.exports
  check(sim.web_start() > 0n, 'Failed to start')
  const screen = document.querySelector('canvas')
  screen.width = width
  screen.height = height
  const ctx = screen.getContext('2d', { alpha: false, willReadFrequently: false })
  const source = document.createElement('canvas')
  let gpu, gl, renderer, image, packet
  if (software) {
    const address = Number(sim.web_resize(sim.web_4k_scale()))
    check(address > 0 && Number(sim.web_width()) === width && Number(sim.web_height()) === height, 'Wrong software view')
    image = new ImageData(new Uint8ClampedArray(sim.memory.buffer, address, width * height * 4), width, height)
  } else {
    const { flightGPU } = await import('/assets/flight-gpu.js')
    gpu = flightGPU(sim, source)
    check(gpu, 'WebGL2 bridge unavailable')
    gl = gpu.gl
    const ext = gl.getExtension('WEBGL_debug_renderer_info')
    check(ext, 'Unable to verify a hardware renderer')
    renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
    const fallback = /swiftshader|llvmpipe|softpipe|lavapipe|software|virtualbox|vmware|basic render|warp\b|osmesa/i
    check(!fallback.test(renderer) && /apple|intel|amd|radeon|nvidia|adreno|mali/i.test(renderer),
      'Expected hardware acceleration, got ' + renderer)
    check(source.width === width && source.height === height && gl.drawingBufferWidth === width &&
      gl.drawingBufferHeight === height, 'Wrong drawing buffer dimensions')
    const address = Number(sim.web_gpu_draw())
    check(address > 0, 'Empty draw packet')
    packet = new Int32Array(sim.memory.buffer, address, 18)
  }
  const memory = sim.memory.buffer
  const raf = () => new Promise(requestAnimationFrame)
  const us = ms => Math.round(ms * 1000)
  function draw(tick) {
    const advanced = sim.web_step(-1n, -1n, 0n)
    check(Number(advanced) === tick, 'Skipped simulation tick')
    if (gpu) {
      check(gpu.draw(), 'GPU draw failed')
      ctx.drawImage(source, 0, 0)
      check(packet[1] === width && packet[2] === height && packet[4] > 0, 'Invalid 4K geometry')
      check(packet[17] === (app === 'ultraafterlight' ? tick % 600 : tick), 'Wrong frame in draw packet')
    } else {
      check(sim.web_draw() === advanced, 'Wrong software frame')
      ctx.putImageData(image, 0, 0)
    }
    check(sim.memory.buffer === memory, 'Wasm memory grew during playback')
  }

  // Never block the main thread waiting for a GPU fence. A new task gives
  // WebGL a chance to signal it without a setTimeout timer clamp.
  const { port1, port2 } = new MessageChannel()
  function completion() {
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    check(sync, 'Failed to insert WebGL fence')
    gl.flush()
    const deadline = performance.now() + 10000
    return new Promise((resolve, reject) => {
      port1.onmessage = () => {
        const status = gl.clientWaitSync(sync, 0, 0)
        if (status === gl.TIMEOUT_EXPIRED && performance.now() < deadline) return port2.postMessage(0)
        gl.deleteSync(sync)
        if (status === gl.CONDITION_SATISFIED || status === gl.ALREADY_SIGNALED) resolve()
        else reject(new Error('WebGL fence failed or timed out, status ' + status))
      }
      port2.postMessage(0)
    })
  }

  // Read a reduced copy during warmup only. Calling getImageData on the
  // measured canvas can change how Chrome backs subsequent draws.
  const thumb = document.createElement('canvas')
  thumb.width = 128
  thumb.height = 72
  const probe = thumb.getContext('2d', { willReadFrequently: true })
  function sample() {
    probe.drawImage(screen, 0, 0, thumb.width, thumb.height)
    const pixels = probe.getImageData(0, 0, thumb.width, thumb.height).data
    check(new Set(new Uint32Array(pixels.buffer)).size > 32, 'Missing visible content')
    return pixels
  }

  try {
    let first
    for (let t = 1; t <= warmup; t++) {
      await raf()
      draw(t)
      if (t === warmup / 2) first = sample()
    }
    const changed = sample().reduce((sum, x, i) => sum + (x !== first[i]), 0)
    check(changed > 100, 'Picture did not change')
    if (gl) await completion()
    const submitUs = [], intervalUs = [], fenceUs = []
    sim.web_reset()
    let previous = await raf()
    const start = performance.now()
    for (let t = 1; t <= frames; t++) {
      const a = performance.now()
      draw(t)
      submitUs.push(us(performance.now() - a))
      const now = await raf()
      intervalUs.push(us(now - previous))
      previous = now
    }
    const elapsedUs = us(performance.now() - start)
    if (gl) {
      await completion()
      sim.web_reset()
      for (let t = 1; t <= frames; t++) {
        const a = performance.now()
        draw(t)
        await completion()
        fenceUs.push(us(performance.now() - a))
      }
      check(!gl.isContextLost() && gl.getError() === gl.NO_ERROR, 'WebGL error')
    }
    return { renderer: renderer || 'Wasm', sha256, memoryBytes: memory.byteLength,
      elapsedUs, submitUs, intervalUs, fenceUs }
  } finally {
    port1.close()
    port2.close()
    gpu?.dispose()
  }
}

const report = {
  schemaVersion: 1, generatedAt: new Date().toISOString(), commit: git('rev-parse', 'HEAD'),
  dirty: !!git('status', '--porcelain'), harnessSha256: sha(readFileSync(import.meta.filename)),
  bridgeSha256: bridge && sha(bridge), binaries: WASM_DIR ? 'WASM_DIR' : 'site', config, modules: {},
  host: { os: os.type(), kernel: os.release(), arch: os.arch(), cpu: os.cpus()[0].model,
    logicalCpus: os.cpus().length, ramBytes: os.totalmem(), node: process.version }
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args })
try {
  report.host.chrome = browser.version()
  for (const app of apps) {
    const bytes = readFileSync(path.join(WASM_DIR || path.join(site, 'wasm/examples'), app + '.wasm'))
    const page = await browser.newPage({ viewport: { width: config.width, height: config.height }, deviceScaleFactor: 1 })
    await page.route('**/*', route => {
      switch (new URL(route.request().url()).pathname) {
        case '/': return route.fulfill({ contentType: 'text/html', body: '<body style="margin:0"><canvas></canvas>' })
        case '/app.wasm': return route.fulfill({ contentType: 'application/wasm', body: bytes })
        case '/assets/flight-gpu.js': return route.fulfill({ contentType: 'text/javascript', body: bridge })
        default: return route.abort()
      }
    })
    await page.goto('https://showcases.invalid/')
    const row = await page.evaluate(replay, { ...config, app })
    assert.equal(row.sha256, sha(bytes))
    const { submitUs, intervalUs, fenceUs } = row
    const missed = intervalUs.reduce((n, t) => n + Math.max(0, Math.round(t * 60 / 1e6) - 1), 0)
    const over = times => times.filter(t => t * 60 > 1e6).length
    report.modules[app] = { ...row, wasmBytes: bytes.length,
      sourceSha256: sha(readFileSync(path.join(root, 'examples', app, 'main.ultra'))),
      fps: 1e6 * frames / row.elapsedUs, missedSlots: missed,
      intervalStatsUs: stats(intervalUs), submitStatsUs: stats(submitUs), submitOverBudget: over(submitUs),
      fenceStatsUs: software ? null : stats(fenceUs), fenceOverBudget: software ? null : over(fenceUs) }
    await page.close()
  }
} finally { await browser.close() }
console.log(JSON.stringify(report, null, 2))
