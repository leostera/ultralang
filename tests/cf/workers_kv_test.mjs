#!/usr/bin/env node
// Local workerd/miniflare integration test (12/12 cases) for:
//   1. `ultra bundle --format cf-worker` CLI hook (zero hand-written JS, zero WASI imports)
//   2. `lib/cf/bundle.ultra` multi-binding shim (KV + D1 + R2 + missing-binding 500 + 404)
//
// Usage:
//   node tests/cf/workers_kv_test.mjs --ultra <path-to-ultra> [--lib-dir lib]

import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const repoRoot = path.resolve(import.meta.dirname, "../..");
let ultraBin = "ultra";
let libDir = path.join(repoRoot, "lib");
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--ultra" && process.argv[i + 1]) ultraBin = path.resolve(process.argv[++i]);
  else if (process.argv[i] === "--lib-dir" && process.argv[i + 1]) libDir = path.resolve(process.argv[++i]);
}

function resolveMiniflare() {
  const cfBin = execFileSync("which", ["cf"], { encoding: "utf8" }).trim();
  const cfPkg = path.resolve(path.dirname(fs.realpathSync(cfBin)), "..");
  const require = createRequire(import.meta.url);
  return require(path.join(cfPkg, "node_modules/miniflare")).Miniflare;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-cf-kv-"));
try {
  // 1. Bundle examples/workers_kv/main.ultra via `ultra bundle --format cf-worker`
  const bundleOut = execFileSync(
    ultraBin,
    [
      "bundle",
      "--format", "cf-worker",
      path.join(repoRoot, "examples/workers_kv/main.ultra"),
      "--account", "0f436d2aabf1f872be90b8dd9d5715e6",
      "--route", "ultra.leostera.dev/_spike/workers-kv/*",
      "--zone", "leostera.dev",
      "--name", "ultra-workers-kv",
      "--lib-dir", libDir,
      "--verify-opt",
      "-o", tmpDir,
    ],
    { encoding: "utf8" },
  );
  console.log("CLI_BUNDLE:", bundleOut.trim());

  const wcfg = JSON.parse(fs.readFileSync(path.join(tmpDir, "v1/workers/default/worker.config.json"), "utf8"));
  assert.equal(wcfg.workersDev, false, "workersDev must be false");
  assert.equal(wcfg.previewUrls, false, "previewUrls must be false");

  const bundleDir = path.join(tmpDir, "v1/workers/default/bundle");
  const jsCode = fs.readFileSync(path.join(bundleDir, "index.mjs"), "utf8");
  const wasmBytes = fs.readFileSync(path.join(bundleDir, "worker.wasm"));

  assert.equal(WebAssembly.validate(wasmBytes), true, "worker.wasm must pass WebAssembly.validate");
  const mod = new WebAssembly.Module(wasmBytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, "worker.wasm must have zero host/WASI imports");

  // 2. Boot local workerd/miniflare with KV (CACHE) + D1 (DB) + R2 (BUCKET)
  const Miniflare = resolveMiniflare();
  const tBoot0 = performance.now();
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "ultra-workers-kv",
          compatibilityDate: "2026-04-01",
          env: {
            CACHE: { type: "kv", id: "local-cache" },
            DB: { type: "d1", id: "local-db" },
            BUCKET: { type: "r2", name: "local-bucket" },
            JOBS: { type: "queue", name: "local-jobs" },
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
    return { status: res.status, text, ms };
  }

  console.log(`WORKERD_KV_BOOT_MS=${tBootMs.toFixed(2)} WASM_BYTES=${wasmBytes.length} SHIM_BYTES=${Buffer.byteLength(jsCode, "utf8")} SHIM_LINES=${jsCode.split("\n").length - 1}`);
  let passed = 0;
  try {
    const checks = [
      ["/", 200, (t) => assert.equal(t, "hello from UltraLang multi-binding Worker (KV + D1 + R2 + Queues)!")],
      ["/kv/get/absent", 404, (t) => assert.equal(t, "not found")],
      ["/kv/put/greeting/hello-ultra", 200, (t) => assert.equal(JSON.parse(t).ok, true)],
      ["/kv/get/greeting", 200, (t) => assert.equal(t, "hello-ultra")],
      ["/kv/list", 200, (t) => assert.equal(JSON.parse(t).keys.some((k) => k.name === "greeting"), true)],
      ["/kv/del/greeting", 200, (t) => assert.equal(JSON.parse(t).op, "delete")],
      ["/kv/get/greeting", 404, (t) => assert.equal(t, "not found")],
      ["/d1/init", 200, (t) => assert.equal(typeof JSON.parse(t).count, "number")],
      ["/d1/seed", 200, (t) => assert.equal(JSON.parse(t).success, true)],
      ["/d1/list", 200, (t) => assert.equal(JSON.parse(t).results[0].name, "ultralang")],
      ["/r2/put/hello.txt/from-ultra-r2", 200, (t) => assert.equal(JSON.parse(t).ok, true)],
      ["/r2/get/hello.txt", 200, (t) => assert.equal(t, "from-ultra-r2")],
      ["/r2/head/hello.txt", 200, (t) => assert.equal(JSON.parse(t).size, 13)],
      ["/queue/send", 200, (t) => assert.equal(JSON.parse(t).ok, true)],
      ["/missing-binding", 500, (t) => assert.match(t, /missing binding: NO_SUCH_NS/)],
    ];
    for (const [p, expStatus, verify] of checks) {
      const r = await req(p);
      assert.equal(r.status, expStatus, `status mismatch on ${p}: ${r.text}`);
      verify(r.text);
      passed++;
      console.log(`  PASS [${passed}/${checks.length}] ${p} -> HTTP ${r.status} (${r.ms} ms) ${r.text.slice(0, 90)}`);
    }
    console.log(`OK workers_kv workerd tests: ${passed}/${checks.length} passed`);
  } finally {
    await mf.dispose();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
