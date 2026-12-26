// Feed the browser bridge a quantized animation clock, without a real display.
// Count both physics ticks and distinct presentations. Aggregate tick counts
// alone would miss a skipped paint followed by two ticks on the next frame.
import assert from 'node:assert/strict'
import {arenaClock} from '../../../assets/arena-gpu.js'
import {mount} from '../../../assets/simulation.js'

let ticks = 0, paints = 0, frame, observer
const stub = { addEventListener() {}, setAttribute() {}, dataset:{} }
const handlers = {}
let sample, cancels = 0
const canvas = {
  before() {},
  addEventListener(name, f) {handlers[name] = f},
  getBoundingClientRect: () => ({left:0, top:0, width:1, height:1}),
  setPointerCapture() {}, getContext: () => ({ putImageData() { paints++ } }) }
const root = {querySelector: selector => selector === 'canvas' ? canvas : {...stub}}
Object.defineProperty(globalThis,'performance',{value:{now:()=>0}})
globalThis.window = globalThis.document = stub
stub.createElement = () => ({append() {}})
globalThis.matchMedia = () => stub
globalThis.requestAnimationFrame = f => {frame = f;return 1}
globalThis.cancelAnimationFrame = () => {frame = undefined}
globalThis.IntersectionObserver = class {
  constructor(cb) {observer = cb}
  observe() {}
}
globalThis.ImageData = class {constructor(data) {this.data = data}}
globalThis.fetch = async () => new Response()
WebAssembly.instantiate = async () => ({instance:{exports:{
  web_cancel: () => {cancels++}, web_start:()=>0n, web_width:()=>1n, web_height:()=>1n,
  memory:{buffer:new ArrayBuffer(4)}, web_frame(ptr,x,y,down){ticks++;sample=[x,y,down]}
}}})
await mount(root, 'fake')
for (const hz of [60, 90, 120, 144, 30]) {
  observer([{isIntersecting:true}])
  frame(0)
  paints = ticks = 0
  for(let i=1; i<=hz*5; i++) frame(Math.round(i*10000/hz)/10)
  console.log(hz, 'Hz', ticks, 'ticks,', paints, 'paints')
  assert.equal(ticks,300)
  assert.equal(paints,Math.min(60,hz)*5)
  frame(30000)
  assert.equal(ticks,302)
  observer([{isIntersecting:false}])
  assert.equal(frame,undefined)
}

observer([{isIntersecting:true}])
frame(0)
const event = {isPrimary:true, clientX:0, clientY:0}
for (let i=0; i<2; i++) {
  handlers.pointerdown(event)
  handlers.pointerup(event)
  handlers.lostpointercapture(event)
}
for (let i=1; i<=4; i++) {
  frame(i*1000/60)
  assert.deepEqual(sample, i%2 ? [0n,0n,1n] : [-1n,-1n,0n])
}
handlers.pointerdown(event)
const beforeHide = cancels
observer([{isIntersecting:false}])
assert.equal(cancels,beforeHide + 1)
observer([{isIntersecting:true}])
frame(200)
assert.deepEqual(sample, [-1n,-1n,0n])

for (const hz of [30,60,90,120,144]) {
  const clock = arenaClock()
  for (const start of [0, 0.07, 127.53, 965.2]) {
    clock.reset()
    assert.equal(clock.advance(start),1)
    let ticks = 0, draws = 0
    for (let i=1; i<=5*hz; i++) {
      const steps = clock.advance(Math.round((start+i*1000/hz)*10)/10)
      if (hz===60) assert.equal(steps,1)
      ticks += steps
      if (steps) draws++
    }
    assert.equal(ticks,300)
    assert.equal(draws,5*Math.min(hz,60))
    assert.equal(clock.advance(start+20000),6)
  }
  console.log('WebGPU clock passed at',hz,'Hz')
}
