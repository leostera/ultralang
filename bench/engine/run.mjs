// Pass the Wasm build, then optionally the native replay CSV.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import os from 'node:os'

const bytes = readFileSync(process.argv[2])
const module = new WebAssembly.Module(bytes)
assert.equal(WebAssembly.Module.imports(module).length, 0)
const native = process.argv[3] ? readFileSync(process.argv[3], 'utf8').trim().split('\n') : null
const warmup = 8, samples = 48
function stats(times) {
  const sorted = times.toSorted((a, b) => a-b)
  const at = p => sorted[Math.ceil(p*sorted.length)-1]
  return {p50:at(.5), p95:at(.95)}
}
function measure(scale) {
  const width = 1280*scale, height = 720*scale
  const modes = [0,1].map(() => {
    const api = new WebAssembly.Instance(module).exports
    assert.equal(api.bench_init(BigInt(scale)), 46656n)
    const memory = api.memory.buffer
    const buffers = [0n,1n,2n].map(i => Buffer.from(memory, Number(api.bench_buffer(i)), width*height*4))
    return {api, memory, buffers, times:[], cpu:[]}
  })
  const submitted = []
  const checksums = []
  for (let frame = -warmup; frame < samples; frame++) {
    const faces = [0, 0]
    const tick = BigInt((frame+warmup)*3)
    for (const index of frame & 1 ? [1,0] : [0,1]) {
      const {api,memory,times,cpu} = modes[index]
      const mode = BigInt(index)
      const active = process.threadCpuUsage()
      const start = process.hrtime.bigint()
      const count = api.bench_frame(tick, mode)
      const elapsed = Number(process.hrtime.bigint()-start) / 1e6
      const cost = process.threadCpuUsage(active)
      if (frame >= 0) cpu.push((cost.system+cost.user)/1000)
      assert.equal(api.memory.buffer, memory)
      if (frame >= 0) times.push(elapsed)
      faces[index] = Number(count)
    }
    assert.equal(faces[0], 46656)
    assert(faces[1] > 0 && faces[1] <= faces[0])
    for (let i = 0; i < 3; i++) {
      assert(modes[0].buffers[i].equals(modes[1].buffers[i]), 'Mismatch at tick ' + tick + ' plane ' + i)
    }
    if (scale === 1 && tick%9n === 0n && tick < 72n) {
      const digests = modes.map(x => Number(x.api.bench_digest()))
      checksums.push([Number(tick)/9,...faces,...digests].join(','))
    }
    if (frame >= 0) submitted.push(faces[1])
  }
  if (native && scale === 1) assert.deepEqual(checksums,native)
  const [immediate, indexed] = modes.map(mode=>stats(mode.times))
  const [cpuReference,cpuIndexed] = modes.map(mode=>stats(mode.cpu))
  return {width,height,cpuReference,cpuIndexed,cpuSpeedup:cpuReference.p50/cpuIndexed.p50,cpuMs:modes.map(m=>m.cpu), immediate,indexed,speedup:immediate.p50/indexed.p50,
    referenceFaces:46656,submitted,checksums,frameMs:modes.map(mode=>mode.times)}
}
const result = {
  host:os.cpus()[0].model,platform:process.platform,arch:process.arch,node:process.version,
  loadStart:os.loadavg(),sha256:createHash('sha256').update(bytes).digest('hex'),warmup,samples,
  nativeVerified:!!native,results:[measure(1),measure(3)]
}
console.log(JSON.stringify(result, null, 2))
