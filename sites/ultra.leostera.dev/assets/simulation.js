import {bindFullscreen} from './fullscreen.js'

// Ultra owns the simulation and rendering. Keep one visible canvas so
// switching cameras preserves focus, pointer capture and fullscreen.
async function surface(canvas, slug) {
  const response = await fetch('/wasm/examples/' + slug + '.wasm')
  if (!response.ok) throw new Error('Wasm download failed: ' + response.status)
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer())
  const sim = instance.exports
  let pixels = sim.web_start()
  let width = canvas.width = Number(sim.web_width())
  let height = canvas.height = Number(sim.web_height())
  const context = canvas.getContext('2d', {alpha: false, willReadFrequently: false})
  let view
  function present(source) {
    if (source) {
      context.drawImage(source, 0, 0)
      return
    }
    if (!view || view.data.buffer !== sim.memory.buffer) {
      const bytes = new Uint8ClampedArray(sim.memory.buffer, Number(pixels), width * height * 4)
      view = new ImageData(bytes, width, height)
    }
    context.putImageData(view, 0, 0)
  }
  function resize(scale) {
    pixels = sim.web_resize(scale)
    width = canvas.width = Number(sim.web_width())
    height = canvas.height = Number(sim.web_height())
    view = null
    present()
  }
  return {sim, get pixels() {return pixels}, present, resize}
}

function animate(tick, present, counter, maxTicks = 2) {
  const tickMs = 1000 / 60
  let elapsed = 0, last = null, animation, frames = 0, start = 0
  function update(now) {
    // Use the animation clock throughout. Round to the nearest tick so
    // alternating 16.6 and 16.7 ms intervals each produce one presentation.
    if (last === null) {
      last = start = now
      elapsed = tickMs / 2
    }
    // Bound catch-up after a stall. Never advance the physics with a larger dt.
    elapsed += Math.max(0, Math.min(now - last, maxTicks * tickMs))
    last = now
    if (elapsed >= tickMs) {
      while (elapsed >= tickMs) {
        tick()
        elapsed -= tickMs
      }
      present()
      frames++
    }
    if (counter && now - start >= 750) {
      counter.value = Math.round(frames * 1000 / (now - start)) + ' fps'
      start = now
      frames = 0
    }
    animation = requestAnimationFrame(update)
  }
  animation = requestAnimationFrame(update)
  return () => cancelAnimationFrame(animation)
}

// Previews share the live player's Wasm and clock. Load only on intent.
export async function preview(link, signal) {
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  const slug = link.pathname.split('/')[2]
  const {sim, pixels, present} = await surface(canvas, slug)
  if (signal.aborted) return
  const tick = () => sim.web_frame(pixels, -1n, -1n, 0n)
  tick()
  present()
  link.querySelector('img').after(canvas)
  const stop = animate(tick, present)
  signal.addEventListener('abort', () => {stop(); canvas.remove()}, {once:true})
}

// Some static hosts return the entire MP4 for byte-range requests. Open a
// local object URL on demand so the native controls can seek to any frame.
function bindRecording(root, suspend) {
  const link = root.querySelector('.sim-film')
  if (!link || location.protocol === 'file:' || !window.HTMLDialogElement) return
  link.textContent = 'Watch 4K60'
  link.setAttribute('aria-haspopup', 'dialog')
  link.addEventListener('click', async event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const dialog = document.createElement('dialog')
    dialog.className = 'sim-recording'
    dialog.setAttribute('aria-label', '4K flight recording')
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = 'Close'
    const download = document.createElement('a')
    download.href = link.href
    download.download = root.closest('[data-example]').dataset.example + '-4k.mp4'
    download.textContent = 'Download MP4'
    const status = document.createElement('span')
    status.setAttribute('role', 'status')
    status.textContent = 'Loading 4K…'
    const video = document.createElement('video')
    video.controls = video.playsInline = video.muted = true
    const request = new AbortController()
    let url
    dialog.append(close, download, status, video)
    root.append(dialog)
    dialog.addEventListener('keydown', e => e.stopPropagation())
    close.addEventListener('click', () => dialog.close())
    dialog.addEventListener('close', () => {
      request.abort()
      video.pause()
      if (url) URL.revokeObjectURL(url)
      dialog.remove()
      suspend(false)
    }, {once:true})
    suspend(true)
    dialog.showModal()
    try {
      const response = await fetch(link.href, {signal:request.signal})
      if (!response.ok) throw Error('Recording unavailable')
      const blob = await response.blob()
      if (!dialog.open) return
      url = URL.createObjectURL(blob)
      video.src = url
      status.textContent = ''
      await video.play()
    } catch (error) {
      if (dialog.open) status.textContent = error.name === 'NotAllowedError'
        ? 'Press play' : 'Playback unavailable'
    }
  })
}

export async function mount(root, slug) {
  const canvas = root.querySelector('canvas')
  const player = await surface(canvas, slug)
  const {sim, present} = player
  const deferred = sim.web_step && sim.web_draw
  let uhd = false
  let flightGPU, gpu, target
  const button = key => root.querySelector('[data-' + key + ']')
  const toggle = button('play')
  const reset = button('reset')
  const full = button('full')
  const counter = root.querySelector('output')
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  let watching = false
  let playing = !motion.matches
  let poster = !playing && typeof sim.web_seek === 'function'
  let visible = false
  let x = -1n, y = -1n, down = 0n
  let stop
  let audio
  // Resolve the optional bridge before enabling the 4K button. No GPU
  // context or high-resolution buffers are created until the first click.
  if (sim.web_gpu_draw) {
    try {
      const bridge = await import('./flight-gpu.js')
      flightGPU = bridge.flightGPU
    } catch (error) {
      console.warn('4K GPU bridge unavailable. Using software.', error)
    }
  }
  if (sim.web_input || sim.web_sheet || sim.web_trace || sim.web_audio) {
    const {connect} = await import('./simulation-io.js')
    audio = connect(root, sim, reset, () => {
      sim.web_frame(player.pixels, -1n, -1n, 0n)
      present()
    })
  }
  const keys = new Set()
  const bindings = {ArrowLeft:1, KeyA:1, ArrowRight:2, KeyD:2, Space:4,
    ArrowUp:8, KeyW:8, ArrowDown:16, KeyS:16, KeyR:32}
  // Deliver press/release edges in order even if both arrive between ticks.
  // Continuous pointer motion still uses the latest coordinates.
  const edges = []
  function tick() {
    const edge = edges.shift()
    const input = edge || [x, y, down]
    if (gpu) {
      // GPU mode keeps the simulation at its normal input resolution.
      // Convert only at delivery so a context loss preserves queued edges.
      const [px, py, pressed] = input
      const scale = sim.web_4k_scale()
      sim.web_step(px < 0n ? px : px / scale, py < 0n ? py : py / scale, pressed)
    } else if (deferred) sim.web_step(...input)
    else sim.web_frame(player.pixels, ...input)
    audio?.()
  }
  function software() {
    if (gpu) {
      target.removeEventListener('webglcontextlost', software)
      try { gpu.dispose() } catch (error) { console.warn('GPU cleanup failed.', error) }
      gpu = target = null
      // The preview buffer hasn't been drawn since entering GPU mode.
      if (!uhd) sim.web_draw()
    }
    canvas.dataset.renderer = 'software'
    player.resize(uhd ? sim.web_4k_scale() : 1n)
  }
  function selectCamera() {
    if (uhd && flightGPU) {
      try {
        const source = document.createElement('canvas')
        gpu = flightGPU(sim, source)
        if (gpu) {
          target = source
          target.addEventListener('webglcontextlost', software)
          canvas.width = source.width
          canvas.height = source.height
          canvas.dataset.renderer = 'gpu'
        }
      } catch (error) {
        console.warn('4K GPU initialization failed. Using software.', error)
      }
      if (gpu) return draw()
    }
    software()
  }
  // Keep flight and film time on the 60 Hz clock. A slow 4K camera
  // only needs to shade the final pose from each animation callback.
  function draw() {
    if (gpu) {
      try {
        if (gpu.draw()) return present(target)
      } catch (error) {
        console.warn('4K GPU presentation failed. Using software.', error)
      }
      return software()
    }
    if (deferred) sim.web_draw()
    present()
  }
  function sendKeys() {
    let mask = 0
    for (const code of keys) mask |= bindings[code]
    sim.web_keys(BigInt(mask))
  }
  function clearInput() {
    release()
    edges.length = 0
    if (keys.size) { keys.clear(); sendKeys() }
    sim.web_cancel?.()
  }
  if (sim.web_keys) {
    canvas.tabIndex = 0
    canvas.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown A D W S Space R')
    window.addEventListener('keydown', event => {
      if (!playing || !visible || !Object.hasOwn(bindings, event.code)) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.target !== canvas && event.target !== document.body) return
      event.preventDefault()
      if (event.repeat) return
      if (!down) release()
      keys.add(event.code)
      sendKeys()
    })
    window.addEventListener('keyup', event => {
      if (keys.delete(event.code)) sendKeys()
    })
    canvas.addEventListener('blur', clearInput)
  }
  window.addEventListener('blur', clearInput)
  function schedule() {
    stop?.()
    toggle.textContent = playing ? 'Pause' : 'Play'
    counter.value = playing ? canvas.width + ' × ' + canvas.height : 'Paused'
    if (playing && !watching && visible && !document.hidden) {
      stop = animate(tick, draw, counter, uhd ? 30 : 2)
    } else clearInput()
  }
  function locate(event) {
    const {width, height} = canvas
    const bounds = canvas.getBoundingClientRect()
    x = BigInt(Math.max(0, Math.min(width - 1, Math.floor((event.clientX - bounds.left) * width / bounds.width))))
    y = BigInt(Math.max(0, Math.min(height - 1, Math.floor((event.clientY - bounds.top) * height / bounds.height))))
  }
  function release() {
    if (down && playing && visible) edges.push([-1n, -1n, 0n])
    down = 0n
    x = y = -1n
  }
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || !playing || !visible) return
    if (sim.web_keys) canvas.focus({preventScroll:true})
    canvas.setPointerCapture(event.pointerId)
    down = 1n
    locate(event)
    edges.push([x, y, down])
  })
  canvas.addEventListener('pointermove', event => { if (event.isPrimary) locate(event) })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerleave']) {
    canvas.addEventListener(type, event => { if (event.isPrimary) release() })
  }
  toggle.addEventListener('click', () => {
    playing = !playing
    if (poster) {
      sim.web_reset()
      poster = false
    }
    schedule()
    if (playing && sim.web_keys) canvas.focus({preventScroll:true})
  })
  reset.addEventListener('click', () => {
    clearInput()
    poster = false
    sim.web_reset()
    if (sim.web_keys) canvas.focus({preventScroll:true})
    if (deferred) {
      tick()
      draw()
    } else {
      sim.web_frame(player.pixels, x, y, down)
      present()
    }
    schedule()
  })
  const screen = document.createElement('div')
  screen.className = 'sim-screen'
  canvas.before(screen)
  screen.append(canvas)
  bindFullscreen(root, full, {focus: sim.web_keys ? canvas : full, game: !!sim.web_keys})
  const save = button('save')
  if (sim.web_resize && sim.web_4k_scale) {
    canvas.dataset.renderer = 'software'
    const quality = document.createElement('button')
    quality.type = 'button'
    quality.textContent = '4K'
    quality.title = 'Live 3840 × 2160. Uses GPU acceleration where available.'
    quality.setAttribute('aria-pressed', 'false')
    quality.addEventListener('click', () => {
      clearInput()
      uhd = !uhd
      selectCamera()
      quality.setAttribute('aria-pressed', String(uhd))
      schedule()
      if (playing && sim.web_keys) canvas.focus({preventScroll:true})
    })
    save.before(quality)
    bindRecording(root, active => {
      watching = active
      schedule()
      if (!active && playing && sim.web_keys) canvas.focus({preventScroll:true})
    })
  }
  if (sim.web_photo) {
    save.title = 'Save a 3840 × 2160 PNG'
    // Keep a held steering key active when clicking the shutter.
    save.addEventListener('mousedown', event => {
      if (document.activeElement === canvas) event.preventDefault()
    })
  }
  save.addEventListener('click', () => {
    const link = document.createElement('a')
    link.download = slug + '.png'
    if (!sim.web_photo) {
      link.href = canvas.toDataURL('image/png')
      link.click()
      return
    }
    // Ultra renders a separate image. Read memory after the first allocation,
    // which may grow it, and leave the live canvas and simulation untouched.
    const address = sim.web_photo()
    const photo = document.createElement('canvas')
    const w = photo.width = Number(sim.web_photo_width())
    const h = photo.height = Number(sim.web_photo_height())
    const rgba = new Uint8ClampedArray(sim.memory.buffer, Number(address), w * h * 4)
    photo.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0)
    photo.toBlob(blob => {
      if (!blob) { counter.value = 'PNG export failed'; return }
      link.href = URL.createObjectURL(blob)
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 5000)
    }, 'image/png')
  })
  document.addEventListener('visibilitychange', () => { release(); schedule() })
  motion.addEventListener('change', () => { if (motion.matches) { playing = false; schedule() } })
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    schedule()
  }).observe(canvas)
  // A paused film should open on its poster shot, before playback fades in.
  if (poster) sim.web_seek(270n)
  else sim.web_frame(player.pixels, x, y, down)
  present()
  root.querySelector('fieldset').disabled = false
  schedule()
}
