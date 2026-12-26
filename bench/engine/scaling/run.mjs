// This driver starts one confined native process at a time. Only the Ultra
// executable measures elapsed time. No compilation or IPC is in a sample.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'

const [stock, candidate, muzzle, nova, out] = process.argv.slice(2)
const { RUN_NATIVE, ULTRAC_PATH } = process.env
assert(out && RUN_NATIVE && ULTRAC_PATH, 'Set RUN_NATIVE and ULTRAC_PATH. Supply stock, candidate, two 4K RGBA files and output JSON.')
assert(!existsSync(out), 'Choose a new output file')
const text = (bin, ...args) => execFileSync(bin, args, { encoding: 'utf8' }).trim()
assert.equal(text('git', 'status', '--porcelain'), '', 'Run from a clean checkout')
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const frames = [muzzle, nova]
for (const f of frames) assert.equal(statSync(f).size, 3840 * 2160 * 4)
const cores = os.cpus().length
const max = Math.min(cores, 64)
const counts = Array.from({ length: max }, (_, i) => String(i + 1))
const zigzag = counts.map((_, i) => counts[i % 2 ? max - (i + 1) / 2 : i / 2])
const orders = [counts, counts.toReversed(), zigzag]
const modes = { surface: 12, skin: 48, physics: 24 }
const waves = { surface: 56, skin: 104, physics: 284 }
const result = {
  schemaVersion: 1, revision: text('git', 'rev-parse', 'HEAD'),
  baseline: '84c906c463e7dd68d0b86ef53fc71b9382ff527b',
  started: new Date().toISOString(), cpu: os.cpus()[0].model, cores,
  arch: os.arch(), platform: os.platform(), release: os.release(), ram: os.totalmem(),
  node: process.version, passes: orders.length, samples: modes,
  warmup: { surface: 2, skin: 4, physics: 24 },
  flags: 'build --native --strip --deny-legacy-ptrs --lib-dir lib',
  sha256: { compiler: sha(ULTRAC_PATH), stock: sha(stock), candidate: sha(candidate),
    vesper118: sha(muzzle), ashfall157: sha(nova) },
  records: [], errors: [],
}
if (os.platform() === 'darwin') {
  result.macos = text('sw_vers', '-productVersion')
  result.coreClasses = text('sysctl', '-n', 'hw.perflevel0.physicalcpu', 'hw.perflevel1.physicalcpu').split(/\s+/).map(Number)
}
function save() {
  writeFileSync(out + '.tmp', JSON.stringify(result) + '\n')
  renameSync(out + '.tmp', out)
}

const expected = {}
function trial(pass, point, mode) {
  const bin = point === 'stock' ? stock : candidate
  const args = [bin, point, mode, ...(mode === 'surface' ? frames : [])]
  const p = spawnSync(RUN_NATIVE, args, { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' })
  assert.equal(p.status, 0, String(p.error ?? p.signal ?? p.stderr))
  const lines = p.stdout.trim().split('\n')
  assert.equal(lines.shift(), 'sample,elapsedNs,digest,events')
  let jobs = null
  if (point !== 'stock') {
    const row = lines.pop()
    assert.match(row, /^jobs(,\d+){6}$/)
    const [, lanes, resident, peak, dispatches, chunks, stolen] = row.split(',').map(Number)
    assert.equal(lanes, point === 'auto' ? max : Number(point))
    assert.equal(dispatches, waves[mode])
    assert(peak >= 1 && peak <= lanes && chunks >= dispatches && stolen <= chunks)
    if (os.platform() === 'darwin') assert.equal(resident, Number(lanes > 1))
    jobs = { lanes, resident, peak, waves: dispatches, chunks, stolen }
  }
  assert.equal(lines.length, modes[mode])
  const ns = [], digest = [], events = []
  for (const [index, line] of lines.entries()) {
    assert.match(line, /^\d+,\d+,\d+,\d+$/)
    const [i, t, d, e] = line.split(',').map(Number)
    assert(i === index && t > 0 && Number.isSafeInteger(t))
    ns.push(t)
    digest.push(d)
    events.push(e)
  }
  if (!expected[mode]) {
    assert.equal(point, 'stock')
    expected[mode] = { digest, events }
  }
  assert.deepEqual({ digest, events }, expected[mode])
  return { pass, point, mode, ns, digest, events, jobs }
}
for (const [i, order] of orders.entries()) {
  const pass = i + 1
  for (const point of ['stock', ...order, 'auto']) {
    for (const mode of Object.keys(modes)) {
      try {
        result.records.push(trial(pass, point, mode))
      } catch (e) {
        result.errors.push({ pass, point, mode, detail: e.message })
        save()
        throw e
      }
    }
    save()
    console.log('pass', pass, 'point', point, 'verified', result.records.length)
  }
}
result.finished = new Date().toISOString()
save()
