#!/usr/bin/env node
// Local workerd/miniflare integration test (15/15 cases x default + --wasm-ptr-i32 + CLI negative guards):
//   1. Bundles `examples/workers_kv/main.ultra` purely from CLI flags (`--kv`, `--d1`, `--r2`, `--queue`, `--ai`)
//   2. Feeds the emitted `v1/workers/default/worker.config.json` `env` directly into Miniflare (zero hand-written config)
//   3. Verifies both default (`i64`) and `--wasm-ptr-i32` (`i32`) pointer return ABIs + zero WASI imports
//   4. Verifies fail-closed CLI rejections (duplicate binding, invalid name, DO flag mismatch, non-cf-worker misuse)
//
// Usage:
//   node tests/cf/workers_kv_test.mjs --ultra <path-to-ultra> [--lib-dir lib] [--wasm-ptr-i32]

import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const repoRoot = path.resolve(import.meta.dirname, "../..");
let ultraBin = "ultra";
let libDir = path.join(repoRoot, "lib");
let onlyPtrI32 = false;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--ultra" && process.argv[i + 1]) ultraBin = path.resolve(process.argv[++i]);
  else if (process.argv[i] === "--lib-dir" && process.argv[i + 1]) libDir = path.resolve(process.argv[++i]);
  else if (process.argv[i] === "--wasm-ptr-i32") onlyPtrI32 = true;
}

function resolveMiniflare() {
  const cfBin = execFileSync("which", ["cf"], { encoding: "utf8" }).trim();
  const cfPkg = path.resolve(path.dirname(fs.realpathSync(cfBin)), "..");
  const require = createRequire(import.meta.url);
  return require(path.join(cfPkg, "node_modules/miniflare")).Miniflare;
}

// Minimal Wasm binary parser returning map of exported function name -> return valtype byte (0x7f=i32, 0x7e=i64)
function parseExportReturnTypes(buf) {
  let i = 8;
  const uleb = () => {
    let r = 0, s = 0;
    while (true) {
      const b = buf[i++];
      r |= (b & 0x7f) << s;
      if (!(b & 0x80)) return r;
      s += 7;
    }
  };
  const types = [], funcTypeIdx = [], retMap = {};
  while (i < buf.length) {
    const id = buf[i++], sz = uleb(), end = i + sz;
    if (id === 1) {
      const cnt = uleb();
      for (let k = 0; k < cnt; k++) {
        i++; // 0x60
        const np = uleb(); i += np;
        const nr = uleb(); const rs = [];
        for (let r = 0; r < nr; r++) rs.push(buf[i++]);
        types.push(rs);
      }
    } else if (id === 3) {
      const cnt = uleb();
      for (let k = 0; k < cnt; k++) funcTypeIdx.push(uleb());
    } else if (id === 7) {
      const cnt = uleb();
      for (let k = 0; k < cnt; k++) {
        const nl = uleb();
        const name = buf.subarray(i, i + nl).toString("utf8"); i += nl;
        const kind = buf[i++];
        const idx = uleb();
        if (kind === 0) retMap[name] = types[funcTypeIdx[idx]]?.[0] ?? null;
      }
    }
    i = end;
  }
  return retMap;
}

async function runMode(ptrI32) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), ptrI32 ? "ultra-cf-kv-i32-" : "ultra-cf-kv-"));
  try {
    const args = [
      "bundle", "--format", "cf-worker",
      path.join(repoRoot, "examples/workers_kv/main.ultra"),
      "--account", "0f436d2aabf1f872be90b8dd9d5715e6",
      "--route", "ultra.leostera.dev/_spike/workers-kv/*",
      "--zone", "leostera.dev",
      "--name", "ultra-workers-kv",
      "--kv", "CACHE=local-cache",
      "--d1", "DB=local-db",
      "--r2", "BUCKET=local-bucket",
      "--queue", "JOBS=local-jobs",
      "--lib-dir", libDir,
      "--verify-opt",
      "-o", tmpDir,
    ];
    if (ptrI32) args.push("--wasm-ptr-i32");
    const bundleOut = execFileSync(ultraBin, args, { encoding: "utf8" });
    console.log(`CLI_BUNDLE[${ptrI32 ? "ptr-i32" : "default"}]:`, bundleOut.trim());

    const wcfg = JSON.parse(fs.readFileSync(path.join(tmpDir, "v1/workers/default/worker.config.json"), "utf8"));
    assert.equal(wcfg.workersDev, false, "workersDev must be false");
    assert.equal(wcfg.previewUrls, false, "previewUrls must be false");
    assert.deepEqual(wcfg.env.CACHE, { type: "kv", id: "local-cache" });
    assert.deepEqual(wcfg.env.DB, { type: "d1", id: "local-db" });
    assert.deepEqual(wcfg.env.BUCKET, { type: "r2", name: "local-bucket" });
    assert.deepEqual(wcfg.env.JOBS, { type: "queue", name: "local-jobs" });

    const bundleDir = path.join(tmpDir, "v1/workers/default/bundle");
    const jsCode = fs.readFileSync(path.join(bundleDir, "index.mjs"), "utf8");
    const wasmBytes = fs.readFileSync(path.join(bundleDir, "worker.wasm"));

    assert.equal(WebAssembly.validate(wasmBytes), true, "worker.wasm must pass WebAssembly.validate");
    const mod = new WebAssembly.Module(wasmBytes);
    assert.equal(WebAssembly.Module.imports(mod).length, 0, "worker.wasm must have zero host/WASI imports");

    const rets = parseExportReturnTypes(wasmBytes);
    const expRet = ptrI32 ? 0x7f : 0x7e;
    assert.equal(rets.cf_req_buf, expRet, `cf_req_buf return type mismatch (expected 0x${expRet.toString(16)})`);
    assert.equal(rets.cf_resp_buf, expRet, `cf_resp_buf return type mismatch (expected 0x${expRet.toString(16)})`);
    if (ptrI32) {
      assert.match(jsCode, /const ptr = \(v\) => v >>> 0;/, "ptr-i32 shim must use >>> 0 without Number()");
      assert.doesNotMatch(jsCode, /const ptr = \(v\) => Number\(v\);/, "ptr-i32 shim must not wrap ptr in Number()");
    } else {
      assert.match(jsCode, /const ptr = \(v\) => Number\(v\);/, "default shim must use Number() on i64 pointers");
    }

    // Boot Miniflare using the exact `env` emitted into worker.config.json (zero hand-written binding config!)
    const Miniflare = resolveMiniflare();
    const tBoot0 = performance.now();
    const mf = new Miniflare({
      workers: [
        {
          config: {
            name: wcfg.name,
            compatibilityDate: wcfg.compatibilityDate,
            env: wcfg.env,
            manifest: {
              mainModule: wcfg.manifest.mainModule,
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

    console.log(`WORKERD_KV[${ptrI32 ? "ptr-i32" : "default"}] BOOT_MS=${tBootMs.toFixed(2)} WASM_BYTES=${wasmBytes.length} SHIM_BYTES=${Buffer.byteLength(jsCode, "utf8")} SHIM_LINES=${jsCode.split("\n").length - 1}`);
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
        console.log(`  PASS [${passed}/${checks.length}] ${p} -> HTTP ${r.status} (${r.ms} ms)`);
      }
      console.log(`OK workers_kv[${ptrI32 ? "ptr-i32" : "default"}] workerd tests: ${passed}/${checks.length} passed`);
    } finally {
      await mf.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runCliNegativeGuards() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-cf-neg-"));
  try {
    const entry = path.join(repoRoot, "examples/workers_kv/main.ultra");
    const base = [
      "bundle", "--format", "cf-worker", entry,
      "--account", "0f436d2aabf1f872be90b8dd9d5715e6",
      "--route", "ultra.leostera.dev/_spike/neg/*",
      "--zone", "leostera.dev",
      "--lib-dir", libDir, "-o", tmpDir,
    ];
    const negs = [
      ["dup-kv", [...base, "--kv", "CACHE", "--kv", "CACHE"], /duplicate binding/],
      ["dup-cross", [...base, "--kv", "SHARED", "--d1", "SHARED"], /duplicate binding/],
      ["dup-do", [...base, "--do-class", "C", "--do-binding", "B", "--kv", "B"], /duplicate binding/],
      ["bad-name", [...base, "--kv", "9BAD"], /invalid or duplicate binding/],
      ["ai-with-val", [...base, "--ai", "AI=foo"], /malformed binding/],
      ["do-half", [...base, "--do-class", "Counter"], /must be specified together/],
      ["misuse-deb", ["bundle", "--format", "deb", "--kv", "CACHE", "-o", path.join(tmpDir, "a.deb")], /require --format cf-worker/],
    ];
    for (const [label, args, pat] of negs) {
      const r = spawnSync(ultraBin, args, { encoding: "utf8" });
      assert.notEqual(r.status, 0, `${label} should fail closed`);
      assert.match(r.stderr, pat, `${label} stderr mismatch: ${r.stderr}`);
    }
    // Also verify --ai AI emits valid worker.config.json entry
    const aiDir = path.join(tmpDir, "ai-ok");
    execFileSync(ultraBin, [...base.slice(0, -2), "-o", aiDir, "--ai", "AI"], { encoding: "utf8" });
    const wcfg = JSON.parse(fs.readFileSync(path.join(aiDir, "v1/workers/default/worker.config.json"), "utf8"));
    assert.deepEqual(wcfg.env.AI, { type: "ai" });
    console.log(`OK workers_kv CLI negative & --ai guards: ${negs.length + 1}/${negs.length + 1} passed`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (!onlyPtrI32) await runMode(false);
await runMode(true);
runCliNegativeGuards();
