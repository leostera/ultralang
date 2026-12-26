// Run against a built gallery with ORIGIN=http://127.0.0.1:8000.
// PLAYWRIGHT_MODULE and CHROME follow bench/showcases/run.mjs.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'

const {ORIGIN, PLAYWRIGHT_MODULE = 'playwright', CHROME} = process.env
assert(ORIGIN, 'Set ORIGIN to the site to test, e.g. http://127.0.0.1:8000')
const site = new URL(ORIGIN)
assert(['http:', 'https:'].includes(site.protocol))
const {chromium} = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const browser = await chromium.launch({executablePath: CHROME, headless: true})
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

async function exercise(slug, fast) {
  // Reduced motion opens a paused animation so switching quality must
  // preserve this exact instant, including the film's initial poster.
  const page = await browser.newPage({baseURL: site.origin, reducedMotion: 'reduce',
    viewport: {width: 1280, height: 800}})
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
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

    async function checkPlayer(dimensions, playing = false) {
      assert.deepEqual(await canvas.evaluate(c => [c.width, c.height]), dimensions, slug + ' canvas')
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
    await play.click()
    await checkPlayer(uhd)
    assert.deepEqual(errors, [])
    console.log(slug, 'passed paused round trip, 4K PNG, playback and fullscreen')
  } finally { await page.close() }
}

try {
  await exercise('ultraafterlight', [960, 540])
  await exercise('ultrarift', [640, 360])
} finally { await browser.close() }
