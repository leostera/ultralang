// node bench/showcases/arena-timing.mjs [ultravesper] [ashfall] > gpu.json
// FRAMES=300 REPEATS=1 WARMUP=30. SPLIT=1 times dispatches separately.
// ORIGIN selects a hosted build. The default uses only files in the checkout.
// BASELINE_DIR supplies arena/{ultravesper,ashfall,display}.wgsl. Optional
// arena-gpu.js, ultravesper.wasm and ashfall-3d.wasm go next to arena/.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const site = path.join(root, 'sites/ultra.leostera.dev')
const { CHROME, PLAYWRIGHT_MODULE = 'playwright', ORIGIN, BASELINE_DIR, SPLIT = '0' } = process.env
const supported = ['ultravesper', 'ashfall']
const apps = process.argv.length > 2 ? process.argv.slice(2) : supported
for (const app of apps) assert(supported.includes(app), 'Unknown 4K showcase: ' + app)
assert(['0','1'].includes(SPLIT), 'SPLIT must be 0 or 1')
const origin = ORIGIN && new URL(ORIGIN)
if (origin) assert(['http:', 'https:'].includes(origin.protocol))
const positive = (name, fallback) => {
  const n = Number(process.env[name] ?? fallback)
  assert(Number.isSafeInteger(n) && n > 0, name + ' must be a positive integer')
  return n
}
const args = ['--enable-gpu']
if (process.platform === 'darwin') args.push('--use-angle=metal')
const config = {
  width: 3840, height: 2160, args, frames: positive('FRAMES', 300), repeats: positive('REPEATS', 1),
  warmup: positive('WARMUP', 30), split: SPLIT === '1', origin: origin?.origin ?? 'checkout',
  baseline: !!BASELINE_DIR,
  workload: 'One replay step per draw. Each repeat starts at tick 0, wrapping at 300. Warmup excluded.',
  timing: 'GPU timestamps from compute start to render end. Excludes simulation, presentation and readback. Split passes change scheduling. Timings can overlap and short dispatches can quantize to zero.'
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function asset(url) {
  if (BASELINE_DIR) {
    const file = path.join(BASELINE_DIR, url.replace(/^\/(assets|wasm\/examples)\//, ''))
    if (url.endsWith('.wgsl') || existsSync(file)) return readFileSync(file)
  }
  if (!origin) return readFileSync(path.join(site, url))
  const response = await fetch(new URL(url, origin))
  assert(response.ok, url + ' returned HTTP ' + response.status)
  return Buffer.from(await response.arrayBuffer())
}

function stats(samples) {
  const xs = [...samples].sort((a, b) => a - b)
  const rank = p => xs[Math.ceil(xs.length * p / 100) - 1]
  return { count: xs.length, mean: xs.reduce((a, b) => a + b, 0) / xs.length,
    min: xs[0], p50: rank(50), p95: rank(95), p99: rank(99), max: xs.at(-1) }
}

// Run in the blank player page. Instrument the real bridge without changing
// its draw calls, bindings or command buffer boundaries in the normal run.
async function replay({ app, width, height, frames, repeats, warmup, split }) {
  const check = (ok, why) => { if (!ok) throw new Error(app + ': ' + why) }
  check(navigator.gpu, 'WebGPU unavailable')
  const batch = 30, stride = 256
  let adapter, collect, failure
  const request = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function(options) {
    const { vendor, architecture, description, isFallbackAdapter } = this.info
    adapter = { vendor, architecture, description }
    check(!isFallbackAdapter, 'Expected a hardware GPU')
    check(this.features.has('timestamp-query'), 'GPU timestamps unavailable')
    const requiredFeatures = [...new Set([...(options?.requiredFeatures ?? []), 'timestamp-query'])]
    const device = await request.call(this, { ...options, requiredFeatures })
    const queries = device.createQuerySet({ type: 'timestamp', count: stride / 8 })
    const resolve = device.createBuffer({ size: stride, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size: stride * batch, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const rows = []
    collect = async count => {
      check(rows.length === count, 'Wrong number of timed draws')
      await read.mapAsync(GPUMapMode.READ, 0, count * stride)
      const times = new BigUint64Array(read.getMappedRange(0, count * stride))
      const samples = rows.map((labels, row) => {
        const start = row * stride / 8
        const duration = (i, j) => Number(times[start + j] - times[start + i])
        const sample = { total: duration(0, 2 * labels.length) }
        check(sample.total > 0, 'Invalid frame timestamps')
        labels.forEach((name, k) => {
          sample[name] = duration(2 * k, 2 * k + 1)
          check(sample[name] >= 0, 'Invalid timestamps for ' + name)
        })
        return sample
      })
      read.unmap()
      rows.length = 0
      return samples
    }

    const create = device.createCommandEncoder.bind(device)
    device.createCommandEncoder = (...args) => {
      const encoder = create(...args), labels = []
      const compute = encoder.beginComputePass.bind(encoder)
      const render = encoder.beginRenderPass.bind(encoder)
      const finish = encoder.finish.bind(encoder)
      function timedPass(desc, name) {
        const start = labels.length * 2
        check(name && !labels.includes(name) && start + 2 < queries.count, 'Unexpected compute pass ' + name)
        labels.push(name)
        return compute({ ...desc, timestampWrites: { querySet: queries,
          beginningOfPassWriteIndex: start, endOfPassWriteIndex: start + 1 } })
      }
      encoder.beginComputePass = desc => {
        if (!split) return timedPass(desc, 'compute')
        // WebGPU exposes pass timestamps. Rebind the scene group for each
        // kernel in the diagnostic run, then discard the pass immediately.
        let pipeline, binding
        return {
          setPipeline(p) { pipeline = p },
          setBindGroup(...args) { binding = args },
          dispatchWorkgroups(...args) {
            const pass = timedPass(desc, pipeline.label)
            pass.setPipeline(pipeline)
            pass.setBindGroup(...binding)
            pass.dispatchWorkgroups(...args)
            pass.end()
          },
          end() {}
        }
      }
      // Tile-based GPUs can start the render pass before compute finishes.
      // Only the last timestamp is needed for the end-to-end measurement.
      encoder.beginRenderPass = desc => render({ ...desc, timestampWrites: {
        querySet: queries, endOfPassWriteIndex: labels.length * 2
      } })
      encoder.finish = (...args) => {
        check(labels.length && rows.length < batch, 'Unexpected command buffer')
        const count = labels.length * 2 + 1
        encoder.resolveQuerySet(queries, 0, count, resolve, 0)
        encoder.copyBufferToBuffer(resolve, 0, read, rows.length * stride, count * 8)
        rows.push(labels)
        return finish(...args)
      }
      return encoder
    }
    return device
  }

  const { openArena } = await import('/assets/arena-gpu.js')
  const canvas = document.querySelector('canvas')
  const game = await openArena(canvas, app, error => { failure = error }, width, height)
  async function run(count) {
    game.restart(true)
    const samples = []
    for (let i = 0; i < count; i++) {
      game.step()
      check(game.tick() === i % 300, 'Wrong replay tick at frame ' + i)
      game.draw()
      if (i % 3 === 2) await game.ready()
      if (i % batch === batch - 1 || i === count - 1) samples.push(...await collect(i % batch + 1))
      if (failure) throw failure
    }
    return samples
  }
  try {
    check(canvas.width === width && canvas.height === height, 'Wrong render dimensions')
    await run(warmup)
    const samplesNs = []
    for (let i = 0; i < repeats; i++) samplesNs.push(...await run(frames))
    return { adapter, samplesNs }
  } finally { game.close() }
}

const report = {
  schemaVersion: 1, generatedAt: new Date().toISOString(), commit: git('rev-parse','HEAD'),
  dirty: !!git('status','--porcelain'), harnessSha256: sha(readFileSync(import.meta.filename)),
  config, modules: {}, host: { os: os.type(), kernel: os.release(), arch: os.arch(),
    cpu: os.cpus()[0].model, logicalCpus: os.cpus().length, ramBytes: os.totalmem(), node: process.version }
}
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args })
try {
  report.host.chrome = browser.version()
  for (const app of apps) {
    const wasm = app === 'ashfall' ? 'ashfall-3d' : app
    const files = new Map()
    for (const url of ['/assets/arena-gpu.js', '/assets/arena/display.wgsl',
      '/assets/arena/' + app + '.wgsl', '/wasm/examples/' + wasm + '.wasm']) {
      files.set(url, await asset(url))
    }
    const page = await browser.newPage({ viewport: { width: config.width, height: config.height } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const url = new URL(route.request().url()).pathname
      if (url === '/') return route.fulfill({ contentType: 'text/html', body: '<canvas></canvas>' })
      if (!files.has(url)) return route.abort()
      const contentType = url.endsWith('.js') ? 'text/javascript' : url.endsWith('.wasm') ? 'application/wasm' : 'text/plain'
      return route.fulfill({ contentType, body: files.get(url) })
    })
    await page.goto('https://showcases.invalid/')
    const row = await page.evaluate(replay, { ...config, app })
    assert.deepEqual(errors, [])
    const keys = Object.keys(row.samplesNs[0])
    const statsNs = Object.fromEntries(keys.map(k => [k, stats(row.samplesNs.map(sample => sample[k]))]))
    const assetSha256 = Object.fromEntries([...files].map(([url, bytes]) => [url, sha(bytes)]))
    report.modules[app] = { assetSha256, statsNs,
      overBudget: row.samplesNs.filter(s => s.total * 60 > 1e9).length, ...row }
    await page.close()
  }
} finally { await browser.close() }
console.log(JSON.stringify(report, null, 2))
