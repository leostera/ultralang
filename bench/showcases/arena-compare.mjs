// BASELINE_DIR=... node bench/showcases/arena-compare.mjs [ultravesper] [ashfall] > compare.json
// See arena-timing.mjs for asset and browser options. FRAMES samples 1..300
// ticks evenly. MAX_PIXELS and MAX_DELTA are independent per-frame limits.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const site = path.join(root, 'sites/ultra.leostera.dev')
const { CHROME, PLAYWRIGHT_MODULE = 'playwright', ORIGIN, BASELINE_DIR } = process.env
assert(BASELINE_DIR, 'Set BASELINE_DIR to the reference assets directory')
const origin = ORIGIN && new URL(ORIGIN)
if (origin) assert(['http:', 'https:'].includes(origin.protocol))
const supported = ['ultravesper', 'ashfall']
const apps = process.argv.length > 2 ? process.argv.slice(2) : supported
for (const app of apps) assert(supported.includes(app), 'Unknown 4K showcase: ' + app)
function limit(name, min, max, fallback) {
  const n = Number(process.env[name] ?? fallback)
  assert(Number.isInteger(n) && n >= min && n <= max, name + ' must be ' + min + '..' + max)
  return n
}
const args = ['--enable-gpu']
if (process.platform === 'darwin') args.push('--use-angle=metal')
const config = {
  width: 3840, height: 2160, args, origin: origin?.origin ?? 'checkout',
  frames: limit('FRAMES', 1, 300, 300), maxPixels: limit('MAX_PIXELS', 0, 3840 * 2160, 0),
  maxDelta: limit('MAX_DELTA', 0, 255, 0)
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()

async function assets(app) {
  const wasm = app === 'ashfall' ? 'ashfall-3d' : app
  const files = new Map()
  for (const url of ['/assets/arena-gpu.js', '/assets/arena/display.wgsl',
    '/assets/arena/' + app + '.wgsl', '/wasm/examples/' + wasm + '.wasm']) {
    let candidate
    if (origin) {
      const response = await fetch(new URL(url, origin))
      assert(response.ok, url + ' returned HTTP ' + response.status)
      candidate = Buffer.from(await response.arrayBuffer())
    } else candidate = readFileSync(path.join(site, url))
    const file = path.join(BASELINE_DIR, url.replace(/^\/(assets|wasm\/examples)\//, ''))
    files.set('/baseline' + url, url.endsWith('.wgsl') || existsSync(file) ? readFileSync(file) : candidate)
    files.set('/candidate' + url, candidate)
  }
  return files
}

// Read the actual post-shutter attachments in the same browser on the same
// adapter. Copy synchronously after drawing, before canvas textures expire.
async function compare({ app, width, height, frames }) {
  const check = (ok, why) => { if (!ok) throw new Error(app + ': ' + why) }
  check(navigator.gpu, 'WebGPU unavailable')
  let adapter
  const request = GPU.prototype.requestAdapter
  GPU.prototype.requestAdapter = async function(...args) {
    const gpu = await request.apply(this, args)
    check(gpu && !gpu.info.isFallbackAdapter, 'Expected a hardware GPU')
    const { vendor, architecture, description } = gpu.info
    const info = { vendor, architecture, description }
    check(!adapter || JSON.stringify(adapter) === JSON.stringify(info), 'Mismatched GPU adapters')
    adapter = info
    return gpu
  }
  const configure = GPUCanvasContext.prototype.configure
  const devices = new Map()
  GPUCanvasContext.prototype.configure = function(options) {
    devices.set(this, options.device)
    configure.call(this, { ...options, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  }

  const size = width * height * 4
  const targets = []
  const fetchAsset = window.fetch.bind(window)
  let failure
  async function open(label) {
    // Each unmodified bridge fetches absolute site paths during initialization.
    window.fetch = url => fetchAsset('/' + label + url)
    const { openArena } = await import('/' + label + '/assets/arena-gpu.js')
    const canvas = document.createElement('canvas')
    const game = await openArena(canvas, app, error => { failure = error }, width, height)
    const ctx = canvas.getContext('webgpu')
    const device = devices.get(ctx)
    const buffer = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    targets.push({ game, ctx, device, buffer })
  }
  async function draw({ game, ctx, device, buffer }) {
    game.draw()
    const texture = ctx.getCurrentTexture()
    check(texture.width === width && texture.height === height, 'Expected a 4K texture')
    check(['rgba8unorm','bgra8unorm'].includes(texture.format), 'Unsupported format ' + texture.format)
    const cmd = device.createCommandEncoder()
    cmd.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: width * 4 }, [width, height])
    device.queue.submit([cmd.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    return new Uint32Array(buffer.getMappedRange())
  }
  async function run(replay) {
    for (const { game } of targets) game.restart(replay)
    const rows = []
    let next = 0
    for (let i = 0; i < frames; i++) {
      const tick = Math.floor(299 * i / Math.max(1, frames - 1))
      for (; next <= tick; next++) {
        const input = replay ? [] : [
          [1,8,2,4,8][Math.floor(next / 52) % 5], next % 157 === 3 ? 16 : next % 151 === 12 ? 32 : 0,
          Math.trunc(3390 * Math.sin(next * .058)), Math.trunc(2510 * Math.cos(next * .079)),
          Number(next % 23 < 3), Number(next % 16 === 0)
        ]
        for (const { game } of targets) {
          game.step(...input)
          check(game.tick() === next, 'Wrong simulation tick at ' + next)
        }
      }
      const [a, b] = await Promise.all(targets.map(draw))
      if (failure) throw failure
      let count = 0, first = -1, peak = 0, diff = 0, litA = 0, litB = 0
      for (let j = 0; j < a.length; j++) {
        litA |= a[j]
        litB |= b[j]
        if (a[j] === b[j]) continue
        if (count === 0) first = j
        count++
        for (let c = 0; c < 32; c += 8) {
          const d = Math.abs((a[j] >>> c & 255) - (b[j] >>> c & 255))
          peak = Math.max(peak, d)
          diff += d
        }
      }
      for (const { buffer } of targets) buffer.unmap()
      check((litA & 0xffffff) && (litB & 0xffffff), 'Empty canvas at ' + tick)
      rows.push({ tick, count, first, peak, diff })
    }
    return rows
  }
  try {
    await open('baseline')
    await open('candidate')
    return { adapter, replay: await run(true), input: await run(false) }
  } finally {
    window.fetch = fetchAsset
    GPU.prototype.requestAdapter = request
    GPUCanvasContext.prototype.configure = configure
    for (const { game } of targets) game.close()
  }
}

function summary(frames) {
  const maxPixels = Math.max(...frames.map(f => f.count))
  const maxDelta = Math.max(...frames.map(f => f.peak))
  return { passed: maxPixels <= config.maxPixels && maxDelta <= config.maxDelta,
    changedFrames: frames.filter(f => f.count).length,
    changedPixels: frames.reduce((n, f) => n + f.count, 0), maxPixels, maxDelta, frames }
}

const report = {
  schemaVersion: 1, generatedAt: new Date().toISOString(), commit: git('rev-parse', 'HEAD'),
  dirty: !!git('status', '--porcelain'), harnessSha256: sha(readFileSync(import.meta.filename)),
  config, modules: {}, passed: true
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args })
try {
  report.chrome = browser.version()
  for (const app of apps) {
    const files = await assets(app)
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const url = new URL(route.request().url()).pathname
      if (url === '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' })
      if (!files.has(url)) return route.abort()
      const contentType = url.endsWith('.js') ? 'text/javascript' : url.endsWith('.wasm') ? 'application/wasm' : 'text/plain'
      return route.fulfill({ contentType, body: files.get(url) })
    })
    await page.goto('https://showcases.invalid/')
    const { adapter, replay, input } = await page.evaluate(compare, { ...config, app })
    assert.deepEqual(errors, [])
    const assetSha256 = Object.fromEntries([...files].map(([url, bytes]) => [url, sha(bytes)]))
    const row = { adapter, assetSha256, replay: summary(replay), input: summary(input) }
    report.modules[app] = row
    report.passed &&= row.replay.passed && row.input.passed
    await page.close()
  }
} finally { await browser.close() }
console.log(JSON.stringify(report, null, 2))
if (!report.passed) process.exitCode = 1
