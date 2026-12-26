import {openArena} from './arena-gpu.js'
import {bindFullscreen} from './fullscreen.js'

const live = document.querySelector('#ex-live')
const game = live.dataset.example
const shooter = game === 'ultravesper'
const root = live.querySelector('.arena')
const note = live.querySelector('.ex-live-note')
const poster = root.querySelector('img')
const name = shooter ? 'UltraVesper' : 'UltraAshfall'
const hints = shooter ? 'WASD to move · Aim and click to fire' : 'Click to move · Space for Nova · H to heal'
const touch = shooter ? 'Steer with the stick · Tap to fire' : 'Tap to move · Strike automatically'
root.dataset.state = 'loading'
root.innerHTML = `
  <div class="arena-view"><div class="arena-frame">
    <canvas tabindex="0"></canvas>
    <div class="arena-prompt">
      <strong></strong><button type="button" data-action="play">Play</button>
      <span></span>
    </div>
    <div class="arena-touch"></div>
  </div></div>
  <div class="arena-controls">
    <div class="arena-stats">Preparing 4K scene…</div>
    <button type="button" data-action="pause">Pause</button>
    <button type="button" data-action="restart" title="Restart (R)">Restart</button>
    <button type="button" data-action="replay">Replay</button>
    <button type="button" data-full></button>
  </div>`
const find = selector => root.querySelector(selector)
const action = key => find('[data-action='+key+']')
const canvas = find('canvas')
const frame = find('.arena-frame')
const stats = find('.arena-stats')
const prompt = find('.arena-prompt')
const coarse = matchMedia('(any-pointer: coarse)')
canvas.setAttribute('aria-label',name+'. '+hints)
frame.prepend(poster)
find('.arena-touch').innerHTML = shooter
  ? '<div class="arena-stick" aria-label="Move"><i></i></div>'
  : '<button type="button" data-action="nova">Nova</button><button type="button" data-action="heal">Heal</button>'

let arena, visible = true, last, elapsed = 0, pending = 0
let held = 0, pressed = 0, stick = 0, x = 0, y = 0, click = 0, aiming = null
const state = () => root.dataset.state
const active = () => state()==='playing' || state()==='replay'
const focused = () => root.contains(document.activeElement)
const playing = () => state()==='playing'

function show(mode, message) {
  root.dataset.state = mode
  note.textContent = message
  action('pause').textContent = mode==='paused' ? 'Resume' : 'Pause'
  action('play').textContent = mode==='paused' ? 'Resume' : mode==='ended' ? 'Play again' : 'Play'
  prompt.querySelector('strong').textContent = mode==='replay' ? name : message
  prompt.querySelector('span').textContent = coarse.matches ? touch : hints
  last = undefined
}

function clearInput() {
  held = pressed = stick = click = x = y = 0
  aiming = null
  const knob = find('.arena-stick i')
  if (knob) knob.style.transform = ''
}

function start(replay) {
  clearInput()
  arena.restart(replay)
  elapsed = 0
  show(replay?'replay':'playing', replay?'Live 4K replay · Select Play to take control.':'Playing in 4K')
  if (!replay || focused() || root.classList.contains('ex-full')) canvas.focus({preventScroll:true})
}

function pause() {
  if (!playing()) return
  clearInput()
  show('paused','Paused')
  canvas.focus({preventScroll:true})
}
function play() {
  if (state()!=='paused') return start(false)
  show('playing','Playing in 4K')
  canvas.focus({preventScroll:true})
}

function recording(error) {
  if (state()==='recording') return
  console.warn('4K WebGPU player unavailable',error)
  arena?.close()
  const video = document.createElement('video')
  video.muted = video.loop = video.playsInline = video.controls = true
  video.autoplay = !matchMedia('(prefers-reduced-motion: reduce)').matches
  video.poster = poster.src
  video.src = '/examples/'+game+'/replay.mp4'
  video.setAttribute('aria-label', name+' recorded replay')
  frame.replaceChildren(video)
  root.dataset.state = 'recording'
  stats.textContent = 'Recorded replay · 4K'
  note.textContent = 'Live 4K rendering is unavailable. Showing a recording from the native game. Play requires WebGPU.'
  live.querySelector('.ex-runtime').textContent = 'Recorded 4K replay'
  if (root.classList.contains('ex-full')) video.focus({preventScroll:true})
}

// Time advances in 60 Hz ticks, even on high-refresh displays. Drop only
// presentations when the GPU falls behind. Never build a long GPU queue.
function render(now) {
  if (state()==='recording') return
  if (visible && !document.hidden && active() && pending<2) {
    try {
      elapsed += last===undefined ? 1 : Math.min(6,(now-last)*0.06)
      last = now
      if (elapsed>=1) {
        let result = 1
        while (elapsed>=1 && result===1) {
          result = arena.step(held|stick,pressed,x,y,Number(aiming!==null),click)
          click = pressed = 0
          elapsed--
        }
        arena.draw()
        pending++
        arena.ready().then(()=>pending--,recording)
        poster.remove()
        const text = state()==='replay' ? '4K · Live replay' : arena.status()
        if (stats.textContent!==text) stats.textContent = text
        if (result>1) show('ended',result===2 ? 'Victory' : 'Defeat')
      }
    } catch (error) { return recording(error) }
  }
  requestAnimationFrame(render)
}

function bindInputs() {
  action('play').onclick = play
  action('pause').onclick = () => playing()?pause():play()
  action('restart').onclick = () => start(false)
  action('replay').onclick = () => start(true)
  const keys = {KeyW:1,KeyA:2,KeyS:4,KeyD:8,ArrowUp:1,ArrowLeft:2,ArrowDown:4,ArrowRight:8,Space:16,KeyH:32}
  document.addEventListener('keydown',event=>{
    if (!visible || event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented ||
        state()==='recording' || event.target.closest('input,textarea,select,button,[contenteditable]')) return
    const code = event.code
    const bit = keys[code]
    if (!focused() && event.target!==document.body) return
    if (code==='KeyR' && !event.repeat) return start(false)
    if (code==='KeyP' && !event.repeat) {
      if (playing()) pause()
      else if (state()==='paused') play()
      return
    }
    if (!bit || (shooter && bit>=16) || (state()!=='replay' && !playing())) return
    if (!focused() && (code==='Space' || code.startsWith('Arrow'))) return
    event.preventDefault()
    if (event.repeat) return
    if (state()==='replay') start(false)
    held |= bit
    pressed |= bit
  })
  document.addEventListener('keyup',event=>{ held &= ~keys[event.code] })
  function aim(e) {
    const rect = canvas.getBoundingClientRect()
    const axis = t => Math.min(4999,Math.max(-5000,Math.floor(10000*t)-5000))
    x = axis((e.clientX-rect.left)/rect.width)
    y = axis((e.clientY-rect.top)/rect.height)
  }
  canvas.onpointerdown = e=>{
    if (e.button!==0 || aiming!==null) return
    if (!playing()) play()
    canvas.focus({preventScroll:true})
    canvas.setPointerCapture(e.pointerId)
    aiming = e.pointerId
    click = 1
    aim(e)
  }
  canvas.onpointermove = e=>{
    if (e.pointerId===aiming || (aiming===null && e.pointerType==='mouse')) aim(e)
  }
  canvas.onlostpointercapture = e=>{ if (aiming===e.pointerId) aiming=null }
  if (!shooter) {
    action('nova').onclick = ()=>{pressed |= 16; canvas.focus({preventScroll:true})}
    action('heal').onclick = ()=>{pressed |= 32; canvas.focus({preventScroll:true})}
    return
  }
  const pad = find('.arena-stick')
  function steer(e) {
    const r = pad.getBoundingClientRect()
    const dx = e.clientX-r.left-r.width/2, dy = e.clientY-r.top-r.height/2
    const scale = Math.min(1,r.width*0.33/Math.hypot(dx,dy))
    pad.firstChild.style.transform = 'translate('+dx*scale+'px,'+dy*scale+'px)'
    stick = (dx>8?8:dx< -8?2:0) | (dy>8?4:dy< -8?1:0)
  }
  pad.onpointerdown = e=>{pad.setPointerCapture(e.pointerId);steer(e)}
  pad.onpointermove = e=>{if (pad.hasPointerCapture(e.pointerId)) steer(e)}
  pad.onlostpointercapture = ()=>{stick=0;pad.firstChild.style.transform=''}
}

bindFullscreen(root,find('[data-full]'),{game:true,focus:canvas,onChange(){
  if (state()==='recording') find('video').focus({preventScroll:true})
}})
new IntersectionObserver(([entry])=>{
  visible = entry.isIntersecting
  if (!visible) {pause();last=undefined}
}).observe(root)
window.addEventListener('blur',pause)
document.addEventListener('visibilitychange',()=>{if (document.hidden) {pause();last=undefined}})
window.addEventListener('pagehide',e=>{if (!e.persisted && state()!=='recording') arena?.close()})
try {
  arena = await openArena(canvas,game,recording)
  if (state()==='recording') arena.close()
  else {
    bindInputs()
    start(true)
    requestAnimationFrame(render)
  }
} catch (error) { recording(error) }
