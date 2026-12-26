// Feed the browser bridge a quantized animation clock, without a real display.
// Count both physics ticks and distinct presentations. Aggregate tick counts
// alone would miss a skipped paint followed by two ticks on the next frame.
import assert from 'node:assert/strict'
import {mount} from '../../../assets/simulation.js'

let ticks = 0, paints = 0, frame, observer
const stub = { addEventListener() {} }
const canvas = { ...stub, getContext: () => ({ putImageData() { paints++ } }) }
const root = {querySelector: selector => selector === 'canvas' ? canvas : {...stub}}
Object.defineProperty(globalThis,'performance',{value:{now:()=>0}})
globalThis.window = globalThis.document = stub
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
  web_start:()=>0n, web_width:()=>1n, web_height:()=>1n,
  memory:{buffer:new ArrayBuffer(4)}, web_frame(){ticks++}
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
