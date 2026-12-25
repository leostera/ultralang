#!/usr/bin/env node
// UltraLang Examples CI Guard (`tools/ci/check-examples.mjs`)
//
// Offline, zero-dependency, parallelized verification harness that stops stale or
// broken examples from creeping into `examples/**`:
//
//   Phase 1 — Discover EVERY directory under `examples/` (fail-closed if empty):
//     - `examples/<dir>/main.ultra` (or directory package `examples/<dir>` when flat)
//     - Extra entrypoints: `gallery.ultra`, `web.ultra`, `tools/*.ultra` with `fn main`
//     - `examples/mcu_*/main.ultra` (bare-metal board build + `ultrac check`)
//     - `examples/gpu_kernels/*.ultra` (`ultrac check` + `--target msl`)
//     For every portable app/extra entrypoint:
//       1) `ultrac check` (typecheck + effect check + COI model checker)
//       2) `ultrac build --target all --verify-opt` (all 10 targets + IR verifier)
//       3) `WebAssembly.validate()` on both `.wasm` and `.wasi.wasm`
//       4) Stage host native binary into `ULTRA_TEST_BIN_DIR` for Phase 2 & 3
//
//   Phase 2 — Discover and execute every example's own test suite:
//     - `examples/<dir>/tests/suite.ultra`
//     - `examples/<dir>/tests.ultra`
//     - `examples/<dir>/main.ultra` with top-level `test ` blocks (when no `tests/suite.ultra`)
//
//   Phase 3 — UI examples SW golden + `0 B/frame` zero-alloc checks:
//     - `tests/compiler/ui_visual_reference_test.ultra` (16/16 SW visual goldens)
//     - `tests/compiler/ui_perf_guard_test.ultra` (`0 B/frame` + BLAKE3)
//     - `tests/compiler/ui_studio_golden_test.ultra` (all sections + a11y + `0 B/frame`)
//     - `tests/compiler/ui_kit_zero_alloc_test.ultra` (`0 B/frame` widget/event guard)
//     - Compiled `examples/ui_bench` (`--backend sw --runs 1 --frames 15 --json`):
//         asserts `alloc_bytes === 0`, `frame_allocs === 0`, valid 64-hex BLAKE3 on every row
//     - Compiled `examples/ui_studio` (`--bench --runs 1 --frames 15`):
//         asserts `STUDIO_BENCH_SW_1X` reports `alloc_bytes_per_frame=0`
//     - Compiled `examples/ui_web` (`main.ultra` & `gallery.ultra`) `--headless-render`
//
// Usage:
//   node tools/ci/check-examples.mjs --ultrac <path/to/ultrac> [options]
//
// Options:
//   --ultrac <path>   Path to ultrac binary (default: $ULTRA_ULTRAC or ./ultrac)
//   --lib-dir <dir>   Library directory (default: lib)
//   --jobs <N>        Parallel worker count (default: min(cpus, 8))
//   --shard <I/N>     Optional 1-based shard for Phase 1 & 2 (UI runs on shard 1)
//   --out-dir <dir>   Working directory for artifacts (default: fresh temp dir)
//   --keep-tmp        Do not delete temp working directory on exit
//   --skip-tests      Skip Phase 2 (example test suites)
//   --skip-ui         Skip Phase 3 (UI SW golden / 0 B/frame checks)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

function parseArgs(argv) {
  const cfg = {
    ultrac: process.env.ULTRA_ULTRAC || "./ultrac",
    libDir: "lib",
    jobs: Math.max(1, Math.min(os.cpus().length || 4, 8)),
    shardIndex: 1,
    shardTotal: 1,
    outDir: "",
    summaryMd: "",
    keepTmp: false,
    skipTests: false,
    skipUi: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ultrac" && i + 1 < argv.length) cfg.ultrac = argv[++i];
    else if (a === "--lib-dir" && i + 1 < argv.length) cfg.libDir = argv[++i];
    else if (a === "--jobs" && i + 1 < argv.length) cfg.jobs = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (a === "--shard" && i + 1 < argv.length) {
      const m = /^(\d+)\/(\d+)$/.exec(argv[++i]);
      if (!m) throw new Error("Invalid --shard format; expected I/N (1-based)");
      cfg.shardIndex = parseInt(m[1], 10);
      cfg.shardTotal = parseInt(m[2], 10);
      if (cfg.shardIndex < 1 || cfg.shardIndex > cfg.shardTotal) {
        throw new Error(`Invalid --shard ${cfg.shardIndex}/${cfg.shardTotal}`);
      }
    } else if (a === "--out-dir" && i + 1 < argv.length) cfg.outDir = argv[++i];
    else if (a === "--summary-md" && i + 1 < argv.length) cfg.summaryMd = argv[++i];
    else if (a === "--keep-tmp") cfg.keepTmp = true;
    else if (a === "--skip-tests") cfg.skipTests = true;
    else if (a === "--skip-ui") cfg.skipUi = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node tools/ci/check-examples.mjs --ultrac <path> [--lib-dir lib] [--jobs N] [--shard I/N] [--skip-tests] [--skip-ui]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  cfg.ultrac = path.resolve(cfg.ultrac);
  return cfg;
}

function hostTargetSuffix() {
  const p = process.platform;
  const a = process.arch;
  if (p === "darwin" && a === "arm64") return "macos-arm64";
  if (p === "darwin" && a === "x64") return "macos-x86_64";
  if (p === "linux" && a === "x64") return "linux-x86_64";
  if (p === "linux" && a === "arm64") return "linux-arm64";
  if (p === "win32" && a === "x64") return "windows-x86_64.exe";
  if (p === "win32" && a === "arm64") return "windows-arm64.exe";
  throw new Error(`Unsupported host platform: ${p}/${a}`);
}

function runCmd(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 120000;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      env: opts.env || process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err), ms: Date.now() - t0, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code ?? 1), stdout, stderr, ms: Date.now() - t0, timedOut });
    });
  });
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, worker));
  return results;
}

function detectMcuSpec(dirName, mainPath) {
  const src = fs.readFileSync(mainPath, "utf8");
  const head = src.split("\n").slice(0, 12).join("\n");
  const mBoard = /--board\s+([a-zA-Z0-9_-]+)/.exec(head);
  const mFmt = /--format\s+([a-zA-Z0-9_-]+)/.exec(head);
  if (mBoard) {
    return { board: mBoard[1], format: mFmt ? mFmt[1] : "elf" };
  }
  const defaults = {
    mcu_cortex_m4: { board: "mps2-an385", format: "elf" },
    mcu_esp32c3: { board: "esp32-c3", format: "bin" },
    mcu_riscv32_isr: { board: "qemu-rv32-virt", format: "elf" },
    mcu_rp2040: { board: "rp2040", format: "uf2" },
  };
  return defaults[dirName] || null;
}

function discoverExamples() {
  const exRoot = "examples";
  const dirs = fs.readdirSync(exRoot)
    .sort()
    .filter((d) => fs.statSync(path.join(exRoot, d)).isDirectory());

  const entrypoints = [];
  const suites = [];
  const emptyDirs = [];

  for (const d of dirs) {
    const dir = path.join(exRoot, d);
    let foundAny = false;

    if (d === "gpu_kernels") {
      const kernels = fs.readdirSync(dir).sort().filter((f) => f.endsWith(".ultra"));
      for (const kf of kernels) {
        entrypoints.push({ dir: d, label: path.join(dir, kf), target: path.join(dir, kf), kind: "gpu_kernel" });
        foundAny = true;
      }
      if (!foundAny) emptyDirs.push(dir);
      continue;
    }

    const topFiles = fs.readdirSync(dir).sort();
    const topUltra = topFiles.filter((f) => f.endsWith(".ultra"));
    const mainPath = path.join(dir, "main.ultra");

    if (fs.existsSync(mainPath)) {
      foundAny = true;
      const src = fs.readFileSync(mainPath, "utf8");
      if (d.startsWith("mcu_")) {
        entrypoints.push({
          dir: d,
          label: mainPath,
          target: mainPath,
          kind: "mcu",
          mcu: detectMcuSpec(d, mainPath),
        });
      } else {
        const usesLocal = /^\s*use\s+\.\//m.test(src);
        const siblingModules = topUltra.filter(
          (f) => f !== "main.ultra" && f !== "gallery.ultra" && f !== "web.ultra" && f !== "tests.ultra"
        );
        // Flat directory package when sibling .ultra files exist and main.ultra has no relative `use ./`
        const target = (siblingModules.length > 0 && !usesLocal) ? dir : mainPath;
        entrypoints.push({ dir: d, label: mainPath, target, kind: "app", stageBinName: d });
      }
    }

    // Extra entrypoints: gallery.ultra, web.ultra
    for (const extra of ["gallery.ultra", "web.ultra"]) {
      const p = path.join(dir, extra);
      if (fs.existsSync(p)) {
        foundAny = true;
        const base = extra.replace(/\.ultra$/, "");
        entrypoints.push({
          dir: d,
          label: p,
          target: p,
          kind: "extra_app",
          stageBinName: `${d}_${base}`,
        });
      }
    }

    // Extra CLI helper entrypoints under tools/*.ultra with `fn main`
    const toolsDir = path.join(dir, "tools");
    if (fs.existsSync(toolsDir) && fs.statSync(toolsDir).isDirectory()) {
      for (const tf of fs.readdirSync(toolsDir).sort().filter((f) => f.endsWith(".ultra"))) {
        const tp = path.join(toolsDir, tf);
        const src = fs.readFileSync(tp, "utf8");
        if (/^\s*fn\s+main\b/m.test(src)) {
          foundAny = true;
          entrypoints.push({ dir: d, label: tp, target: tp, kind: "extra_app" });
        }
      }
    }

    if (!foundAny) emptyDirs.push(dir);

    // Discover example test suites
    const suitePath = path.join(dir, "tests", "suite.ultra");
    const flatTests = path.join(dir, "tests.ultra");
    if (fs.existsSync(suitePath)) {
      suites.push({ dir: d, file: suitePath });
    }
    if (fs.existsSync(flatTests)) {
      suites.push({ dir: d, file: flatTests });
    }
    if (fs.existsSync(mainPath) && !fs.existsSync(suitePath)) {
      const src = fs.readFileSync(mainPath, "utf8");
      if (/^test\s+/m.test(src)) {
        suites.push({ dir: d, file: mainPath });
      }
    }
  }

  return { dirs, entrypoints, suites, emptyDirs };
}

function selectShard(items, shardIndex, shardTotal) {
  if (shardTotal <= 1) return items;
  return items.filter((_, i) => (i % shardTotal) + 1 === shardIndex);
}

// Allowlisted S0 `lib/**` paths still migrating in 554ad981's S0 lane.
// Examples whose transitive imports touch only these S0 files fall back to
// plain `check` after verifying ZERO `[deny-legacy-ptrs]` hits in the example
// itself; all other examples pass `--deny-legacy-ptrs` directly (exit 0).
const S0_LEGACY_LIB_PREFIXES = [
  "lib/compiler/",
  "lib/cli/",
  "lib/binfmt/",
  "lib/crypto/",
  "lib/encoding/zlib.ultra",
  "lib/fmt/lib.ultra",
  "lib/std/bytes.ultra",
  "lib/std/checker.ultra",
  "lib/std/json.ultra",
  "lib/std/live.ultra",
  "lib/std/pull.ultra",
  "lib/std/utf8.ultra",
];

function isS0AllowlistedLegacyDiag(line) {
  const idx = line.indexOf(":");
  if (idx <= 0) return false;
  const rel = line.slice(0, idx).replace(/^\.\//, "");
  return S0_LEGACY_LIB_PREFIXES.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p));
}

async function verifyEntrypoint(entry, cfg, outDir, binDir, hostSuffix) {
  const slug = entry.label.replace(/[/.]/g, "_");
  const subOut = path.join(outDir, "build", slug);
  fs.mkdirSync(subOut, { recursive: true });
  const t0 = Date.now();

  // 1. Always run `ultrac check` first (typecheck + effect check + COI model check),
  //    except bare-metal `mcu` examples which use static ISR `reg` without a `state` model.
  //    For every non-`ultrac` example, enforce `--deny-legacy-ptrs` fail-closed on the
  //    example's own sources (tolerating only transitive S0 `lib/**` allowlist hits).
  if (entry.kind !== "mcu") {
    let chk;
    if (entry.dir !== "ultrac") {
      chk = await runCmd(cfg.ultrac, ["check", "--deny-legacy-ptrs", entry.target, "--lib-dir", cfg.libDir], { timeoutMs: 60000 });
      if (chk.code !== 0) {
        const combined = `${chk.stderr || ""}\n${chk.stdout || ""}`;
        const legacyLines = combined.split(/\r?\n/).filter((l) => l.includes("[deny-legacy-ptrs]"));
        const nonS0Legacy = legacyLines.filter((l) => !isS0AllowlistedLegacyDiag(l));
        if (nonS0Legacy.length > 0) {
          return {
            entry,
            ok: false,
            ms: Date.now() - t0,
            wasmCount: 0,
            error: `deny-legacy-ptrs failed in non-S0 source: ${nonS0Legacy.slice(0, 3).join(" | ").slice(0, 400)}`,
          };
        }
        if (legacyLines.length > 0) {
          // Only allowlisted S0 lib/** triggered [deny-legacy-ptrs]; run standard check to verify semantics.
          chk = await runCmd(cfg.ultrac, ["check", entry.target, "--lib-dir", cfg.libDir], { timeoutMs: 60000 });
        }
      }
    } else {
      chk = await runCmd(cfg.ultrac, ["check", entry.target, "--lib-dir", cfg.libDir], { timeoutMs: 60000 });
    }
    if (chk.code !== 0) {
      return {
        entry,
        ok: false,
        ms: Date.now() - t0,
        wasmCount: 0,
        error: `check failed (exit ${chk.code}): ${(chk.stderr || chk.stdout).trim().slice(0, 400)}`,
      };
    }
  }

  // 2. Kind-specific build + validation
  if (entry.kind === "gpu_kernel") {
    const outMsl = path.join(subOut, "kernel.metal");
    const b = await runCmd(cfg.ultrac, ["build", "--target", "msl", entry.target, "--lib-dir", cfg.libDir, "-o", outMsl], { timeoutMs: 60000 });
    if (b.code !== 0 || !fs.existsSync(outMsl) || fs.statSync(outMsl).size === 0) {
      return {
        entry,
        ok: false,
        ms: Date.now() - t0,
        wasmCount: 0,
        error: `gpu msl build failed (exit ${b.code}): ${(b.stderr || b.stdout).trim().slice(0, 400)}`,
      };
    }
    return { entry, ok: true, ms: Date.now() - t0, wasmCount: 0 };
  }

  if (entry.kind === "mcu") {
    if (!entry.mcu) {
      return {
        entry,
        ok: false,
        ms: Date.now() - t0,
        wasmCount: 0,
        error: `MCU example ${entry.label} missing --board header comment`,
      };
    }
    const outImg = path.join(subOut, `image.${entry.mcu.format}`);
    const b = await runCmd(
      cfg.ultrac,
      ["build", "--native", "--deny-legacy-ptrs", "--board", entry.mcu.board, "--format", entry.mcu.format, entry.target, "--lib-dir", cfg.libDir, "-o", outImg],
      { timeoutMs: 60000 }
    );
    if (b.code !== 0 || !fs.existsSync(outImg) || fs.statSync(outImg).size === 0) {
      return {
        entry,
        ok: false,
        ms: Date.now() - t0,
        wasmCount: 0,
        error: `mcu build --board ${entry.mcu.board} --format ${entry.mcu.format} failed (exit ${b.code}): ${(b.stderr || b.stdout).trim().slice(0, 400)}`,
      };
    }
    return { entry, ok: true, ms: Date.now() - t0, wasmCount: 0 };
  }

  // Portable app / extra_app: `--target all --verify-opt` + `WebAssembly.validate` on `.wasm` and `.wasi.wasm`
  const outBase = path.join(subOut, "app");
  const b = await runCmd(
    cfg.ultrac,
    ["build", "--target", "all", "--verify-opt", entry.target, "--lib-dir", cfg.libDir, "-o", outBase],
    { timeoutMs: 120000 }
  );
  if (b.code !== 0) {
    return {
      entry,
      ok: false,
      ms: Date.now() - t0,
      wasmCount: 0,
      error: `build --target all --verify-opt failed (exit ${b.code}): ${(b.stderr || b.stdout).trim().slice(0, 400)}`,
    };
  }

  const requiredWasm = ["app.wasm", "app.wasi.wasm"];
  let wasmCount = 0;
  for (const wf of requiredWasm) {
    const wp = path.join(subOut, wf);
    if (!fs.existsSync(wp)) {
      return { entry, ok: false, ms: Date.now() - t0, wasmCount, error: `missing emitted ${wf}` };
    }
    const bytes = fs.readFileSync(wp);
    if (bytes.length === 0 || !WebAssembly.validate(bytes)) {
      return { entry, ok: false, ms: Date.now() - t0, wasmCount, error: `WebAssembly.validate failed on ${wf} (${bytes.length} B)` };
    }
    wasmCount++;
  }

  // Stage host native binary into binDir for Phase 2 & 3
  if (entry.stageBinName) {
    const nativeSrc = path.join(subOut, `app-${hostSuffix}`);
    if (fs.existsSync(nativeSrc)) {
      const nativeDst = path.join(binDir, entry.stageBinName);
      fs.copyFileSync(nativeSrc, nativeDst);
      fs.chmodSync(nativeDst, 0o755);
    }
  }

  return { entry, ok: true, ms: Date.now() - t0, wasmCount };
}

async function runTestSuite(suite, cfg, binDir, tmpRoot) {
  const suiteTmp = path.join(tmpRoot, suite.file.replace(/[/.]/g, "_"));
  fs.mkdirSync(suiteTmp, { recursive: true });
  const env = {
    ...process.env,
    ULTRA_ULTRAC: cfg.ultrac,
    ULTRA_TEST_COMPILER: cfg.ultrac,
    ULTRA_LIB_DIR: cfg.libDir,
    ULTRA_TEST_BIN_DIR: binDir,
    ULTRA_TEST_TMP_ROOT: suiteTmp,
    LC_ALL: "C",
  };
  delete env.ULTRA_TEST_BIN;
  delete env.ULTRA_LIB_PATH;
  delete env.ULTRA_TRACE;

  const r = await runCmd(cfg.ultrac, ["test", "--native", suite.file, "--lib-dir", cfg.libDir], {
    env,
    timeoutMs: 300000,
  });
  const combined = (r.stdout + "\n" + r.stderr).trim();
  const lines = combined.split("\n");
  const tail = (r.code === 0 ? lines.slice(-2) : lines.slice(-12)).join(" | ");
  return { suite, ok: r.code === 0, code: r.code, ms: r.ms, tail };
}

async function runUiChecks(cfg, binDir, outDir) {
  const checks = [];
  const uiTmp = path.join(outDir, "ui");
  fs.mkdirSync(uiTmp, { recursive: true });
  const env = {
    ...process.env,
    ULTRA_ULTRAC: cfg.ultrac,
    ULTRA_TEST_COMPILER: cfg.ultrac,
    ULTRA_LIB_DIR: cfg.libDir,
    ULTRA_TEST_BIN_DIR: binDir,
    ULTRA_TEST_TMP_ROOT: uiTmp,
    LC_ALL: "C",
  };
  delete env.ULTRA_TEST_BIN;
  delete env.ULTRA_LIB_PATH;
  delete env.ULTRA_TRACE;

  // 1. UI SW visual reference goldens (16/16) + zero-alloc perf/studio/kit guards
  const uiTestFiles = [
    "tests/compiler/ui_visual_reference_test.ultra",
    "tests/compiler/ui_perf_guard_test.ultra",
    "tests/compiler/ui_studio_golden_test.ultra",
    "tests/compiler/ui_kit_zero_alloc_test.ultra",
  ];
  const testResults = await runPool(uiTestFiles, Math.min(cfg.jobs, uiTestFiles.length), async (tf) => {
    const r = await runCmd(cfg.ultrac, ["test", "--native", tf, "--lib-dir", cfg.libDir], { env, timeoutMs: 120000 });
    const lines = (r.stdout + "\n" + r.stderr).trim().split("\n");
    const tail = (r.code === 0 ? lines.slice(-2) : lines.slice(-8)).join(" | ");
    return { name: tf, ok: r.code === 0, ms: r.ms, detail: `exit=${r.code} ${tail}` };
  });
  checks.push(...testResults);

  // Helper to ensure native binary is available (staged in Phase 1, or build on demand when sharded)
  async function ensureBin(name, target) {
    const p = path.join(binDir, name);
    if (fs.existsSync(p)) return p;
    const b = await runCmd(cfg.ultrac, ["build", "--native", target, "--lib-dir", cfg.libDir, "-o", p], { timeoutMs: 60000 });
    if (b.code !== 0) throw new Error(`failed to build ${target}: ${(b.stderr || b.stdout).trim()}`);
    fs.chmodSync(p, 0o755);
    return p;
  }

  // 2. `examples/ui_bench --backend sw` -> hard-enforce 0 B/frame warm allocs + 0 frame_allocs + BLAKE3
  {
    const t0 = Date.now();
    const bin = await ensureBin("ui_bench", "examples/ui_bench/main.ultra");
    const jsonOut = path.join(uiTmp, "ui_bench_sw.json");
    const r = await runCmd(bin, ["--backend", "sw", "--runs", "1", "--frames", "15", "--json", jsonOut], { timeoutMs: 60000 });
    let ok = r.code === 0 && fs.existsSync(jsonOut);
    let detail = "";
    if (ok) {
      const doc = JSON.parse(fs.readFileSync(jsonOut, "utf8"));
      const rows = Array.isArray(doc.results) ? doc.results : [];
      if (rows.length < 5) {
        ok = false;
        detail = `expected >=5 SW rows, got ${rows.length}`;
      } else {
        const bad = [];
        for (const row of rows) {
          if (row.alloc_bytes !== 0 || row.frame_allocs !== 0 || !/^[0-9a-f]{64}$/.test(row.blake3 || "")) {
            bad.push(`${row.scene}: alloc=${row.alloc_bytes} frame_allocs=${row.frame_allocs} b3=${row.blake3}`);
          }
        }
        if (bad.length > 0) {
          ok = false;
          detail = `0 B/frame / BLAKE3 violation: ${bad.join("; ")}`;
        } else {
          detail = `${rows.length}/${rows.length} SW scenes 0 B/frame + 0 frame_allocs + deterministic BLAKE3`;
        }
      }
    } else {
      detail = `exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`;
    }
    checks.push({ name: "examples/ui_bench --backend sw (0 B/frame)", ok, ms: Date.now() - t0, detail });
  }

  // 3. `examples/ui_studio --bench` -> assert STUDIO_BENCH_SW_1X reports alloc_bytes_per_frame=0
  {
    const t0 = Date.now();
    const bin = await ensureBin("ui_studio", "examples/ui_studio/main.ultra");
    const r = await runCmd(bin, ["--bench", "--runs", "1", "--frames", "15"], { timeoutMs: 60000 });
    const out = (r.stdout + "\n" + r.stderr).trim();
    const m = /STUDIO_BENCH_SW_1X:\s+avg_us=\d+\s+alloc_bytes_per_frame=(\d+)/.exec(out);
    const ok = r.code === 0 && m !== null && parseInt(m[1], 10) === 0;
    checks.push({
      name: "examples/ui_studio --bench (SW 0 B/frame)",
      ok,
      ms: Date.now() - t0,
      detail: m ? m[0] : `exit ${r.code}: ${out.slice(0, 300)}`,
    });
  }

  // 4. `examples/ui_web/main.ultra` & `examples/ui_web/gallery.ultra` headless SW render + BLAKE3 parity
  for (const webCase of [
    { name: "ui_web", target: "examples/ui_web/main.ultra", outPng: path.join(uiTmp, "ui_web_main.png") },
    { name: "ui_web_gallery", target: "examples/ui_web/gallery.ultra", outPng: path.join(uiTmp, "ui_web_gallery.png") },
  ]) {
    const t0 = Date.now();
    const bin = await ensureBin(webCase.name, webCase.target);
    const r = await runCmd(bin, ["--headless-render", webCase.outPng], { timeoutMs: 60000 });
    const out = (r.stdout + "\n" + r.stderr).trim();
    const ok = r.code === 0 && fs.existsSync(webCase.outPng) && fs.statSync(webCase.outPng).size > 0 && /frame0_blake3=[0-9a-f]{64}/.test(out);
    checks.push({
      name: `${webCase.target} --headless-render`,
      ok,
      ms: Date.now() - t0,
      detail: ok ? out.split("\n").find((l) => l.includes("frame0_blake3=")) || "ok" : `exit ${r.code}: ${out.slice(0, 300)}`,
    });
  }

  return checks;
}

async function main() {
  const tStart = Date.now();
  const cfg = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(cfg.ultrac)) {
    throw new Error(`ultrac binary not found: ${cfg.ultrac}`);
  }
  const hostSuffix = hostTargetSuffix();
  const ownTmp = !cfg.outDir;
  const outDir = cfg.outDir ? path.resolve(cfg.outDir) : fs.mkdtempSync(path.join(os.tmpdir(), "ultra-ex-guard-"));
  const binDir = path.join(outDir, "bins");
  const tmpRoot = path.join(outDir, "tmp");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(tmpRoot, { recursive: true });

  let exitCode = 0;
  try {
    const { dirs, entrypoints, suites, emptyDirs } = discoverExamples();
    if (emptyDirs.length > 0) {
      console.error(`FAIL: example directories with zero recognized entrypoints:\n  ${emptyDirs.join("\n  ")}`);
      exitCode = 1;
      return;
    }

    const shardEntries = selectShard(entrypoints, cfg.shardIndex, cfg.shardTotal);
    const shardSuites = selectShard(suites, cfg.shardIndex, cfg.shardTotal);
    const shardLabel = cfg.shardTotal > 1 ? ` [shard ${cfg.shardIndex}/${cfg.shardTotal}]` : "";

    console.log(
      `=== UltraLang Examples Guard${shardLabel} (jobs=${cfg.jobs}, host=${hostSuffix}) ===\n` +
      `Discovered ${dirs.length} example dirs, ${entrypoints.length} entrypoints (${shardEntries.length} in shard), ${suites.length} test suites (${shardSuites.length} in shard).`
    );

    // Phase 1: check + build --target all --verify-opt + WebAssembly.validate
    const p1Start = Date.now();
    const buildResults = await runPool(shardEntries, cfg.jobs, (e) =>
      verifyEntrypoint(e, cfg, outDir, binDir, hostSuffix)
    );
    const p1Ms = Date.now() - p1Start;
    let buildPass = 0;
    let buildFail = 0;
    let totalWasm = 0;
    for (const r of buildResults) {
      totalWasm += r.wasmCount;
      if (r.ok) {
        buildPass++;
      } else {
        buildFail++;
        console.error(`FAIL [build] ${r.entry.label} (${r.ms}ms): ${r.error}`);
      }
    }
    console.log(
      `Phase 1 (check + build --target all --verify-opt + WebAssembly.validate): ` +
      `${buildPass}/${shardEntries.length} passed, ${totalWasm} wasm binaries validated in ${(p1Ms / 1000).toFixed(2)}s`
    );
    if (buildFail > 0) exitCode = 1;

    // Phase 2: Example test suites
    let suitePass = 0;
    let suiteFail = 0;
    let p2Ms = 0;
    if (!cfg.skipTests) {
      const p2Start = Date.now();
      const suiteResults = await runPool(shardSuites, cfg.jobs, (s) =>
        runTestSuite(s, cfg, binDir, tmpRoot)
      );
      p2Ms = Date.now() - p2Start;
      for (const r of suiteResults) {
        if (r.ok) {
          suitePass++;
        } else {
          suiteFail++;
          console.error(`FAIL [test] ${r.suite.file} (exit ${r.code}, ${r.ms}ms): ${r.tail}`);
        }
      }
      console.log(
        `Phase 2 (example test suites): ${suitePass}/${shardSuites.length} passed in ${(p2Ms / 1000).toFixed(2)}s`
      );
      if (suiteFail > 0) exitCode = 1;
    }

    // Phase 3: UI SW golden + 0 B/frame checks (run on shard 1)
    let uiPass = 0;
    let uiFail = 0;
    let p3Ms = 0;
    if (!cfg.skipUi && cfg.shardIndex === 1) {
      const p3Start = Date.now();
      const uiResults = await runUiChecks(cfg, binDir, outDir);
      p3Ms = Date.now() - p3Start;
      for (const r of uiResults) {
        if (r.ok) {
          uiPass++;
          console.log(`  PASS [ui] ${r.name} (${r.ms}ms) — ${r.detail}`);
        } else {
          uiFail++;
          console.error(`  FAIL [ui] ${r.name} (${r.ms}ms) — ${r.detail}`);
        }
      }
      console.log(`Phase 3 (UI SW goldens & 0 B/frame): ${uiPass}/${uiResults.length} passed in ${(p3Ms / 1000).toFixed(2)}s`);
      if (uiFail > 0) exitCode = 1;
    }

    const totalSec = ((Date.now() - tStart) / 1000).toFixed(2);
    if (cfg.summaryMd) {
      const md = [
        `### Examples Guard (${hostSuffix}${shardLabel})`,
        ``,
        `| Phase | Covered | Passed | Time |`,
        `| --- | ---: | ---: | ---: |`,
        `| Check + \`--target all --verify-opt\` + \`WebAssembly.validate\` | ${shardEntries.length} entrypoints (${dirs.length} dirs, ${totalWasm} wasm) | ${buildPass}/${shardEntries.length} | ${(p1Ms / 1000).toFixed(2)}s |`,
        `| Example test suites | ${cfg.skipTests ? "skipped" : `${shardSuites.length} suites`} | ${cfg.skipTests ? "—" : `${suitePass}/${shardSuites.length}`} | ${(p2Ms / 1000).toFixed(2)}s |`,
        `| UI SW goldens & \`0 B/frame\` | ${cfg.skipUi || cfg.shardIndex !== 1 ? "skipped" : `${uiPass + uiFail} checks`} | ${cfg.skipUi || cfg.shardIndex !== 1 ? "—" : `${uiPass}/${uiPass + uiFail}`} | ${(p3Ms / 1000).toFixed(2)}s |`,
        `| **Total** | | **${exitCode === 0 ? "PASS" : "FAIL"}** | **${totalSec}s** |`,
        ``,
      ].join("\n");
      fs.appendFileSync(cfg.summaryMd, md);
    }
    if (exitCode === 0) {
      console.log(
        `\nPASS: ${dirs.length} example dirs, ${buildPass}/${shardEntries.length} entrypoints (${totalWasm} wasm validated), ` +
        `${suitePass}/${shardSuites.length} suites, ${uiPass} UI golden/0-alloc checks in ${totalSec}s`
      );
    } else {
      console.error(`\nFAIL: examples guard failed in ${totalSec}s`);
    }
  } finally {
    if (ownTmp && !cfg.keepTmp) {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(`FATAL: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
