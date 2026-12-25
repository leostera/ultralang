#!/usr/bin/env node
// Local workerd/miniflare integration test (10/10 cases) for `lib/cf` + `examples/workers_do`.
// Uses the Miniflare/workerd runtime bundled with the Cloudflare `cf` CLI.
//
// Usage:
//   node tests/cf/workers_do_test.mjs [--bundle-dir examples/workers_do/.cloudflare/output/v1/workers/default/bundle]

import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const repoRoot = path.resolve(import.meta.dirname, "../..");
let bundleDir = path.join(repoRoot, "examples/workers_do/.cloudflare/output/v1/workers/default/bundle");
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--bundle-dir" && process.argv[i + 1]) {
    bundleDir = path.resolve(process.argv[++i]);
  }
}

function resolveMiniflare() {
  const cfBin = execFileSync("which", ["cf"], { encoding: "utf8" }).trim();
  const cfPkg = path.resolve(path.dirname(fs.realpathSync(cfBin)), "..");
  const require = createRequire(import.meta.url);
  return require(path.join(cfPkg, "node_modules/miniflare")).Miniflare;
}

const Miniflare = resolveMiniflare();
const jsCode = fs.readFileSync(path.join(bundleDir, "index.mjs"), "utf8");
const wasmBytes = fs.readFileSync(path.join(bundleDir, "worker.wasm"));

const mod = new WebAssembly.Module(wasmBytes);
assert.equal(WebAssembly.Module.imports(mod).length, 0, "worker.wasm must have zero host/WASI imports");

const tBoot0 = performance.now();
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "ultra-spike-workers-do",
        compatibilityDate: "2026-04-01",
        exports: {
          Counter: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          COUNTER: { type: "durable-object", worker: "ultra-spike-workers-do", exportName: "Counter" },
        },
        manifest: {
          mainModule: "index.mjs",
          modules: {
            "index.mjs": { type: "esm", contents: jsCode },
            "worker.wasm": { type: "wasm", contents: wasmBytes },
          },
        },
      },
    },
  ],
});
await mf.ready;
const tBootMs = performance.now() - tBoot0;

async function req(p) {
  const t0 = performance.now();
  const res = await mf.dispatchFetch(`http://localhost${p}`);
  const text = (await res.text()).trim();
  const ms = +(performance.now() - t0).toFixed(2);
  return { status: res.status, ct: res.headers.get("content-type"), text, ms };
}

const cases = [
  ["/", 200, "text/plain; charset=utf-8", "hello from 100% UltraLang on Cloudflare Workers!"],
  ["/_spike/workers-do/", 200, "text/plain; charset=utf-8", "hello from 100% UltraLang on Cloudflare Workers!"],
  ["/_spike/workers-do/health", 200, "application/json; charset=utf-8", '{"ok":true,"runtime":"cloudflare-workers","lang":"ultralang-wasm"}'],
  ["/_spike/workers-do/missing", 404, "text/plain; charset=utf-8", "not found: /missing"],
  ["/_spike/workers-do/count/x", 200, "application/json; charset=utf-8", '{"ok":true,"engine":"ultralang-wasm","do":"Counter","key":"x","op":"inc","count":1}'],
  ["/_spike/workers-do/count/x", 200, "application/json; charset=utf-8", '{"ok":true,"engine":"ultralang-wasm","do":"Counter","key":"x","op":"inc","count":2}'],
  ["/_spike/workers-do/count/x", 200, "application/json; charset=utf-8", '{"ok":true,"engine":"ultralang-wasm","do":"Counter","key":"x","op":"inc","count":3}'],
  ["/_spike/workers-do/count/y", 200, "application/json; charset=utf-8", '{"ok":true,"engine":"ultralang-wasm","do":"Counter","key":"y","op":"inc","count":1}'],
  ["/_spike/workers-do/count/x/reset", 200, "application/json; charset=utf-8", '{"ok":true,"engine":"ultralang-wasm","do":"Counter","key":"x","op":"reset","count":0}'],
  ["/_spike/workers-do/count/x", 200, "application/json; charset=utf-8", '{"ok":true,"engine":"ultralang-wasm","do":"Counter","key":"x","op":"inc","count":1}'],
];

console.log(`WORKERD_BOOT_MS=${tBootMs.toFixed(2)} WASM_BYTES=${wasmBytes.length} SHIM_BYTES=${Buffer.byteLength(jsCode, "utf8")}`);
let passed = 0;
try {
  for (const [p, expStatus, expCt, expText] of cases) {
    const r = await req(p);
    assert.equal(r.status, expStatus, `status mismatch on ${p}`);
    assert.equal(r.ct, expCt, `content-type mismatch on ${p}`);
    assert.equal(r.text, expText, `body mismatch on ${p}`);
    passed++;
    console.log(`  PASS [${passed}/${cases.length}] ${p} -> HTTP ${r.status} (${r.ms} ms) ${r.text}`);
  }
} finally {
  await mf.dispose();
}
console.log(`OK workers_do workerd tests: ${passed}/${cases.length} passed`);
