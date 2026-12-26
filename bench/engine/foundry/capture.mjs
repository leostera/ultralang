// Render a frame-indexed shot and stream an Annex B H.264 bitstream.
// Pipe stdout to a video muxer with an input frame rate of 30 Hz.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const wasm = readFileSync(process.argv[2]).toString('base64')
const adapter = 'data:text/javascript;base64,' + readFileSync(new URL('./webgl2.mjs', import.meta.url)).toString('base64')
const browser = await chromium.launch({channel:'chrome',headless:true})
try {
  const page = await browser.newPage()
  // Give WebCodecs a local, secure document without a network server.
  await page.goto(new URL('./README.md', import.meta.url).href)
  await page.exposeFunction('writeChunk', async bytes => {
    if (!process.stdout.write(Buffer.from(bytes, 'base64'))) await once(process.stdout, 'drain')
  })
  const report = await page.evaluate(async ({wasm,adapter}) => {
    const {createDevice} = await import(adapter)
    const api = (await WebAssembly.instantiate(Uint8Array.from(atob(wasm), c=>c.charCodeAt(0)))).instance.exports
    if(api.studio_init() !== 1n) throw new Error('Scene setup failed')
    const width=3840, height=2160, frames=480, fps=30
    const canvas = document.createElement('canvas')
    canvas.width=width
    canvas.height=height
    const gl=canvas.getContext('webgl2',{antialias:false,preserveDrawingBuffer:true})
    if(!gl || gl.drawingBufferWidth!==width || gl.drawingBufferHeight!==height) throw new Error('4K device unavailable')
    const bridge=createDevice(gl,api,4096)
    const config={codec:'avc1.640033', avc:{format:'annexb'}, width,height,framerate:fps,bitrate:40000000,latencyMode:'realtime'}
    if(!(await VideoEncoder.isConfigSupported(config)).supported) throw new Error('H.264 encoder unavailable')
    let failure=null, outputCount=0, writes=Promise.resolve()
    const encoder = new VideoEncoder({
      error(e){failure=e},
      output(chunk){
        const data=new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        if (chunk.timestamp !== Math.round(outputCount*1e6/fps)) failure=new Error('Unexpected output timestamp')
        outputCount++
        writes=writes.then(async()=>{
          let block=''
          for(let i=0;i<data.length;i+=8192)block+=String.fromCharCode(...data.subarray(i,i+8192))
          await window.writeChunk(btoa(block))
        })
      }
    })
    encoder.configure(config)
    for(let i=0;i<frames;i++){
      if(failure)throw failure
      if(api.studio_shot(BigInt(i),BigInt(frames),BigInt(width),BigInt(height))<=0n)throw new Error('Shot failed at '+i)
      bridge.draw()
      bridge.present()
      if(gl.getError()!==gl.NO_ERROR || gl.isContextLost())throw new Error('Device lost at '+i)
      const frame=new VideoFrame(canvas,{timestamp:Math.round(i*1e6/fps)})
      encoder.encode(frame,{keyFrame:i%60===0})
      frame.close()
      while(encoder.encodeQueueSize>3&&!failure)await new Promise(resolve=>setTimeout(resolve,4))
      if(i%12===0)await writes
    }
    await encoder.flush()
    await writes
    if(failure)throw failure
    if(outputCount!==frames)throw new Error('Incomplete movie')
    encoder.close()
    bridge.dispose()
    return {width,height,frames:outputCount,fps}
  },{wasm,adapter})
  console.error(report)
} finally {
  await browser.close()
}
