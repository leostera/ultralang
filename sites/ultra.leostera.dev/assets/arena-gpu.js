// GPU and Wasm bindings only. Ultra supplies each pass, its workgroup counts,
// buffer sizes, shader source, current and previous poses, and all simulation.
const decode = new TextDecoder()
const read = (sim, ptr, size) =>
  decode.decode(new Uint8Array(sim.memory.buffer, Number(ptr), Number(size)))

async function asset(url) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(url + ' ' + r.status)
  return r
}

async function programs(device, source, exposure, names, format) {
  const compute = device.createShaderModule({code:source, label:'UltraEngine scene'})
  const screen = device.createShaderModule({code:exposure, label:'UltraEngine exposure'})
  const group = device.createBindGroupLayout({
    entries: Array.from({length:6}, (_, binding) => ({
      binding, visibility: GPUShaderStage.COMPUTE,
      buffer: {type:binding === 0 ? 'read-only-storage' : 'storage'}
    }))
  })
  const layout = device.createPipelineLayout({bindGroupLayouts:[group]})
  const jobs = names.map(entryPoint => device.createComputePipelineAsync({
    label:entryPoint, layout, compute:{module:compute, entryPoint}
  }))
  const display = device.createRenderPipelineAsync({
    label:'Shutter', layout:'auto', vertex:{module:screen, entryPoint:'cover'},
    fragment:{module:screen, entryPoint:'expose', targets:[{format}]}
  })
  const compiled = await Promise.all([display,...jobs])
  return {screen:compiled[0], passes:compiled.slice(1), group}
}

function planFor(sim, width, height) {
  const ptr = Number(sim.arena_web_plan(BigInt(width), BigInt(height)))
  if (!ptr) throw new Error('Unsupported render size')
  const words = new Int32Array(sim.memory.buffer, ptr, 8)
  const count = words[7]
  const dims = new Int32Array(sim.memory.buffer, ptr+32, count*5)
  const jobs = Array.from({length:count}, (_, i) => {
    const index = 3*count + 2*i
    return {name:read(sim, dims[index], dims[index+1]), groups:dims.slice(3*i,3*i+3)}
  })
  return {sizes:words.slice(0,6),clear:words[6],jobs}
}

export async function openArena(canvas, slug, onLost, width=3840, height=2160) {
  const adapter = await navigator.gpu?.requestAdapter({powerPreference:'high-performance'})
  if (!adapter) throw new Error('WebGPU unavailable')
  const wasm = slug === 'ashfall' ? 'ashfall-3d' : slug
  const [instance, source, exposure] = await Promise.all([
    asset('/wasm/examples/'+wasm+'.wasm').then(r=>r.arrayBuffer()).then(b=>WebAssembly.instantiate(b)),
    asset('/assets/arena/'+slug+'.wgsl').then(r=>r.text()),
    asset('/assets/arena/display.wgsl').then(r=>r.text())
  ])
  const sim = instance.instance.exports
  const plan = planFor(sim, width, height)
  const device = await adapter.requestDevice()
  let closed = false
  const lost = e => { if (!closed) onLost(e) }
  device.lost.then(lost)
  device.addEventListener('uncapturederror', e=>lost(e.error))
  try {
    const format = navigator.gpu.getPreferredCanvasFormat()
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('No WebGPU canvas')
    const {screen, passes, group} = await programs(device,source,exposure,plan.jobs.map(j=>j.name),format)
    canvas.width = width
    canvas.height = height
    context.configure({device,format,alphaMode:'opaque'})
    device.pushErrorScope('out-of-memory')
    const buffers = Array.from(plan.sizes, (size,i)=>device.createBuffer({
      size, usage: GPUBufferUsage.STORAGE | (i===0 || i===plan.clear ? GPUBufferUsage.COPY_DST : 0)
    }))
    const oom = await device.popErrorScope()
    if (oom) throw new Error(oom.message)
    const entries = buffers.map((buffer,binding)=>({binding,resource:{buffer}}))
    const computeGroup = device.createBindGroup({layout:group,entries})
    const screenGroup = device.createBindGroup({layout:screen.getBindGroupLayout(0),entries:entries.slice(0,2)})
    let offset = 0, fresh = true
    function restart(replay) {
      offset = Number(sim.arena_web_start(BigInt(width),BigInt(height),BigInt(replay)))
      if (!offset) throw new Error('Scene initialization failed')
    }
    function step(held=0,pressed=0,x=0,y=0,down=0,click=0) {
      const state = Number(sim.arena_web_step(BigInt(held),BigInt(pressed),BigInt(x),BigInt(y),BigInt(down),BigInt(click)))
      if (!state) throw new Error('Simulation failed')
      return state
    }
    function draw() {
      device.queue.writeBuffer(buffers[0],0,sim.memory.buffer,offset,plan.sizes[0])
      const cmd = device.createCommandEncoder()
      if (plan.clear>=0) cmd.clearBuffer(buffers[plan.clear])
      const compute = cmd.beginComputePass()
      compute.setBindGroup(0,computeGroup)
      for (let i=fresh?0:1;i<passes.length;i++) {
        compute.setPipeline(passes[i])
        compute.dispatchWorkgroups(...plan.jobs[i].groups)
      }
      compute.end()
      const render = cmd.beginRenderPass({colorAttachments:[{
        view:context.getCurrentTexture().createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,1]
      }]})
      render.setPipeline(screen)
      render.setBindGroup(0,screenGroup)
      render.draw(3)
      render.end()
      device.queue.submit([cmd.finish()])
      fresh = false
    }
    return {
      restart, step, draw, tick:()=>Number(sim.arena_web_tick()),
      status:()=>read(sim,sim.arena_web_status(),sim.arena_web_status_len()),
      ready:()=>device.queue.onSubmittedWorkDone(),
      close(){ closed=true; context.unconfigure(); device.destroy() }
    }
  } catch(e) {
    closed = true
    device.destroy()
    throw e
  }
}

// The scheduler rounds elapsed time to the nearest 60 Hz tick. Browsers
// quantize timestamps, so a 16.6 ms interval must not skip a presentation
// merely because the next one is 16.7 ms. Start with tick zero immediately.
export function arenaClock() {
  let last, fraction
  return {
    reset() { last = undefined },
    advance(now) {
      if (last===undefined) {
        last = now
        fraction = 0.5
        return 1
      }
      fraction += Math.min(6,Math.max(0,now-last)*0.06)
      last = now
      const count = Math.floor(fraction)
      fraction -= count
      return count
    }
  }
}
