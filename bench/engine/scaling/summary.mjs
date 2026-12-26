import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [input, dest] = process.argv.slice(2)
const d = JSON.parse(readFileSync(input, 'utf8'))
assert(d.finished && !d.errors.length)
const n = Math.min(64, d.cores)
const points = ['stock', ...Array.from({ length: n }, (_, i) => String(i + 1)), 'auto']
const modes = [
  ['surface', '4K AA and bloom', 'frames/s', '#ffad69', 3840 * 2160 * 4],
  ['skin', '196,608 vertices', 'poses/s', '#72dace', 196608 * 24],
  ['physics', '512 bodies', 'ticks/s', '#bba3ff', 512 * 6 * 8],
]
assert.equal(d.records.length, d.passes * points.length * modes.length)
const ascending = (a, b) => a - b
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length
const csv = ['case,point,operations,mean_ms,p50_ms,p95_ms,p99_ms,max_ms,ops_per_s,min_ops_per_s,max_ops_per_s,output_bytes_per_s,vs_one,vs_stock,peak_lanes,mismatches,errors']
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1110" height="355" viewBox="0 0 1110 355">',
  '<rect width="100%" height="100%" fill="#10161f" rx="12"/>',
  '<g font-family="system-ui,sans-serif" fill="#eff3fa" font-size="13">']
function text(x, y, value, style = '') {
  svg.push('<text x="' + x + '" y="' + y + '" ' + style + '>' + value + '</text>')
}
const caption = 'fill="#b7c4d6"'
text(24, 33, d.cpu.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '  /  CPU throughput', 'font-size="19" font-weight="bold"')
text(1085, 32, 'Median trial  ·  band shows full range  ·  dashed line is stock', caption + ' text-anchor="end"')

for (const [col, [mode, title, units, color, bytes]] of modes.entries()) {
  const ref = d.records.find(r => r.mode === mode && r.point === 'stock')
  const pointsByName = {}
  for (const point of points) {
    const rows = d.records.filter(r => r.mode === mode && r.point === point)
    assert.equal(rows.length, d.passes)
    assert.equal(new Set(rows.map(r => r.pass)).size, d.passes)
    for (const r of rows) {
      assert.equal(r.ns.length, d.samples[mode])
      assert(r.ns.every(t => Number.isSafeInteger(t) && t > 0))
      assert.deepEqual(r.digest, ref.digest)
      assert.deepEqual(r.events, ref.events)
    }
    const ns = rows.flatMap(r => r.ns).sort(ascending)
    const trials = rows.map(r => mean(r.ns)).sort(ascending)
    const mid = mean([trials[Math.floor(trials.length / 2)], trials[Math.floor((trials.length - 1) / 2)]])
    pointsByName[point] = {
      rate: 1e9 / mid, low: 1e9 / trials.at(-1), high: 1e9 / trials[0],
      ms: [mid, ...[.50, .95, .99, 1].map(q => ns[Math.ceil(ns.length * q) - 1])].map(t => t / 1e6),
      jobs: Math.max(...rows.map(r => r.jobs?.peak ?? 0)), count: ns.length,
    }
  }
  const { stock, auto, 1: one } = pointsByName
  for (const point of points) {
    const p = pointsByName[point]
    const values = [...p.ms, p.rate, p.low, p.high, p.rate * bytes, p.rate / one.rate, p.rate / stock.rate]
    csv.push([mode, point, p.count, ...values.map(x => x.toFixed(5)), p.jobs || '', 0, 0].join(','))
  }
  const data = points.slice(1, -1).map(key => pointsByName[key])
  const top = Math.ceil(Math.max(stock.rate, auto.rate, ...data.map(p => p.high)) / 40) * 40
  const x = i => 60 + col * 365 + 285 * i / Math.max(n - 1, 1)
  const y = rate => 270 - 155 * rate / top
  const coords = (i, value) => x(i).toFixed(2) + ',' + y(value).toFixed(2)
  const path = key => data.map((p, i) => coords(i, p[key]))
  text(24 + col * 365, 69, title, 'font-size="17" font-weight="bold"')
  text(24 + col * 365, 92, 'Auto  ' + auto.rate.toFixed(1) + ' ' + units + '  ·  ' + (auto.rate / one.rate).toFixed(2) + '× vs one lane', 'fill="' + color + '"')
  for (let i = 0; i <= 4; i++) {
    const v = top * i / 4
    text(x(0) - 8, y(v) + 4, v, caption + ' text-anchor="end"')
    svg.push('<path d="M' + coords(0, v) + 'h285" stroke="#313c4b"/>')
  }
  svg.push('<path d="M' + coords(0, stock.rate) + 'h285" stroke="#ccd7e8" stroke-dasharray="4 4"/>',
    '<polygon points="' + [...path('low'), ...path('high').reverse()].join(' ') + '" fill="' + color + '" opacity=".23"/>',
    '<polyline points="' + path('rate').join(' ') + '" fill="none" stroke="' + color + '" stroke-width="2"/>')
  for (const [i, p] of data.entries()) {
    svg.push('<circle cx="' + x(i).toFixed(2) + '" cy="' + y(p.rate).toFixed(2) + '" r="2.6" fill="' + color + '"/>')
    if (!i || i + 1 === n || !((i + 1) % Math.ceil(n / 5))) text(x(i), 292, i + 1, caption + ' text-anchor="middle"')
  }
}
text(555, 330, 'CPU lanes including the caller   /   Independent operations, excluding warm-up and verification', caption + ' text-anchor="middle"')
writeFileSync(join(dest, 'scaling.svg'), svg.concat('</g></svg>').join('\n') + '\n')
writeFileSync(join(dest, 'summary.csv'), csv.join('\n') + '\n')
