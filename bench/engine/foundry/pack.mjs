// Produce a single offline editor. Refuse to overwrite an existing file.
import { readFileSync, writeFileSync } from 'node:fs'
const [wasm, output] = process.argv.slice(2)
if (!wasm || !output) throw new Error('Expected a studio Wasm build and an unused HTML path')
const file = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const binary = readFileSync(wasm)
const mod = new WebAssembly.Module(binary)
if (WebAssembly.Module.imports(mod).length || !WebAssembly.Module.exports(mod).some(e => e.name === 'studio_frame')) {
  throw new Error('Expected the import-free Foundry Wasm build')
}
const html = file('viewer.html')
  .replace('__DEVICE__', () => file('webgl2.mjs'))
  .replace('__HOST__', () => file('controls.mjs'))
  .replace('__WASM__', () => binary.toString('base64'))
writeFileSync(output, html, {flag:'wx'})
