// Serve the built site and run with ORIGIN=http://127.0.0.1:8000.
// PLAYWRIGHT_MODULE and CHROME work as in bench/showcases/run.mjs.
// Optional positional slugs restrict a local rerun, e.g. ultraputt ashfall.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'

const {ORIGIN, PLAYWRIGHT_MODULE = 'playwright', CHROME} = process.env
assert(ORIGIN, 'Set ORIGIN to the site to test, e.g. http://127.0.0.1:8000')
const site = new URL(ORIGIN)
assert(['http:', 'https:'].includes(site.protocol))
const {chromium} = createRequire(import.meta.url)(PLAYWRIGHT_MODULE)
const browser = await chromium.launch({executablePath: CHROME, headless: true})
const selection = new Set(process.argv.slice(2))
const legacyGames = new Set(['snake', 'galaga', 'asteroids', 'ashfall-classic', 'doomlike'])
const portrait = {width: 390, height: 844}
const landscape = {width: 844, height: 390}
const desktop = {width: 1280, height: 800}

async function players(page) {
  await page.goto('/examples/', {waitUntil: 'domcontentloaded'})
  const all = new Map()
  for (const [topic, minimum] of Object.entries({games: 12, apps: 18, studio: 4})) {
    const cards = page.locator('.ex-topic[data-topic="' + topic + '"] a.ex-entry')
    const links = await cards.evaluateAll(cards => cards.map(card => card.pathname))
    assert(links.length >= minimum, 'Missing gallery entries in ' + topic)
    for (const link of links) {
      assert.match(link, /^\/examples\/[\w-]+\/$/)
      const slug = link.split('/')[2]
      assert(!all.has(slug), 'Duplicate example ' + slug)
      all.set(slug, topic)
    }
  }
  for (const slug of legacyGames) assert(all.has(slug), 'Missing legacy game ' + slug)
  for (const slug of selection) assert(all.has(slug), 'Unknown player ' + slug)
  return [...all].filter(([slug]) => !selection.size || selection.has(slug))
}

async function checkExpanded(page, native) {
  await page.locator('.ex-full [data-full][aria-pressed=true]').waitFor()
  // ResizeObserver can update the backing canvas after fullscreenchange.
  const details = await page.locator('.ex-full').evaluate(async root => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const button = root.querySelector('[data-full]')
    const media = root.querySelector('canvas:not([hidden]),video:not([hidden])')
    const box = root.getBoundingClientRect()
    const control = button.getBoundingClientRect()
    const visible = element => {
      const b = element.getBoundingClientRect()
      return b.width > 0 && b.height > 0 && b.x >= -1 && b.y >= -1 &&
        b.right <= innerWidth + 1 && b.bottom <= innerHeight + 1
    }
    return {
      native: document.fullscreenElement === root,
      fallback: !document.fullscreenElement && document.documentElement.classList.contains('ex-window-full'),
      fillsViewport: visible(root) && box.width >= innerWidth - 1 && box.height >= innerHeight - 1,
      noOverflow: root.scrollWidth <= root.clientWidth + 1 && root.scrollHeight <= root.clientHeight + 1,
      mediaVisible: !!media && visible(media),
      exitVisible: visible(button) && button.contains(document.elementFromPoint(
        control.x + control.width / 2, control.y + control.height / 2)),
      focused: root.contains(document.activeElement),
      keyboardReady: !media?.matches('canvas[tabindex="0"]') || document.activeElement === media
    }
  })
  assert.deepEqual(details, {
    native, fallback: !native, fillsViewport: true, noOverflow: true, mediaVisible: true,
    exitVisible: true, focused: true, keyboardReady: true
  })
}

async function checkArrow(page) {
  if (await page.locator('.ex-full[data-state="recording"]').count()) {
    assert(await page.locator('.ex-full video[controls]').isVisible())
    return
  }
  // Listen after the player so this observes its handling of a trusted key.
  await page.evaluate(() => {
    window.arrowHandled = false
    window.addEventListener('keydown', event => {
      window.arrowHandled = event.target.tagName === 'CANVAS' && event.defaultPrevented
    }, {once: true})
  })
  await page.keyboard.press('ArrowRight')
  assert(await page.evaluate(() => window.arrowHandled), 'ArrowRight did not reach the game')
}

async function checkInput(page, slug, topic) {
  if (topic === 'games') await checkArrow(page)
  if (slug === 'ultraputt') {
    // The end of the power meter must turn from navy to mint.
    await page.keyboard.down('ArrowUp')
    try {
      await page.waitForFunction(() => {
        const canvas = document.querySelector('.ex-full canvas')
        const [r, g, b] = canvas.getContext('2d').getImageData(122, 340, 1, 1).data
        return r === 138 && g === 241 && b === 203
      })
    } finally { await page.keyboard.up('ArrowUp') }
  } else if (slug === 'snake') {
    const game = page.locator('.ex-full')
    const playing = await game.getAttribute('data-playing')
    await page.keyboard.press('p')
    assert.notEqual(await game.getAttribute('data-playing'), playing, 'P toggles the game')
  }
}

async function checkInline(page) {
  await page.locator('#ex-live [data-full][aria-pressed=false]').waitFor()
  // Give resize and orientation listeners a chance to reopen a dismissed player.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert(await page.evaluate(() => !document.fullscreenElement &&
    !document.querySelector('.ex-full, .ex-window-full') &&
    !document.querySelector('#ex-live > header').inert &&
    document.querySelector('#ex-live').contains(document.activeElement) &&
    document.documentElement.scrollWidth <= innerWidth + 1), 'Inline layout and focus must recover')
}

async function exercise(page, slug, topic, native) {
  const game = topic === 'games' || legacyGames.has(slug)
  await page.goto('/examples/' + slug + '/', {waitUntil: 'domcontentloaded'})
  const button = page.locator('#ex-live [data-full]')
  await button.waitFor()
  if (slug === 'ultravesper' || slug === 'ashfall') {
    await page.locator('.arena:is([data-state=replay],[data-state=recording])').waitFor()
  } else {
    await page.locator('#ex-live .ex-live-note').waitFor({state:'hidden'})
  }
  assert.equal(await button.getAttribute('aria-keyshortcuts'), 'F')
  assert(await button.isEnabled())

  // Landscape load needs no user gesture, even where the native API exists.
  if (game && native) {
    await checkExpanded(page, false)
    if (topic === 'games') await checkArrow(page)
    await button.click()
    await checkInline(page)
    await page.setViewportSize({width: 1216, height: 742})
    await checkInline(page)
    await page.setViewportSize(desktop)
    await checkInline(page)
  }

  assert.equal(await button.getAttribute('aria-pressed'), 'false')
  await button.scrollIntoViewIfNeeded()
  if (native) await button.click()
  else {
    await button.focus()
    await page.keyboard.press('f')
  }
  await checkExpanded(page, native)
  await checkInput(page, slug, topic)
  if (!native && (game || ['ultramodel', 'ultraray', 'ultrascope'].includes(slug))) {
    // An explicit choice must survive a full rotation in either direction.
    await page.setViewportSize(landscape)
    await checkExpanded(page, false)
    await page.setViewportSize(portrait)
    await checkExpanded(page, false)
  }
  await page.keyboard.press(native ? 'f' : 'Escape')
  await checkInline(page)

  if (game && !native) {
    await page.setViewportSize(landscape)
    await checkExpanded(page, false)
    await page.setViewportSize(portrait)
    await checkInline(page)
    // Re-enter on a fresh rotation, but respect Escape on a same-orientation resize.
    await page.setViewportSize(landscape)
    await checkExpanded(page, false)
    await page.keyboard.press('Escape')
    await checkInline(page)
    await page.setViewportSize({width: 812, height: 375})
    await checkInline(page)
    await page.setViewportSize(portrait)
    await checkInline(page)
  }
}

try {
  for (const native of [true, false]) {
    const viewport = native ? desktop : portrait
    const page = await browser.newPage({baseURL: site.origin, viewport, reducedMotion: 'no-preference'})
    page.setDefaultTimeout(12000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('response', response => {
      const url = new URL(response.url())
      if (url.origin === site.origin && response.status() >= 400 && /\.(wasm|js|css)$/.test(url.pathname))
        errors.push(response.status() + ' ' + url.pathname)
    })
    if (!native) {
      // Disable just the browser capability. The real DOM, JS, CSS and
      // Wasm still come from the site under test in both modes.
      await page.addInitScript(() => Object.defineProperty(document, 'fullscreenEnabled', {value: false}))
    }
    const entries = await players(page)
    for (const [slug, topic] of entries) {
      const label = slug + (native ? ' native' : ' fallback')
      try {
        await exercise(page, slug, topic, native)
        assert.deepEqual(errors, [])
      } catch (error) {
        console.error('Fullscreen failure:', label, errors)
        throw error
      }
    }
    console.log(entries.length, 'players passed', native ? 'native desktop fullscreen' : 'mobile fallback fullscreen')
    await page.close()
  }
} finally { await browser.close() }
