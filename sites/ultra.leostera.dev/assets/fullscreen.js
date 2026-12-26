// One player per example page. Keep the actual player mounted so the canvas,
// the audio device and any in-progress simulation survive the transition.
export function bindFullscreen(root, button, {icon = false, focus = button, game = false, onChange} = {}) {
  let expanded = false
  let pending = false
  let fallback = false
  let automatic = false
  const siblings = []
  const nativeRoot = () => document.fullscreenElement || document.webkitFullscreenElement
  button.hidden = false
  button.dataset.full = ''
  button.setAttribute('aria-keyshortcuts', 'F')

  function label(on) {
    const text = on ? 'Exit fullscreen' : 'Fullscreen'
    button.setAttribute('aria-pressed', String(on))
    button.setAttribute('aria-label', text)
    button.title = text + ' (F)'
    if (!icon) button.textContent = text
  }
  label(false)

  function show(on) {
    if (on === expanded) return
    expanded = on
    root.classList.toggle('ex-full', on)
    label(on)
    onChange?.(on)
    focus.focus({preventScroll:true})
  }

  function windowMode(on, fromRotation = false) {
    automatic = on && fromRotation
    fallback = on
    document.documentElement.classList.toggle('ex-window-full', on)
    if (on) {
      // A normal fixed element doesn't isolate the page like native fullscreen.
      // Temporarily keep the rest of the document out of the tab order.
      for (let el = root; el && el !== document.body; el = el.parentElement) {
        for (const peer of el.parentElement.children) {
          if (peer === el || peer.inert) continue
          peer.inert = true
          siblings.push(peer)
        }
      }
    } else {
      for (const peer of siblings.splice(0)) peer.inert = false
    }
    show(on)
  }

  function changed() {
    if (!fallback) show(nativeRoot() === root)
  }

  async function toggle() {
    if (pending || button.disabled) return
    if (fallback) return windowMode(false)
    const current = nativeRoot()
    if (current && current !== root) return
    const enter = root.requestFullscreen || root.webkitRequestFullscreen
    const exit = document.exitFullscreen || document.webkitExitFullscreen
    if (!current && (!enter || !exit || document.fullscreenEnabled === false)) {
      return windowMode(true)
    }
    pending = true
    try {
      if (current) await exit.call(document)
      else await enter.call(root)
      changed()
    } catch {
      if (!nativeRoot() && !current) windowMode(true)
      else changed()
    } finally {
      pending = false
    }
  }

  // A rotation has no user activation for requestFullscreen. Only react
  // to orientation transitions so an explicit exit survives normal resizes.
  if (game) {
    const landscape = matchMedia('(orientation: landscape)')
    function orient() {
      if (!landscape.matches && automatic) windowMode(false)
      else if (landscape.matches && !expanded && !pending && !nativeRoot()) windowMode(true, true)
    }
    landscape.addEventListener('change', orient)
    // Keep direct links into the source and instructions accessible.
    if (!location.hash || location.hash === '#ex-live') orient()
  }

  button.addEventListener('click', toggle)
  document.addEventListener('fullscreenchange', changed)
  document.addEventListener('webkitfullscreenchange', changed)
  document.addEventListener('keydown', event => {
    if (event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.code === 'Escape' && fallback) {
      event.preventDefault()
      windowMode(false)
    } else if (event.code === 'KeyF' && !event.target.isContentEditable &&
               !event.target.closest('input,textarea,select,[role=textbox]')) {
      event.preventDefault()
      toggle()
    }
  })
}
