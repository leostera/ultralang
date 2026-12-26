// Serve the gallery locally, then run ORIGIN=http://127.0.0.1:8000 node bench/showcases/arena.mjs.
// As in realtime.mjs, set CHROME and PLAYWRIGHT_MODULE to use an installed Chrome and Playwright.
// Requires hardware WebGPU. Only the final recording checks disable the browser capability.
import assert from 'node:assert/strict'
import {mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createRequire} from 'node:module'

const {ORIGIN, CHROME, PLAYWRIGHT_MODULE = 'playwright'} = process.env
assert(ORIGIN, 'Set ORIGIN to the site to test, e.g. http://127.0.0.1:8000')
const site = new URL(ORIGIN)
assert(['http:', 'https:'].includes(site.protocol))
const {chromium} = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const args = ['--enable-gpu']
if (process.platform === 'darwin') args.push('--use-angle=metal')
const browser = await chromium.launch({executablePath:CHROME, headless:true, args})
const portrait = {width:390, height:844}
const landscape = {width:844, height:390}

// Observe the adapter the game actually chooses and the first four i32s in
// the shared native / Wasm scene ABI. No test hooks in the player or game.
function observeScene() {
  if (!navigator.gpu) return
  const request = GPU.prototype.requestAdapter
  GPU.prototype.requestAdapter = async function(...args) {
    const adapter = await request.apply(this, args)
    if (adapter) {
      const {vendor, architecture, description, isFallbackAdapter} = adapter.info
      window.gpuName = [vendor, architecture, description].join(' ').trim()
      window.fallbackGPU = isFallbackAdapter
    }
    return adapter
  }
  const upload = GPUQueue.prototype.writeBuffer
  GPUQueue.prototype.writeBuffer = function(buffer, offset, bytes, start, size) {
    upload.call(this, buffer, offset, bytes, start, size)
    if (size !== 4096) return
    const [width, height, tick, x] = new Int32Array(bytes, start, 4)
    window.scene = {width, height, tick, x}
  }
}

const arena = page => page.locator('#ex-live .arena')
const button = (page, name) => arena(page).locator('[data-action="' + name + '"]')
const state = (page, name) => page.locator('.arena[data-state="' + name + '"]').waitFor()
const stats = (page, pattern) => arena(page).locator('.arena-stats').filter({hasText:pattern}).waitFor()
const fresh = slug => slug === 'ashfall' ? /2 FLASKS\s+6 FOES\s+NOVA READY/ : /24 ROUNDS\s+4 HOSTILE/

async function replay(page) {
  await state(page, 'replay')
  await stats(page, /Live replay/i)
  const canvas = arena(page).locator('canvas')
  await canvas.waitFor()
  assert.deepEqual(await canvas.evaluate(c => [c.width, c.height]), [3840, 2160])
  await page.waitForFunction(() => window.scene?.tick > 0)
  const {gpuName, fallbackGPU, scene} = await page.evaluate(() => ({
    gpuName:window.gpuName, fallbackGPU:window.fallbackGPU, scene:window.scene
  }))
  assert(gpuName && !fallbackGPU, 'Hardware WebGPU required')
  assert.doesNotMatch(gpuName, /swiftshader|llvmpipe|softpipe|lavapipe|software|swrast/i)
  assert.deepEqual([scene.width, scene.height], [3840, 2160])

  // Sample the rendered surface, excluding the buttons and status text.
  const {x, y, width, height} = await canvas.boundingBox()
  const clip = {x:x+width/4, y:y+height/5, width:width/2, height:height/3}
  const before = await page.screenshot({clip})
  const tick = await page.evaluate(() => window.scene.tick)
  await page.waitForFunction(before => Math.abs(window.scene.tick - before) > 3, tick)
  assert(!before.equals(await page.screenshot({clip})), 'Static or blank replay')
  console.log('4K replay on', gpuName)
}

async function desktop(page, slug) {
  await replay(page)
  const root = arena(page)
  const full = root.locator('[data-full]')
  await root.locator('[data-full][aria-pressed=true]').waitFor()
  await full.click()
  await root.locator('[data-full][aria-pressed=false]').waitFor()
  await full.click()
  await page.waitForFunction(() => document.fullscreenElement?.matches('.arena'))
  await button(page, 'play').click()
  await state(page, 'playing')
  await stats(page, fresh(slug))
  const canvas = root.locator('canvas')
  const x = await page.evaluate(() => window.scene.x)
  await page.keyboard.down('d')
  try {
    await page.waitForFunction(start => window.scene.x > start, x)
  } finally { await page.keyboard.up('d') }

  if (slug === 'ashfall') {
    await page.keyboard.press('Space')
    await stats(page, /NOVA \d+s/)
    const {width, height} = await canvas.boundingBox()
    const start = await page.evaluate(() => window.scene.x)
    await canvas.click({position:{x:width/4, y:height/2}})
    await page.waitForFunction(x => window.scene.x < x, start)
  } else {
    await canvas.click()
    await stats(page, /2[0-3] ROUNDS/)
  }
  await button(page, 'pause').click()
  await state(page, 'paused')
  assert(await page.evaluate(async () => {
    const tick = window.scene.tick
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return window.scene.tick === tick
  }), 'Scene advanced while paused')
  await button(page, 'play').click()
  await state(page, 'playing')
  await page.keyboard.press('r')
  await stats(page, fresh(slug))
  if (slug === 'ultravesper') {
    await canvas.hover()
    await page.mouse.down()
    try {
      await state(page, 'ended')
      await stats(page, /Out of ammunition/)
    } finally { await page.mouse.up() }
  }
  await button(page, 'restart').click()
  await state(page, 'playing')
  await stats(page, fresh(slug))
  await button(page, 'replay').click()
  await replay(page)
}

async function touch(page, slug) {
  await state(page, 'replay')
  const root = arena(page)
  await root.locator('[data-full][aria-pressed=false]').waitFor()
  await page.setViewportSize(landscape)
  await root.locator('[data-full][aria-pressed=true]').waitFor()
  await button(page, 'play').tap()
  await state(page, 'playing')
  await stats(page, fresh(slug))
  const canvas = root.locator('canvas')
  if (slug === 'ashfall') {
    const start = await page.evaluate(() => window.scene.x)
    const {width, height} = await canvas.boundingBox()
    await canvas.tap({position:{x:width*0.75, y:height/2}})
    await page.waitForFunction(x => window.scene.x > x, start)
    // A flask can only be consumed after taking damage.
    await stats(page, /^\d{1,2} HP/)
    await button(page, 'heal').tap()
    await stats(page, /\b1 FLASKS?\b/)
    await button(page, 'nova').tap()
    await stats(page, /NOVA \d+s/)
  } else {
    const stick = root.locator('.arena-stick')
    await stick.waitFor()
    const {x, y, width, height} = await stick.boundingBox()
    const cdp = await page.context().newCDPSession(page)
    const drag = (type, dx) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints:type === 'touchEnd' ? [] : [{x:x+width*dx, y:y+height/2}]
    })
    await drag('touchStart', 0.5)
    try {
      await drag('touchMove', 0.9)
      await page.waitForFunction(() => window.scene.x > 0)
    } finally { await drag('touchEnd') }
    await canvas.tap()
    await stats(page, /2[0-3] ROUNDS/)
  }
  await page.setViewportSize(portrait)
  await root.locator('[data-full][aria-pressed=false]').waitFor()
}

async function recording(page) {
  await state(page, 'recording')
  const video = arena(page).locator('video')
  await video.waitFor()
  assert.match(await page.locator('#ex-live .ex-runtime').innerText(), /record/i)
  assert.match(await page.locator('#ex-live .ex-live-note').textContent(), /WebGPU/)
  assert.equal(await arena(page).locator('[data-action]:visible').count(), 0)
  await video.evaluate(v => v.play())
  await page.waitForFunction(() => {
    const video = document.querySelector('.arena video')
    return video.videoWidth > 0 && video.currentTime > 0
  })
  assert.deepEqual(await video.evaluate(v => [v.videoWidth, v.videoHeight, v.loop]), [3840, 2160, true])
}

// Capture before compositing, with no CSS scaling or player controls.
// Game state starts at tick -1. Advance every tick to preserve shutter history.
async function capture(slug, directory) {
  await mkdir(directory, {recursive:true})
  const page = await browser.newPage({baseURL:site.origin})
  const shooter = slug === 'ultravesper'
  const name = shooter ? 'UltraVesper' : 'UltraAshfall'
  try {
    await page.goto('/examples/')
    await page.evaluate(async slug => {
      const {openArena} = await import('/assets/arena-gpu.js')
      const canvas = document.createElement('canvas')
      document.body.replaceChildren(canvas)
      const game = await openArena(canvas, slug, error=>{window.gpuError=String(error)})
      game.restart(true)
      window.renderTick = tick => {
        while (game.tick()<tick) game.step()
        game.draw()
        return [game.tick(),canvas.toDataURL('image/png').split(',')[1]]
      }
      window.finish = async () => { await game.ready(); game.close(); return window.gpuError }
    },slug)
    for (const tick of shooter ? [118,242] : [91,157]) {
      const [actual, data] = await page.evaluate(tick=>window.renderTick(tick),tick)
      assert.equal(actual,tick)
      const png = Buffer.from(data,'base64')
      assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[3840,2160])
      await writeFile(join(directory,name+'-'+tick+'.png'),png)
      console.log(slug,'4K replay tick',tick)
    }
    assert.equal(await page.evaluate(()=>window.finish()),undefined)
  } finally { await page.close() }
}

try {
  for (const slug of ['ultravesper', 'ashfall']) {
    if (process.env.ARENA_STILLS) await capture(slug,process.env.ARENA_STILLS)
    for (const check of [desktop, touch, recording]) {
      const mobile = check === touch
      const page = await browser.newPage({baseURL:site.origin, reducedMotion:'no-preference',
        viewport:mobile ? portrait : {width:1280, height:800}, hasTouch:mobile, isMobile:mobile})
      page.setDefaultTimeout(20000)
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      try {
        if (check === recording) {
          await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', {value:undefined}))
        } else await page.addInitScript(observeScene)
        await page.goto('/examples/' + slug + '/', {waitUntil:'domcontentloaded'})
        await check(page, slug)
        assert.deepEqual(errors, [])
        console.log(slug, check.name, 'passed')
      } catch (error) {
        const context = await arena(page).evaluate(root => [root.dataset.state, root.innerText], null,
          {timeout:1000}).catch(() => 'Missing arena')
        console.error(slug, check.name, errors, context)
        throw error
      } finally { await page.close() }
    }
  }
} finally { await browser.close() }
