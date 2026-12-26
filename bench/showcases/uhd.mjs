// node bench/showcases/uhd.mjs [ultrarift] [ultraafterlight] > uhd.json
// WASM_DIR overrides the site binaries for a local build. Use the same
// PLAYWRIGHT_MODULE and CHROME settings as bench/showcases/run.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const { CHROME, PLAYWRIGHT_MODULE = 'playwright', WASM_DIR } = process.env
const dir = WASM_DIR || path.join(root, 'sites/ultra.leostera.dev/wasm/examples')
const supported = ['ultrarift', 'ultraafterlight']
const apps = process.argv.length > 2 ? process.argv.slice(2) : supported
for (const app of apps) assert(supported.includes(app), 'Unknown 4K showcase: ' + app)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const config = {
  width: 3840, height: 2160, startTicks: 12, warmupDraws: 3, samples: 36, stepsPerDraw: 16,
  workload: 'Autonomous flight. Three single-tick warmups, then ticks 31 to 591. Timings include all steps per draw.',
  units: 'Microseconds. Compute ends at web_draw. Frame includes putImageData, excluding compositor and display.'
}

function percentiles(values) {
  const xs = [...values].sort((a, b) => a - b)
  const rank = p => xs[Math.ceil(xs.length * p / 100) - 1]
  return { p50: rank(50), p95: rank(95) }
}

async function measure({ width, height, startTicks, warmupDraws, samples, stepsPerDraw }) {
  const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    n => n.toString(16).padStart(2, '0')).join('')
  const check = (ok, reason) => { if (!ok) throw new Error(reason) }
  const bytes = await (await fetch('/app.wasm')).arrayBuffer()
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const api = instance.exports
  const dimensions = (w, h) => api.web_width() === BigInt(w) && api.web_height() === BigInt(h)
  const checksum = () => Number(api.web_checksum())
  const step = () => api.web_step(-1n, -1n, 0n)
  const pixels = address => {
    check(address > 0n, 'Empty framebuffer')
    return new Uint8ClampedArray(api.memory.buffer, Number(address), width * height * 4)
  }

  // Switch after flight has started. Framebuffer checksums are comparable
  // only at equal resolutions. A photo must leave both live views intact.
  api.web_start()
  const baseWidth = Number(api.web_width()), baseHeight = Number(api.web_height())
  for (let i = 0; i < startTicks; i++) step()
  api.web_draw()
  const base = checksum()
  const scale = api.web_4k_scale()
  pixels(api.web_resize(scale))
  check(dimensions(width, height), 'Wrong live resolution')
  const uhd = checksum()
  check(Number(api.web_photo_width()) === width && Number(api.web_photo_height()) === height, 'Wrong photo resolution')
  const photoSha256 = await digest(pixels(api.web_photo()))
  const buffer = api.memory.buffer
  check(dimensions(width, height) && checksum() === uhd, 'Photo changed live 4K frame')
  api.web_resize(1n)
  check(dimensions(baseWidth, baseHeight) && checksum() === base, 'Failed return to normal resolution')
  check(await digest(pixels(api.web_photo())) === photoSha256, 'Photo differs between modes')
  check(dimensions(baseWidth, baseHeight) && checksum() === base, 'Photo changed normal frame')
  const image = new ImageData(pixels(api.web_resize(scale)), width, height)
  check(dimensions(width, height) && checksum() === uhd, 'Failed return to 4K')
  check(api.memory.buffer === buffer, 'Memory grew after camera initialization')

  const canvas = document.querySelector('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { alpha: false })
  const computeUs = [], frameUs = []
  let tick = startTicks
  for (let i = -warmupDraws; i < samples; i++) {
    const steps = i < 0 ? 1 : stepsPerDraw
    await new Promise(requestAnimationFrame)
    const start = performance.now()
    let advanced
    for (let j = 0; j < steps; j++) advanced = step()
    const drawn = api.web_draw()
    const end = performance.now()
    ctx.putImageData(image, 0, 0)
    const sent = performance.now()
    tick += steps
    check(Number(advanced) === tick && drawn === advanced, 'Flight tick mismatch')
    check(api.memory.buffer === buffer, 'Memory grew during flight')
    if (i >= 0) {
      computeUs.push(Math.round((end - start) * 1000))
      frameUs.push(Math.round((sent - start) * 1000))
    }
  }
  const final = checksum()
  check(final !== uhd, 'Flight did not change the image')
  check(await digest(ctx.getImageData(0, 0, width, height).data) === await digest(image.data),
    'Canvas and framebuffer differ')
  return { sha256: await digest(bytes), baseWidth, baseHeight, scale: Number(scale),
    memoryBytes: buffer.byteLength, photoSha256, checksums: { base, uhd, final }, computeUs, frameUs }
}

const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const report = {
  schemaVersion: 1, generatedAt: new Date().toISOString(), commit: git('rev-parse', 'HEAD'),
  dirty: !!git('status', '--porcelain'), harnessSha256: sha(readFileSync(import.meta.filename)),
  binaries: WASM_DIR ? 'WASM_DIR' : 'site', config, modules: {},
  host: { os: os.type(), kernel: os.release(), arch: os.arch(), cpu: os.cpus()[0].model,
    logicalCpus: os.cpus().length, ramBytes: os.totalmem(), node: process.version }
}
const browser = await chromium.launch({ executablePath: CHROME, headless: true })
try {
  report.host.chrome = browser.version()
  for (const app of apps) {
    const bytes = readFileSync(path.join(dir, app + '.wasm'))
    const page = await browser.newPage({ viewport: { width: config.width, height: config.height } })
    await page.route('**/*', route => route.request().url().endsWith('/app.wasm')
      ? route.fulfill({ body: bytes, contentType: 'application/wasm' })
      : route.fulfill({ body: '<body style="margin:0"><canvas></canvas>', contentType: 'text/html' }))
    await page.goto('https://showcases.invalid/')
    const row = await page.evaluate(measure, config)
    assert.equal(row.sha256, sha(bytes))
    report.modules[app] = { ...row, wasmBytes: bytes.length,
      sourceSha256: sha(readFileSync(path.join(root, 'examples', app, 'main.ultra'))),
      computePercentilesUs: percentiles(row.computeUs), framePercentilesUs: percentiles(row.frameUs) }
    await page.close()
  }
} finally { await browser.close() }
console.log(JSON.stringify(report, null, 2))
