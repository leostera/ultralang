#!/usr/bin/env node
// Local workerd/miniflare integration test for pkg-proxy capabilities in `lib/cf`:
//   - 1 MiB binary download & 1 MiB binary POST echo (non-UTF-8 bytes 0x00..0xFF)
//   - HEAD request handling (empty body + Content-Length + custom headers)
//   - If-None-Match -> 304 Not Modified (empty body + ETag) vs 200 OK
//   - Query string parsing (?since=&limit=), custom headers (ETag, Cache-Control, X-Ultra-DirHash, Location)
//   - Status helpers (304, 410, 429 + Retry-After, 500, 302)
//   - Binary KV get (type: arrayBuffer), Binary R2 get (ETag + HEAD), and CF_ACT_AI (50) stub
//
// Usage:
//   node tests/cf/proxy_caps_test.mjs --ultra <path-to-ultra> [--lib-dir lib]

import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-cf-proxy-"));
try {
  // 1. Bundle examples/workers_proxy_caps/main.ultra purely from CLI flags
  const out = execFileSync(
    ultraBin,
    [
      "bundle", "--format", "cf-worker",
      path.join(repoRoot, "examples/workers_proxy_caps/main.ultra"),
      "--account", "0f436d2aabf1f872be90b8dd9d5715e6",
      "--route", "ultra.leostera.dev/_spike/proxy-caps/*",
      "--zone", "leostera.dev",
      "--name", "ultra-proxy-caps",
      "--kv", "BIN_KV=local-bin-kv",
      "--r2", "BIN_R2=local-bin-r2",
      "--ai", "AI",
      "--lib-dir", libDir,
      "--verify-opt",
      "-o", tmpDir,
    ],
    { encoding: "utf8" },
  );
  console.log("CLI_BUNDLE[proxy-caps]:", out.trim());

  const wcfg = JSON.parse(fs.readFileSync(path.join(tmpDir, "v1/workers/default/worker.config.json"), "utf8"));
  assert.equal(wcfg.workersDev, false);
  assert.equal(wcfg.previewUrls, false);
  assert.deepEqual(wcfg.env.BIN_KV, { type: "kv", id: "local-bin-kv" });
  assert.deepEqual(wcfg.env.BIN_R2, { type: "r2", name: "local-bin-r2" });
  assert.deepEqual(wcfg.env.AI, { type: "ai" });

  const bundleDir = path.join(tmpDir, "v1/workers/default/bundle");
  const jsCode = fs.readFileSync(path.join(bundleDir, "index.mjs"), "utf8");
  const wasmBytes = fs.readFileSync(path.join(bundleDir, "worker.wasm"));
  assert.equal(WebAssembly.validate(wasmBytes), true, "worker.wasm must pass WebAssembly.validate");
  const mod = new WebAssembly.Module(wasmBytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, "worker.wasm must have zero host/WASI imports");

  // Wrap emitted index.mjs with a tiny local AI stub injector (Miniflare local mode cannot hit remote Workers AI)
  // while forwarding real KV (BIN_KV) and R2 (BIN_R2) bindings untouched.
  const harnessShim = `
import inner from "./index.mjs";
const aiStub = {
  async run(model, input) {
    return { ok: true, stub: "local-ai", model, input };
  },
};
export default {
  async fetch(req, env, ctx) {
    return inner.fetch(req, { ...env, AI: aiStub }, ctx);
  },
};
`;

  const Miniflare = resolveMiniflare();
  const localEnv = { BIN_KV: wcfg.env.BIN_KV, BIN_R2: wcfg.env.BIN_R2 };
  const tBoot0 = performance.now();
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: wcfg.name,
          compatibilityDate: wcfg.compatibilityDate,
          env: localEnv,
          manifest: {
            mainModule: "harness.mjs",
            modules: {
              "harness.mjs": { type: "esm", contents: harnessShim },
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

  // Seed binary objects into local KV & R2 (non-UTF-8 gzip-like header bytes 0x1f 0x8b 0x08 0x00 ...)
  const sampleBin = new Uint8Array(256);
  for (let i = 0; i < 256; i++) sampleBin[i] = (i ^ 0xa5) & 255;
  sampleBin[0] = 0x1f; sampleBin[1] = 0x8b; sampleBin[2] = 0x08; sampleBin[3] = 0x00;
  const kv = await mf.getKVNamespace("BIN_KV");
  await kv.put("pkg.tar.gz", sampleBin);
  const r2 = await mf.getR2Bucket("BIN_R2");
  await r2.put("pkg.tar.gz", sampleBin, { httpMetadata: { contentType: "application/gzip" } });

  console.log(`WORKERD_PROXY BOOT_MS=${tBootMs.toFixed(2)} WASM_BYTES=${wasmBytes.length} SHIM_BYTES=${Buffer.byteLength(jsCode, "utf8")} SHIM_LINES=${jsCode.split("\n").length - 1}`);

  async function req(p, init = {}) {
    const t0 = performance.now();
    const res = await mf.dispatchFetch(`http://localhost${p}`, init);
    const buf = new Uint8Array(await res.arrayBuffer());
    const ms = +(performance.now() - t0).toFixed(2);
    return { status: res.status, headers: res.headers, buf, text: new TextDecoder().decode(buf).trim(), ms };
  }

  let passed = 0;
  const check = (label, ms, fn) => { fn(); passed++; console.log(`  PASS [${passed}] ${label} (${ms} ms)`); };

  try {
    // 1. 1 MiB binary download (non-UTF-8 bytes + custom headers)
    const ONE_MIB = 1048576;
    const rBin = await req(`/binary?size=${ONE_MIB}`);
    check("GET /binary?size=1048576 (1 MiB binary + custom headers)", rBin.ms, () => {
      assert.equal(rBin.status, 200);
      assert.equal(rBin.buf.length, ONE_MIB);
      assert.equal(rBin.headers.get("content-type"), "application/octet-stream");
      assert.equal(rBin.headers.get("etag"), '"bin-v1"');
      assert.equal(rBin.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal(rBin.headers.get("x-ultra-dirhash"), "h1:proxycaps");
      for (let i = 0; i < ONE_MIB; i += 4093) {
        assert.equal(rBin.buf[i], ((i * 131) + 17) & 255, `byte mismatch at ${i}`);
      }
    });

    // 2. Second 1 MiB binary download (verifies reusable slab + warm latency)
    const rBinWarm = await req(`/binary?size=${ONE_MIB}`);
    check("GET /binary?size=1048576 (warm, reusable slab)", rBinWarm.ms, () => {
      assert.equal(rBinWarm.status, 200);
      assert.equal(rBinWarm.buf.length, ONE_MIB);
    });

    // 3. HEAD /binary?size=1048576 (headers + Content-Length, empty body)
    const rHead = await req(`/binary?size=${ONE_MIB}`, { method: "HEAD" });
    check("HEAD /binary?size=1048576 (empty body + Content-Length)", rHead.ms, () => {
      assert.equal(rHead.status, 200);
      assert.equal(rHead.buf.length, 0);
      assert.equal(rHead.headers.get("content-length"), String(ONE_MIB));
      assert.equal(rHead.headers.get("etag"), '"bin-v1"');
      assert.equal(rHead.headers.get("x-ultra-dirhash"), "h1:proxycaps");
    });

    // 4. 1 MiB binary POST echo (non-UTF-8 roundtrip through cf_alloc -> cf_req_body -> cf_resp_bytes)
    const echoIn = new Uint8Array(ONE_MIB);
    for (let i = 0; i < ONE_MIB; i++) echoIn[i] = (i * 73 + 9) & 255;
    const rEcho = await req("/echo", { method: "POST", body: echoIn });
    check("POST /echo (1 MiB binary echo roundtrip)", rEcho.ms, () => {
      assert.equal(rEcho.status, 200);
      assert.equal(rEcho.headers.get("x-echo-method"), "POST");
      assert.equal(rEcho.headers.get("x-echo-bytes"), String(ONE_MIB));
      assert.equal(rEcho.buf.length, ONE_MIB);
      for (let i = 0; i < ONE_MIB; i += 2027) {
        assert.equal(rEcho.buf[i], echoIn[i], `echo mismatch at ${i}`);
      }
    });

    // 5. ETag miss -> 200, then If-None-Match match -> 304 Not Modified
    const rEtag200 = await req("/etag");
    check("GET /etag (no If-None-Match -> 200 + ETag)", rEtag200.ms, () => {
      assert.equal(rEtag200.status, 200);
      assert.equal(rEtag200.text, "fresh-body");
      assert.equal(rEtag200.headers.get("etag"), '"v1-etag"');
    });

    const rEtag304 = await req("/etag", { headers: { "If-None-Match": '"v1-etag"' } });
    check("GET /etag (If-None-Match -> 304 empty body)", rEtag304.ms, () => {
      assert.equal(rEtag304.status, 304);
      assert.equal(rEtag304.buf.length, 0);
      assert.equal(rEtag304.headers.get("etag"), '"v1-etag"');
      assert.equal(rEtag304.headers.get("cache-control"), "public, max-age=60");
    });

    // 6. Query string parsing (?since=&limit=)
    const rQuery = await req("/query?since=1700000&limit=25");
    check("GET /query?since=1700000&limit=25", rQuery.ms, () => {
      assert.equal(rQuery.status, 200);
      assert.deepEqual(JSON.parse(rQuery.text), { method: "GET", since: "1700000", limit: "25" });
    });

    // 7. Status helpers: 410, 429 + Retry-After, 500, 302 + Location
    const r410 = await req("/gone");
    check("GET /gone -> 410", r410.ms, () => { assert.equal(r410.status, 410); assert.equal(r410.text, "module retracted"); });

    const r429 = await req("/limit");
    check("GET /limit -> 429 + Retry-After", r429.ms, () => {
      assert.equal(r429.status, 429);
      assert.equal(r429.headers.get("retry-after"), "60");
    });

    const r500 = await req("/boom");
    check("GET /boom -> 500", r500.ms, () => { assert.equal(r500.status, 500); assert.equal(r500.text, "upstream failure"); });

    const r302 = await req("/redir", { redirect: "manual" });
    check("GET /redir -> 302 + Location", r302.ms, () => {
      assert.equal(r302.status, 302);
      assert.equal(r302.headers.get("location"), "https://ultra.leostera.dev/pkg/");
    });

    // 8. Binary KV get (type: arrayBuffer)
    const rKvBin = await req("/kv-bin/pkg.tar.gz");
    check("GET /kv-bin/pkg.tar.gz (KV arrayBuffer binary)", rKvBin.ms, () => {
      assert.equal(rKvBin.status, 200);
      assert.equal(rKvBin.headers.get("content-type"), "application/octet-stream");
      assert.deepEqual(rKvBin.buf, sampleBin);
    });

    // 9. Binary R2 get + HEAD (gzip metadata + ETag)
    const rR2Bin = await req("/r2-bin/pkg.tar.gz");
    check("GET /r2-bin/pkg.tar.gz (R2 binary + metadata + ETag)", rR2Bin.ms, () => {
      assert.equal(rR2Bin.status, 200);
      assert.equal(rR2Bin.headers.get("content-type"), "application/gzip");
      assert.ok(rR2Bin.headers.get("etag"), "R2 response must include ETag");
      assert.deepEqual(rR2Bin.buf, sampleBin);
    });

    const rR2Head = await req("/r2-bin/pkg.tar.gz", { method: "HEAD" });
    check("HEAD /r2-bin/pkg.tar.gz (empty body + Content-Length)", rR2Head.ms, () => {
      assert.equal(rR2Head.status, 200);
      assert.equal(rR2Head.buf.length, 0);
      assert.equal(rR2Head.headers.get("content-length"), "256");
    });

    // 10. CF_ACT_AI (50) binding arm stub
    const rAi = await req("/ai");
    check("GET /ai (CF_ACT_AI 50 binding stub)", rAi.ms, () => {
      assert.equal(rAi.status, 200);
      assert.deepEqual(JSON.parse(rAi.text), {
        ok: true,
        stub: "local-ai",
        model: "@cf/meta/llama-3",
        input: { prompt: "ping" },
      });
    });

    // 11. Local mock upstream HTTP server for multi-step async proxy + concurrency tests
    const upPayloadOk = new Uint8Array(4096);
    for (let i = 0; i < upPayloadOk.length; i++) upPayloadOk[i] = (i * 29 + 3) & 255;
    const upPayloadBg = new Uint8Array(2048);
    for (let i = 0; i < upPayloadBg.length; i++) upPayloadBg[i] = (i * 53 + 11) & 255;
    const upPayloadA = new Uint8Array(8192).fill(0xAA);
    const upPayloadB = new Uint8Array(8192).fill(0x55);
    let hitsOk = 0, seenAuth = "";

    const mockServer = http.createServer((mreq, mres) => {
      if (mreq.url === "/ok") {
        hitsOk += 1;
        seenAuth = mreq.headers["authorization"] || "";
        mres.writeHead(200, { "content-type": "application/octet-stream", etag: '"up-ok"' });
        mres.end(Buffer.from(upPayloadOk));
      } else if (mreq.url === "/ok-bg") {
        mres.writeHead(200, { "content-type": "application/octet-stream" });
        mres.end(Buffer.from(upPayloadBg));
      } else if (mreq.url === "/err500") {
        mres.writeHead(500, { "content-type": "text/plain" });
        mres.end("upstream boom");
      } else if (mreq.url === "/slow-a") {
        setTimeout(() => { mres.writeHead(200); mres.end(Buffer.from(upPayloadA)); }, 60);
      } else if (mreq.url === "/slow-b") {
        setTimeout(() => { mres.writeHead(200); mres.end(Buffer.from(upPayloadB)); }, 25);
      } else {
        mres.writeHead(404); mres.end("no");
      }
    });
    await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
    const upPort = mockServer.address().port;
    const upBase = `http://127.0.0.1:${upPort}`;

    try {
      // 16. R2 miss -> upstream fetch (with Authorization passthrough) -> R2 put -> 200
      const rProxyMiss = await req(
        `/proxy/mod-a.tgz?upstream=${encodeURIComponent(upBase + "/ok")}`,
        { headers: { Authorization: "Bearer test-direct-tok" } }
      );
      check("GET /proxy/mod-a.tgz (R2 miss -> upstream -> R2 put -> 200)", rProxyMiss.ms, () => {
        assert.equal(rProxyMiss.status, 200);
        assert.equal(rProxyMiss.headers.get("x-cache"), "MISS");
        assert.equal(hitsOk, 1);
        assert.equal(seenAuth, "Bearer test-direct-tok");
        assert.deepEqual(rProxyMiss.buf, upPayloadOk);
      });

      // 17. Second request hits R2 directly (0 upstream hits)
      const rProxyHit = await req(`/proxy/mod-a.tgz?upstream=${encodeURIComponent(upBase + "/ok")}`);
      check("GET /proxy/mod-a.tgz (2nd req R2 HIT, 0 upstream calls)", rProxyHit.ms, () => {
        assert.equal(rProxyHit.status, 200);
        assert.equal(rProxyHit.headers.get("x-cache"), "HIT");
        assert.equal(hitsOk, 1, "upstream must not be hit on R2 cache HIT");
        assert.deepEqual(rProxyHit.buf, upPayloadOk);
      });

      // 18. Upstream 500 -> 502 Bad Gateway
      const rUp500 = await req(`/proxy/mod-err.tgz?upstream=${encodeURIComponent(upBase + "/err500")}`);
      check("GET /proxy/mod-err.tgz (upstream 500 -> 502)", rUp500.ms, () => {
        assert.equal(rUp500.status, 502);
        assert.equal(rUp500.headers.get("x-upstream-status"), "500");
      });

      // 19. Direct binary R2 PUT from request body + verify via GET
      const putPayload = new Uint8Array(512);
      for (let i = 0; i < 512; i++) putPayload[i] = (255 - (i & 255));
      const rR2Put = await req("/r2-put/direct.bin", { method: "PUT", body: putPayload });
      const rR2GetDirect = await req("/r2-bin/direct.bin");
      check("PUT /r2-put/direct.bin + GET verify (binary R2 put)", rR2Put.ms, () => {
        assert.equal(rR2Put.status, 200);
        assert.equal(JSON.parse(rR2Put.text).size, 512);
        assert.equal(rR2GetDirect.status, 200);
        assert.deepEqual(rR2GetDirect.buf, putPayload);
      });

      // 20. Direct binary KV PUT from request body + verify via GET
      const rKvPut = await req("/kv-put/direct.bin", { method: "PUT", body: putPayload });
      const rKvGetDirect = await req("/kv-bin/direct.bin");
      check("PUT /kv-put/direct.bin + GET verify (binary KV put)", rKvPut.ms, () => {
        assert.equal(rKvPut.status, 200);
        assert.equal(JSON.parse(rKvPut.text).size, 512);
        assert.equal(rKvGetDirect.status, 200);
        assert.deepEqual(rKvGetDirect.buf, putPayload);
      });

      // 21. Byte-range R2 GET -> 206 Partial Content + Content-Range
      const rRange = await req("/r2-range/direct.bin?off=10&len=32");
      check("GET /r2-range/direct.bin?off=10&len=32 (206 Partial Content)", rRange.ms, () => {
        assert.equal(rRange.status, 206);
        assert.equal(rRange.headers.get("content-range"), "bytes 10-41/512");
        assert.deepEqual(rRange.buf, putPayload.slice(10, 42));
      });

      // 22. ctx.waitUntil background R2 write completes after 200 response
      const rBg = await req(`/proxy/mod-bg.tgz?upstream=${encodeURIComponent(upBase + "/ok-bg")}&bg=1`);
      // Allow background waitUntil R2 put promise to settle in local workerd
      await new Promise((r) => setTimeout(r, 80));
      const rBgVerify = await req("/r2-bin/mod-bg.tgz");
      check("GET /proxy/mod-bg.tgz?bg=1 (waitUntil background R2 write)", rBg.ms, () => {
        assert.equal(rBg.status, 200);
        assert.equal(rBg.headers.get("x-cache"), "MISS-BG");
        assert.deepEqual(rBg.buf, upPayloadBg);
        assert.equal(rBgVerify.status, 200);
        assert.deepEqual(rBgVerify.buf, upPayloadBg);
      });

      // 23. Concurrent isolation: 2 requests genuinely in flight simultaneously (60ms vs 25ms)
      const tConc = performance.now();
      const [rA, rB] = await Promise.all([
        req(`/proxy/conc-a.bin?upstream=${encodeURIComponent(upBase + "/slow-a")}`),
        req(`/proxy/conc-b.bin?upstream=${encodeURIComponent(upBase + "/slow-b")}`),
      ]);
      const concMs = performance.now() - tConc;
      const [rAVerify, rBVerify] = await Promise.all([
        req("/r2-bin/conc-a.bin"),
        req("/r2-bin/conc-b.bin"),
      ]);
      check("Concurrent 2-in-flight async proxy requests isolated", concMs, () => {
        assert.equal(rA.status, 200);
        assert.equal(rB.status, 200);
        assert.deepEqual(rA.buf, upPayloadA);
        assert.deepEqual(rB.buf, upPayloadB);
        assert.deepEqual(rAVerify.buf, upPayloadA);
        assert.deepEqual(rBVerify.buf, upPayloadB);
      });
    } finally {
      mockServer.close();
    }

    console.log(`OK proxy_caps workerd tests: ${passed}/23 passed`);
  } finally {
    await mf.dispose();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
