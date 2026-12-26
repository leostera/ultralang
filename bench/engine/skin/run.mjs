import { readFileSync } from 'node:fs'
import { cpus, platform, release } from 'node:os'
import { performance } from 'node:perf_hooks'
import { strict as assert } from 'node:assert'

const [, , wasmPath, nativePath] = process.argv
const native = readFileSync(nativePath, 'utf8').trim()
assert.equal(native, 'digest=1868200745')
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath))
const engine = instance.exports
const scene = engine.skin_bench_create()
assert.notEqual(scene, 0n)
const bytes = engine.memory.buffer.byteLength
const sample = () => {
  const start = performance.now()
  const digest = engine.skin_bench_loop(scene)
  const elapsed = performance.now() - start
  assert.equal('digest=' + digest, native)
  assert.equal(engine.memory.buffer.byteLength, bytes)
  return elapsed
}
const warmupMs = Array.from({ length: 2 }, sample)
const loopMs = Array.from({ length: 8 }, sample)
const sorted = [...loopMs].sort((a, b) => a - b)
const medianFrameMs = (sorted[3] + sorted[4]) / 120
console.log(JSON.stringify({
  node: process.version, cpu: cpus()[0].model, platform: platform(),
  release: release(), arch: process.arch, memoryBytes: bytes, native,
  framesPerLoop: 60, warmupMs, loopMs, medianFrameMs,
}, null, 2))
