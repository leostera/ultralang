// The chart and console summaries consume the same persisted measurements.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const here = import.meta.dirname
const files = fs.readdirSync(path.join(here, 'results')).filter(f => f.endsWith('.json')).sort()
const file = process.argv[2] || path.join(here, 'results', files.at(-1))
// Different runs can cover different scenes. Compare only when asked.
const other = process.argv[4]
const report = JSON.parse(fs.readFileSync(file))
const { ticks, repeats, budgetMs, apps } = report.config
const names = {
  ultradrift: 'UltraDrift', ultradusk: 'UltraDusk', ultrasilk: 'UltraSilk',
  ultralensing: 'UltraLensing', ultraflux: 'UltraFlux'
}
const ms = x => x.toFixed(1)
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  assert(sorted.length > 0 && sorted.every(x => x >= 0 && Number.isFinite(x)))
  const at = p => sorted[Math.ceil(p * sorted.length / 100) - 1]
  return { p50: at(50), p95: at(95), p99: at(99), max: sorted.at(-1) }
}

function summarize(report) {
  assert.equal(report.schemaVersion, 1)
  assert(report.complete && report.errors.length === 0)
  const frames = [], native = []
  for (const app of apps) {
    const { width, height, memoryBytes } = report.modules[app]
    const rows = mode => report.points.filter(p => p.app === app && p.mode === mode)
    const replay = rows('native')
    assert.equal(replay.length, repeats)
    assert(replay.every(p => !p.status && p.checksum === replay[0].checksum))
    const processMs = replay.map(p => p.processNs / 1e6)
    const processStats = stats(processMs)
    native.push({ app, processMs, ...processStats, checksum: replay[0].checksum })
    for (const mode of ['idle', 'drag']) {
      const set = rows(mode)
      assert.equal(set.length, repeats)
      assert(set.every(p => p.memoryBytes === memoryBytes && p.checksum === set[0].checksum))
      assert.equal(set[0].checksum === replay[0].checksum, mode === 'idle')
      const compute = set.flatMap(p => p.computeUs).map(us => us / 1000)
      const total = set.flatMap(p => p.frameUs).map(us => us / 1000)
      assert.equal(total.length, ticks * repeats)
      assert.equal(compute.length, total.length)
      assert(total.every((v, i) => v >= compute[i]))
      const submittedHz = set.map(r => 1e6 * (ticks - 1) / (r.elapsedUs - r.frameUs.at(-1)))
      frames.push({ app, mode, width, height, checksum: set[0].checksum, computeMs: stats(compute), frameMs: stats(total),
        repeatP95Ms: set.map(r => stats(r.frameUs).p95 / 1000),
        overBudget: total.filter(x => x > budgetMs).length, samples: total.length,
        submittedHz, rgbaBytesPerSecond: submittedHz.map(hz => Math.round(4 * width * height * hz)) })
    }
  }
  return { commit: report.commit, frames, native }
}

const current = summarize(report)
const { frames, native } = current
let prior
if (other) {
  const before = JSON.parse(fs.readFileSync(other))
  assert.deepEqual(before.config, report.config)
  assert.deepEqual(before.host, report.host)
  assert.equal(before.harnessSha256, report.harnessSha256)
  prior = summarize(before)
  for (const [i, row] of frames.entries()) {
    const old = prior.frames[i]
    assert.equal(old.width, row.width)
    assert.equal(old.height, row.height)
    assert.equal(old.checksum, row.checksum)
  }
}
console.log(JSON.stringify({ current, prior }, null, 2))

const foreground = '#fbf3df', muted = '#a5b1b6', cyan = '#6edbd5', orange = '#ff8a54'
const chartHeight = 192 + frames.length * 56 + native.length * 32
const top = 124
const base = 250
const scale = 442 / (Math.ceil(Math.max(budgetMs, ...[...frames, ...(prior?.frames || [])].map(f => f.frameMs.p95)) / 5) * 5)
const target = base + scale * budgetMs
const xml = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="${chartHeight}" viewBox="0 0 1024 ${chartHeight}" role="img">
<title>Wasm tick and Canvas submission time per frame in milliseconds. Shorter bars are faster.</title>
<rect width="100%" height="100%" rx="12" fill="#11161b"/>
<g font-family="ui-monospace,monospace" font-size="14">`]
function label(x, y, str, fill = foreground, size = 14, anchor = 'start') {
  parts.push(`<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" text-anchor="${anchor}">${xml(str)}</text>`)
}
label(28, 38, 'One tick + Canvas submission', foreground, 24)
label(994, 35, (prior ? prior.commit.slice(0, 8) + ' → ' : '') + report.commit.slice(0, 8), muted, 14, 'end')
label(28, 66, `${report.host.cpu} · Headless Chrome ${report.host.chrome.split('.')[0]} · ${repeats} × ${ticks} frames per input · ms`, muted)
label(base, 100, prior ? 'p95 · before / after' : 'p95', muted)
label(target, 100, budgetMs.toFixed(2) + ' ms', foreground, 13, 'middle')
const metrics = ['p50', 'p95', 'p99', 'max']
metrics.forEach((key, i) => label(777 + 70 * i, 100, key, muted, 14, 'end'))
for (const [i, row] of frames.entries()) {
  const y = top + 56 * i
  const color = row.frameMs.p95 <= budgetMs ? cyan : orange
  const first = prior?.frames[i]?.frameMs.p95
  label(28, y + 5, names[row.app])
  label(177, y + 5, row.mode, muted)
  if (prior) {
    parts.push(`<rect x="${base}" y="${y - 7}" width="${first * scale}" height="7" rx="2" fill="${muted}"/>`)
    label(base + first * scale + 8, y, ms(first), muted, 11)
  }
  parts.push(`<rect x="${base}" y="${y + 4}" width="442" height="12" rx="3" fill="#263139"/>
<rect x="${base}" y="${y + 4}" width="${row.frameMs.p95 * scale}" height="12" rx="3" fill="${color}"/>`)
  metrics.forEach((key, j) => label(777 + 70 * j, y + 5, ms(row.frameMs[key]), j === 1 ? color : foreground, 14, 'end'))
  label(28, y + 24, `${row.width} × ${row.height}`, muted, 12)
}
parts.push(`<path d="M${target} 108v${frames.length * 56 - 20}" stroke="#fbf3df" stroke-dasharray="3 3"/>`)
const foot = top + 56 * frames.length
label(28, foot + 12, 'Native · idle · whole process with ' + ticks + ' ticks · median', muted)
for (const [i, row] of native.entries()) {
  label(28, foot + 44 + i * 32, names[row.app])
  label(178, foot + 44 + i * 32, (prior ? ms(prior.native[i].p50) + ' → ' : '') + ms(row.p50) + ' ms')
  label(410, foot + 44 + i * 32, 'Final checksum ' + row.checksum + ' matched in Wasm', muted)
}
parts.push('</g></svg>\n')
fs.writeFileSync(process.argv[3] || path.join(here, 'frames.svg'), parts.join('\n'))
