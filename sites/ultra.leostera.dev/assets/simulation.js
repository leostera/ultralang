// Ultra owns simulation, input response and the RGBA image. This bridge
// delivers fixed ticks, DOM input and an unmodified framebuffer to Canvas.
export async function mount(root, slug) {
  const response = await fetch('/wasm/examples/' + slug + '.wasm')
  if (!response.ok) throw new Error('Wasm download failed: ' + response.status)
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer())
  const sim = instance.exports
  const pixels = sim.web_start()
  const canvas = root.querySelector('canvas')
  const width = canvas.width = Number(sim.web_width())
  const height = canvas.height = Number(sim.web_height())
  const context = canvas.getContext('2d', {alpha: false})
  const button = key => root.querySelector('[data-' + key + ']')
  const toggle = button('play')
  const reset = button('reset')
  const full = button('full')
  const counter = root.querySelector('output')
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  let playing = !motion.matches
  let visible = false
  let x = -1n, y = -1n, down = 0n, view
  let elapsed = 0, last = null, animation = 0, frames = 0, start = 0
  const tickMs = 1000 / 60

  function present() {
    if (!view || view.data.buffer !== sim.memory.buffer) {
      const bytes = new Uint8ClampedArray(sim.memory.buffer, Number(pixels), width * height * 4)
      view = new ImageData(bytes, width, height)
    }
    context.putImageData(view, 0, 0)
  }
  function update(now) {
    // Use the animation clock throughout. Round to the nearest tick so
    // alternating 16.6 and 16.7 ms intervals each produce one presentation.
    if (last === null) {
      last = start = now
      elapsed = tickMs / 2
    }
    // Bound catch-up after a stall. Never advance the physics with a larger dt.
    elapsed += Math.max(0, Math.min(now - last, 2 * tickMs))
    last = now
    if (elapsed >= tickMs) {
      while (elapsed >= tickMs) {
        sim.web_frame(pixels, x, y, down)
        elapsed -= tickMs
      }
      present()
      frames++
    }
    if (now - start >= 750) {
      counter.value = Math.round(frames * 1000 / (now - start)) + ' fps'
      start = now
      frames = 0
    }
    animation = requestAnimationFrame(update)
  }
  function schedule() {
    cancelAnimationFrame(animation)
    toggle.textContent = playing ? 'Pause' : 'Play'
    counter.value = playing ? width + ' × ' + height : 'Paused'
    if (playing && visible && !document.hidden) {
      last = null
      elapsed = frames = 0
      animation = requestAnimationFrame(update)
    }
  }
  function locate(event) {
    const bounds = canvas.getBoundingClientRect()
    x = BigInt(Math.max(0, Math.min(width - 1, Math.floor((event.clientX - bounds.left) * width / bounds.width))))
    y = BigInt(Math.max(0, Math.min(height - 1, Math.floor((event.clientY - bounds.top) * height / bounds.height))))
  }
  function release() {
    down = 0n
    x = y = -1n
  }
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary) return
    canvas.setPointerCapture(event.pointerId)
    down = 1n
    locate(event)
  })
  canvas.addEventListener('pointermove', event => { if (event.isPrimary) locate(event) })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerleave']) {
    canvas.addEventListener(type, event => { if (event.isPrimary) release() })
  }
  toggle.addEventListener('click', () => { playing = !playing; schedule() })
  reset.addEventListener('click', () => {
    release()
    sim.web_reset()
    sim.web_frame(pixels, x, y, down)
    present()
    schedule()
  })
  full.hidden = !(document.fullscreenEnabled && root.requestFullscreen)
  full.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await root.requestFullscreen()
    } catch { full.hidden = true }
  })
  document.addEventListener('fullscreenchange', () => {
    full.textContent = document.fullscreenElement === root ? 'Exit fullscreen' : 'Fullscreen'
  })
  button('save').addEventListener('click', () => {
    const link = document.createElement('a')
    link.download = slug + '.png'
    link.href = canvas.toDataURL('image/png')
    link.click()
  })
  document.addEventListener('visibilitychange', () => { release(); schedule() })
  motion.addEventListener('change', () => { if (motion.matches) { playing = false; schedule() } })
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    schedule()
  }).observe(canvas)
  sim.web_frame(pixels, x, y, down)
  present()
  root.querySelector('fieldset').disabled = false
  schedule()
}
