// Can one 60 Hz tick plus Canvas submission fit in 16.67 ms at p95?
// The autonomous scene is the baseline. Drag changes the input every tick.
// Only Ultra performs simulation, drawing and checksumming.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const { WORK, PLAYWRIGHT_MODULE = 'playwright', CHROME } = process.env
assert(WORK, 'Set WORK to the directory containing the confined uc and ultra launchers.')
const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const sha = data => createHash('sha256').update(data).digest('hex')
const out = process.argv[2] || path.join(here, 'results')
const names = {
  ultraswarm: 'UltraSwarm',
  ultrabreach: 'UltraBreach',
  ultraburrow: 'UltraBurrow',
  ultrasiege: 'UltraSiege',
  ultraorbit: 'UltraOrbit',
  ultrafoundry: 'UltraFoundry',
  ultravault: 'UltraVault',
  ultrapulse: 'UltraPulse',
  ultracolony: 'UltraColony',
  ultraglass: 'UltraGlass',
  ultraember: 'UltraEmber',
  ultraocean: 'UltraOcean',
  ultracity: 'UltraCity',
  ultrascope: 'UltraScope',
  ultrapixel: 'UltraPixel',
  ultramesh: 'UltraMesh',
  ultrareplay: 'UltraReplay',
  ultradrift: 'UltraDrift', ultradusk: 'UltraDusk', ultrasilk: 'UltraSilk',
  ultralensing: 'UltraLensing', ultraflux: 'UltraFlux'
}
const apps = process.argv.slice(3)
if (!apps.length) apps.push(...Object.keys(names))
for (const app of apps) assert(Object.hasOwn(names, app))
const scratch = fs.mkdtempSync(path.join(WORK, 'language/showcases-'))
const ticks = 120
const repeats = 3
const wasmFlags = ['build', '--native', '--target', 'wasm', '--strip', '--deny-legacy-ptrs']
const report = {
  schemaVersion: 1, generatedAt: new Date().toISOString(),
  commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
  harnessSha256: sha(fs.readFileSync(import.meta.filename)),
  compilerSha256: sha(fs.readFileSync(path.join(WORK, 'proof/bootstrap/stages/S3'))),
  cliSha256: sha(fs.readFileSync(path.join(WORK, 'language/ultra'))),
  host: { os: os.type(), kernel: os.release(), arch: os.arch(), cpu: os.cpus()[0].model,
    logicalCpus: os.cpus().length, ramBytes: os.totalmem(), node: process.version },
  config: { ticks, repeats, warmups: 1, apps, wasmFlags, concurrency: 1, budgetMs: 1000 / 60,
    pointer: 'down continuously, x = 50% + 38% sin(t), y = 50% + 31% sin(2t), one period',
    notes: 'Chrome performance.now; one tick per requestAnimationFrame. Samples in microseconds. Native monotonic spawn-execute-wait per 120-tick process in nanoseconds.' },
  modules: {}, points: [], errors: [], complete: false
}
const id = report.generatedAt.replace(/[:.]/g, '-') + '-' + report.commit.slice(0, 8)
fs.mkdirSync(out, { recursive: true })
const file = path.join(out, id + '.json')
function save() {
  fs.writeFileSync(file + '.tmp', JSON.stringify(report) + '\n')
  fs.renameSync(file + '.tmp', file)
}
function point(row) {
  report.points.push(row)
  save()
  console.log(row.app, row.mode, row.repeat, 'checksum', row.checksum, row.frameUs ?
    [50, 95, 99].map(p => 'p' + p + ' ' + quantile(row.frameUs, p) / 1000 + ' ms').join(', ') :
    row.processNs / 1e6 + ' ms/process')
}
function quantile(xs, p) {
  return [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p / 100) - 1]
}
function replayNative(app, src) {
  const output = execFileSync(path.join(WORK, 'ultra'), [
    'run', '--bench', String(repeats + 1), src, '--temp-dir', scratch, '--', String(ticks)
  ], { cwd: root, encoding: 'utf8' })
  const lines = output.trim().split('\n')
  const records = lines.filter(l => l.startsWith('{')).map(l => JSON.parse(l))
  const checksums = lines.filter(l => l.startsWith(names[app] + ' frames=' + ticks + ' checksum='))
    .map(l => Number(l.split('=').at(-1)))
  const samples = records.filter(r => r.kind === 'native-process-sample')
  assert.equal(samples.length, repeats + 1)
  assert.equal(checksums.length, samples.length)
  assert.equal(new Set(checksums).size, 1)
  report.modules[app].nativeImageBlake3 = records[0].image_blake3
  for (const r of samples) {
    assert.equal(r.status, 0)
    assert.equal(r.cleanup_status, 0)
    if (r.iteration > 0) point({ app, mode: 'native', repeat: r.iteration, processNs: r.elapsed_ns,
      checksum: checksums[r.iteration], status: r.status })
  }
  return checksums[0]
}

async function replayChrome(browser, app, bytes, expected) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 640 }, deviceScaleFactor: 1 })
  try {
    // The isolated origin serves only these bytes. There is no network round trip.
    await page.route('**/*', route => route.request().url().endsWith('/app.wasm')
      ? route.fulfill({ body: bytes, contentType: 'application/wasm' })
      : route.fulfill({ body: '<canvas></canvas>', contentType: 'text/html' }))
    await page.goto('https://showcases.invalid/')
    const meta = await page.evaluate(async ticks => {
      const data = await (await fetch('/app.wasm')).arrayBuffer()
      const digest = await crypto.subtle.digest('SHA-256', data)
      const sha256 = Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join('')
      const { instance } = await WebAssembly.instantiate(data, {})
      const api = instance.exports
      const address = api.web_start()
      const width = Number(api.web_width())
      const height = Number(api.web_height())
      const canvas = document.querySelector('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d', { alpha: false })
      const colors = new Uint8ClampedArray(api.memory.buffer, Number(address), width * height * 4)
      const image = new ImageData(colors, width, height)
      const path = Array.from({ length: ticks }, (_, i) => {
        const t = 2 * Math.PI * i / ticks
        return [BigInt(Math.round(width * (0.5 + 0.38 * Math.sin(t)))),
          BigInt(Math.round(height * (0.5 + 0.31 * Math.sin(2 * t))))]
      })
      window.replay = async drag => {
        api.web_reset()
        const computeUs = [], frameUs = []
        let start
        for (let i = 0; i < ticks; i++) {
          await new Promise(requestAnimationFrame)
          const [x, y] = path[i]
          const a = performance.now()
          const tick = drag ? api.web_frame(address, x, y, 1n) : api.web_frame(address, -1n, -1n, 0n)
          const b = performance.now()
          ctx.putImageData(image, 0, 0)
          const c = performance.now()
          if (Number(tick) !== i + 1) throw new Error('tick mismatch')
          if (!i) start = a
          computeUs.push(Math.round((b - a) * 1000))
          frameUs.push(Math.round((c - a) * 1000))
        }
        const elapsedUs = Math.round((performance.now() - start) * 1000)
        const check = ctx.getImageData(0, 0, width, height).data
        if (colors.length !== check.length || !check.every((n, i) => n === colors[i])) {
          throw new Error('Canvas differs from the Ultra framebuffer')
        }
        return { computeUs, frameUs, elapsedUs, checksum: Number(api.web_checksum()),
          memoryBytes: api.memory.buffer.byteLength }
      }
      return { sha256, width, height, memoryBytes: api.memory.buffer.byteLength }
    }, ticks)
    assert.equal(meta.sha256, sha(bytes))
    Object.assign(report.modules[app], meta)
    const checks = { idle: expected }
    for (let repeat = 0; repeat <= repeats; repeat++) {
      for (const mode of repeat % 2 ? ['drag', 'idle'] : ['idle', 'drag']) {
        const row = await page.evaluate(drag => window.replay(drag), mode === 'drag')
        if (!repeat && mode === 'drag') {
          assert.notEqual(row.checksum, expected)
          checks.drag = row.checksum
        }
        assert.equal(row.checksum, checks[mode], app + ' ' + mode + ' checksum')
        assert.equal(row.memoryBytes, meta.memoryBytes)
        if (repeat) point({ app, mode, repeat, ...row })
        else console.log(app, mode, 'warmup', row.checksum)
      }
    }
  } finally { await page.close() }
}

let browser
try {
  console.log('Recording', file)
  save()
  for (const app of apps) {
    const src = 'examples/' + app + '/main.ultra'
    assert.equal(git('status', '--porcelain', src, 'lib', 'examples/ultrac', 'examples/ultra'), '')
    const binary = path.join(scratch, app + '.wasm')
    execFileSync(path.join(WORK, 'uc'), [...wasmFlags, src, '--lib-dir', path.join(root, 'lib'), '-o', binary], { cwd: root })
    const bytes = fs.readFileSync(binary)
    report.modules[app] = { sourceSha256: sha(fs.readFileSync(path.join(root, src))), wasmBytes: bytes.length }
    const expected = replayNative(app, src)
    browser = await chromium.launch({ executablePath: CHROME, headless: true })
    report.host.chrome = browser.version()
    await replayChrome(browser, app, bytes, expected)
    await browser.close()
    browser = null
  }
  report.complete = true
} catch (e) {
  report.errors.push({ name: e.name, code: e.code || 'measurement failed' })
  throw e
} finally {
  save()
  if (browser) await browser.close()
  fs.rmSync(scratch, { recursive: true, force: true })
}
