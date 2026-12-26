// node bench/engine/foundry/run.mjs path/to/foundry.wasm > foundry.json
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const binary = readFileSync(process.argv[2])
const moduleBytes = readFileSync(new URL('./webgl2.mjs', import.meta.url))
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
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2')
  const queries = timer ? Array.from({ length: config.samples }, () => gl.createQuery()) : []
  let device = createDevice(gl, api, config.shadowSize)
  const pixel = new Uint8Array(4)
  const size = width * height
  function validate(label) {
    check(api.memory.buffer === memory, 'Wasm memory grew during ' + label)
    check(!gl.isContextLost() && gl.getError() === gl.NO_ERROR, 'WebGL failure during ' + label)
  }
  function frame(tick, index = -1) {
    const start = performance.now()
    const count = api.studio_frame(BigInt(tick), BigInt(width), BigInt(height))
    const packed = performance.now()
    check(count > 0n, 'No instances at tick ' + tick)
    if (queries[index]) gl.beginQuery(timer.TIME_ELAPSED_EXT, queries[index])
    device.draw()
    if (queries[index]) gl.endQuery(timer.TIME_ELAPSED_EXT)
    // Force offscreen completion. Canvas presentation and full-buffer
    // comparisons run separately, outside the measured samples.
    gl.readPixels(width / 2, height / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    const end = performance.now()
    validate('tick ' + tick)
    const faces = Number(api.studio_faces())
    check(count === api.studio_size(1n) && faces > 0 && device.stats.calls > 0, 'Incomplete frame')
    return { tick, instances: Number(count), faces, ...device.stats, packetMs: packed - start, completeMs: end - start }
  }
  const first = frame(0)
  check(first.uploads > 0, 'Expected initial mesh uploads')
  const frames = []
  for (let i = 1 - config.warmup; i < config.samples; i++) {
    const row = frame((i + config.warmup) * config.tickStep, i)
    check(!row.uploads, 'Repeated mesh upload at tick ' + row.tick)
    if (i >= 0) frames.push(row)
  }
  let gpuMs = null
  for (let i = 0; timer && i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    if (gl.getParameter(timer.GPU_DISJOINT_EXT)) break
    if (queries.every(q => gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE))) {
      gpuMs = queries.map(q => gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6)
      break
    }
  }
  for (const q of queries) gl.deleteQuery(q)

  // Read raw GL rows into reusable buffers. Public picking takes top-left
  // coordinates, so only the public API check converts the row index.
  const image = () => ({ colors: new Uint32Array(size), ids: new Int32Array(size) })
  const reference = image(), sample = image(), edited = image()
  function capture(tick, out, expectedUploads = 0) {
    const row = frame(tick)
    check(row.uploads === expectedUploads, 'Unexpected upload count during verification')
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(out.colors.buffer))
    gl.readBuffer(gl.COLOR_ATTACHMENT1)
    gl.readPixels(0, 0, width, height, gl.RED_INTEGER, gl.INT, out.ids)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    validate('readback')
    return row
  }
  function difference(a, b) {
    let colors = 0, ids = 0
    for (let i = 0; i < size; i++) {
      if (a.colors[i] !== b.colors[i]) colors++
      if (a.ids[i] !== b.ids[i]) ids++
    }
    return { colors, ids }
  }
  const tick = frames[0].tick
  const lit = capture(tick, reference)
  capture(frames.at(-1).tick, sample)
  const motion = difference(reference, sample)
  check(motion.colors > size / 1000 && motion.ids > size / 10000, 'Insufficient motion ' + JSON.stringify(motion))
  api.studio_shadows(0n)
  const unlit = capture(tick, sample)
  const shadows = difference(reference, sample)
  check(lit.calls > unlit.calls && shadows.colors >= 16 && shadows.ids === 0,
    'Shadow toggle mismatch ' + JSON.stringify(shadows))
  api.studio_shadows(1n)

  // Try the center first, then other visible objects in expanding rings.
  function select() {
    const seen = new Set()
    for (let r = 0; r < height / 2; r += 4) {
      for (let dy = -r; dy <= r; dy += 4) {
        for (let dx = -r; dx <= r; dx += 4) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue
          const x = width / 2 + dx, y = height / 2 + dy
          const id = reference.ids[(height - y - 1) * width + x]
          if (id <= 0 || seen.has(id)) continue
          seen.add(id)
          check(device.pick(x, y) === id, 'Incorrect entity at the selected pixel')
          if (api.studio_edit(BigInt(id), 0n, 150n, 0n, 0n) === 1n) return { x, y, id }
        }
      }
    }
    throw new Error('No editable visible entity')
  }
  const selection = select()
  capture(tick, edited)
  const edit = difference(reference, edited)
  check(edit.colors > 0, 'Edit did not change the image')
  function replay(ok, expected, label) {
    check(ok === 1n, label + ' rejected')
    capture(tick, sample)
    const diff = difference(expected, sample)
    check(!diff.colors && !diff.ids, label + ' mismatch ' + JSON.stringify(diff))
    return diff
  }
  const undo = replay(api.studio_undo(), reference, 'Undo')
  const redo = replay(api.studio_redo(), edited, 'Redo')

  // Scale the destination after drawing. An asymmetric, flat patch gives
  // an unambiguous expected texel for a half-size nearest-neighbor blit.
  function presentation() {
    canvas.width = width / 2
    canvas.height = height / 2
    device.present()
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const i = y * width + x, j = (height - y - 2) * width + x
        const c = edited.colors
        if (edited.ids[i] <= 0 || edited.ids[i] === edited.ids[j + width]) continue
        if (![0, 1, width, width + 1].every(d => c[i + d] === c[i] && c[j + d] !== c[i])) continue
        gl.readPixels(x/2, y/2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
        check(new Uint32Array(pixel.buffer)[0] === c[i], 'Incorrect presentation')
        check(device.pick(x, height - y - 1) === edited.ids[i], 'Incorrect pick after presentation')
        return { x, y, width: canvas.width, height: canvas.height }
      }
    }
    throw new Error('No asymmetric presentation sample')
  }
  const presented = presentation()
  const x = presented.x, y = height - 1 - presented.y
  function contextEvent(name) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for ' + name)), 10000)
      canvas.addEventListener(name, event => {
        if (name === 'webglcontextlost') event.preventDefault()
        clearTimeout(timeout)
        // Chrome checks preventDefault after dispatch. A promise microtask
        // inside dispatch can request restoration before recovery is allowed.
        setTimeout(resolve, 0)
      }, { once: true })
    })
  }
  async function recover() {
    const extension = gl.getExtension('WEBGL_lose_context')
    if (!extension) return { supported: false }
    const expected = edited.ids[presented.y * width + x]
    check(expected > 0 && device.pick(x, y) === expected, 'Expected a live selection before loss')
    const lost = contextEvent('webglcontextlost')
    extension.loseContext()
    check(device.pick(x, y) === -1, 'Pick before the loss event reused a stale entity')
    await lost
    const lostPick = device.pick(x, y)
    check(gl.isContextLost() && lostPick === -1, 'Pick during context loss')

    // Restoration is opt-in and asynchronous. The old GL objects stay
    // invalid, even once the same canvas has a live context again.
    const restored = contextEvent('webglcontextrestored')
    extension.restoreContext()
    await restored
    device.draw()
    device.present()
    const stalePick = device.pick(x, y)
    check(!device.stats.calls && stalePick === -1, 'Stale device reused after restoration')
    device.dispose()
    validate('stale device disposal')
    canvas.width = width
    canvas.height = height
    device = createDevice(gl, api, config.shadowSize)
    check(device.pick(x, y) === -1, 'New device picked before drawing')
    const { uploads } = capture(tick, sample, first.uploads)
    const diff = difference(edited, sample)
    const restoredPick = device.pick(x, y)
    check(restoredPick === expected && !diff.colors && !diff.ids, 'Restoration changed the edited scene')
    return { supported: true, lostPick, stalePick, restoredPick, uploads, diff }
  }
  const recovery = await recover()
  device.dispose()
  recovery.disposedPick = device.pick(x, y)
  check(recovery.disposedPick === -1, 'Disposed device picked an entity')
  validate('disposal')
  return { width, height, renderer, memoryBytes: memory.byteLength, first, frames, gpuMs,
    verification: { tick, motion, shadows, selection, edit, undo, redo, presented, recovery } }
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
  for (const scale of [1, 3]) {
    const page = await browser.newPage()
    const row = await page.evaluate(measure, { encoded: binary.toString('base64'),
      adapter: 'data:text/javascript;base64,' + moduleBytes.toString('base64'),
      config, width: 1280 * scale, height: 720 * scale })
    await page.close()
    report.results.push({ ...row, packet: stats(row.frames.map(x => x.packetMs)),
      complete: stats(row.frames.map(x => x.completeMs)), gpu: row.gpuMs && stats(row.gpuMs) })
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser.close()
}
