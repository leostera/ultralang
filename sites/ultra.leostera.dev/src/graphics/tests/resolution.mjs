// Run against a built gallery with ORIGIN=http://127.0.0.1:8000.
// PLAYWRIGHT_MODULE and CHROME follow bench/showcases/run.mjs.
// GPU=1 requires real WebGL2 and exercises input, reset and device loss.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'

const {ORIGIN, PLAYWRIGHT_MODULE = 'playwright', CHROME} = process.env
assert(ORIGIN, 'Set ORIGIN to the site to test, e.g. http://127.0.0.1:8000')
const site = new URL(ORIGIN)
assert(['http:', 'https:'].includes(site.protocol))
const {chromium} = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const gpu = process.env.GPU === '1'
const args = gpu ? ['--enable-gpu'] : []
if (gpu && process.platform === 'darwin') args.push('--use-angle=metal')
const browser = await chromium.launch({executablePath: CHROME, headless: true, args})
const uhd = [3840, 2160]

async function checkDownload(page, slug) {
  const pending = page.waitForEvent('download')
  await page.locator('.sim [data-save]').click()
  const file = await pending
  assert.equal(file.suggestedFilename(), slug + '.png')
  assert.equal(await file.failure(), null)
  const png = await readFile(await file.path())
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR')
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], uhd, slug + ' PNG dimensions')
}

async function checkPlayback(page, canvas) {
  // Two transitions rule out a static reset frame replacing a paused poster.
  // Only read a small central patch of each 8-megapixel frame.
  const changed = await canvas.evaluateHandle(c => {
    const ctx = c.getContext('2d')
    let previous, count = 0
    return () => {
      const frame = ctx.getImageData(c.width / 2 - 96, c.height / 2 - 48, 192, 96).data
      if (previous && frame.some((byte, i) => byte !== previous[i])) count++
      previous = frame
      return count >= 2
    }
  })
  await page.waitForFunction(sample => sample(), changed)
  await changed.dispose()
}

// Observe the actual camera uniforms sent by the player. This also gives
// the test access to its detached canvas without exposing a debug API.
function observeFlight() {
  const prototype = WebGL2RenderingContext.prototype
  const upload = prototype.uniform4fv
  prototype.uniform4fv = function(location, values, ...rest) {
    upload.call(this, location, values, ...rest)
    if (values.length === 64 && this.drawingBufferWidth === 3840) {
      window.flight = {gl:this, frame:values[1], shipX:values[10]}
    }
  }
}

async function checkInput(page, canvas, slug) {
  const box = await canvas.boundingBox()
  const steer = fraction => page.mouse.move(box.x + box.width * fraction, box.y + box.height / 2)
  await steer(0.75)
  await page.mouse.down()
  try {
    for (const fraction of [0.75, 0.25]) {
      await steer(fraction)
      // A width conversion error clamps both scrubs to frame 599 or
      // makes both steering targets land on the same side of the ship.
      await page.waitForFunction(({slug, fraction}) => {
        const {frame, shipX} = window.flight
        if (slug === 'ultraafterlight') return Math.abs(frame - fraction * 599) < 3
        return fraction > 0.5 ? shipX > 140 : shipX < -140
      }, {slug, fraction})
    }
  } finally { await page.mouse.up() }
}

async function exercise(slug, fast) {
  // Reduced motion opens a paused animation so switching quality must
  // preserve this exact instant, including the film's initial poster.
  const page = await browser.newPage({baseURL: site.origin, reducedMotion: 'reduce',
    viewport: {width: 1280, height: 800}})
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    if (gpu) await page.addInitScript(observeFlight)
    await page.goto('/examples/' + slug + '/', {waitUntil: 'domcontentloaded'})
    const player = page.locator('.sim')
    const canvas = player.locator('canvas')
    const play = player.locator('[data-play]')
    const full = player.locator('[data-full]')
    const quality = player.getByRole('button', {name: '4K', exact: true})
    await player.locator('fieldset:enabled').waitFor()
    await quality.waitFor()
    // Rift enters window fullscreen automatically in landscape. The film
    // enters native fullscreen through its own button.
    if (slug === 'ultraafterlight') await full.click()
    await page.locator('.sim.ex-full').waitFor()

    async function checkPlayer(dimensions, playing = false, lost = false) {
      assert.deepEqual(await canvas.evaluate(c => [c.width, c.height]), dimensions, slug + ' canvas')
      if (gpu) {
        const expected = dimensions === uhd && !lost ? 'gpu' : 'software'
        assert.equal(await canvas.getAttribute('data-renderer'), expected, slug + ' renderer')
      }
      assert.equal(await quality.getAttribute('aria-pressed'), String(dimensions === uhd))
      assert.equal(await play.innerText(), playing ? 'Pause' : 'Play')
      assert.equal(await full.getAttribute('aria-pressed'), 'true')
      assert(await player.evaluate(root => root.classList.contains('ex-full') &&
        (document.fullscreenElement === root || document.documentElement.classList.contains('ex-window-full'))),
      slug + ' lost fullscreen')
    }

    await checkPlayer(fast)
    const original = await canvas.evaluateHandle(c => c.getContext('2d').getImageData(0, 0, c.width, c.height).data)
    await player.locator('.sim-film').click()
    const dialog = player.getByRole('dialog')
    const metadata = await dialog.locator('video').evaluate(async video => {
      if (video.readyState < 2) await new Promise(resolve => video.addEventListener('loadeddata', resolve, {once:true}))
      video.pause()
      const seek = new Promise(resolve => video.addEventListener('seeked', resolve, {once:true}))
      video.currentTime = 7
      await seek
      return [video.videoWidth, video.videoHeight, video.duration, video.currentTime]
    })
    assert.deepEqual(metadata, [...uhd, 10, 7])
    await dialog.getByRole('button', {name:'Close'}).click()
    await dialog.waitFor({state:'detached'})
    await checkPlayer(fast)
    await quality.click()
    await checkPlayer(uhd)
    if (gpu) {
      const renderer = await page.evaluate(() => {
        const {gl} = window.flight
        const info = gl.getExtension('WEBGL_debug_renderer_info')
        return info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
      })
      assert(renderer, 'Unable to confirm an accelerated renderer')
      assert.doesNotMatch(renderer, /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render driver|swrast/i)
      console.log(slug, renderer)
    }
    await checkDownload(page, slug)
    await checkPlayer(uhd)
    await quality.click()
    await checkPlayer(fast)
    const same = await canvas.evaluate((c, before) => {
      const bytes = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      return bytes.every((byte, i) => byte === before[i])
    }, original)
    assert(same, slug + ' changed the paused frame during the 4K round trip')
    await original.dispose()

    await quality.click()
    await play.click()
    await checkPlayback(page, canvas)
    await checkPlayer(uhd, true)
    if (gpu) await checkInput(page, canvas, slug)
    await play.click()
    await checkPlayer(uhd)
    if (gpu) {
      await player.locator('[data-reset]').click()
      await checkPlayer(uhd)
      assert.equal(await page.evaluate(() => window.flight.frame), 1, slug + ' reset')
      await page.evaluate(() => {
        const {gl} = window.flight
        if (gl.getError() !== gl.NO_ERROR) throw Error('WebGL error before forced context loss')
        gl.getExtension('WEBGL_lose_context').loseContext()
      })
      await page.waitForFunction(() => document.querySelector('.sim canvas').dataset.renderer === 'software')
      await checkPlayer(uhd, false, true)
      await play.click()
      await checkPlayback(page, canvas)
      await checkPlayer(uhd, true, true)
      await play.click()
      await quality.click()
      await checkPlayer(fast)
      await quality.click()
      await checkPlayer(uhd)
      console.log(slug, 'passed GPU input, reset, context loss, software playback and GPU re-entry')
    }
    assert.deepEqual(errors, [])
    console.log(slug, 'passed paused round trip, 4K PNG, playback and fullscreen')
  } finally { await page.close() }
}

try {
  await exercise('ultraafterlight', [960, 540])
  await exercise('ultrarift', [640, 360])
} finally { await browser.close() }
