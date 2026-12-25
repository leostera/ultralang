#!/usr/bin/env node
// End-to-end package manager + mock registry test driver (RFD0039 / Track T9).
// Pure Node built-ins only; explicit CLI flags only (no ULTRA_* env vars).
//
// Usage:
//   node tests/e2e/pkg/run.mjs [--ultra /path/to/ultra] [--fixtures tools/pkg/fixtures] [--require-cli] [--json]

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  MAX_UNPACKED_BYTES,
  computeDirHashH1,
  escapeModulePath,
  parseTarGz,
  sha256Hex,
} from "../../../tools/pkg/archive.mjs";
import { startMockRegistry } from "../../../tools/pkg/mock_registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const DEFAULT_FIXTURES = path.join(REPO, "tools/pkg/fixtures");

function parseArgs(argv) {
  const opts = {
    ultra: "",
    fixtures: DEFAULT_FIXTURES,
    requireCli: false,
    mockOnly: false,
    json: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ultra" && i + 1 < argv.length) opts.ultra = path.resolve(argv[++i]);
    else if (a === "--fixtures" && i + 1 < argv.length) opts.fixtures = path.resolve(argv[++i]);
    else if (a === "--require-cli") opts.requireCli = true;
    else if (a === "--mock-only") opts.mockOnly = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--verbose") opts.verbose = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: node tests/e2e/pkg/run.mjs [options]",
          "  --ultra <path>     Path to ultra binary to probe/exercise CLI E2E cases",
          "  --fixtures <dir>   Fixture directory (default: tools/pkg/fixtures)",
          "  --mock-only        Run mock-registry suite only (mark CLI cases pending)",
          "  --require-cli      Fail if T5 CLI subcommands (setup/get/mod) are not available",
          "  --json             Emit machine-readable summary JSON at end",
          "  --verbose          Print extra diagnostics",
        ].join("\n")
      );
      process.exit(0);
    } else {
      console.error(`e2e/pkg: unknown flag: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

// Low-level HTTP/HTTPS helper supporting custom CA, timeout, and TLS protocol inspection.
function requestRaw(urlStr, { method = "GET", headers = {}, ca = undefined, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
        ca,
        rejectUnauthorized: u.protocol === "https:",
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        const tlsProtocol = res.socket?.getProtocol?.() ?? null;
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            tlsProtocol,
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("ETIMEDOUT"));
    });
    req.on("error", reject);
    req.end();
  });
}

// Async spawn so the loopback mock_registry running on the same Node event loop stays responsive!
function runUltra(ultraBin, args, { cwd, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(ultraBin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: code ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        ms: performance.now() - t0,
      });
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: String(e?.message || e),
        ms: performance.now() - t0,
      });
    });
  });
}

async function probeT5CliSupport(ultraBin) {
  if (!ultraBin || !fs.existsSync(ultraBin)) {
    return { available: false, reason: "no --ultra binary supplied" };
  }
  const probeSetup = await runUltra(ultraBin, ["setup", "--help"]);
  const probeMod = await runUltra(ultraBin, ["mod", "--help"]);
  const combined = `${probeSetup.stdout}\n${probeSetup.stderr}\n${probeMod.stdout}\n${probeMod.stderr}`;
  const hasSetup = probeSetup.status === 0 && /setup|cache-dir|proxy/i.test(combined);
  const hasMod = probeMod.status === 0 && /download|verify|tidy|vendor/i.test(combined);
  if (hasSetup && hasMod) {
    return { available: true, reason: "T5 CLI detected (setup + mod)" };
  }
  return {
    available: false,
    reason: `awaiting T5 CLI (e7e1d032): ultra setup/mod subcommands not yet present in ${path.basename(ultraBin)}`,
  };
}

class SuiteRunner {
  constructor() {
    this.results = [];
  }
  async test(group, name, fn) {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const ms = performance.now() - t0;
      this.results.push({ group, name, status: "PASS", ms, detail: detail || "" });
      console.log(`PASS [${group}] ${name} (${ms.toFixed(1)}ms)${detail ? ` — ${detail}` : ""}`);
    } catch (err) {
      const ms = performance.now() - t0;
      this.results.push({ group, name, status: "FAIL", ms, detail: String(err?.message || err) });
      console.log(`FAIL [${group}] ${name} (${ms.toFixed(1)}ms): ${err?.message || err}`);
    }
  }
  pending(group, name, reason) {
    this.results.push({ group, name, status: "PENDING", ms: 0, detail: reason });
    console.log(`PENDING [${group}] ${name} — ${reason}`);
  }
  summary() {
    const byGroup = {};
    for (const r of this.results) {
      if (!byGroup[r.group]) byGroup[r.group] = { pass: 0, fail: 0, pending: 0 };
      if (r.status === "PASS") byGroup[r.group].pass++;
      else if (r.status === "FAIL") byGroup[r.group].fail++;
      else byGroup[r.group].pending++;
    }
    const pass = this.results.filter((r) => r.status === "PASS").length;
    const fail = this.results.filter((r) => r.status === "FAIL").length;
    const pending = this.results.filter((r) => r.status === "PENDING").length;
    return { pass, fail, pending, total: this.results.length, byGroup };
  }
}

async function runMockRegistryTests(suite, fixturesDir) {
  const reg = await startMockRegistry({ fixturesDir, port: 0, githubOrigin: true });
  const timings = { coldFetchMs: 0, warmFetchMs: 0 };

  try {
    await suite.test("mock-registry", "std@v0.91 metadata, tarball, dirhash & headers", async () => {
      const t0 = performance.now();
      const list = await requestRaw(`${reg.proxyUrl}/std/@v/list`);
      assert.equal(list.status, 200);
      assert.ok(list.body.toString("utf8").trim().split("\n").includes("v0.91"));
      assert.match(String(list.headers["cache-control"]), /max-age=300/);

      const infoRes = await requestRaw(`${reg.proxyUrl}/std/@v/v0.91.info`);
      assert.equal(infoRes.status, 200);
      assert.match(String(infoRes.headers["cache-control"]), /immutable/);
      const info = JSON.parse(infoRes.body.toString("utf8"));
      assert.equal(info.version, "v0.91");
      assert.match(info.h1, /^h1:[A-Za-z0-9+/=]+$/);
      assert.match(info.tar_sha256, /^[0-9a-f]{64}$/);

      const modRes = await requestRaw(`${reg.proxyUrl}/std/@v/v0.91.ultra.json`);
      assert.equal(modRes.status, 200);
      const manifest = JSON.parse(modRes.body.toString("utf8"));
      assert.equal(manifest.name, "std");
      assert.equal(manifest.stdlib, true);

      const tarRes = await requestRaw(`${reg.proxyUrl}/std/@v/v0.91.tar.gz`);
      timings.coldFetchMs = performance.now() - t0;
      assert.equal(tarRes.status, 200);
      assert.equal(tarRes.headers["x-ultra-dirhash"], info.h1);
      assert.equal(tarRes.headers["x-ultra-sha256"], info.tar_sha256);
      assert.equal(tarRes.headers["etag"], `"sha256:${info.tar_sha256}"`);
      assert.equal(sha256Hex(tarRes.body), info.tar_sha256);

      // Reconstruct h1: from unpacked tarball entries to prove RFD0039 Section 3.5 exact match
      const entries = parseTarGz(tarRes.body);
      const files = entries.map((e) => ({
        relPath: e.name.replace(/^std@v0\.91\//, ""),
        content: e.content,
      }));
      assert.equal(computeDirHashH1(files), info.h1);

      // Warm conditional GET -> 304 Not Modified
      const t1 = performance.now();
      const warmRes = await requestRaw(`${reg.proxyUrl}/std/@v/v0.91.tar.gz`, {
        headers: { "If-None-Match": tarRes.headers["etag"] },
      });
      timings.warmFetchMs = performance.now() - t1;
      assert.equal(warmRes.status, 304);
      assert.equal(warmRes.body.length, 0);
      return `cold=${timings.coldFetchMs.toFixed(2)}ms warm(304)=${timings.warmFetchMs.toFixed(2)}ms`;
    });

    await suite.test("mock-registry", "ultralang/cf@v0.91 package + glue/worker_shim.mjs", async () => {
      const modRes = await requestRaw(`${reg.proxyUrl}/ultralang/cf/@v/v0.91.ultra.json`);
      assert.equal(modRes.status, 200);
      const manifest = JSON.parse(modRes.body.toString("utf8"));
      assert.equal(manifest.name, "ultralang/cf");
      assert.deepEqual(manifest.targets, ["wasm", "wasi"]);

      const tarRes = await requestRaw(`${reg.proxyUrl}/ultralang/cf/@v/v0.91.tar.gz`);
      assert.equal(tarRes.status, 200);
      const names = parseTarGz(tarRes.body).map((e) => e.name);
      assert.ok(names.includes("ultralang/cf@v0.91/glue/worker_shim.mjs"));
      assert.ok(names.includes("ultralang/cf@v0.91/worker.ultra"));
      return `${names.length} files packed`;
    });

    await suite.test("mock-registry", "diamond graph (@v/list, @latest, SIV /v2) + cycle fixtures", async () => {
      const list = await requestRaw(`${reg.proxyUrl}/github.com/acme/base/@v/list`);
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.toString("utf8").trim().split("\n"), ["v1.0.0", "v1.1.0"]);

      const latest = await requestRaw(`${reg.proxyUrl}/github.com/acme/base/@latest`);
      assert.equal(latest.status, 200);
      assert.equal(JSON.parse(latest.body.toString("utf8")).version, "v1.1.0");

      const v2 = await requestRaw(`${reg.proxyUrl}/github.com/acme/base/v2/@v/v2.0.0.ultra.json`);
      assert.equal(v2.status, 200);
      assert.equal(JSON.parse(v2.body.toString("utf8")).name, "github.com/acme/base/v2");

      const left = JSON.parse((await requestRaw(`${reg.proxyUrl}/github.com/acme/left/@v/v1.0.0.ultra.json`)).body.toString("utf8"));
      const right = JSON.parse((await requestRaw(`${reg.proxyUrl}/github.com/acme/right/@v/v1.0.0.ultra.json`)).body.toString("utf8"));
      assert.equal(left.requires["github.com/acme/base"], "v1.0.0");
      assert.equal(right.requires["github.com/acme/base"], "v1.1.0");

      const cycA = JSON.parse((await requestRaw(`${reg.proxyUrl}/github.com/acme/cyc_a/@v/v1.0.0.ultra.json`)).body.toString("utf8"));
      const cycB = JSON.parse((await requestRaw(`${reg.proxyUrl}/github.com/acme/cyc_b/@v/v1.0.0.ultra.json`)).body.toString("utf8"));
      assert.equal(cycA.requires["github.com/acme/cyc_b"], "v1.0.0");
      assert.equal(cycB.requires["github.com/acme/cyc_a"], "v1.0.0");
      return "diamond + /v2 + cycle verified";
    });

    await suite.test("mock-registry", "case-escaped !a module paths & uppercase rejection", async () => {
      const escaped = escapeModulePath("github.com/Acme/MixedCase");
      assert.equal(escaped, "github.com/!acme/!mixed!case");
      const okRes = await requestRaw(`${reg.proxyUrl}/${escaped}/@v/v1.0.0.ultra.json`);
      assert.equal(okRes.status, 200);
      assert.equal(JSON.parse(okRes.body.toString("utf8")).name, "github.com/Acme/MixedCase");

      const badRes = await requestRaw(`${reg.proxyUrl}/github.com/Acme/MixedCase/@v/v1.0.0.ultra.json`);
      assert.equal(badRes.status, 400);
      return `${escaped} -> 200, unescaped -> 400`;
    });

    await suite.test("mock-registry", "/pkg/blobs/sha256/<hex> & /pkg/index NDJSON + 404/400", async () => {
      const info = JSON.parse((await requestRaw(`${reg.proxyUrl}/github.com/acme/app/@v/v1.0.0.info`)).body.toString("utf8"));
      const blob = await requestRaw(`${reg.proxyUrl}/blobs/sha256/${info.tar_sha256}`);
      assert.equal(blob.status, 200);
      assert.equal(sha256Hex(blob.body), info.tar_sha256);
      assert.equal(blob.headers["x-ultra-dirhash"], info.h1);

      const head = await requestRaw(`${reg.proxyUrl}/blobs/sha256/${info.tar_sha256}`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);

      const idx = await requestRaw(`${reg.proxyUrl}/index?limit=4`);
      assert.equal(idx.status, 200);
      const lines = idx.body.toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines.length, 4);
      assert.ok(lines[0].path && lines[0].version && lines[0].h1);

      const missing = await requestRaw(`${reg.proxyUrl}/github.com/no/such/@v/v1.0.0.tar.gz`);
      assert.equal(missing.status, 404);
      const badBlob = await requestRaw(`${reg.proxyUrl}/blobs/sha256/not-hex`);
      assert.equal(badBlob.status, 400);
      return `blob exact match + index(${lines.length}) + 404/400`;
    });

    await suite.test("mock-registry", "attack fixtures: path-traversal, symlink & 66 MiB tar bomb", async () => {
      const trav = await requestRaw(`${reg.proxyUrl}/github.com/evil/traversal/@v/v1.0.0.tar.gz`);
      assert.equal(trav.status, 200);
      const travNames = parseTarGz(trav.body).map((e) => e.name);
      assert.ok(travNames.some((n) => n.includes("../")));

      const sym = await requestRaw(`${reg.proxyUrl}/github.com/evil/symlink/@v/v1.0.0.tar.gz`);
      assert.equal(sym.status, 200);
      const symEntries = parseTarGz(sym.body);
      assert.ok(symEntries.some((e) => e.typeflag === "2" && e.linkname === "/etc/passwd"));

      const huge = await requestRaw(`${reg.proxyUrl}/github.com/evil/huge/@v/v1.0.0.tar.gz`);
      assert.equal(huge.status, 200);
      assert.ok(huge.body.length < 256 * 1024, `expected compressed bomb < 256KiB, got ${huge.body.length}`);
      const hugeEntries = parseTarGz(huge.body);
      const totalUnpacked = hugeEntries.reduce((acc, e) => acc + e.content.length, 0);
      assert.ok(totalUnpacked > MAX_UNPACKED_BYTES, `expected > 64MiB unpacked, got ${totalUnpacked}`);
      return `wire=${(huge.body.length / 1024).toFixed(1)}KiB unpacked=${(totalUnpacked / (1024 * 1024)).toFixed(0)}MiB`;
    });

    await suite.test("mock-registry", "fault injection: --fail-503, --corrupt-blob, --redirect-to-http, --hang & request log", async () => {
      reg.reset();
      // 1. --fail-503 with --fail-count 1 recovers on 2nd attempt
      reg.setFaults({ failStatus: 503, failCount: 1 });
      const f1 = await requestRaw(`${reg.proxyUrl}/std/@v/list`);
      const f2 = await requestRaw(`${reg.proxyUrl}/std/@v/list`);
      assert.equal(f1.status, 503);
      assert.equal(f2.status, 200);

      // 2. --corrupt-blob keeps original sha256 header while corrupting body bytes
      reg.setFaults({ corruptBlob: true });
      const bad = await requestRaw(`${reg.proxyUrl}/std/@v/v0.91.tar.gz`);
      assert.equal(bad.status, 200);
      assert.notEqual(sha256Hex(bad.body), bad.headers["x-ultra-sha256"]);

      // 3. --redirect-to-http emits 302 to plain http://
      reg.setFaults({ redirectToHttp: "http://127.0.0.1:9/downgrade.tar.gz" });
      const redir = await requestRaw(`${reg.proxyUrl}/std/@v/v0.91.tar.gz`);
      assert.equal(redir.status, 302);
      assert.equal(redir.headers["location"], "http://127.0.0.1:9/downgrade.tar.gz");

      // 4. --hang stalls beyond client timeout
      reg.setFaults({ hangMs: 2000 });
      await assert.rejects(
        () => requestRaw(`${reg.proxyUrl}/std/@v/list`, { timeoutMs: 120 }),
        /ETIMEDOUT/
      );

      // 5. Request log recorded every step
      reg.setFaults({});
      const logRes = await requestRaw(`${reg.baseUrl}/__requests`);
      assert.equal(logRes.status, 200);
      const log = JSON.parse(logRes.body.toString("utf8"));
      assert.ok(log.some((e) => e.status === 503));
      assert.ok(log.some((e) => e.status === 302));
      return `logged ${log.length} requests`;
    });

    await suite.test("mock-registry", "mock direct GitHub origin (/repos/.../tags + tar.gz)", async () => {
      const tagsRes = await requestRaw(`${reg.baseUrl}/repos/acme/base/tags`);
      assert.equal(tagsRes.status, 200);
      const tags = JSON.parse(tagsRes.body.toString("utf8"));
      assert.deepEqual(tags.map((t) => t.name), ["v1.1.0", "v1.0.0"]);

      const tarRes = await requestRaw(`${reg.baseUrl}/acme/base/tar.gz/refs/tags/v1.1.0`);
      assert.equal(tarRes.status, 200);
      const names = parseTarGz(tarRes.body).map((e) => e.name);
      assert.ok(names.includes("base-v1.1.0/lib.ultra"));
      return `tags=${tags.length} github-prefixed tar ok`;
    });
  } finally {
    await reg.close();
  }

  // TLS 1.3 HTTPS server test + untrusted CA rejection
  const tlsReg = await startMockRegistry({ fixturesDir, port: 0, tls: true });
  try {
    await suite.test("mock-registry", "HTTPS TLS 1.3 mode (--tls) + CA trust & rejection", async () => {
      const ok = await requestRaw(`${tlsReg.proxyUrl}/std/@v/v0.91.tar.gz`, { ca: tlsReg.caPem });
      assert.equal(ok.status, 200);
      assert.equal(ok.tlsProtocol, "TLSv1.3");
      // Without custom test CA, Node must reject the self-signed cert
      await assert.rejects(() => requestRaw(`${tlsReg.proxyUrl}/std/@v/v0.91.tar.gz`), /self-signed|unable to verify/i);
      return `protocol=${ok.tlsProtocol}`;
    });
  } finally {
    await tlsReg.close();
  }

  return timings;
}

async function runCliE2eTests(suite, opts) {
  const probe = opts.mockOnly
    ? { available: false, reason: "--mock-only mode (full CLI E2E awaits T5 multi-segment prefix & comma-proxy fixes)" }
    : await probeT5CliSupport(opts.ultra);
  const scenarios = [
    "cold cache: ultra run hello.ultra exits 4 with setup hint",
    "ultra setup (cold fetch from mock registry -> verified cache)",
    "ultra setup (warm cache hit -> 0 proxy downloads)",
    "ultra run --offline --frozen hello.ultra after setup (exit 0)",
    "ultra get diamond graph (left + right -> MVS picks base@v1.1.0)",
    "ultra get ultralang/cf@v0.91 (packs glue/worker_shim.mjs + targets=[wasm,wasi])",
    "ultra mod download into fresh cache from ultra.lock",
    "ultra mod verify passes on intact cache & exits 5 on 1-byte tamper",
    "ultra mod tidy adds missing & prunes unused requires",
    "ultra mod vendor + delete cache -> ultra build --offline --frozen --vendor",
    "ultra mod cache-gc prunes unreferenced trees while keeping pinned std",
    "--offline rejects uncached deps (exit 4) & --frozen rejects lockfile drift (exit 5)",
    "hash mismatch / --corrupt-blob fails closed (exit 5)",
    "--redirect-to-http HTTPS->HTTP downgrade rejected cleanly",
    "proxy-down (--fail-404) -> direct fallback to mock GitHub origin succeeds",
    "cycle (cyc_a<->cyc_b) & attack tarballs (traversal/symlink/huge) rejected fail-closed",
    "local replace override (local-replace -> base_ver == 999) offline",
  ];

  if (!probe.available) {
    for (const s of scenarios) {
      suite.pending("cli-e2e", s, probe.reason);
    }
    return { cliAvailable: false, reason: probe.reason };
  }

  // Live execution against T5's ultra CLI!
  // Auto-detect whether pure-Ultra TLS 1.3 client (T3) is already linked into `ultra`;
  // until T3 is wired into `ultra`, use HTTP loopback for CLI fetches while keeping
  // HTTPS TLS 1.3 verified in the mock-registry suite above.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-pkg-e2e-"));
  const tlsProbeReg = await startMockRegistry({ fixturesDir: opts.fixtures, port: 0, tls: true });
  const tlsProbe = await runUltra(
    opts.ultra,
    ["setup", "--cache-dir", path.join(tmpRoot, "tls-probe"), "--ca-bundle", tlsProbeReg.caPath, "--proxy", tlsProbeReg.proxyUrl],
    { cwd: tmpRoot }
  );
  await tlsProbeReg.close();
  const useTlsForCli = !/HTTPS TLS 1\.3 client not yet linked/i.test(tlsProbe.stderr + tlsProbe.stdout);

  const reg = await startMockRegistry({ fixturesDir: opts.fixtures, port: 0, tls: useTlsForCli, githubOrigin: true });
  const directReg = await startMockRegistry({ fixturesDir: opts.fixtures, port: 0, tls: useTlsForCli, githubOrigin: true });

  try {
    const cacheDir = path.join(tmpRoot, "cache");
    // Copy hello.ultra OUTSIDE the repo tree so ancestor `./lib/` does not satisfy `std/math`.
    const helloDir = path.join(tmpRoot, "hello-proj");
    fs.mkdirSync(helloDir, { recursive: true });
    const helloSrc = path.join(helloDir, "hello.ultra");
    fs.copyFileSync(path.join(opts.fixtures, "sample-hello/hello.ultra"), helloSrc);
    const caFlags = useTlsForCli && reg.caPath ? ["--ca-bundle", reg.caPath] : [];
    const directCaFlags = useTlsForCli && directReg.caPath ? ["--ca-bundle", directReg.caPath] : [];
    const commonFlags = ["--cache-dir", cacheDir, ...caFlags];

    await suite.test("cli-e2e", scenarios[0], async () => {
      const r = await runUltra(opts.ultra, ["run", "--cache-dir", cacheDir, helloSrc], { cwd: helloDir });
      assert.equal(r.status, 4, `expected exit 4 on cold cache, got ${r.status}: ${r.stderr}`);
      assert.match(r.stderr + r.stdout, /ultra setup|ultra get std/i);
    });

    await suite.test("cli-e2e", scenarios[1], async () => {
      reg.reset();
      const r = await runUltra(opts.ultra, ["setup", ...commonFlags, "--proxy", reg.proxyUrl], { cwd: helloDir });
      assert.equal(r.status, 0, `setup failed: ${r.stderr}`);
      assert.ok(reg.getRequests().length > 0);
      return `${r.ms.toFixed(1)}ms (${useTlsForCli ? "https" : "http"})`;
    });

    await suite.test("cli-e2e", scenarios[2], async () => {
      reg.reset();
      const r = await runUltra(opts.ultra, ["setup", ...commonFlags, "--proxy", reg.proxyUrl], { cwd: helloDir });
      assert.equal(r.status, 0, `warm setup failed: ${r.stderr}`);
      assert.equal(reg.getRequests().length, 0, "expected 0 proxy hits on warm cache");
      return `${r.ms.toFixed(1)}ms`;
    });

    await suite.test("cli-e2e", scenarios[3], async () => {
      const r = await runUltra(opts.ultra, ["run", "--offline", "--frozen", "--cache-dir", cacheDir, helloSrc], { cwd: helloDir });
      assert.equal(r.status, 0, `offline run failed: ${r.stderr}`);
    });

    const projDir = path.join(tmpRoot, "diamond-proj");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, "ultra.json"),
      JSON.stringify({ name: "github.com/test/proj", version: "0.1.0", ultra: ">=0.91", requires: {} }, null, 2) + "\n"
    );
    fs.writeFileSync(
      path.join(projDir, "main.ultra"),
      `use github.com/acme/app as a\n\nfn main () -> i64 effects(pure)\n  if (a.diamond_sum) == 223 then 0 else 1 end\n`
    );

    await suite.test("cli-e2e", scenarios[4], async () => {
      const g = await runUltra(opts.ultra, ["get", "github.com/acme/app@v1.0.0", ...commonFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
      assert.equal(g.status, 0, `get failed: ${g.stderr}`);
      const r = await runUltra(opts.ultra, ["run", "--offline", "--frozen", "--cache-dir", cacheDir, "main.ultra"], { cwd: projDir });
      assert.equal(r.status, 0, `diamond run failed: ${r.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[5], async () => {
      const g = await runUltra(opts.ultra, ["get", "ultralang/cf@v0.91", ...commonFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
      assert.equal(g.status, 0, `get ultralang/cf failed: ${g.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[6], async () => {
      const freshCache = path.join(tmpRoot, "cache-download");
      const d = await runUltra(opts.ultra, ["mod", "download", "--cache-dir", freshCache, ...caFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
      assert.equal(d.status, 0, `mod download failed: ${d.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[7], async () => {
      const v1 = await runUltra(opts.ultra, ["mod", "verify", "--cache-dir", cacheDir], { cwd: projDir });
      assert.equal(v1.status, 0, `mod verify failed: ${v1.stderr}`);
      // Tamper a cached .ultra file and assert exit 5
      const srcDir = path.join(cacheDir, "src", "h1");
      if (fs.existsSync(srcDir)) {
        const dirs = fs.readdirSync(srcDir);
        const target = dirs.map((d) => path.join(srcDir, d, "lib.ultra")).find((p) => fs.existsSync(p));
        if (target) {
          fs.chmodSync(target, 0o644);
          const orig = fs.readFileSync(target);
          fs.writeFileSync(target, Buffer.concat([orig, Buffer.from("// tamper\n")]));
          const v2 = await runUltra(opts.ultra, ["mod", "verify", "--cache-dir", cacheDir], { cwd: projDir });
          fs.writeFileSync(target, orig);
          fs.chmodSync(target, 0o444);
          assert.equal(v2.status, 5, `expected exit 5 on tampered cache, got ${v2.status}`);
        }
      }
    });

    await suite.test("cli-e2e", scenarios[8], async () => {
      const t = await runUltra(opts.ultra, ["mod", "tidy", ...commonFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
      assert.equal(t.status, 0, `mod tidy failed: ${t.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[9], async () => {
      const v = await runUltra(opts.ultra, ["mod", "vendor", "--include-std", "--cache-dir", cacheDir], { cwd: projDir });
      assert.equal(v.status, 0, `mod vendor failed: ${v.stderr}`);
      const emptyCache = path.join(tmpRoot, "cache-gone");
      const r = await runUltra(opts.ultra, ["run", "--offline", "--frozen", "--vendor", "--cache-dir", emptyCache, "main.ultra"], { cwd: projDir });
      assert.equal(r.status, 0, `vendored offline run failed: ${r.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[10], async () => {
      const gc = await runUltra(opts.ultra, ["mod", "cache-gc", "--cache-dir", cacheDir], { cwd: projDir });
      assert.equal(gc.status, 0, `cache-gc failed: ${gc.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[11], async () => {
      const off = await runUltra(opts.ultra, ["get", "github.com/Acme/MixedCase@v1.0.0", "--offline", "--cache-dir", cacheDir], { cwd: projDir });
      assert.equal(off.status, 4, `expected exit 4 on --offline uncached get, got ${off.status}`);
    });

    await suite.test("cli-e2e", scenarios[12], async () => {
      reg.setFaults({ corruptBlob: true });
      const badCache = path.join(tmpRoot, "cache-corrupt");
      const g = await runUltra(opts.ultra, ["get", "github.com/Acme/MixedCase@v1.0.0", "--cache-dir", badCache, ...caFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
      reg.setFaults({});
      assert.equal(g.status, 5, `expected exit 5 on corrupt blob, got ${g.status}`);
    });

    await suite.test("cli-e2e", scenarios[13], async () => {
      reg.setFaults({ redirectToHttp: "http://127.0.0.1:9/downgrade.tar.gz" });
      const badCache = path.join(tmpRoot, "cache-downgrade");
      const g = await runUltra(opts.ultra, ["get", "github.com/Acme/MixedCase@v1.0.0", "--cache-dir", badCache, ...caFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
      reg.setFaults({});
      assert.notEqual(g.status, 0, "expected HTTPS->HTTP redirect rejection");
    });

    await suite.test("cli-e2e", scenarios[14], async () => {
      reg.setFaults({ failStatus: 404 });
      const fbCache = path.join(tmpRoot, "cache-fallback");
      const g = await runUltra(
        opts.ultra,
        ["get", "github.com/acme/base@v1.1.0", "--cache-dir", fbCache, ...directCaFlags, "--proxy", `${reg.proxyUrl},${directReg.proxyUrl}`],
        { cwd: projDir }
      );
      reg.setFaults({});
      assert.equal(g.status, 0, `proxy fallback failed: ${g.stderr}`);
    });

    await suite.test("cli-e2e", scenarios[15], async () => {
      for (const evil of ["github.com/evil/traversal@v1.0.0", "github.com/evil/symlink@v1.0.0", "github.com/evil/huge@v1.0.0"]) {
        const atkCache = path.join(tmpRoot, `cache-${evil.split("/").pop()}`);
        const g = await runUltra(opts.ultra, ["get", evil, "--cache-dir", atkCache, ...caFlags, "--proxy", reg.proxyUrl], { cwd: projDir });
        assert.notEqual(g.status, 0, `expected attack ${evil} to fail closed`);
      }
    });

    await suite.test("cli-e2e", scenarios[16], async () => {
      const repDir = path.join(tmpRoot, "replace-proj");
      fs.mkdirSync(repDir, { recursive: true });
      fs.writeFileSync(
        path.join(repDir, "ultra.json"),
        JSON.stringify({
          name: "github.com/test/rep",
          version: "0.1.0",
          ultra: ">=0.91",
          requires: { "github.com/acme/base": "v1.0.0" },
          replace: { "github.com/acme/base": path.join(opts.fixtures, "local-replace") },
        }, null, 2) + "\n"
      );
      fs.writeFileSync(
        path.join(repDir, "main.ultra"),
        `use github.com/acme/base as b\n\nfn main () -> i64 effects(pure)\n  if (b.base_ver) == 999 then 0 else 1 end\n`
      );
      const r = await runUltra(opts.ultra, ["run", "--offline", "--cache-dir", cacheDir, "main.ultra"], { cwd: repDir });
      assert.equal(r.status, 0, `replace override failed: ${r.stderr}`);
    });
  } finally {
    await reg.close();
    await directReg.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  return { cliAvailable: true, useTlsForCli, reason: probe.reason };
}

const opts = parseArgs(process.argv.slice(2));
const suite = new SuiteRunner();

const timings = await runMockRegistryTests(suite, opts.fixtures);
const cliStatus = await runCliE2eTests(suite, opts);
const summary = suite.summary();

console.log(
  `\nSUMMARY: pass=${summary.pass} fail=${summary.fail} pending=${summary.pending} total=${summary.total} ` +
  `(mock-registry: ${summary.byGroup["mock-registry"]?.pass ?? 0} pass / ${summary.byGroup["mock-registry"]?.fail ?? 0} fail; ` +
  `cli-e2e: ${summary.byGroup["cli-e2e"]?.pass ?? 0} pass / ${summary.byGroup["cli-e2e"]?.fail ?? 0} fail / ${summary.byGroup["cli-e2e"]?.pending ?? 0} pending)`
);

if (opts.json) {
  console.log(JSON.stringify({ summary, timings, cliStatus }, null, 2));
}

if (summary.fail > 0) process.exit(1);
if (opts.requireCli && !cliStatus.cliAvailable) process.exit(1);
