#!/usr/bin/env node
/**
 * Real Miniflare / workerd test suite for `sites/ultra-pkg-proxy/` (RFD0039 Track T6).
 *
 * Exercises:
 *   - All 12+ RFD0039 §4.2 endpoints (std, ultralang/cf, github/gitlab/codeberg,
 *     @v/list, @latest, .info, .ultra.json, .tar.gz, .zip, /blobs/sha256, /index,
 *     /releases/<ver>/<asset>, /pkg/_staging/*)
 *   - Case-escaping (!a <-> A) & path validation
 *   - Canonical USTAR .tar.gz + .zip normalization, include/exclude globs & h1: dirhash
 *   - L1 (caches.default) HIT, L2 (R2) HIT, L3 (origin) MISS, single-flight coalescing
 *   - Write-once R2 immutability (`onlyIf: { etagDoesNotMatch: "*" }`)
 *   - KV takedown denylist (410 Gone) without mutating unaffected R2 objects
 *   - Negative 404 caching (60s)
 *   - SSRF host/IP/port/scheme/redirect blocking, redirect hop cap (>3)
 *   - Malicious tarballs (symlink, hardlink, .., absolute path) & archive bomb caps
 *     (>16 MiB compressed, >64 MiB unpacked, >10k files, >64 KiB ultra.json)
 *   - Per-IP rate limits (20/min cold misses, 600/min cache hits)
 *   - Live workerd latency measurement (L3 miss vs L2 R2 hit vs L1 edge hit) + bundle size
 *
 * Usage:
 *   node sites/ultra-pkg-proxy/test/proxy.test.mjs
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

import { escapeModulePath, unescapeModulePath } from "../src/encoding.mjs";
import { validateOriginUrl } from "../src/ssrf.mjs";
import {
  computeDirHashH1,
  gzipDeterministic,
  normalizePackageArchive,
  packCanonicalTar,
  parseTarStrict,
} from "../src/archive.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROXY_DIR = path.resolve(HERE, "..");
const SRC_DIR = path.join(PROXY_DIR, "src");

const enc = new TextEncoder();

// --- Locate Miniflare (bundled with wrangler or local node_modules) ---
async function tryLoadMiniflare() {
  const candidates = [
    path.join(PROXY_DIR, "node_modules/miniflare/dist/src/index.js"),
  ];
  try {
    const wranglerBin = execFileSync("which", ["wrangler"], { encoding: "utf8" }).trim();
    if (wranglerBin) {
      const real = fs.realpathSync(wranglerBin);
      candidates.push(path.resolve(path.dirname(real), "../node_modules/miniflare/dist/src/index.js"));
    }
  } catch {
    // ignore
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return await import(pathToFileURL(c).href);
    }
  }
  return null;
}

// Only the sequential fixed-window test supplies a time. Keep the override
// inside the harness (including workerd's separate isolate) and restore it
// before other cases, even if a request fails.
async function withTestClock(request, run) {
  const ms = request.headers.get("X-Test-Now");
  if (ms === null) return run();
  const now = Date.now;
  try {
    Date.now = () => Number(ms);
    return await run();
  } finally {
    Date.now = now;
  }
}

// --- Offline in-memory Cloudflare runtime harness (R2 write-once, KV, caches.default) ---
// Used on offline CI runners where workerd/miniflare is unavailable; runs real JS & Wasm bundles.
async function createOfflineRuntime({ engine, wasmBytes, mockOriginHandler }) {
  const r2Store = new Map();
  const kvDeny = new Map();
  const kvRate = new Map();
  const l1Cache = new Map();

  const PKG_CACHE = {
    async get(key) {
      const e = r2Store.get(key);
      if (!e) return null;
      return {
        key,
        httpMetadata: e.httpMetadata,
        customMetadata: e.customMetadata,
        async arrayBuffer() {
          return e.bytes.buffer.slice(e.bytes.byteOffset, e.bytes.byteOffset + e.bytes.byteLength);
        },
        async text() {
          return new TextDecoder().decode(e.bytes);
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(e.bytes));
        },
      };
    },
    async put(key, value, opts = {}) {
      if (opts?.onlyIf?.etagDoesNotMatch === "*" && r2Store.has(key)) {
        return null;
      }
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : typeof value === "string"
            ? new TextEncoder().encode(value)
            : new Uint8Array(value);
      r2Store.set(key, {
        bytes,
        httpMetadata: opts.httpMetadata || {},
        customMetadata: opts.customMetadata || {},
      });
      return { key };
    },
    async delete(key) {
      r2Store.delete(key);
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const objects = [];
      for (const k of [...r2Store.keys()].sort()) {
        if (k.startsWith(prefix)) {
          objects.push({ key: k });
          if (objects.length >= limit) break;
        }
      }
      return { objects, truncated: false };
    },
  };

  const makeKv = (map) => ({
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async put(k, v) {
      map.set(k, String(v));
    },
    async delete(k) {
      map.delete(k);
    },
  });

  const env = { PKG_CACHE, DENYLIST: makeKv(kvDeny), RATE_LIMIT: makeKv(kvRate), PROXY_MODE: "test" };

  // Install globalThis.caches.default shim for the duration of this runtime
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const key = typeof req === "string" ? req : req.url;
        const entry = l1Cache.get(key);
        if (!entry) return undefined;
        return new Response(entry.body ? new Uint8Array(entry.body) : null, {
          status: entry.status,
          headers: new Headers(entry.headers),
        });
      },
      async put(req, resp) {
        const key = typeof req === "string" ? req : req.url;
        const body = new Uint8Array(await resp.arrayBuffer());
        l1Cache.set(key, { status: resp.status, headers: [...resp.headers.entries()], body });
      },
    },
  };

  let handleRequest;
  if (engine === "ultra") {
    globalThis.__ULTRA_TEST_WASM_MOD__ = new WebAssembly.Module(wasmBytes);
    const src = fs
      .readFileSync(path.join(SRC_DIR, "worker_ultra.mjs"), "utf8")
      .replace('import wasmMod from "./proxy_core.wasm";', "const wasmMod = globalThis.__ULTRA_TEST_WASM_MOD__;");
    const dataUrl = `data:text/javascript;base64,${Buffer.from(src, "utf8").toString("base64")}`;
    const mod = await import(dataUrl);
    handleRequest = mod.handleRequest;
  } else {
    const mod = await import(pathToFileURL(path.join(SRC_DIR, "index.mjs")).href + `?t=${Date.now()}`);
    handleRequest = mod.handleRequest;
  }

  const fetchImpl = async (url, init) => mockOriginHandler(new Request(url, init));

  return {
    async dispatchFetch(url, init = {}) {
      const pending = [];
      const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p)) };
      const request = new Request(url, init);
      const resp = await withTestClock(request, () => handleRequest(request, env, ctx, { fetchImpl }));
      if (pending.length > 0) await Promise.all(pending);
      return resp;
    },
    async getBindings() {
      return env;
    },
    async purgeCache() {
      l1Cache.clear();
    },
    async dispose() {
      globalThis.caches = prevCaches;
      delete globalThis.__ULTRA_TEST_WASM_MOD__;
    },
  };
}

// --- Test tarball builders (using Node zlib for independent verification) ---
function buildTarHeader(name, size, typeFlag = "0", linkName = "") {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  hdr.write("0000644\0", 100, 8, "ascii");
  hdr.write("0000000\0", 108, 8, "ascii");
  hdr.write("0000000\0", 116, 8, "ascii");
  hdr.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  hdr.write("14567012345\0", 136, 12, "ascii"); // intentionally non-zero mtime to test normalization
  hdr.fill(0x20, 148, 156);
  hdr[156] = typeFlag.charCodeAt(0);
  if (linkName) {
    hdr.write(linkName, 157, Math.min(100, Buffer.byteLength(linkName)), "utf8");
  }
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return hdr;
}

function makeTarGz(entries) {
  const parts = [];
  for (const e of entries) {
    const data = e.data ? Buffer.from(e.data) : Buffer.alloc(0);
    parts.push(buildTarHeader(e.name, data.length, e.typeFlag || "0", e.linkName || ""));
    if (data.length > 0) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts));
}

function nodeSha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function nodeDirHashH1(filesMap) {
  const keys = Object.keys(filesMap).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let manifest = "";
  for (const k of keys) {
    const h = nodeSha256Hex(Buffer.from(filesMap[k]));
    manifest += `${h}  ${k}\n`;
  }
  return "h1:" + crypto.createHash("sha256").update(manifest, "utf8").digest("base64");
}

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

// --- Test harness ---
let passed = 0;
let failed = 0;
const failures = [];

async function runTest(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name} (${(performance.now() - t0).toFixed(1)} ms)`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.error(`  FAIL  ${name}: ${err?.stack || err}`);
  }
}

async function runEngineSuite({ engine, mfLib, wasmBytes, offlineNode }) {
  passed = 0;
  failed = 0;
  failures.length = 0;

  let totalSourceBytes = 0;
  let bundleSummary = "";
  const workerModules = [];

  if (engine === "ultra") {
    const shimSrc = fs.readFileSync(path.join(SRC_DIR, "worker_ultra.mjs"), "utf8");
    const shimBytes = Buffer.byteLength(shimSrc, "utf8");
    totalSourceBytes = wasmBytes.byteLength + shimBytes;
    bundleSummary = `proxy_core.wasm=${wasmBytes.byteLength} B + index.mjs=${shimBytes} B (total=${totalSourceBytes} B)`;
    workerModules.push({ type: "ESModule", path: "index.mjs", contents: shimSrc });
    workerModules.push({ type: "CompiledWasm", path: "proxy_core.wasm", contents: wasmBytes });
  } else {
    const JS_MODULES = ["index.mjs", "encoding.mjs", "ssrf.mjs", "archive.mjs", "origin.mjs"];
    for (const f of JS_MODULES) {
      const contents = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
      totalSourceBytes += Buffer.byteLength(contents, "utf8");
      workerModules.push({ type: "ESModule", path: f, contents });
    }
    bundleSummary = `${totalSourceBytes} B (${JS_MODULES.length} ESM modules)`;
  }

  // --- Mock origin state ---
  const originHits = new Map();
  let mutateJsonrpcV120 = false;
  let unsafeOriginFetched = false;

  const jsonrpcManifest = JSON.stringify(
    {
      name: "github.com/acme/jsonrpc",
      version: "v1.2.0",
      requires: {},
      include: ["ultra.json", "lib.ultra", "src/**/*.ultra"],
      exclude: ["**/*_test.ultra"],
    },
    null,
    2
  );

  const jsonrpcV120Orig = makeTarGz([
    { name: "jsonrpc-1.2.0/ultra.json", data: jsonrpcManifest },
    { name: "jsonrpc-1.2.0/lib.ultra", data: "fn rpc_ok () -> i64 effects(pure)\n  return 1\nend\n" },
    { name: "jsonrpc-1.2.0/src/wire.ultra", data: "fn wire_v () -> i64 effects(pure)\n  return 2\nend\n" },
    { name: "jsonrpc-1.2.0/src/wire_test.ultra", data: "test ignored\n  assert 1\nend\n" },
    { name: "jsonrpc-1.2.0/.git/HEAD", data: "ref: refs/heads/main\n" },
    { name: "jsonrpc-1.2.0/README.txt", data: "excluded by include glob\n" },
  ]);

  const jsonrpcV120Tampered = makeTarGz([
    { name: "jsonrpc-1.2.0/ultra.json", data: jsonrpcManifest },
    { name: "jsonrpc-1.2.0/lib.ultra", data: "fn rpc_ok () -> i64 effects(pure)\n  return 999\nend\n" },
  ]);

  const jsonrpcV110 = makeTarGz([
    { name: "jsonrpc-1.1.0/lib.ultra", data: "fn rpc_ok () -> i64 effects(pure)\n  return 110\nend\n" },
  ]);

  const stdV091 = makeTarGz([
    {
      name: "std-v0.91/ultra.json",
      data: JSON.stringify({ name: "std", version: "0.91", stdlib: true, requires: {} }),
    },
    { name: "std-v0.91/std/math.ultra", data: "fn abs_i64 (x:i64) -> i64 effects(pure)\n  if x < 0 then 0 - x else x end\nend\n" },
  ]);

  const cfV091 = makeTarGz([
    {
      name: "ultralang-cf-v0.91/ultra.json",
      data: JSON.stringify({ name: "ultralang/cf", version: "0.91", requires: {} }),
    },
    { name: "ultralang-cf-v0.91/lib.ultra", data: "fn cf_ok () -> i64 effects(pure)\n  return 200\nend\n" },
  ]);

  const upperCasePkg = makeTarGz([
    { name: "MyPkg-v1.0.0/lib.ultra", data: "fn camel () -> i64 effects(pure)\n  return 42\nend\n" },
  ]);

  const gitlabPkg = makeTarGz([
    { name: "codec-v0.3.0/lib.ultra", data: "fn gl () -> i64 effects(pure)\n  return 3\nend\n" },
  ]);

  const codebergPkg = makeTarGz([
    { name: "csvx-v0.4.1/lib.ultra", data: "fn cb () -> i64 effects(pure)\n  return 4\nend\n" },
  ]);

  const coalescePkg = makeTarGz([
    { name: "coal-v1.0.0/lib.ultra", data: "fn coal () -> i64 effects(pure)\n  return 7\nend\n" },
  ]);

  const releaseTarBytes = Buffer.from("FAKE-ULTRALANG-V091-LINUX-X86_64-BINARY-ARCHIVE");
  const releaseSumsBytes = Buffer.from(`${nodeSha256Hex(releaseTarBytes)}  ultralang-linux-x86_64.tar.gz\n`);

  // Malicious & oversized fixtures
  const symlinkTarGz = makeTarGz([
    { name: "evil-1.0.0/link", typeFlag: "2", linkName: "/etc/passwd" },
  ]);
  const hardlinkTarGz = makeTarGz([
    { name: "evil-1.0.0/hlink", typeFlag: "1", linkName: "lib.ultra" },
  ]);
  const traversalTarGz = makeTarGz([
    { name: "evil-1.0.0/../../etc/passwd", data: "root:x:0:0" },
  ]);
  const absPathTarGz = makeTarGz([
    { name: "/etc/passwd", data: "root:x:0:0" },
  ]);
  const hugeManifestTarGz = makeTarGz([
    { name: "bigm-1.0.0/ultra.json", data: `{"pad":"${"x".repeat(70 * 1024)}"}` },
  ]);
  // > 64 MiB zero-filled gzip bomb (compresses to ~66 KiB!)
  const bombZeroTar = Buffer.alloc(65 * 1024 * 1024, 0);
  const gzipBombBytes = zlib.gzipSync(bombZeroTar);

  // > 10,000 tiny files tarball (10,005 zero-byte files, compresses very small)
  const manyFileHeaders = [];
  for (let i = 0; i < 10_005; i++) {
    manyFileHeaders.push(buildTarHeader(`many-1.0.0/f${i}.ultra`, 0, "0"));
  }
  manyFileHeaders.push(Buffer.alloc(1024, 0));
  const manyFilesTarGz = zlib.gzipSync(Buffer.concat(manyFileHeaders));

  // Local mock origin handler injected into real workerd via Miniflare outboundService
  const mockOriginHandler = async (request) => {
    const url = request.url;
    originHits.set(url, (originHits.get(url) || 0) + 1);

    // Flag if an internal/private URL ever slipped past SSRF guard
    if (
      url.includes("127.0.0.1") ||
      url.includes("169.254.169.254") ||
      url.includes("localhost") ||
      url.includes(".internal") ||
      url.startsWith("http://")
    ) {
      unsafeOriginFetched = true;
      return new Response("SHOULD NEVER BE REACHED", { status: 200 });
    }

    // Tag & release lists
    if (url === "https://api.github.com/repos/acme/jsonrpc/tags?per_page=100") {
      return Response.json([{ name: "v1.2.0" }, { name: "v1.1.0" }, { name: "v2.0.0-alpha.1" }]);
    }
    if (url === "https://api.github.com/repos/leostera/ultralang/releases?per_page=100") {
      return Response.json([{ tag_name: "v0.91", draft: false }, { tag_name: "v0.90", draft: false }]);
    }
    if (url === "https://api.github.com/repos/acme/missing/tags?per_page=100") {
      return new Response("Not Found", { status: 404 });
    }

    // Archives
    if (url === "https://github.com/acme/jsonrpc/archive/refs/tags/v1.2.0.tar.gz") {
      return new Response(mutateJsonrpcV120 ? jsonrpcV120Tampered : jsonrpcV120Orig, {
        status: 200,
        headers: { "Content-Type": "application/gzip" },
      });
    }
    if (url === "https://github.com/acme/jsonrpc/archive/refs/tags/v1.1.0.tar.gz") {
      return new Response(jsonrpcV110, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://github.com/leostera/ultralang/releases/download/v0.91/ultralang-std-v0.91.tar.gz") {
      return new Response(stdV091, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://github.com/leostera/ultralang/releases/download/v0.91/ultralang-cf-v0.91.tar.gz") {
      return new Response(cfV091, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://github.com/Acme/MyPkg/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(upperCasePkg, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://gitlab.com/team/codec/-/archive/v0.3.0/codec-v0.3.0.tar.gz") {
      return new Response(gitlabPkg, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://codeberg.org/dev/csvx/archive/v0.4.1.tar.gz") {
      return new Response(codebergPkg, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://github.com/acme/coal/archive/refs/tags/v1.0.0.tar.gz") {
      // Small delay so concurrent requests truly overlap inside single-flight map
      await new Promise((r) => setTimeout(r, 40));
      return new Response(coalescePkg, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://github.com/leostera/ultralang/releases/download/v0.91/ultralang-linux-x86_64.tar.gz") {
      return new Response(releaseTarBytes, { status: 200, headers: { "Content-Type": "application/gzip" } });
    }
    if (url === "https://github.com/leostera/ultralang/releases/download/v0.91/SHA256SUMS.txt") {
      return new Response(releaseSumsBytes, { status: 200, headers: { "Content-Type": "text/plain" } });
    }

    // Redirect tests
    if (url === "https://github.com/acme/redir-ssrf/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data" } });
    }
    if (url === "https://github.com/acme/redir-http/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(null, { status: 302, headers: { Location: "http://github.com/downgrade.tar.gz" } });
    }
    if (url === "https://github.com/acme/redir-loop/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(null, { status: 302, headers: { Location: "https://github.com/acme/redir-loop/archive/refs/tags/v1.0.0.tar.gz" } });
    }

    // Malicious / oversized tarballs
    if (url === "https://github.com/acme/symlink/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(symlinkTarGz, { status: 200 });
    }
    if (url === "https://github.com/acme/hardlink/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(hardlinkTarGz, { status: 200 });
    }
    if (url === "https://github.com/acme/traversal/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(traversalTarGz, { status: 200 });
    }
    if (url === "https://github.com/acme/abspath/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(absPathTarGz, { status: 200 });
    }
    if (url === "https://github.com/acme/bigmanifest/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(hugeManifestTarGz, { status: 200 });
    }
    if (url === "https://github.com/acme/bomb/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(gzipBombBytes, { status: 200 });
    }
    if (url === "https://github.com/acme/manyfiles/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response(manyFilesTarGz, { status: 200 });
    }
    if (url === "https://github.com/acme/oversized/archive/refs/tags/v1.0.0.tar.gz") {
      return new Response("too big", {
        status: 200,
        headers: { "Content-Length": String(17 * 1024 * 1024) },
      });
    }

    // Dynamic cold-miss targets for rate-limit testing
    if (/^https:\/\/github\.com\/rltest\/pkg\d+\/archive\/refs\/tags\/v1\.0\.0\.tar\.gz$/.test(url)) {
      return new Response(coalescePkg, { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  };

  const useWorkerd = !offlineNode && mfLib !== null;
  const runtimeLabel = useWorkerd ? "workerd/Miniflare" : "offline-node";
  const tmpPersist = useWorkerd ? fs.mkdtempSync(path.join(os.tmpdir(), "ultra-pkg-proxy-mf-")) : null;
  let mf;
  if (useWorkerd) {
    const { Miniflare, convertV4MiniflareOptions } = mfLib;
    const mfOpts = convertV4MiniflareOptions({
      modules: [
        {
          type: "ESModule",
          path: "test-entry.mjs",
          contents: `import worker from "./index.mjs";
            ${withTestClock}
            export default {
              fetch(req, env, ctx) {
                return withTestClock(req, () => worker.fetch(req, env, ctx));
              }
            };`,
        },
        ...workerModules,
      ],
      compatibilityDate: "2026-04-01",
      cf: false,
      defaultPersistRoot: tmpPersist,
      cache: true,
      cachePersist: false,
      r2Persist: false,
      kvPersist: false,
      r2Buckets: { PKG_CACHE: "ultra-pkg-cache" },
      kvNamespaces: { DENYLIST: "ultra-pkg-denylist", RATE_LIMIT: "ultra-pkg-rate-limit" },
      outboundService: mockOriginHandler,
    });
    mfOpts.resourceTmpPath = tmpPersist;
    mfOpts.resourcePersistencePath = tmpPersist;
    mfOpts.isolatedResourcePersistencePath = tmpPersist;
    mf = new Miniflare(mfOpts);
  } else {
    mf = await createOfflineRuntime({ engine, wasmBytes, mockOriginHandler });
  }

  const req = (urlPath, { ip = "198.51.100.1", method = "GET", headers = {} } = {}) =>
    mf.dispatchFetch(`https://ultra.leostera.dev${urlPath}`, {
      method,
      headers: { "CF-Connecting-IP": ip, ...headers },
    });

  console.log(`=== UltraLang Package Proxy (engine=${engine}, runtime=${runtimeLabel}) ===`);

  try {
    const bindings = await mf.getBindings();

    // 1. Unit tests for case-escaping & SSRF validator
    await runTest("case-escaping (!a <-> A) & path validation", async () => {
      assert.equal(escapeModulePath("github.com/Acme/FooBar"), "github.com/!acme/!foo!bar");
      assert.deepEqual(unescapeModulePath("github.com/!acme/!foo!bar"), { ok: true, value: "github.com/Acme/FooBar" });
      assert.equal(unescapeModulePath("github.com/Acme/Foo").ok, false);
      assert.equal(unescapeModulePath("github.com/!1foo").ok, false);
      assert.equal(unescapeModulePath("github.com/!Afoo").ok, false);
      assert.equal(unescapeModulePath("github.com/foo!").ok, false);

      const badUpper = await req("/pkg/github.com/Acme/MyPkg/@v/list");
      assert.equal(badUpper.status, 400);
      const badEscape = await req("/pkg/github.com/!1acme/pkg/@v/list");
      assert.equal(badEscape.status, 400);
      const badMethod = await req("/pkg/std/@v/v0.91.tar.gz", { method: "POST" });
      assert.equal(badMethod.status, 405);
    });

    await runTest("SSRF URL validator blocks IPs, localhost, .internal, non-HTTPS, non-443", async () => {
      const blocked = [
        "http://github.com/acme/foo.tar.gz",
        "https://github.com:8443/acme/foo.tar.gz",
        "https://user:pass@github.com/acme/foo.tar.gz",
        "https://127.0.0.1/a.tar.gz",
        "https://10.0.0.1/a.tar.gz",
        "https://169.254.169.254/latest/meta-data",
        "https://0x7f000001/a.tar.gz",
        "https://2130706433/a.tar.gz",
        "https://[::1]/a.tar.gz",
        "https://[fc00::1]/a.tar.gz",
        "https://localhost/a.tar.gz",
        "https://sub.localhost/a.tar.gz",
        "https://metadata.google.internal/a.tar.gz",
        "https://myhost.local/a.tar.gz",
        "https://intranet/a.tar.gz",
      ];
      for (const u of blocked) {
        const r = validateOriginUrl(u);
        assert.equal(r.ok, false, `expected SSRF block for ${u}`);
      }
      assert.equal(validateOriginUrl("https://github.com/acme/foo/archive/v1.0.0.tar.gz").ok, true);
      assert.equal(validateOriginUrl("https://github.com:443/acme/foo/archive/v1.0.0.tar.gz").ok, true);

      // End-to-end Worker SSRF requests via malicious module hosts
      for (const p of [
        "/pkg/127.0.0.1/a/b/@v/v1.0.0.tar.gz",
        "/pkg/169.254.169.254/a/b/@v/v1.0.0.tar.gz",
        "/pkg/api.internal/a/b/@v/v1.0.0.tar.gz",
        "/pkg/printer.local/a/b/@v/v1.0.0.tar.gz",
      ]) {
        const res = await req(p, { ip: "198.51.100.2" });
        assert.equal(res.status, 403, `expected 403 for SSRF path ${p}, got ${res.status}`);
      }
      assert.equal(unsafeOriginFetched, false);
    });

    // 2. Third-party GitHub module happy path + normalization + h1: + ETag + 304 + ZIP + blobs
    let jsonrpcTarSha = "";
    let jsonrpcH1 = "";
    let jsonrpcTarBytes = null;

    await runTest("GET /pkg/<mod>/@v/{info,ultra.json,tar.gz,zip} + canonical normalization + h1: + 304", async () => {
      const rTar = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz", { ip: "198.51.100.10" });
      assert.equal(rTar.status, 200);
      assert.equal(rTar.headers.get("Content-Type"), "application/gzip");
      assert.equal(rTar.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      assert.equal(rTar.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(rTar.headers.get("X-Ultra-Cache"), "MISS");

      jsonrpcTarBytes = new Uint8Array(await rTar.arrayBuffer());
      jsonrpcTarSha = nodeSha256Hex(jsonrpcTarBytes);
      assert.equal(rTar.headers.get("X-Ultra-Sha256"), jsonrpcTarSha);
      assert.equal(rTar.headers.get("ETag"), `"sha256:${jsonrpcTarSha}"`);

      // Independently compute expected h1: over normalized files (excluding *_test.ultra, .git/, README.txt)
      const expectedH1 = nodeDirHashH1({
        "lib.ultra": "fn rpc_ok () -> i64 effects(pure)\n  return 1\nend\n",
        "src/wire.ultra": "fn wire_v () -> i64 effects(pure)\n  return 2\nend\n",
        "ultra.json": jsonrpcManifest,
      });
      jsonrpcH1 = rTar.headers.get("X-Ultra-DirHash");
      assert.equal(jsonrpcH1, expectedH1);

      // Verify canonical tarball unpacks cleanly rooted at <mod>@<ver>/ with mtime=0 & filtered entries
      const unpacked = zlib.gunzipSync(jsonrpcTarBytes);
      const parsed = parseTarStrict(new Uint8Array(unpacked));
      assert.equal(parsed.ok, true);
      assert.deepEqual(
        parsed.entries.map((e) => e.path),
        [
          "github.com/acme/jsonrpc@v1.2.0/lib.ultra",
          "github.com/acme/jsonrpc@v1.2.0/src/wire.ultra",
          "github.com/acme/jsonrpc@v1.2.0/ultra.json",
        ]
      );

      // .info (should hit R2 L2 without another origin call)
      const originBefore = originHits.get("https://github.com/acme/jsonrpc/archive/refs/tags/v1.2.0.tar.gz");
      assert.equal(originBefore, 1);

      const rInfo = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.info", { ip: "198.51.100.10" });
      assert.equal(rInfo.status, 200);
      assert.equal(rInfo.headers.get("X-Ultra-Cache"), "HIT-L2");
      const info = await rInfo.json();
      assert.equal(info.version, "v1.2.0");
      assert.equal(info.h1, expectedH1);
      assert.equal(info.tar_sha256, jsonrpcTarSha);
      assert.equal(info.origin, "https://github.com/acme/jsonrpc");

      // .ultra.json
      const rMan = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.ultra.json", { ip: "198.51.100.10" });
      assert.equal(rMan.status, 200);
      assert.equal(rMan.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      const man = await rMan.json();
      assert.equal(man.name, "github.com/acme/jsonrpc");

      // .zip (verify PK local header + EOCD signature)
      const rZip = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.zip", { ip: "198.51.100.10" });
      assert.equal(rZip.status, 200);
      assert.equal(rZip.headers.get("Content-Type"), "application/zip");
      const zipBuf = Buffer.from(await rZip.arrayBuffer());
      assert.equal(zipBuf.readUInt32LE(0), 0x04034b50); // PK\x03\x04
      assert.equal(zipBuf.readUInt32LE(zipBuf.length - 22), 0x06054b50); // EOCD

      // If-None-Match -> 304 Not Modified
      const r304 = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz", {
        ip: "198.51.100.10",
        headers: { "If-None-Match": `"sha256:${jsonrpcTarSha}"` },
      });
      assert.equal(r304.status, 304);

      // HEAD -> 200 with empty body
      const rHead = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz", {
        ip: "198.51.100.10",
        method: "HEAD",
      });
      assert.equal(rHead.status, 200);
      assert.equal((await rHead.arrayBuffer()).byteLength, 0);

      // Still only 1 origin fetch!
      assert.equal(originHits.get("https://github.com/acme/jsonrpc/archive/refs/tags/v1.2.0.tar.gz"), 1);
    });

    // 3. L1 cache hit + L2 cache hit + write-once R2 immutability
    await runTest("L1 edge HIT, L2 R2 HIT, and write-once R2 immutability against upstream tamper", async () => {
      // L1 hit
      const rL1 = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz", { ip: "198.51.100.10" });
      assert.equal(rL1.status, 200);
      assert.equal(rL1.headers.get("X-Ultra-Cache"), "HIT-L1");

      // Mutate upstream tarball + purge L1 cache -> MUST still serve original R2 write-once object!
      mutateJsonrpcV120 = true;
      await mf.purgeCache();

      const rL2 = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz", { ip: "198.51.100.10" });
      assert.equal(rL2.status, 200);
      assert.equal(rL2.headers.get("X-Ultra-Cache"), "HIT-L2");
      const gotBytes = new Uint8Array(await rL2.arrayBuffer());
      assert.equal(nodeSha256Hex(gotBytes), jsonrpcTarSha);

      // Direct write-once R2 check: attempting to overwrite existing key with onlyIf fails (returns null)
      const overwrite = await bindings.PKG_CACHE.put(
        "mod/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz",
        "tampered",
        { onlyIf: { etagDoesNotMatch: "*" } }
      );
      assert.equal(overwrite, null);
    });

    // 4. @v/list and @latest (mutable cache headers)
    await runTest("GET /pkg/<mod>/@v/list & /@latest (mutable 300s/600s SWR)", async () => {
      const rList = await req("/pkg/github.com/acme/jsonrpc/@v/list", { ip: "198.51.100.11" });
      assert.equal(rList.status, 200);
      assert.equal(rList.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600");
      assert.equal(await rList.text(), "v1.1.0\nv1.2.0\nv2.0.0-alpha.1\n");

      const rLatest = await req("/pkg/github.com/acme/jsonrpc/@latest", { ip: "198.51.100.11" });
      assert.equal(rLatest.status, 200);
      assert.equal(rLatest.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=600");
      const lat = await rLatest.json();
      assert.equal(lat.version, "v1.2.0"); // prefers highest stable over v2.0.0-alpha.1
      assert.equal(lat.h1, jsonrpcH1);
      assert.equal(lat.tar_sha256, jsonrpcTarSha);
    });

    // 5. std & ultralang/cf first-party endpoints
    await runTest("GET /pkg/std/@v/<vMAJOR.MINOR>.{tar.gz,ultra.json} & /pkg/ultralang/cf/@v/...", async () => {
      const rStd = await req("/pkg/std/@v/v0.91.tar.gz", { ip: "198.51.100.12" });
      assert.equal(rStd.status, 200);
      assert.equal(rStd.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      const rStdMan = await req("/pkg/std/@v/v0.91.ultra.json", { ip: "198.51.100.12" });
      assert.equal(rStdMan.status, 200);
      assert.equal((await rStdMan.json()).stdlib, true);

      // Patch std version rejected (three-part vMAJOR.MINOR.PATCH)
      const patchVer = `v0.91.${1}`;
      const rStdPatch = await req(`/pkg/std/@v/${patchVer}.tar.gz`, { ip: "198.51.100.12" });
      assert.equal(rStdPatch.status, 400);

      const rCf = await req("/pkg/ultralang/cf/@v/v0.91.tar.gz", { ip: "198.51.100.12" });
      assert.equal(rCf.status, 200);
      const rCfInfo = await req("/pkg/ultralang/cf/@v/v0.91.info", { ip: "198.51.100.12" });
      assert.equal((await rCfInfo.json()).version, "v0.91");
    });

    // 6. Case-escaped module + GitLab + Codeberg + synthetic ultra.json + /pkg/_staging/*
    await runTest("Case-escaped !a module, GitLab, Codeberg, synthetic ultra.json & /pkg/_staging/*", async () => {
      const rEsc = await req("/pkg/github.com/!acme/!my!pkg/@v/v1.0.0.info", { ip: "198.51.100.13" });
      assert.equal(rEsc.status, 200);
      assert.equal((await rEsc.json()).origin, "https://github.com/Acme/MyPkg");

      const rGl = await req("/pkg/gitlab.com/team/codec/@v/v0.3.0.tar.gz", { ip: "198.51.100.13" });
      assert.equal(rGl.status, 200);

      // Codeberg has no ultra.json -> proxy synthesizes canonical manifest
      const rCbMan = await req("/pkg/codeberg.org/dev/csvx/@v/v0.4.1.ultra.json", { ip: "198.51.100.13" });
      assert.equal(rCbMan.status, 200);
      assert.deepEqual(await rCbMan.json(), {
        name: "codeberg.org/dev/csvx",
        version: "v0.4.1",
        requires: {},
      });

      // Staging prefix parity
      const rStg = await req("/pkg/_staging/github.com/acme/jsonrpc/@v/v1.2.0.info", { ip: "198.51.100.13" });
      assert.equal(rStg.status, 200);
      assert.equal((await rStg.json()).tar_sha256, jsonrpcTarSha);
    });

    // 7. Blobs, /pkg/index, and /pkg/releases/<vMAJOR.MINOR>/<asset>
    await runTest("GET /pkg/blobs/sha256/<64-hex>, /pkg/index?since=..., /pkg/releases/<ver>/<asset>", async () => {
      const rBlob = await req(`/pkg/blobs/sha256/${jsonrpcTarSha}`, { ip: "198.51.100.14" });
      assert.equal(rBlob.status, 200);
      assert.equal(rBlob.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      assert.equal(nodeSha256Hex(new Uint8Array(await rBlob.arrayBuffer())), jsonrpcTarSha);

      const rBadBlob = await req("/pkg/blobs/sha256/not-hex", { ip: "198.51.100.14" });
      assert.equal(rBadBlob.status, 400);

      const rIdx = await req("/pkg/index?since=2020-01-01T00:00:00Z&limit=50", { ip: "198.51.100.14" });
      assert.equal(rIdx.status, 200);
      assert.equal(rIdx.headers.get("Content-Type"), "application/x-ndjson; charset=utf-8");
      const lines = (await rIdx.text()).trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(lines.some((r) => r.path === "github.com/acme/jsonrpc" && r.version === "v1.2.0"));
      assert.ok(lines.some((r) => r.path === "std" && r.version === "v0.91"));

      // Future `since` returns empty
      const rFuture = await req("/pkg/index?since=2099-01-01T00:00:00Z", { ip: "198.51.100.14" });
      assert.equal(rFuture.status, 200);
      assert.equal(await rFuture.text(), "");

      // Releases mirror
      const rRel = await req("/pkg/releases/v0.91/ultralang-linux-x86_64.tar.gz", { ip: "198.51.100.14" });
      assert.equal(rRel.status, 200);
      assert.equal(rRel.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      const relBytes = Buffer.from(await rRel.arrayBuffer());
      assert.deepEqual(relBytes, releaseTarBytes);

      const rSums = await req("/pkg/releases/v0.91/SHA256SUMS.txt", { ip: "198.51.100.14" });
      assert.equal(rSums.status, 200);
      assert.equal(await rSums.text(), releaseSumsBytes.toString("utf8"));

      // Patch release tag rejected (three-part vMAJOR.MINOR.PATCH)
      const badRelVer = `v0.91.${1}`;
      const rBadRel = await req(`/pkg/releases/${badRelVer}/SHA256SUMS.txt`, { ip: "198.51.100.14" });
      assert.equal(rBadRel.status, 400);
    });

    // 8. Single-flight coalescing on concurrent cold misses
    await runTest("Single-flight coalescing: 8 concurrent cold misses trigger 1 origin fetch", async () => {
      const coalUrl = "https://github.com/acme/coal/archive/refs/tags/v1.0.0.tar.gz";
      originHits.delete(coalUrl);
      const responses = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          req("/pkg/github.com/acme/coal/@v/v1.0.0.tar.gz", { ip: `198.51.100.${50 + i}` })
        )
      );
      for (const r of responses) {
        assert.equal(r.status, 200);
      }
      assert.equal(originHits.get(coalUrl), 1);
    });

    // 9. Negative 404 caching (60s)
    await runTest("Negative 404 caching (60s): second missing request avoids origin", async () => {
      const missUrl = "https://github.com/acme/missing/archive/refs/tags/v1.0.0.tar.gz";
      originHits.delete(missUrl);

      const r1 = await req("/pkg/github.com/acme/missing/@v/v1.0.0.tar.gz", { ip: "198.51.100.20" });
      assert.equal(r1.status, 404);
      assert.equal(r1.headers.get("Cache-Control"), "public, max-age=60");
      assert.equal(originHits.get(missUrl), 1);

      const r2 = await req("/pkg/github.com/acme/missing/@v/v1.0.0.tar.gz", { ip: "198.51.100.20" });
      assert.equal(r2.status, 404);
      assert.equal(r2.headers.get("X-Ultra-Cache"), "HIT-L1");
      assert.equal(originHits.get(missUrl), 1);
    });

    // 10. KV takedown denylist -> 410 Gone (without touching unaffected versions in R2)
    await runTest("KV takedown denylist returns 410 Gone without mutating unaffected versions", async () => {
      // Pre-populate v1.1.0 first
      const r110Before = await req("/pkg/github.com/acme/jsonrpc/@v/v1.1.0.tar.gz", { ip: "198.51.100.21" });
      assert.equal(r110Before.status, 200);

      // Denylist v1.2.0 only
      await bindings.DENYLIST.put("github.com/acme/jsonrpc@v1.2.0", "dmca");

      const rDenied = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz", { ip: "198.51.100.21" });
      assert.equal(rDenied.status, 410);
      const rBlobDenied = await req(`/pkg/blobs/sha256/${jsonrpcTarSha}`, { ip: "198.51.100.21" });
      assert.equal(rBlobDenied.status, 410);

      // v1.1.0 remains 200 OK!
      const r110After = await req("/pkg/github.com/acme/jsonrpc/@v/v1.1.0.tar.gz", { ip: "198.51.100.21" });
      assert.equal(r110After.status, 200);

      // Whole-module takedown
      await bindings.DENYLIST.put("github.com/evil/badpkg", "malware");
      assert.equal((await req("/pkg/github.com/evil/badpkg/@v/list", { ip: "198.51.100.21" })).status, 410);
      assert.equal((await req("/pkg/github.com/evil/badpkg/@latest", { ip: "198.51.100.21" })).status, 410);

      // Clean up v1.2.0 denylist entry for latency benchmark below
      await bindings.DENYLIST.delete("github.com/acme/jsonrpc@v1.2.0");
    });

    // 11. Redirect SSRF & redirect hop limit (>3)
    await runTest("Redirect SSRF (IP / HTTP downgrade) and >3 redirect hop cap blocked", async () => {
      const rSsrf = await req("/pkg/github.com/acme/redir-ssrf/@v/v1.0.0.tar.gz", { ip: "198.51.100.22" });
      assert.equal(rSsrf.status, 403);
      const rHttp = await req("/pkg/github.com/acme/redir-http/@v/v1.0.0.tar.gz", { ip: "198.51.100.22" });
      assert.equal(rHttp.status, 403);
      const rLoop = await req("/pkg/github.com/acme/redir-loop/@v/v1.0.0.tar.gz", { ip: "198.51.100.22" });
      assert.equal(rLoop.status, 502);
      assert.equal(unsafeOriginFetched, false);
    });

    // 12. Malicious tarballs & archive caps (16 MiB compressed, 64 MiB unpacked, 10k files, 64 KiB manifest)
    await runTest("Rejects symlinks, hardlinks, .. traversal, absolute paths, >64 KiB manifest, >16 MiB, >64 MiB bomb, >10k files", async () => {
      assert.equal((await req("/pkg/github.com/acme/symlink/@v/v1.0.0.tar.gz", { ip: "198.51.100.23" })).status, 422);
      assert.equal((await req("/pkg/github.com/acme/hardlink/@v/v1.0.0.tar.gz", { ip: "198.51.100.23" })).status, 422);
      assert.equal((await req("/pkg/github.com/acme/traversal/@v/v1.0.0.tar.gz", { ip: "198.51.100.23" })).status, 422);
      assert.equal((await req("/pkg/github.com/acme/abspath/@v/v1.0.0.tar.gz", { ip: "198.51.100.23" })).status, 422);
      assert.equal((await req("/pkg/github.com/acme/bigmanifest/@v/v1.0.0.tar.gz", { ip: "198.51.100.23" })).status, 422);
      assert.equal((await req("/pkg/github.com/acme/oversized/@v/v1.0.0.tar.gz", { ip: "198.51.100.24" })).status, 413);
      assert.equal((await req("/pkg/github.com/acme/bomb/@v/v1.0.0.tar.gz", { ip: "198.51.100.24" })).status, 413);
      assert.equal((await req("/pkg/github.com/acme/manyfiles/@v/v1.0.0.tar.gz", { ip: "198.51.100.24" })).status, 413);
    });

    // 13. Per-IP rate limits: 20/min cold misses, 600/min cache hits
    await runTest("Per-IP rate limits: 20/min cold misses & 600/min cache hits return 429", async () => {
      const start = Date.UTC(2026, 0, 1, 12, 0, 37);
      const nextMinute = start + 23_000;
      const at = (ip, ms = start) => ({ ip, headers: { "X-Test-Now": String(ms) } });
      const missIp = "203.0.113.10";
      for (let i = 1; i <= 20; i++) {
        const r = await req(`/pkg/github.com/rltest/pkg${i}/@v/v1.0.0.tar.gz`, at(missIp));
        assert.equal(r.status, 200, `cold miss ${i} should succeed`);
      }
      const r21 = await req("/pkg/github.com/rltest/pkg21/@v/v1.0.0.tar.gz", at(missIp));
      assert.equal(r21.status, 429);
      assert.equal(r21.headers.get("Retry-After"), "23");

      const hitIp = "203.0.113.20";
      // Prime L1 once
      const prime = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.info", at(hitIp));
      assert.equal(prime.status, 200);
      // Remaining 599 hits within minute succeed; 601st fails 429
      for (let i = 2; i <= 600; i++) {
        const r = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.info", at(hitIp));
        assert.equal(r.status, 200, `hit ${i} should succeed`);
      }
      const r601 = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.info", at(hitIp));
      assert.equal(r601.status, 429);
      assert.equal(r601.headers.get("Retry-After"), "23");

      // The first request of each kind in the next window must succeed.
      const miss = await req("/pkg/github.com/rltest/pkg21/@v/v1.0.0.tar.gz", at(missIp, nextMinute));
      assert.equal(miss.status, 200);
      const hit = await req("/pkg/github.com/acme/jsonrpc/@v/v1.2.0.info", at(hitIp, nextMinute));
      assert.equal(hit.status, 200);
    });

    // 14. Latency benchmark inside real workerd (cold L3 miss vs L2 R2 hit vs L1 edge hit)
    let latStats = null;
    await runTest("Latency measurement (workerd L3 cold miss vs L2 R2 hit vs L1 edge hit)", async () => {
      const benchIp = "203.0.113.99";
      const l3Times = [];
      for (let i = 100; i < 105; i++) {
        const t0 = performance.now();
        const r = await req(`/pkg/github.com/rltest/pkg${i}/@v/v1.0.0.tar.gz`, { ip: benchIp });
        assert.equal(r.status, 200);
        await r.arrayBuffer();
        l3Times.push(performance.now() - t0);
      }

      const l2Times = [];
      for (let i = 0; i < 15; i++) {
        await mf.purgeCache();
        const t0 = performance.now();
        const r = await req("/pkg/github.com/rltest/pkg100/@v/v1.0.0.tar.gz", { ip: benchIp });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("X-Ultra-Cache"), "HIT-L2");
        await r.arrayBuffer();
        l2Times.push(performance.now() - t0);
      }

      const l1Times = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        const r = await req("/pkg/github.com/rltest/pkg100/@v/v1.0.0.tar.gz", { ip: benchIp });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("X-Ultra-Cache"), "HIT-L1");
        await r.arrayBuffer();
        l1Times.push(performance.now() - t0);
      }

      latStats = {
        l3_p50: percentile(l3Times, 50),
        l3_p95: percentile(l3Times, 95),
        l2_p50: percentile(l2Times, 50),
        l2_p95: percentile(l2Times, 95),
        l1_p50: percentile(l1Times, 50),
        l1_p95: percentile(l1Times, 95),
      };
    });

    console.log("");
    console.log(
      `SUMMARY [${engine}/${runtimeLabel}]: ${passed}/${passed + failed} tests passed | bundle=${bundleSummary}`
    );
    if (latStats) {
      console.log(
        `LATENCY [${engine}/${runtimeLabel}]: L1 hit p50=${latStats.l1_p50.toFixed(2)}ms p95=${latStats.l1_p95.toFixed(2)}ms | ` +
          `L2 R2 hit p50=${latStats.l2_p50.toFixed(2)}ms p95=${latStats.l2_p95.toFixed(2)}ms | ` +
          `L3 cold miss p50=${latStats.l3_p50.toFixed(2)}ms p95=${latStats.l3_p95.toFixed(2)}ms`
      );
    }
    return { engine, runtime: runtimeLabel, passed, failed, totalSourceBytes, latStats };
  } finally {
    await mf.dispose();
    if (tmpPersist) fs.rmSync(tmpPersist, { recursive: true, force: true });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let engineArg = "";
  let ultracBin = "";
  let libDir = path.resolve(PROXY_DIR, "../../lib");
  let requireWorkerd = false;
  let offlineNode = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--engine" && argv[i + 1]) engineArg = argv[++i];
    else if (argv[i] === "--ultrac" && argv[i + 1]) ultracBin = argv[++i];
    else if (argv[i] === "--lib-dir" && argv[i + 1]) libDir = argv[++i];
    else if (argv[i] === "--require-workerd") requireWorkerd = true;
    else if (argv[i] === "--offline-node") offlineNode = true;
  }

  const mfLib = offlineNode ? null : await tryLoadMiniflare();
  if (requireWorkerd && !mfLib) {
    throw new Error("--require-workerd set, but Miniflare/workerd was not found.");
  }

  // Locate or build proxy_core.wasm when testing ultra
  const builtWasmPath = path.join(PROXY_DIR, ".cloudflare/output/v1/workers/default/bundle/proxy_core.wasm");
  let wasmBytes = null;
  const wantsUltra = engineArg === "ultra" || engineArg === "both" || (!engineArg && (ultracBin || fs.existsSync(builtWasmPath)));
const WASM_EXPORTS = [
  "wasm_in_ptr", "wasm_meta", "wasm_parse_route", "wasm_validate_origin",
  "wasm_compare_versions", "wasm_is_valid_version", "wasm_sha256_hex",
  "wasm_resolve_list_url", "wasm_ingest_start", "wasm_ingest_resume",
].join(",");

  if (wantsUltra) {
    if (ultracBin) {
      const tmpWasm = path.join(os.tmpdir(), `ultra_pkg_core_${process.pid}_${Date.now()}.wasm`);
      try {
        execFileSync(
          ultracBin,
          [
            "build",
            "--native",
            "--target",
            "wasm",
            "--strip",
            "--wasm-exports",
            WASM_EXPORTS,
            "--deny-legacy-ptrs",
            path.join(SRC_DIR, "ultra/worker_core.ultra"),
            "--lib-dir",
            libDir,
            "-o",
            tmpWasm,
          ],
          { stdio: "inherit" },
        );
        wasmBytes = fs.readFileSync(tmpWasm);
      } finally {
        fs.rmSync(tmpWasm, { force: true });
      }
    } else if (fs.existsSync(builtWasmPath)) {
      wasmBytes = fs.readFileSync(builtWasmPath);
    } else {
      throw new Error("engine=ultra requested, pass --ultrac <path> or run build.mjs first");
    }
    assert.equal(WebAssembly.validate(wasmBytes), true, "proxy_core.wasm must pass WebAssembly.validate");
    assert.equal(WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes)).length, 0, "proxy_core.wasm must have zero imports");
  }

  const engines = engineArg === "both" ? ["js", "ultra"] : engineArg ? [engineArg] : wantsUltra ? ["js", "ultra"] : ["js"];
  let totalFailed = 0;
  for (const eng of engines) {
    const res = await runEngineSuite({ engine: eng, mfLib, wasmBytes, offlineNode });
    totalFailed += res.failed;
  }
  if (totalFailed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
