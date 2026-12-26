#!/usr/bin/env bun
/**
 * UltraLang Release Metrics Collector & Delta Table Renderer (`tools/release/metrics.ts`)
 *
 * Fail-closed metrics collector for releases (`v0.89+`) and historical backfills.
 * Emits a single schema_version=1 JSON covering:
 *   - bench/index (Edition 13 rubric score, T/M/S, wall, compile, rss_geo, array_max_rss,
 *                  empty_elf, suite_elf, tokens, extern, 96/96 exact)
 *   - token_eval (canonical tasks %, program-same-files %, program tokens, lib/** total)
 *   - tests (tests/lang, lib/ including pkg/UltraEngine, tests/compiler pass & file counts)
 *   - self_host (S2==S3 bit-identity, ultrac/ultra sizes, self-compile ms & peak RSS KiB)
 *   - targets_all (all 10 --target all binary sizes + wasm-simd128 / wasm-mvp / wasi suite sizes)
 *   - ui (16/16 SW visual reference goldens, ui_bench SW B/frame & median us)
 *   - mcu (riscv32-virt & cortex-m4-mps2 hello + bench ELF32 sizes)
 *
 * Subcommands:
 *   bun tools/release/metrics.ts collect --ultrac <bin> --out <file.json> [options]
 *   bun tools/release/metrics.ts collect-anchor --tag v0.83.0 --out <file.json> [options]
 *   bun tools/release/metrics.ts diff --current <cur.json> [--anchor <v0.83.0.json>] [--previous <prev.json>] [--current-label <tag>] [--out <md>]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface ReleaseMetrics {
  schema_version: 1;
  historical_anchor?: boolean;
  tag: string;
  git_commit: string;
  collected_at: string;
  host: {
    platform: string;
    arch: string;
    target: string;
  };
  bench_index: {
    score: number | null;
    time_score: number | null;
    memory_score: number | null;
    source_score: number | null;
    passed: number | null;
    total_tasks: number | null;
    wall_ms: number | null;
    compile_ms: number | null;
    rss_geo_kib: number | null;
    array_max_rss_kib: number | null;
    empty_elf_bytes: number;
    suite_elf_bytes: number | null;
    tokens_o200k: number | null;
    extern_count: number | null;
  };
  token_eval: {
    baseline: string | null;
    canonical_tasks_tokens: number | null;
    canonical_tasks_delta_pct: number | null;
    program_same_files_count: number | null;
    program_same_files_tokens: number | null;
    program_same_files_delta_pct: number | null;
    program_total_tokens: number;
    lib_total_tokens: number;
    total_corpus_files: number;
    total_corpus_tokens: number;
  };
  tests: {
    tests_lang_files: number;
    tests_lang_passed: number;
    lib_files: number;
    lib_passed: number;
    tests_compiler_files: number;
    tests_compiler_passed: number;
    total_passed: number;
  };
  self_host: {
    s2_eq_s3: boolean;
    ultrac_size_bytes: number;
    ultra_size_bytes: number | null;
    self_compile_ms: number;
    self_compile_peak_rss_kib: number;
  };
  targets_all: {
    macos_arm64_bytes: number;
    macos_x86_64_bytes: number;
    macos_universal_bytes: number;
    linux_arm64_bytes: number;
    linux_x86_64_bytes: number;
    linux_riscv64_bytes: number;
    windows_x86_64_bytes: number;
    windows_arm64_bytes: number;
    wasm_bytes: number;
    wasi_bytes: number;
    wasm_simd_suite_bytes: number | null;
    wasm_mvp_suite_bytes: number | null;
    wasi_suite_bytes: number | null;
  };
  ui: {
    goldens_passed: number | null;
    goldens_total: number | null;
    bench_sw_alloc_bytes_per_frame: number | null;
    bench_sw_kit8_us: number | null;
    bench_sw_gallery_dark_us: number | null;
    bench_sw_gallery_light_us: number | null;
    bench_sw_todo_us: number | null;
    bench_sw_runner_2win_us: number | null;
  };
  mcu: {
    riscv32_virt_hello_bytes: number | null;
    riscv32_virt_bench_bytes: number | null;
    cortex_m4_mps2_hello_bytes: number | null;
    cortex_m4_mps2_bench_bytes: number | null;
  };
}

function fail(msg: string): never {
  console.error(`metrics.ts error: ${msg}`);
  process.exit(1);
}

function requireNum(v: unknown, label: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    fail(`missing or non-finite numeric metric: ${label} (got ${JSON.stringify(v)})`);
  }
  return v;
}

function requirePos(v: unknown, label: string): number {
  const n = requireNum(v, label);
  if (n <= 0) fail(`expected positive metric for ${label}, got ${n}`);
  return n;
}

function runChecked(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; label: string; allowFail?: boolean }
): { status: number; stdout: string; stderr: string; elapsedMs: number } {
  const t0 = performance.now();
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  if (res.error) {
    fail(`${opts.label}: failed to spawn ${cmd}: ${res.error.message}`);
  }
  const status = res.status ?? -1;
  if (!opts.allowFail && status !== 0) {
    const tail = `${res.stderr ?? ""}\n${res.stdout ?? ""}`.trim().slice(-1500);
    fail(`${opts.label} failed (exit ${status}):\n${tail}`);
  }
  return { status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", elapsedMs };
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function hostTarget(): string {
  const p = process.platform === "darwin" ? "macos" : process.platform;
  const a = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x86_64" : process.arch;
  return `${p}-${a}`;
}

function isLibOrCompilerSource(rel: string): boolean {
  return (
    rel.startsWith("lib/") ||
    rel.startsWith("examples/ultrac/") ||
    rel.startsWith("examples/ultra/") ||
    rel.startsWith("tools/ultraboot/")
  );
}

function measureCompileWithPeakRss(
  ultrac: string,
  args: string[],
  cwd: string,
  label: string
): { elapsedMs: number; peakRssKib: number } {
  const timeBin = "/usr/bin/time";
  if (!fs.existsSync(timeBin)) {
    fail(`${label}: /usr/bin/time not found for peak RSS measurement`);
  }
  const isDarwin = process.platform === "darwin";
  const timeArgs = isDarwin ? ["-l", ultrac, ...args] : ["-v", ultrac, ...args];
  const res = runChecked(timeBin, timeArgs, { cwd, label });
  const combined = `${res.stderr}\n${res.stdout}`;
  let peakRssKib = NaN;
  if (isDarwin) {
    const m = combined.match(/(\d+)\s+maximum resident set size/i);
    if (m) peakRssKib = Math.round(Number(m[1]) / 1024);
  } else {
    const m = combined.match(/Maximum resident set size \(kbytes\):\s*(\d+)/i);
    if (m) peakRssKib = Number(m[1]);
  }
  if (!Number.isFinite(peakRssKib) || peakRssKib <= 0) {
    fail(`${label}: could not parse peak RSS from /usr/bin/time output:\n${combined.slice(-600)}`);
  }
  return { elapsedMs: res.elapsedMs, peakRssKib };
}

function parseBenchIndexDoc(doc: any) {
  const passed = requireNum(doc?.summary?.passed, "bench_index.passed");
  const total_tasks = requireNum(doc?.summary?.total_tasks, "bench_index.total_tasks");
  if (passed !== total_tasks || total_tasks !== 96) {
    fail(`bench_index expected 96/96 exact, got ${passed}/${total_tasks}`);
  }
  return {
    score: requireNum(doc?.rubric?.overall?.index_score, "bench_index.score"),
    time_score: requireNum(doc?.rubric?.overall?.time_score, "bench_index.time_score"),
    memory_score: requireNum(doc?.rubric?.overall?.memory_score, "bench_index.memory_score"),
    source_score: requireNum(doc?.rubric?.overall?.source_score, "bench_index.source_score"),
    passed,
    total_tasks,
    wall_ms: requireNum(doc?.summary?.total_wall_ms, "bench_index.wall_ms"),
    compile_ms: requireNum(doc?.summary?.host_compile_ms, "bench_index.compile_ms"),
    rss_geo_kib: requireNum(doc?.summary?.geomean_rss_kib, "bench_index.rss_geo_kib"),
    array_max_rss_kib: requireNum(doc?.summary?.array_tasks_max_rss_kib, "bench_index.array_max_rss_kib"),
    empty_elf_bytes: requirePos(doc?.binaries?.empty?.["linux-x86_64"]?.bytes, "bench_index.empty_elf_bytes"),
    suite_elf_bytes: requirePos(doc?.binaries?.suite?.["linux-x86_64"]?.bytes, "bench_index.suite_elf_bytes"),
    tokens_o200k: requirePos(doc?.summary?.tokens_sum?.o200k_base, "bench_index.tokens_o200k"),
    extern_count: requireNum(doc?.safety?.extern_decls, "bench_index.extern_count"),
  };
}

function collectBenchIndex(ultrac: string, repo: string, tmp: string, runs: number, ci: boolean, benchJsonOpt: string | null) {
  if (benchJsonOpt) {
    if (!fs.existsSync(benchJsonOpt)) fail(`--bench-json not found: ${benchJsonOpt}`);
    return parseBenchIndexDoc(JSON.parse(fs.readFileSync(benchJsonOpt, "utf8")));
  }
  const outDir = path.join(tmp, "bench-index");
  fs.mkdirSync(outDir, { recursive: true });
  const args = [
    path.join(repo, "bench/index/run.mjs"),
    "--ultrac",
    ultrac,
    "--out-dir",
    outDir,
    "--runs",
    String(runs),
    "--check",
  ];
  if (ci) args.push("--ci");
  runChecked("node", args, { cwd: repo, label: "bench/index/run.mjs" });
  const jsonFiles = fs
    .readdirSync(outDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  if (jsonFiles.length === 0) {
    fail("bench/index/run.mjs produced no JSON output in --out-dir");
  }
  const doc = JSON.parse(fs.readFileSync(path.join(outDir, jsonFiles[jsonFiles.length - 1]), "utf8"));
  return parseBenchIndexDoc(doc);
}

function collectTokenEval(repo: string, baselinePath: string, tokenScriptPath: string, tmp: string) {
  if (!fs.existsSync(baselinePath)) {
    fail(`token baseline not found: ${baselinePath}`);
  }
  const outJson = path.join(tmp, "token-report.json");
  runChecked("bun", [tokenScriptPath, "--root", repo, "--out", outJson, "--quiet"], {
    cwd: repo,
    label: "evals/token-eval.ts",
  });
  const cur = JSON.parse(fs.readFileSync(outJson, "utf8"));
  const base = JSON.parse(fs.readFileSync(baselinePath, "utf8"));

  const baseFiles = new Map<string, number>();
  for (const f of base.corpus.files) baseFiles.set(f.path, f.tokens_o200k);

  let progSameCount = 0;
  let progSameBase = 0;
  let progSameCur = 0;
  let progTotal = 0;
  let libTotal = 0;

  for (const f of cur.corpus.files) {
    if (isLibOrCompilerSource(f.path)) {
      if (f.path.startsWith("lib/")) libTotal += f.tokens_o200k;
    } else {
      progTotal += f.tokens_o200k;
      const bt = baseFiles.get(f.path);
      if (bt !== undefined) {
        progSameCount += 1;
        progSameBase += bt;
        progSameCur += f.tokens_o200k;
      }
    }
  }

  const baseTaskTok = requirePos(base?.canonical_tasks?.totals?.tokens_o200k, "token_eval.base_tasks");
  const curTaskTok = requirePos(cur?.canonical_tasks?.totals?.tokens_o200k, "token_eval.cur_tasks");
  const taskDeltaPct = Number((((curTaskTok - baseTaskTok) * 100) / baseTaskTok).toFixed(4));
  const progSameDeltaPct =
    progSameBase > 0 ? Number((((progSameCur - progSameBase) * 100) / progSameBase).toFixed(4)) : 0;

  return {
    baseline: path.basename(baselinePath),
    canonical_tasks_tokens: curTaskTok,
    canonical_tasks_delta_pct: taskDeltaPct,
    program_same_files_count: progSameCount,
    program_same_files_tokens: progSameCur,
    program_same_files_delta_pct: progSameDeltaPct,
    program_total_tokens: progTotal,
    lib_total_tokens: libTotal,
    total_corpus_files: requirePos(cur?.corpus?.totals?.files, "token_eval.total_corpus_files"),
    total_corpus_tokens: requirePos(cur?.corpus?.totals?.tokens_o200k, "token_eval.total_corpus_tokens"),
  };
}

function walkUltra(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkUltra(p, out);
    else if (ent.isFile() && ent.name.endsWith(".ultra")) out.push(p);
  }
  return out.sort();
}

const engineRoot = "pkg/UltraEngine";

// Preserve the existing release schema. Before relocation the Engine was
// already counted in lib/. New inventories and source trees have a second root.
function collectTestCounts(
  readRoot: (root: string) => { files: number; passed: number },
  hasEngineRoot: boolean
): ReleaseMetrics["tests"] {
  const lang = readRoot("tests/lang");
  const lib = readRoot("lib");
  const comp = readRoot("tests/compiler");
  const engine = hasEngineRoot ? readRoot(engineRoot) : { files: 0, passed: 0 };
  return {
    tests_lang_files: lang.files,
    tests_lang_passed: lang.passed,
    lib_files: lib.files + engine.files,
    lib_passed: lib.passed + engine.passed,
    tests_compiler_files: comp.files,
    tests_compiler_passed: comp.passed,
    total_passed: lang.passed + lib.passed + engine.passed + comp.passed,
  };
}

function collectTestsFromInventory(invPath: string) {
  const doc = JSON.parse(fs.readFileSync(invPath, "utf8"));
  if ((doc?.totals?.failed_gates ?? 1) !== 0 || (doc?.totals?.observed_fail ?? 1) !== 0) {
    fail(`pure-test-inventory reports failures: ${JSON.stringify(doc?.totals)}`);
  }
  const runs: Array<{ target: string; root_files: number; observed_pass: number; observed_fail: number }> =
    doc.runs ?? [];
  const findRun = (suffix: string) => runs.find((r) => {
    const target = r.target.replaceAll("\\", "/").replace(/\/+$/, "");
    return target === suffix || target.endsWith("/" + suffix);
  });
  const findRoot = (suffix: string) => {
    const m = findRun(suffix);
    if (!m) fail(`pure-test-inventory missing root '${suffix}'`);
    if (m.observed_fail !== 0) fail(`pure-test-inventory root '${suffix}' had ${m.observed_fail} failures`);
    return { files: requirePos(m.root_files, `tests.${suffix}.files`), passed: requirePos(m.observed_pass, `tests.${suffix}.passed`) };
  };
  return collectTestCounts(findRoot, findRun(engineRoot) !== undefined);
}

function collectTestsDirect(ultrac: string, repo: string) {
  const runRoot = (relRoot: string) => {
    const absRoot = path.join(repo, relRoot);
    const files = walkUltra(absRoot);
    if (files.length === 0) fail(`no .ultra files found under ${relRoot}`);
    const res = runChecked(ultrac, ["test", "--native", "--lib-dir", path.join(repo, "lib"), absRoot], {
      cwd: repo,
      env: { ...process.env, ULTRA_ULTRAC: ultrac },
      label: `ultrac test --native ${relRoot}`,
    });
    const m = `${res.stdout}\n${res.stderr}`.match(/(\d+)\/(\d+)\s+tests passed/);
    if (!m) {
      fail(`could not parse test summary for ${relRoot}:\n${res.stdout.slice(-500)}`);
    }
    const passed = Number(m[1]);
    const total = Number(m[2]);
    if (passed !== total || total <= 0) {
      fail(`tests failed in ${relRoot}: ${passed}/${total}`);
    }
    return { files: files.length, passed };
  };
  return collectTestCounts(runRoot, fs.existsSync(path.join(repo, engineRoot)));
}

function collectSelfHost(ultrac: string, ultraOpt: string | null, repo: string, tmp: string) {
  const libDir = path.join(repo, "lib");
  const s3a = path.join(tmp, "ultrac_s3a");
  const s3b = path.join(tmp, "ultrac_s3b");
  const m1 = measureCompileWithPeakRss(
    ultrac,
    ["build", "--native", "--lib-dir", libDir, path.join(repo, "examples/ultrac/main.ultra"), "-o", s3a],
    repo,
    "self-host S2->S3a"
  );
  runChecked(s3a, ["build", "--native", "--lib-dir", libDir, path.join(repo, "examples/ultrac/main.ultra"), "-o", s3b], {
    cwd: repo,
    label: "self-host S3a->S3b",
  });
  const h1 = sha256File(s3a);
  const h2 = sha256File(s3b);
  if (h1 !== h2) {
    fail(`S2 == S3 bit-identity FAILED (${h1} != ${h2})`);
  }
  let ultraBin = ultraOpt;
  if (!ultraBin) {
    ultraBin = path.join(tmp, "ultra_s3");
    runChecked(s3a, ["build", "--native", "--lib-dir", libDir, path.join(repo, "examples/ultra/main.ultra"), "-o", ultraBin], {
      cwd: repo,
      label: "build ultra CLI",
    });
  }
  return {
    s2_eq_s3: true,
    ultrac_size_bytes: requirePos(fs.statSync(s3a).size, "self_host.ultrac_size_bytes"),
    ultra_size_bytes: requirePos(fs.statSync(ultraBin).size, "self_host.ultra_size_bytes"),
    self_compile_ms: requirePos(m1.elapsedMs, "self_host.self_compile_ms"),
    self_compile_peak_rss_kib: requirePos(m1.peakRssKib, "self_host.self_compile_peak_rss_kib"),
  };
}

function collectTargetsAll(ultrac: string, manifestOpt: string | null, repo: string, tmp: string) {
  const libDir = path.join(repo, "lib");
  const sizes: Record<string, number> = {};

  if (manifestOpt) {
    const man = JSON.parse(fs.readFileSync(manifestOpt, "utf8"));
    for (const rec of man.targets ?? []) {
      sizes[rec.target] = requirePos(rec.size_bytes, `manifest.targets.${rec.target}`);
    }
  } else {
    const prefix = path.join(tmp, "uc_all");
    runChecked(
      ultrac,
      ["build", "--target", "all", "--lib-dir", libDir, path.join(repo, "examples/ultrac/main.ultra"), "-o", prefix],
      { cwd: repo, label: "ultrac build --target all" }
    );
    const mapFiles: Array<[string, string]> = [
      ["macos-arm64", `${prefix}-macos-arm64`],
      ["macos-x86_64", `${prefix}-macos-x86_64`],
      ["macos-universal", `${prefix}-macos-universal`],
      ["linux-arm64", `${prefix}-linux-arm64`],
      ["linux-x86_64", `${prefix}-linux-x86_64`],
      ["linux-riscv64", `${prefix}-linux-riscv64`],
      ["windows-x86_64", `${prefix}-windows-x86_64.exe`],
      ["windows-arm64", `${prefix}-windows-arm64.exe`],
      ["wasm", `${prefix}.wasm`],
      ["wasi", `${prefix}.wasi.wasm`],
    ];
    for (const [k, p] of mapFiles) {
      if (!fs.existsSync(p)) fail(`--target all did not emit expected artifact: ${p}`);
      sizes[k] = requirePos(fs.statSync(p).size, `targets_all.${k}`);
    }
  }

  // Wasm SIMD128 vs MVP vs WASI sizes on bench/index/suite.ultra
  const suiteSrc = path.join(repo, "bench/index/suite.ultra");
  const wasmSimdOut = path.join(tmp, "suite_simd.wasm");
  const wasmMvpOut = path.join(tmp, "suite_mvp.wasm");
  const wasiOut = path.join(tmp, "suite.wasi.wasm");

  runChecked(
    ultrac,
    ["build", "--target", "wasm", "--target-profile", "wasm-simd128", "--lib-dir", libDir, suiteSrc, "-o", wasmSimdOut],
    { cwd: repo, label: "build wasm-simd128 suite" }
  );
  runChecked(
    ultrac,
    ["build", "--target", "wasm", "--target-profile", "wasm-mvp", "--lib-dir", libDir, suiteSrc, "-o", wasmMvpOut],
    { cwd: repo, label: "build wasm-mvp suite" }
  );
  runChecked(ultrac, ["build", "--target", "wasi", "--lib-dir", libDir, suiteSrc, "-o", wasiOut], {
    cwd: repo,
    label: "build wasi suite",
  });

  return {
    macos_arm64_bytes: requirePos(sizes["macos-arm64"], "targets_all.macos_arm64"),
    macos_x86_64_bytes: requirePos(sizes["macos-x86_64"], "targets_all.macos_x86_64"),
    macos_universal_bytes: requirePos(sizes["macos-universal"], "targets_all.macos_universal"),
    linux_arm64_bytes: requirePos(sizes["linux-arm64"], "targets_all.linux_arm64"),
    linux_x86_64_bytes: requirePos(sizes["linux-x86_64"], "targets_all.linux_x86_64"),
    linux_riscv64_bytes: requirePos(sizes["linux-riscv64"], "targets_all.linux_riscv64"),
    windows_x86_64_bytes: requirePos(sizes["windows-x86_64"], "targets_all.windows_x86_64"),
    windows_arm64_bytes: requirePos(sizes["windows-arm64"], "targets_all.windows_arm64"),
    wasm_bytes: requirePos(sizes["wasm"], "targets_all.wasm"),
    wasi_bytes: requirePos(sizes["wasi"], "targets_all.wasi"),
    wasm_simd_suite_bytes: requirePos(fs.statSync(wasmSimdOut).size, "targets_all.wasm_simd_suite_bytes"),
    wasm_mvp_suite_bytes: requirePos(fs.statSync(wasmMvpOut).size, "targets_all.wasm_mvp_suite_bytes"),
    wasi_suite_bytes: requirePos(fs.statSync(wasiOut).size, "targets_all.wasi_suite_bytes"),
  };
}

function collectUi(ultrac: string, repo: string, tmp: string) {
  const libDir = path.join(repo, "lib");

  // 1. UI visual reference goldens (16/16)
  const refJsonPath = path.join(repo, "docs/screenshots/reference/reference.json");
  if (!fs.existsSync(refJsonPath)) {
    fail(`UI reference manifest not found: ${refJsonPath}`);
  }
  const refDoc = JSON.parse(fs.readFileSync(refJsonPath, "utf8"));
  const goldensTotal = requirePos(refDoc?.entries?.length, "ui.goldens_total");
  const refTestPath = path.join(repo, "tests/compiler/ui_visual_reference_test.ultra");
  runChecked(ultrac, ["test", "--native", "--lib-dir", libDir, refTestPath], {
    cwd: repo,
    env: { ...process.env, ULTRA_ULTRAC: ultrac },
    label: "ui_visual_reference_test.ultra",
  });

  // 2. ui_bench SW (B/frame + median us across scenes)
  const benchBin = path.join(tmp, "ui_bench");
  const benchJson = path.join(tmp, "ui_bench.json");
  runChecked(ultrac, ["build", "--native", "--lib-dir", libDir, path.join(repo, "examples/ui_bench/main.ultra"), "-o", benchBin], {
    cwd: repo,
    label: "build examples/ui_bench",
  });
  runChecked(benchBin, ["--backend", "sw", "--scale", "1", "--frames", "20", "--json", benchJson], {
    cwd: repo,
    label: "run ui_bench --backend sw",
  });
  const bdoc = JSON.parse(fs.readFileSync(benchJson, "utf8"));
  const rows: Array<{ scene: string; backend: string; scale: number; median_us: number; alloc_bytes: number }> =
    bdoc?.results ?? [];
  const byScene = new Map<string, { median_us: number; alloc_bytes: number }>();
  let maxAlloc = 0;
  for (const r of rows) {
    if (r.backend === "sw" && r.scale === 1) {
      byScene.set(r.scene, { median_us: r.median_us, alloc_bytes: r.alloc_bytes });
      if (r.alloc_bytes > maxAlloc) maxAlloc = r.alloc_bytes;
    }
  }
  const getUs = (sc: string) => requirePos(byScene.get(sc)?.median_us, `ui.bench_sw_${sc}_us`);
  return {
    goldens_passed: goldensTotal,
    goldens_total: goldensTotal,
    bench_sw_alloc_bytes_per_frame: requireNum(maxAlloc, "ui.bench_sw_alloc_bytes_per_frame"),
    bench_sw_kit8_us: getUs("kit8"),
    bench_sw_gallery_dark_us: getUs("gallery_dark"),
    bench_sw_gallery_light_us: getUs("gallery_light"),
    bench_sw_todo_us: getUs("todo"),
    bench_sw_runner_2win_us: getUs("runner_2win"),
  };
}

function collectMcu(ultrac: string, repo: string, tmp: string, allowMissing: boolean) {
  const libDir = path.join(repo, "lib");
  const helloSrc = path.join(tmp, "mcu_hello.ultra");
  const benchSrc = path.join(tmp, "mcu_bench.ultra");
  fs.writeFileSync(
    helloSrc,
    `fn main () -> i64 effects(pure)\n  return 42\nend\n`,
    "utf8"
  );
  fs.writeFileSync(
    benchSrc,
    `fn fib (n: i64) -> i64 effects(pure)\n  a = 0; b = 1\n  for i in 0..n\n    t = a + b; a = b; b = t\n  end\n  return a\nend\n\nfn main () -> i64 effects(pure)\n  acc = 0\n  for i in 0..32\n    acc = (acc * 31 + (fib (i % 20))) & 0x7FFFFFFF\n  end\n  return acc\nend\n`,
    "utf8"
  );

  const buildOne = (target: string, src: string, outName: string): number | null => {
    const outPath = path.join(tmp, outName);
    const res = runChecked(ultrac, ["build", "--target", target, "--lib-dir", libDir, src, "-o", outPath], {
      cwd: repo,
      label: `MCU build --target ${target} (${outName})`,
      allowFail: allowMissing,
    });
    if (res.status !== 0 || !fs.existsSync(outPath)) {
      if (allowMissing) return null;
      fail(`MCU target ${target} did not produce ${outPath}`);
    }
    return requirePos(fs.statSync(outPath).size, `mcu.${outName}`);
  };

  return {
    riscv32_virt_hello_bytes: buildOne("riscv32-virt", helloSrc, "rv32_hello.elf"),
    riscv32_virt_bench_bytes: buildOne("riscv32-virt", benchSrc, "rv32_bench.elf"),
    cortex_m4_mps2_hello_bytes: buildOne("cortex-m4-mps2", helloSrc, "cm4_hello.elf"),
    cortex_m4_mps2_bench_bytes: buildOne("cortex-m4-mps2", benchSrc, "cm4_bench.elf"),
  };
}

type ValidationMode = "strict" | "legacy_no_mcu" | "historical_anchor";

function validateStrictMetrics(m: ReleaseMetrics, mode: ValidationMode): void {
  if (m.schema_version !== 1) fail(`invalid schema_version: ${m.schema_version}`);

  // Always required across every release including historical v0.83.0 anchor
  requirePos(m.bench_index.empty_elf_bytes, "bench_index.empty_elf_bytes");
  requirePos(m.token_eval.program_total_tokens, "token_eval.program_total_tokens");
  requirePos(m.token_eval.lib_total_tokens, "token_eval.lib_total_tokens");
  requirePos(m.token_eval.total_corpus_files, "token_eval.total_corpus_files");
  requirePos(m.token_eval.total_corpus_tokens, "token_eval.total_corpus_tokens");

  requirePos(m.tests.lib_passed, "tests.lib_passed");
  requirePos(m.tests.total_passed, "tests.total_passed");

  if (!m.self_host.s2_eq_s3) fail("self_host.s2_eq_s3 must be true");
  requirePos(m.self_host.ultrac_size_bytes, "self_host.ultrac_size_bytes");
  requirePos(m.self_host.self_compile_ms, "self_host.self_compile_ms");
  requirePos(m.self_host.self_compile_peak_rss_kib, "self_host.self_compile_peak_rss_kib");

  const coreTargetKeys: Array<keyof ReleaseMetrics["targets_all"]> = [
    "macos_arm64_bytes",
    "macos_x86_64_bytes",
    "macos_universal_bytes",
    "linux_arm64_bytes",
    "linux_x86_64_bytes",
    "linux_riscv64_bytes",
    "windows_x86_64_bytes",
    "windows_arm64_bytes",
    "wasm_bytes",
    "wasi_bytes",
  ];
  for (const k of coreTargetKeys) {
    requirePos(m.targets_all[k], `targets_all.${k}`);
  }

  if (mode === "historical_anchor") {
    return;
  }

  requireNum(m.bench_index.score, "bench_index.score");
  requireNum(m.bench_index.time_score, "bench_index.time_score");
  requireNum(m.bench_index.memory_score, "bench_index.memory_score");
  requireNum(m.bench_index.source_score, "bench_index.source_score");
  requirePos(m.bench_index.passed, "bench_index.passed");
  requirePos(m.bench_index.total_tasks, "bench_index.total_tasks");
  requirePos(m.bench_index.wall_ms, "bench_index.wall_ms");
  requirePos(m.bench_index.compile_ms, "bench_index.compile_ms");
  requirePos(m.bench_index.rss_geo_kib, "bench_index.rss_geo_kib");
  requirePos(m.bench_index.array_max_rss_kib, "bench_index.array_max_rss_kib");
  requirePos(m.bench_index.suite_elf_bytes, "bench_index.suite_elf_bytes");
  requirePos(m.bench_index.tokens_o200k, "bench_index.tokens_o200k");
  requireNum(m.bench_index.extern_count, "bench_index.extern_count");

  requirePos(m.token_eval.canonical_tasks_tokens, "token_eval.canonical_tasks_tokens");
  requireNum(m.token_eval.canonical_tasks_delta_pct, "token_eval.canonical_tasks_delta_pct");
  requirePos(m.token_eval.program_same_files_count, "token_eval.program_same_files_count");
  requirePos(m.token_eval.program_same_files_tokens, "token_eval.program_same_files_tokens");
  requireNum(m.token_eval.program_same_files_delta_pct, "token_eval.program_same_files_delta_pct");

  requirePos(m.tests.tests_lang_passed, "tests.tests_lang_passed");
  requirePos(m.tests.tests_compiler_passed, "tests.tests_compiler_passed");
  requirePos(m.self_host.ultra_size_bytes, "self_host.ultra_size_bytes");

  requirePos(m.targets_all.wasm_simd_suite_bytes, "targets_all.wasm_simd_suite_bytes");
  requirePos(m.targets_all.wasm_mvp_suite_bytes, "targets_all.wasm_mvp_suite_bytes");
  requirePos(m.targets_all.wasi_suite_bytes, "targets_all.wasi_suite_bytes");

  requirePos(m.ui.goldens_passed, "ui.goldens_passed");
  requirePos(m.ui.goldens_total, "ui.goldens_total");
  requireNum(m.ui.bench_sw_alloc_bytes_per_frame, "ui.bench_sw_alloc_bytes_per_frame");
  requirePos(m.ui.bench_sw_kit8_us, "ui.bench_sw_kit8_us");
  requirePos(m.ui.bench_sw_gallery_dark_us, "ui.bench_sw_gallery_dark_us");
  requirePos(m.ui.bench_sw_gallery_light_us, "ui.bench_sw_gallery_light_us");

  if (mode === "strict") {
    requirePos(m.mcu.riscv32_virt_hello_bytes, "mcu.riscv32_virt_hello_bytes");
    requirePos(m.mcu.riscv32_virt_bench_bytes, "mcu.riscv32_virt_bench_bytes");
    requirePos(m.mcu.cortex_m4_mps2_hello_bytes, "mcu.cortex_m4_mps2_hello_bytes");
    requirePos(m.mcu.cortex_m4_mps2_bench_bytes, "mcu.cortex_m4_mps2_bench_bytes");
  }
}

function collectHistoricalAnchor(
  repo: string,
  tag: string,
  seedOpt: string | null,
  tokenScript: string,
  tmp: string
): ReleaseMetrics {
  const gitCommit = runChecked("git", ["rev-parse", `${tag}^{commit}`], {
    cwd: repo,
    label: `git rev-parse ${tag}^{commit}`,
  }).stdout.trim();

  let seedBin = seedOpt;
  if (!seedBin) {
    const seedOutDir = path.join(tmp, "v0830-seed");
    runChecked("sh", [path.join(repo, "tools/ultraboot/ci/fetch-seed.sh"), "--source-root", repo, "--out", seedOutDir], {
      cwd: repo,
      label: `fetch authenticated ${tag} seed`,
    });
    seedBin = path.join(seedOutDir, "S0");
  }
  if (!fs.existsSync(seedBin)) fail(`seed binary not found: ${seedBin}`);

  const wtDir = path.join(tmp, "anchor-wt");
  runChecked("git", ["worktree", "add", "--detach", wtDir, tag], {
    cwd: repo,
    label: `git worktree add --detach ${tag}`,
  });

  try {
    const outDir = path.join(tmp, "anchor-out");
    fs.mkdirSync(outDir, { recursive: true });
    const ultracEntry = fs.existsSync(path.join(wtDir, "examples/ultrac/schema.ultra"))
      ? "examples/ultrac"
      : "examples/ultrac/main.ultra";

    const s1 = path.join(outDir, "s1");
    const s2 = path.join(outDir, "s2");
    const s3 = path.join(outDir, "s3");

    runChecked(seedBin, ["build", "--native", ultracEntry, "-o", s1, "--lib-dir", "lib"], {
      cwd: wtDir,
      label: `${tag} S0 -> S1`,
    });
    const perf = measureCompileWithPeakRss(
      s1,
      ["build", "--native", ultracEntry, "-o", s2, "--lib-dir", "lib"],
      wtDir,
      `${tag} S1 -> S2 (self-compile)`
    );
    runChecked(s2, ["build", "--native", ultracEntry, "-o", s3, "--lib-dir", "lib"], {
      cwd: wtDir,
      label: `${tag} S2 -> S3`,
    });
    const s2EqS3 = sha256File(s2) === sha256File(s3);
    if (!s2EqS3) fail(`${tag} self-host failed: sha256(S2) != sha256(S3)`);

    // All 10 --target all binary sizes at anchor tag
    const allPrefix = path.join(outDir, "uc_all");
    runChecked(s2, ["build", "--target", "all", ultracEntry, "-o", allPrefix, "--lib-dir", "lib"], {
      cwd: wtDir,
      label: `${tag} --target all`,
    });
    const sz = (suffix: string, label: string) => {
      const p = `${allPrefix}${suffix}`;
      if (!fs.existsSync(p)) fail(`${tag} --target all missing ${p}`);
      return requirePos(fs.statSync(p).size, `${tag}.targets_all.${label}`);
    };

    // Empty ELF size (linux-x86_64) using bench/index/empty.ultra from current repo
    const emptyOut = path.join(outDir, "empty-linux-x86_64");
    runChecked(s2, ["build", "--target", "linux-x86_64", path.join(repo, "bench/index/empty.ultra"), "-o", emptyOut], {
      cwd: wtDir,
      label: `${tag} empty.ultra linux-x86_64`,
    });
    const emptyElfBytes = requirePos(fs.statSync(emptyOut).size, `${tag}.bench_index.empty_elf_bytes`);

    // Pure-Ultra lib/ tests at anchor tag
    const libFiles = walkUltra(path.join(wtDir, "lib")).length;
    const testRes = runChecked(s2, ["test", "--native", "lib", "--lib-dir", "lib"], {
      cwd: wtDir,
      label: `${tag} test --native lib`,
    });
    const mPass = `${testRes.stdout}\n${testRes.stderr}`.match(/(\d+)\s*\/\s*(\d+)\s+tests?\s+passed/i);
    if (!mPass) {
      fail(`${tag}: could not parse test summary from lib/ run:\n${testRes.stdout.slice(-400)}`);
    }
    const libPassed = requirePos(Number(mPass[1]), `${tag}.tests.lib_passed`);
    const libTotal = requirePos(Number(mPass[2]), `${tag}.tests.lib_total`);
    if (libPassed !== libTotal) fail(`${tag} lib tests had failures: ${libPassed}/${libTotal}`);

    // Token eval on anchor source tree (corpus only; canonical tasks didn't exist at v0.83.0)
    const tokJsonPath = path.join(outDir, "tokens-anchor.json");
    runChecked("bun", [tokenScript, "--root", wtDir, "--out", tokJsonPath, "--quiet"], {
      cwd: repo,
      label: `${tag} token-eval`,
    });
    const tokDoc = JSON.parse(fs.readFileSync(tokJsonPath, "utf8"));
    let progTotal = 0;
    let libTotalTok = 0;
    for (const f of tokDoc?.corpus?.files ?? []) {
      if (isLibOrCompilerSource(f.path)) {
        if (f.path.startsWith("lib/")) libTotalTok += f.tokens_o200k;
      } else {
        progTotal += f.tokens_o200k;
      }
    }

    const metrics: ReleaseMetrics = {
      schema_version: 1,
      historical_anchor: true,
      tag,
      git_commit: gitCommit,
      collected_at: new Date().toISOString(),
      host: {
        platform: process.platform,
        arch: process.arch,
        target: hostTarget(),
      },
      bench_index: {
        score: null,
        time_score: null,
        memory_score: null,
        source_score: null,
        passed: null,
        total_tasks: null,
        wall_ms: null,
        compile_ms: null,
        rss_geo_kib: null,
        array_max_rss_kib: null,
        empty_elf_bytes: emptyElfBytes,
        suite_elf_bytes: null,
        tokens_o200k: null,
        extern_count: null,
      },
      token_eval: {
        baseline: null,
        canonical_tasks_tokens: null,
        canonical_tasks_delta_pct: null,
        program_same_files_count: null,
        program_same_files_tokens: null,
        program_same_files_delta_pct: null,
        program_total_tokens: requirePos(progTotal, `${tag}.token_eval.program_total_tokens`),
        lib_total_tokens: requirePos(libTotalTok, `${tag}.token_eval.lib_total_tokens`),
        total_corpus_files: requirePos(tokDoc?.corpus?.totals?.files, `${tag}.token_eval.total_corpus_files`),
        total_corpus_tokens: requirePos(tokDoc?.corpus?.totals?.tokens_o200k, `${tag}.token_eval.total_corpus_tokens`),
      },
      tests: {
        tests_lang_files: 0,
        tests_lang_passed: 0,
        lib_files: libFiles,
        lib_passed: libPassed,
        tests_compiler_files: 0,
        tests_compiler_passed: 0,
        total_passed: libPassed,
      },
      self_host: {
        s2_eq_s3: s2EqS3,
        ultrac_size_bytes: requirePos(fs.statSync(s2).size, `${tag}.self_host.ultrac_size_bytes`),
        ultra_size_bytes: null,
        self_compile_ms: perf.elapsedMs,
        self_compile_peak_rss_kib: perf.peakRssKib,
      },
      targets_all: {
        macos_arm64_bytes: sz("-macos-arm64", "macos_arm64_bytes"),
        macos_x86_64_bytes: sz("-macos-x86_64", "macos_x86_64_bytes"),
        macos_universal_bytes: sz("-macos-universal", "macos_universal_bytes"),
        linux_arm64_bytes: sz("-linux-arm64", "linux_arm64_bytes"),
        linux_x86_64_bytes: sz("-linux-x86_64", "linux_x86_64_bytes"),
        linux_riscv64_bytes: sz("-linux-riscv64", "linux_riscv64_bytes"),
        windows_x86_64_bytes: sz("-windows-x86_64.exe", "windows_x86_64_bytes"),
        windows_arm64_bytes: sz("-windows-arm64.exe", "windows_arm64_bytes"),
        wasm_bytes: sz(".wasm", "wasm_bytes"),
        wasi_bytes: sz(".wasi.wasm", "wasi_bytes"),
        wasm_simd_suite_bytes: null,
        wasm_mvp_suite_bytes: null,
        wasi_suite_bytes: null,
      },
      ui: {
        goldens_passed: null,
        goldens_total: null,
        bench_sw_alloc_bytes_per_frame: null,
        bench_sw_kit8_us: null,
        bench_sw_gallery_dark_us: null,
        bench_sw_gallery_light_us: null,
        bench_sw_todo_us: null,
        bench_sw_runner_2win_us: null,
      },
      mcu: {
        riscv32_virt_hello_bytes: null,
        riscv32_virt_bench_bytes: null,
        cortex_m4_mps2_hello_bytes: null,
        cortex_m4_mps2_bench_bytes: null,
      },
    };
    validateStrictMetrics(metrics, "historical_anchor");
    return metrics;
  } finally {
    runChecked("git", ["worktree", "remove", "--force", wtDir], {
      cwd: repo,
      label: `git worktree remove ${wtDir}`,
      allowFail: true,
    });
  }
}

function verifyAnchorDeterministic(live: ReleaseMetrics, ref: ReleaseMetrics): void {
  const eq = (label: string, a: unknown, b: unknown) => {
    if (a !== b) fail(`historical anchor deterministic mismatch on ${label}: live=${JSON.stringify(a)} vs committed=${JSON.stringify(b)}`);
  };
  eq("tag", live.tag, ref.tag);
  eq("git_commit", live.git_commit, ref.git_commit);
  eq("bench_index.empty_elf_bytes", live.bench_index.empty_elf_bytes, ref.bench_index.empty_elf_bytes);
  eq("token_eval.program_total_tokens", live.token_eval.program_total_tokens, ref.token_eval.program_total_tokens);
  eq("token_eval.lib_total_tokens", live.token_eval.lib_total_tokens, ref.token_eval.lib_total_tokens);
  eq("token_eval.total_corpus_files", live.token_eval.total_corpus_files, ref.token_eval.total_corpus_files);
  eq("token_eval.total_corpus_tokens", live.token_eval.total_corpus_tokens, ref.token_eval.total_corpus_tokens);
  eq("tests.lib_files", live.tests.lib_files, ref.tests.lib_files);
  eq("tests.lib_passed", live.tests.lib_passed, ref.tests.lib_passed);
  eq("tests.total_passed", live.tests.total_passed, ref.tests.total_passed);
  eq("self_host.s2_eq_s3", live.self_host.s2_eq_s3, ref.self_host.s2_eq_s3);
  for (const k of [
    "macos_arm64_bytes",
    "macos_x86_64_bytes",
    "macos_universal_bytes",
    "linux_arm64_bytes",
    "linux_x86_64_bytes",
    "linux_riscv64_bytes",
    "windows_x86_64_bytes",
    "windows_arm64_bytes",
    "wasm_bytes",
    "wasi_bytes",
  ] as const) {
    eq(`targets_all.${k}`, live.targets_all[k], ref.targets_all[k]);
  }
}

type UnitFmt = (v: number) => string;

const fmtInt: UnitFmt = (v) => Math.round(v).toLocaleString("en-US");
const fmtDec2: UnitFmt = (v) => v.toFixed(2);
const fmtDec1: UnitFmt = (v) => v.toFixed(1);
const fmtMs: UnitFmt = (v) => `${v.toFixed(1)} ms`;
const fmtUs: UnitFmt = (v) => `${Math.round(v)} us`;
const fmtKib: UnitFmt = (v) =>
  Math.abs(v) >= 1000 ? `${Math.round(v).toLocaleString("en-US")} KiB` : `${v.toFixed(1)} KiB`;
const fmtBytes: UnitFmt = (v) => `${Math.round(v).toLocaleString("en-US")} B`;
const fmtMiB: UnitFmt = (v) => `${(v / (1024 * 1024)).toFixed(2)} MiB`;
const fmtPct: UnitFmt = (v) => `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;

function fmtDelta(d: number, unit: "int" | "dec2" | "ms" | "us" | "kib" | "bytes" | "mib" | "pp"): string {
  const sign = d > 0 ? "+" : "";
  switch (unit) {
    case "int":
      return `${sign}${Math.round(d).toLocaleString("en-US")}`;
    case "dec2":
      return `${sign}${d.toFixed(2)}`;
    case "ms":
      return `${sign}${d.toFixed(1)} ms`;
    case "us":
      return `${sign}${Math.round(d)} us`;
    case "kib":
      return Math.abs(d) >= 1000
        ? `${sign}${Math.round(d).toLocaleString("en-US")} KiB`
        : `${sign}${d.toFixed(1)} KiB`;
    case "bytes":
      return `${sign}${Math.round(d).toLocaleString("en-US")} B`;
    case "mib":
      return `${sign}${(d / (1024 * 1024)).toFixed(2)} MiB`;
    case "pp":
      return `${sign}${d.toFixed(2)} pp`;
  }
}

function renderDeltaTable(
  cur: ReleaseMetrics,
  prev: ReleaseMetrics,
  curLabel: string,
  opts?: { order?: "cur-first" | "base-first" }
): string {
  validateStrictMetrics(cur, "strict");
  validateStrictMetrics(prev, prev.historical_anchor ? "historical_anchor" : "legacy_no_mcu");

  const order = opts?.order ?? "cur-first";
  const prevLabel = prev.tag || "previous";
  const rows: Array<[string, string, string, string, string]> = [];

  const pushRow = (name: string, curCell: string, prevCell: string, deltaCell: string, pctCell: string) => {
    if (order === "base-first") {
      rows.push([name, prevCell, curCell, deltaCell, pctCell]);
    } else {
      rows.push([name, curCell, prevCell, deltaCell, pctCell]);
    }
  };

  const addNum = (
    name: string,
    c: number | null,
    p: number | null,
    fmt: UnitFmt,
    deltaUnit: "int" | "dec2" | "ms" | "us" | "kib" | "bytes" | "mib" | "pp",
    showPct = true
  ) => {
    if (c === null) fail(`current metric '${name}' is null`);
    if (p === null) {
      pushRow(name, fmt(c), "—", "NEW", "—");
      return;
    }
    const d = c - p;
    let pctStr = "—";
    if (showPct) {
      if (p === 0) pctStr = d === 0 ? "0.0%" : "—";
      else {
        const pct = (d * 100) / p;
        pctStr = `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
      }
    }
    pushRow(name, fmt(c), fmt(p), fmtDelta(d, deltaUnit), pctStr);
  };

  // Bench / Index
  addNum("Bench Ed.13 score", cur.bench_index.score, prev.bench_index.score, fmtDec2, "dec2");
  addNum("Bench Time score (T)", cur.bench_index.time_score, prev.bench_index.time_score, fmtDec2, "dec2");
  addNum("Bench Memory score (M)", cur.bench_index.memory_score, prev.bench_index.memory_score, fmtDec2, "dec2");
  addNum("Bench Source score (S)", cur.bench_index.source_score, prev.bench_index.source_score, fmtDec2, "dec2");
  if (prev.bench_index.passed === null || prev.bench_index.total_tasks === null || prev.bench_index.extern_count === null) {
    pushRow(
      "Bench exactness / extern",
      `${cur.bench_index.passed}/${cur.bench_index.total_tasks} (ext=${cur.bench_index.extern_count})`,
      "—",
      "NEW",
      "—"
    );
  } else {
    const dp = (cur.bench_index.passed ?? 0) - prev.bench_index.passed;
    pushRow(
      "Bench exactness / extern",
      `${cur.bench_index.passed}/${cur.bench_index.total_tasks} (ext=${cur.bench_index.extern_count})`,
      `${prev.bench_index.passed}/${prev.bench_index.total_tasks} (ext=${prev.bench_index.extern_count})`,
      `${dp > 0 ? "+" : ""}${dp}`,
      "0.0%"
    );
  }
  addNum("Bench wall (96 tasks)", cur.bench_index.wall_ms, prev.bench_index.wall_ms, fmtMs, "ms");
  addNum("Bench compile (suite)", cur.bench_index.compile_ms, prev.bench_index.compile_ms, fmtMs, "ms");
  addNum("Bench RSS geomean", cur.bench_index.rss_geo_kib, prev.bench_index.rss_geo_kib, fmtKib, "kib");
  addNum("Bench array max RSS", cur.bench_index.array_max_rss_kib, prev.bench_index.array_max_rss_kib, fmtKib, "kib");
  addNum("Empty ELF size", cur.bench_index.empty_elf_bytes, prev.bench_index.empty_elf_bytes, fmtBytes, "bytes");
  addNum("Suite ELF size", cur.bench_index.suite_elf_bytes, prev.bench_index.suite_elf_bytes, fmtBytes, "bytes");
  addNum("Bench suite tokens (o200k)", cur.bench_index.tokens_o200k, prev.bench_index.tokens_o200k, fmtInt, "int");

  // Token eval
  addNum("Token gate: canonical tasks Δ%", cur.token_eval.canonical_tasks_delta_pct, prev.token_eval.canonical_tasks_delta_pct, fmtPct, "pp", false);
  addNum("Token gate: program same-files Δ%", cur.token_eval.program_same_files_delta_pct, prev.token_eval.program_same_files_delta_pct, fmtPct, "pp", false);
  addNum("Program-facing tokens (o200k)", cur.token_eval.program_total_tokens, prev.token_eval.program_total_tokens, fmtInt, "int");
  addNum("lib/** tokens (informational)", cur.token_eval.lib_total_tokens, prev.token_eval.lib_total_tokens, fmtInt, "int");

  // Tests
  addNum("Tests passed (tests/lang)", cur.tests.tests_lang_passed, prev.tests.tests_lang_passed, fmtInt, "int");
  addNum("Tests passed (lib/)", cur.tests.lib_passed, prev.tests.lib_passed, fmtInt, "int");
  addNum("Tests passed (tests/compiler)", cur.tests.tests_compiler_passed, prev.tests.tests_compiler_passed, fmtInt, "int");
  addNum("Tests passed (total)", cur.tests.total_passed, prev.tests.total_passed, fmtInt, "int");

  // Self-host & compiler performance
  pushRow(
    "Self-host S2 == S3",
    cur.self_host.s2_eq_s3 ? "PASS" : "FAIL",
    prev.self_host.s2_eq_s3 ? "PASS" : "FAIL",
    "—",
    "—"
  );
  addNum("Self-compile time (S2->S3)", cur.self_host.self_compile_ms, prev.self_host.self_compile_ms, fmtMs, "ms");
  addNum("Self-compile peak RSS", cur.self_host.self_compile_peak_rss_kib, prev.self_host.self_compile_peak_rss_kib, fmtKib, "kib");
  addNum("ultrac native binary", cur.self_host.ultrac_size_bytes, prev.self_host.ultrac_size_bytes, fmtMiB, "mib");
  addNum("ultra native binary", cur.self_host.ultra_size_bytes, prev.self_host.ultra_size_bytes, fmtMiB, "mib");

  // --target all artifact sizes
  addNum("Target: macos-arm64", cur.targets_all.macos_arm64_bytes, prev.targets_all.macos_arm64_bytes, fmtMiB, "mib");
  addNum("Target: macos-x86_64", cur.targets_all.macos_x86_64_bytes, prev.targets_all.macos_x86_64_bytes, fmtMiB, "mib");
  addNum("Target: macos-universal", cur.targets_all.macos_universal_bytes, prev.targets_all.macos_universal_bytes, fmtMiB, "mib");
  addNum("Target: linux-arm64", cur.targets_all.linux_arm64_bytes, prev.targets_all.linux_arm64_bytes, fmtMiB, "mib");
  addNum("Target: linux-x86_64", cur.targets_all.linux_x86_64_bytes, prev.targets_all.linux_x86_64_bytes, fmtMiB, "mib");
  addNum("Target: linux-riscv64", cur.targets_all.linux_riscv64_bytes, prev.targets_all.linux_riscv64_bytes, fmtMiB, "mib");
  addNum("Target: windows-x86_64", cur.targets_all.windows_x86_64_bytes, prev.targets_all.windows_x86_64_bytes, fmtMiB, "mib");
  addNum("Target: windows-arm64", cur.targets_all.windows_arm64_bytes, prev.targets_all.windows_arm64_bytes, fmtMiB, "mib");
  addNum("Target: wasm (ultrac)", cur.targets_all.wasm_bytes, prev.targets_all.wasm_bytes, fmtMiB, "mib");
  addNum("Target: wasi (ultrac)", cur.targets_all.wasi_bytes, prev.targets_all.wasi_bytes, fmtMiB, "mib");
  addNum("Wasm SIMD128 (suite)", cur.targets_all.wasm_simd_suite_bytes, prev.targets_all.wasm_simd_suite_bytes, fmtBytes, "bytes");
  addNum("Wasm MVP (suite)", cur.targets_all.wasm_mvp_suite_bytes, prev.targets_all.wasm_mvp_suite_bytes, fmtBytes, "bytes");
  addNum("WASI (suite)", cur.targets_all.wasi_suite_bytes, prev.targets_all.wasi_suite_bytes, fmtBytes, "bytes");

  // UI
  if (prev.ui.goldens_passed === null || prev.ui.goldens_total === null) {
    pushRow("UI SW visual goldens", `${cur.ui.goldens_passed}/${cur.ui.goldens_total}`, "—", "NEW", "—");
  } else {
    const dg = (cur.ui.goldens_passed ?? 0) - prev.ui.goldens_passed;
    pushRow(
      "UI SW visual goldens",
      `${cur.ui.goldens_passed}/${cur.ui.goldens_total}`,
      `${prev.ui.goldens_passed}/${prev.ui.goldens_total}`,
      `${dg > 0 ? "+" : ""}${dg}`,
      "0.0%"
    );
  }
  addNum("ui_bench SW warm alloc", cur.ui.bench_sw_alloc_bytes_per_frame, prev.ui.bench_sw_alloc_bytes_per_frame, fmtBytes, "bytes");
  addNum("ui_bench SW kit8 median", cur.ui.bench_sw_kit8_us, prev.ui.bench_sw_kit8_us, fmtUs, "us");
  addNum("ui_bench SW gallery_dark", cur.ui.bench_sw_gallery_dark_us, prev.ui.bench_sw_gallery_dark_us, fmtUs, "us");
  addNum("ui_bench SW gallery_light", cur.ui.bench_sw_gallery_light_us, prev.ui.bench_sw_gallery_light_us, fmtUs, "us");

  // MCU
  addNum("MCU riscv32-virt hello ELF", cur.mcu.riscv32_virt_hello_bytes, prev.mcu.riscv32_virt_hello_bytes, fmtBytes, "bytes");
  addNum("MCU riscv32-virt bench ELF", cur.mcu.riscv32_virt_bench_bytes, prev.mcu.riscv32_virt_bench_bytes, fmtBytes, "bytes");
  addNum("MCU cortex-m4-mps2 hello ELF", cur.mcu.cortex_m4_mps2_hello_bytes, prev.mcu.cortex_m4_mps2_hello_bytes, fmtBytes, "bytes");
  addNum("MCU cortex-m4-mps2 bench ELF", cur.mcu.cortex_m4_mps2_bench_bytes, prev.mcu.cortex_m4_mps2_bench_bytes, fmtBytes, "bytes");

  const heading = order === "base-first" ? `## Metrics (${prevLabel} → ${curLabel})` : `## Metrics (vs ${prevLabel})`;
  const subtitle =
    order === "base-first"
      ? `_Collected on \`${cur.host.target}\`: \`${prevLabel}\` (\`${prev.host.target}\`, \`${prev.git_commit.slice(0, 7)}\`) → \`${curLabel}\` (\`${cur.git_commit.slice(0, 7)}\`)._`
      : `_Collected on \`${cur.host.target}\` (\`${cur.git_commit.slice(0, 7)}\`) vs \`${prevLabel}\` (\`${prev.host.target}\`, \`${prev.git_commit.slice(0, 7)}\`)._`;
  const headerRow =
    order === "base-first"
      ? `| Metric | ${prevLabel} | ${curLabel} | Δ | % |`
      : `| Metric | ${curLabel} | ${prevLabel} | Δ | % |`;

  const lines = [
    heading,
    "",
    subtitle,
    "",
    headerRow,
    "|---|---:|---:|---:|---:|",
    ...rows.map(([m, c1, c2, d, pct]) => `| ${m} | ${c1} | ${c2} | ${d} | ${pct} |`),
    "",
  ];
  return lines.join("\n");
}

function parseVersionTuple(tag: string): [number, number, number] {
  const m = tag.match(/^v(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!m) fail(`invalid version tag: ${tag}`);
  return [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : -1];
}

function cmpVersion(a: string, b: string): number {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

function findPreviousBaseline(dir: string, currentTag?: string): string {
  if (!fs.existsSync(dir)) fail(`release-metrics directory not found: ${dir}`);
  const tags = fs
    .readdirSync(dir)
    .filter((f) => /^v\d+\.\d+(\.\d+)?\.json$/.test(f))
    .map((f) => f.replace(/\.json$/, ""))
    .sort(cmpVersion);
  const filtered = currentTag ? tags.filter((t) => cmpVersion(t, currentTag) < 0) : tags;
  if (filtered.length === 0) {
    fail(`no previous release baseline JSON found in ${dir}${currentTag ? ` older than ${currentTag}` : ""}`);
  }
  return path.join(dir, `${filtered[filtered.length - 1]}.json`);
}

function main() {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (!sub || (sub !== "collect" && sub !== "collect-anchor" && sub !== "diff")) {
    fail("usage: bun tools/release/metrics.ts <collect|collect-anchor|diff> [options]");
  }

  const getArg = (flag: string): string | null => {
    const ix = args.indexOf(flag);
    return ix >= 0 && ix + 1 < args.length ? args[ix + 1] : null;
  };
  const hasFlag = (flag: string): boolean => args.includes(flag);

  if (sub === "collect-anchor") {
    const outPath = getArg("--out");
    if (!outPath) fail("collect-anchor requires --out <file.json>");
    const tag = getArg("--tag") ?? "v0.83.0";
    const repo = path.resolve(getArg("--repo") ?? process.cwd());
    const seedOpt = getArg("--seed") ? path.resolve(getArg("--seed")!) : null;
    const tokenScript = path.resolve(getArg("--token-eval-script") ?? path.join(repo, "evals/token-eval.ts"));
    const verifyRef = getArg("--verify-deterministic") ? path.resolve(getArg("--verify-deterministic")!) : null;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-anchor-metrics-"));
    try {
      const metrics = collectHistoricalAnchor(repo, tag, seedOpt, tokenScript, tmp);
      if (verifyRef) {
        if (!fs.existsSync(verifyRef)) fail(`--verify-deterministic file not found: ${verifyRef}`);
        const ref = JSON.parse(fs.readFileSync(verifyRef, "utf8")) as ReleaseMetrics;
        verifyAnchorDeterministic(metrics, ref);
      }
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), JSON.stringify(metrics, null, 2) + "\n", "utf8");
      console.log(
        `metrics.ts: wrote anchor ${tag} to ${outPath} (empty_elf=${metrics.bench_index.empty_elf_bytes}B, lib_tests=${metrics.tests.lib_passed}, S2==S3=true)`
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return;
  }

  if (sub === "collect") {
    const ultrac = getArg("--ultrac");
    const outPath = getArg("--out");
    if (!ultrac || !outPath) fail("collect requires --ultrac <bin> and --out <file.json>");
    const absUltrac = path.resolve(ultrac);
    if (!fs.existsSync(absUltrac)) fail(`ultrac binary not found: ${absUltrac}`);

    const repo = path.resolve(getArg("--repo") ?? process.cwd());
    const ultraOpt = getArg("--ultra") ? path.resolve(getArg("--ultra")!) : null;
    const manifestOpt = getArg("--manifest") ? path.resolve(getArg("--manifest")!) : null;
    const pureTestsJson = getArg("--pure-tests-json") ? path.resolve(getArg("--pure-tests-json")!) : null;
    const tokenBaseline = path.resolve(
      getArg("--token-baseline") ?? path.join(repo, "evals/token-baseline-v0.88.0.json")
    );
    const tokenScript = path.resolve(getArg("--token-eval-script") ?? path.join(repo, "evals/token-eval.ts"));
    const benchRuns = Number(getArg("--bench-runs") ?? "3");
    const benchJsonOpt = getArg("--bench-json") ? path.resolve(getArg("--bench-json")!) : null;
    const ci = hasFlag("--ci") || process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
    const allowMissingMcu = hasFlag("--allow-missing-mcu");
    const tag = getArg("--tag") ?? "unreleased";

    const gitSha =
      getArg("--git-commit") ??
      runChecked("git", ["rev-parse", "HEAD"], { cwd: repo, label: "git rev-parse HEAD" }).stdout.trim();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-release-metrics-"));
    try {
      const bench_index = collectBenchIndex(absUltrac, repo, tmp, benchRuns, ci, benchJsonOpt);
      const token_eval = collectTokenEval(repo, tokenBaseline, tokenScript, tmp);
      const tests = pureTestsJson ? collectTestsFromInventory(pureTestsJson) : collectTestsDirect(absUltrac, repo);
      const self_host = collectSelfHost(absUltrac, ultraOpt, repo, tmp);
      const targets_all = collectTargetsAll(absUltrac, manifestOpt, repo, tmp);
      const ui = collectUi(absUltrac, repo, tmp);
      const mcu = collectMcu(absUltrac, repo, tmp, allowMissingMcu);

      const hostOverride = getArg("--host-target");
      if (hostOverride && manifestOpt) {
        const man = JSON.parse(fs.readFileSync(manifestOpt, "utf8"));
        const ucRec = (man.targets ?? []).find((t: any) => t.target === hostOverride);
        const uRec = (man.cli_targets ?? []).find((t: any) => t.target === hostOverride);
        if (ucRec) self_host.ultrac_size_bytes = requirePos(ucRec.size_bytes, "manifest.host.ultrac_size_bytes");
        if (uRec) self_host.ultra_size_bytes = requirePos(uRec.size_bytes, "manifest.host.ultra_size_bytes");
      }

      const metrics: ReleaseMetrics = {
        schema_version: 1,
        tag,
        git_commit: gitSha,
        collected_at: new Date().toISOString(),
        host: {
          platform: hostOverride ? hostOverride.split("-")[0] : process.platform,
          arch: hostOverride ? hostOverride.split("-")[1] : process.arch,
          target: hostOverride ?? hostTarget(),
        },
        bench_index,
        token_eval,
        tests,
        self_host,
        targets_all,
        ui,
        mcu,
      };
      validateStrictMetrics(metrics, allowMissingMcu ? "legacy_no_mcu" : "strict");
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), JSON.stringify(metrics, null, 2) + "\n", "utf8");
      console.log(`metrics.ts: wrote ${outPath} (score=${bench_index.score}, tests=${tests.total_passed}, S2==S3=true)`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return;
  }

  // diff subcommand (supports dual-baseline: historical anchor v0.83.0 + previous release)
  const curPath = getArg("--current");
  if (!curPath) fail("diff requires --current <cur.json>");
  if (!fs.existsSync(curPath)) fail(`current metrics file not found: ${curPath}`);
  const cur = JSON.parse(fs.readFileSync(curPath, "utf8")) as ReleaseMetrics;
  const curLabel = getArg("--current-label") ?? (cur.tag && cur.tag !== "unreleased" ? cur.tag : "candidate");

  const baselinesDir = path.resolve(getArg("--baselines-dir") ?? path.join(process.cwd(), "evals/release-metrics"));
  let prevPath = getArg("--previous");
  if (!prevPath) {
    prevPath = findPreviousBaseline(baselinesDir, /^v\d+\.\d+(\.\d+)?$/.test(curLabel) ? curLabel : undefined);
  }
  if (!fs.existsSync(prevPath)) fail(`previous release baseline not found: ${prevPath}`);
  const prev = JSON.parse(fs.readFileSync(prevPath, "utf8")) as ReleaseMetrics;

  const noAnchor = hasFlag("--no-anchor");
  let anchorPath = getArg("--anchor");
  if (!anchorPath && !noAnchor) {
    const defaultAnchor = path.join(baselinesDir, "v0.83.0.json");
    if (fs.existsSync(defaultAnchor)) anchorPath = defaultAnchor;
  }
  if (anchorPath && !fs.existsSync(anchorPath)) fail(`anchor release baseline not found: ${anchorPath}`);

  const sections: string[] = [];
  if (anchorPath) {
    const anchor = JSON.parse(fs.readFileSync(anchorPath, "utf8")) as ReleaseMetrics;
    sections.push(renderDeltaTable(cur, anchor, curLabel, { order: "base-first" }));
    if (anchor.tag !== prev.tag) {
      sections.push(renderDeltaTable(cur, prev, curLabel, { order: "cur-first" }));
    }
  } else {
    sections.push(renderDeltaTable(cur, prev, curLabel, { order: "cur-first" }));
  }

  const md = sections.join("\n");
  const outMd = getArg("--out");
  if (outMd) {
    fs.mkdirSync(path.dirname(path.resolve(outMd)), { recursive: true });
    fs.writeFileSync(path.resolve(outMd), md, "utf8");
    console.log(
      `metrics.ts: wrote delta table(s)${anchorPath ? " (anchor + previous)" : ` vs ${prev.tag}`} to ${outMd}`
    );
  } else {
    process.stdout.write(md);
  }
}

main();
