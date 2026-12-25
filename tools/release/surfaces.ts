#!/usr/bin/env bun
/**
 * UltraLang Release Surfaces Renderer (`tools/release/surfaces.ts`)
 *
 * Deterministically renders and validates all versioned & numeric repo surfaces
 * from `release-metrics.json` (+ `v0.83.0` anchor and previous-release baseline).
 *
 * Managed surfaces:
 *   1. sites/ultra.leostera.dev/metrics.json    (machine-readable site data block)
 *   2. README.md                                (latest release snapshot + test count)
 *   3. sites/ultra.leostera.dev/install.sh      (example version tag)
 *   4. sites/ultra.leostera.dev/install.ps1     (example version tag)
 *   5. lib/cli/manual.ultra                     (ultra version & agent spec header)
 *   6. examples/ultrac/main.ultra               (ultrac version & agent spec header)
 *   7. tests/native_cli/fixtures/spec.txt       (agent spec header fixture)
 *   8. tools/ultraboot/release.ultra            (manifest release_version + exact ub_text length)
 *   9. tools/ultraboot/ci/stage-release-assets.sh (example version tag)
 *
 * Modes (exactly one required):
 *   --dry-run   Show unified diffs without modifying files (exit 0)
 *   --apply     Write/patch all managed surfaces idempotently
 *   --check     Fail closed (exit 1) if any managed surface is missing or stale
 *
 * Usage:
 *   bun tools/release/surfaces.ts --dry-run --metrics <release-metrics.json> \
 *     [--anchor <v0.83.0.json>] [--previous <prev.json>] [--version v0.89] [--repo .]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ReleaseMetrics } from "./metrics.ts";

function fail(msg: string): never {
  console.error(`surfaces.ts error: ${msg}`);
  process.exit(1);
}

function parseVersionTuple(tag: string): [number, number, number] {
  const m = tag.match(/^v(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!m) fail(`invalid version tag: '${tag}' (expected vMAJOR.MINOR or legacy vMAJOR.MINOR.PATCH)`);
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

function findPreviousBaseline(dir: string, currentTag: string): string {
  if (!fs.existsSync(dir)) fail(`baselines directory not found: ${dir}`);
  const tags = fs
    .readdirSync(dir)
    .filter((f) => /^v\d+\.\d+(\.\d+)?\.json$/.test(f))
    .map((f) => f.replace(/\.json$/, ""))
    .sort(cmpVersion);
  const older = tags.filter((t) => cmpVersion(t, currentTag) < 0);
  if (older.length === 0) fail(`no previous baseline older than ${currentTag} in ${dir}`);
  return path.join(dir, `${older[older.length - 1]}.json`);
}

function reqNum(v: number | null | undefined, label: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    fail(`required numeric metric missing in current metrics: ${label}`);
  }
  return v;
}

function deltaObj(cur: number | null, base: number | null): { delta: number | null; pct: number | null } {
  if (cur === null || base === null) return { delta: null, pct: null };
  const delta = Number((cur - base).toFixed(4));
  const pct = base === 0 ? (delta === 0 ? 0 : null) : Number((((cur - base) * 100) / base).toFixed(2));
  return { delta, pct };
}

function fmtPct(v: number | null): string {
  if (v === null) return "NEW";
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

function fmtSigned(v: number, digits = 0): string {
  const s = digits === 0 ? Math.round(v).toLocaleString("en-US") : v.toFixed(digits);
  return `${v > 0 ? "+" : ""}${s}`;
}

function fmtMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function buildSiteMetricsJson(
  version: string,
  cur: ReleaseMetrics,
  anchor: ReleaseMetrics,
  prev: ReleaseMetrics
): string {
  const score = reqNum(cur.bench_index.score, "bench_index.score");
  const tScore = reqNum(cur.bench_index.time_score, "bench_index.time_score");
  const mScore = reqNum(cur.bench_index.memory_score, "bench_index.memory_score");
  const sScore = reqNum(cur.bench_index.source_score, "bench_index.source_score");
  const passed = reqNum(cur.bench_index.passed, "bench_index.passed");
  const totalTasks = reqNum(cur.bench_index.total_tasks, "bench_index.total_tasks");
  const ext = reqNum(cur.bench_index.extern_count, "bench_index.extern_count");
  const wall = reqNum(cur.bench_index.wall_ms, "bench_index.wall_ms");
  const compile = reqNum(cur.bench_index.compile_ms, "bench_index.compile_ms");
  const rss = reqNum(cur.bench_index.rss_geo_kib, "bench_index.rss_geo_kib");
  const arrRss = reqNum(cur.bench_index.array_max_rss_kib, "bench_index.array_max_rss_kib");
  const emptyElf = reqNum(cur.bench_index.empty_elf_bytes, "bench_index.empty_elf_bytes");
  const suiteElf = reqNum(cur.bench_index.suite_elf_bytes, "bench_index.suite_elf_bytes");
  const suiteTok = reqNum(cur.bench_index.tokens_o200k, "bench_index.tokens_o200k");
  const tasksDelta = reqNum(cur.token_eval.canonical_tasks_delta_pct, "token_eval.canonical_tasks_delta_pct");
  const sameDelta = reqNum(cur.token_eval.program_same_files_delta_pct, "token_eval.program_same_files_delta_pct");
  const ultraBytes = reqNum(cur.self_host.ultra_size_bytes, "self_host.ultra_size_bytes");
  const uiGoldPass = reqNum(cur.ui.goldens_passed, "ui.goldens_passed");
  const uiGoldTot = reqNum(cur.ui.goldens_total, "ui.goldens_total");
  const uiAlloc = reqNum(cur.ui.bench_sw_alloc_bytes_per_frame, "ui.bench_sw_alloc_bytes_per_frame");
  const uiKit8 = reqNum(cur.ui.bench_sw_kit8_us, "ui.bench_sw_kit8_us");
  const uiDark = reqNum(cur.ui.bench_sw_gallery_dark_us, "ui.bench_sw_gallery_dark_us");
  const uiLight = reqNum(cur.ui.bench_sw_gallery_light_us, "ui.bench_sw_gallery_light_us");
  const rvHello = reqNum(cur.mcu.riscv32_virt_hello_bytes, "mcu.riscv32_virt_hello_bytes");
  const rvBench = reqNum(cur.mcu.riscv32_virt_bench_bytes, "mcu.riscv32_virt_bench_bytes");
  const cm4Hello = reqNum(cur.mcu.cortex_m4_mps2_hello_bytes, "mcu.cortex_m4_mps2_hello_bytes");
  const cm4Bench = reqNum(cur.mcu.cortex_m4_mps2_bench_bytes, "mcu.cortex_m4_mps2_bench_bytes");

  const fmtCell = (d: { delta: number | null; pct: number | null }, unit: string, digits = 0): string => {
    if (d.delta === null) return "NEW";
    const num = fmtSigned(d.delta, digits);
    const val = unit ? `${num} ${unit}` : num;
    return d.pct === null ? val : `${val} (${fmtPct(d.pct)})`;
  };
  const fmtMiBDelta = (curB: number, baseB: number | null): string => {
    if (baseB === null) return "NEW";
    const d = deltaObj(curB, baseB);
    const diffMib = (curB - baseB) / (1024 * 1024);
    return `${diffMib > 0 ? "+" : ""}${diffMib.toFixed(2)} MiB (${fmtPct(d.pct)})`;
  };

  const dScorePrev = deltaObj(score, prev.bench_index.score);
  const dTPrev = deltaObj(tScore, prev.bench_index.time_score);
  const dMPrev = deltaObj(mScore, prev.bench_index.memory_score);
  const dSPrev = deltaObj(sScore, prev.bench_index.source_score);
  const dWallPrev = deltaObj(wall, prev.bench_index.wall_ms);
  const dCompilePrev = deltaObj(compile, prev.bench_index.compile_ms);
  const dRssPrev = deltaObj(rss, prev.bench_index.rss_geo_kib);
  const dArrRssPrev = deltaObj(arrRss, prev.bench_index.array_max_rss_kib);
  const dEmptyAnchor = deltaObj(emptyElf, anchor.bench_index.empty_elf_bytes);
  const dEmptyPrev = deltaObj(emptyElf, prev.bench_index.empty_elf_bytes);
  const dSuiteElfPrev = deltaObj(suiteElf, prev.bench_index.suite_elf_bytes);
  const dSuiteTokPrev = deltaObj(suiteTok, prev.bench_index.tokens_o200k);
  const dTestsAnchor = deltaObj(cur.tests.total_passed, anchor.tests.total_passed);
  const dTestsPrev = deltaObj(cur.tests.total_passed, prev.tests.total_passed);
  const dSelfMsAnchor = deltaObj(cur.self_host.self_compile_ms, anchor.self_host.self_compile_ms);
  const dSelfMsPrev = deltaObj(cur.self_host.self_compile_ms, prev.self_host.self_compile_ms);
  const dSelfRssAnchor = deltaObj(cur.self_host.self_compile_peak_rss_kib, anchor.self_host.self_compile_peak_rss_kib);
  const dSelfRssPrev = deltaObj(cur.self_host.self_compile_peak_rss_kib, prev.self_host.self_compile_peak_rss_kib);
  const dWasmSimdPrev = deltaObj(cur.targets_all.wasm_simd_suite_bytes, prev.targets_all.wasm_simd_suite_bytes);
  const dWasmMvpPrev = deltaObj(cur.targets_all.wasm_mvp_suite_bytes, prev.targets_all.wasm_mvp_suite_bytes);
  const dWasiPrev = deltaObj(cur.targets_all.wasi_suite_bytes, prev.targets_all.wasi_suite_bytes);

  const doc = {
    schema_version: 1,
    version,
    git_commit: cur.git_commit,
    short_commit: cur.git_commit.slice(0, 7),
    host_target: cur.host.target,
    anchor_tag: anchor.tag,
    previous_tag: prev.tag,
    bench_index: {
      score,
      time_score: tScore,
      memory_score: mScore,
      source_score: sScore,
      passed,
      total_tasks: totalTasks,
      extern_count: ext,
      wall_ms: wall,
      compile_ms: compile,
      rss_geo_kib: rss,
      array_max_rss_kib: arrRss,
      empty_elf_bytes: emptyElf,
      suite_elf_bytes: suiteElf,
      tokens_o200k: suiteTok,
    },
    token_eval: cur.token_eval,
    tests: cur.tests,
    self_host: cur.self_host,
    targets_all: cur.targets_all,
    ui: cur.ui,
    mcu: cur.mcu,
    comparisons: {
      anchor: {
        tag: anchor.tag,
        git_commit: anchor.git_commit,
        host_target: anchor.host.target,
        empty_elf_bytes: dEmptyAnchor,
        tests_total_passed: dTestsAnchor,
        tests_lib_passed: deltaObj(cur.tests.lib_passed, anchor.tests.lib_passed),
        program_total_tokens: deltaObj(cur.token_eval.program_total_tokens, anchor.token_eval.program_total_tokens),
        self_compile_ms: dSelfMsAnchor,
        self_compile_peak_rss_kib: dSelfRssAnchor,
        ultrac_linux_x86_64_bytes: deltaObj(cur.targets_all.linux_x86_64_bytes, anchor.targets_all.linux_x86_64_bytes),
      },
      previous: {
        tag: prev.tag,
        git_commit: prev.git_commit,
        host_target: prev.host.target,
        bench_score: dScorePrev,
        bench_wall_ms: dWallPrev,
        bench_compile_ms: dCompilePrev,
        bench_rss_geo_kib: dRssPrev,
        suite_elf_bytes: dSuiteElfPrev,
        bench_tokens_o200k: dSuiteTokPrev,
        tests_total_passed: dTestsPrev,
        self_compile_ms: dSelfMsPrev,
        ultrac_linux_x86_64_bytes: deltaObj(cur.targets_all.linux_x86_64_bytes, prev.targets_all.linux_x86_64_bytes),
      },
    },
    display: {
      score: score.toFixed(2),
      score_vs_prev: fmtCell(dScorePrev, "", 2),
      time_score: tScore.toFixed(2),
      time_score_vs_prev: fmtCell(dTPrev, "", 2),
      memory_score: mScore.toFixed(2),
      memory_score_vs_prev: fmtCell(dMPrev, "", 2),
      source_score: sScore.toFixed(2),
      source_score_vs_prev: fmtCell(dSPrev, "", 2),
      exactness: `${passed}/${totalTasks} (ext=${ext})`,
      wall_ms: `${wall.toFixed(1)} ms`,
      wall_vs_prev: fmtCell(dWallPrev, "ms", 1),
      compile_ms: `${compile.toFixed(1)} ms`,
      compile_vs_prev: fmtCell(dCompilePrev, "ms", 1),
      rss_geo_kib: `${rss.toFixed(1)} KiB`,
      rss_vs_prev: fmtCell(dRssPrev, "KiB", 1),
      array_max_rss_kib: `${arrRss.toFixed(1)} KiB`,
      array_rss_vs_prev: fmtCell(dArrRssPrev, "KiB", 1),
      empty_elf: `${emptyElf.toLocaleString("en-US")} B`,
      empty_elf_anchor: `${anchor.bench_index.empty_elf_bytes.toLocaleString("en-US")} B`,
      empty_elf_vs_anchor: fmtCell(dEmptyAnchor, "B", 0),
      empty_elf_vs_prev: fmtCell(dEmptyPrev, "B", 0),
      suite_elf: `${suiteElf.toLocaleString("en-US")} B`,
      suite_elf_vs_prev: fmtCell(dSuiteElfPrev, "B", 0),
      suite_tokens: suiteTok.toLocaleString("en-US"),
      suite_tokens_vs_prev: fmtCell(dSuiteTokPrev, "", 0),
      token_tasks_delta: `${tasksDelta > 0 ? "+" : ""}${tasksDelta.toFixed(2)}%`,
      token_program_delta: `${sameDelta > 0 ? "+" : ""}${sameDelta.toFixed(2)}%`,
      program_tokens: cur.token_eval.program_total_tokens.toLocaleString("en-US"),
      program_tokens_anchor: anchor.token_eval.program_total_tokens.toLocaleString("en-US"),
      lib_tokens: cur.token_eval.lib_total_tokens.toLocaleString("en-US"),
      tests_total: cur.tests.total_passed.toLocaleString("en-US"),
      tests_anchor: anchor.tests.total_passed.toLocaleString("en-US"),
      tests_vs_anchor: fmtCell(dTestsAnchor, "", 0),
      tests_vs_prev: fmtCell(dTestsPrev, "", 0),
      tests_breakdown: `${cur.tests.tests_lang_passed} lang · ${cur.tests.lib_passed} lib · ${cur.tests.tests_compiler_passed} compiler`,
      self_host_status: cur.self_host.s2_eq_s3 ? "PASS (S2 == S3)" : "FAIL",
      self_compile_ms: `${cur.self_host.self_compile_ms.toFixed(1)} ms`,
      self_compile_anchor: `${anchor.self_host.self_compile_ms.toFixed(1)} ms`,
      self_compile_vs_anchor: fmtCell(dSelfMsAnchor, "ms", 1),
      self_compile_vs_prev: fmtCell(dSelfMsPrev, "ms", 1),
      self_compile_rss: `${Math.round(cur.self_host.self_compile_peak_rss_kib).toLocaleString("en-US")} KiB`,
      self_compile_rss_anchor: `${Math.round(anchor.self_host.self_compile_peak_rss_kib).toLocaleString("en-US")} KiB`,
      self_compile_rss_vs_anchor: fmtCell(dSelfRssAnchor, "KiB", 0),
      self_compile_rss_vs_prev: fmtCell(dSelfRssPrev, "KiB", 0),
      ultrac_size: fmtMiB(cur.self_host.ultrac_size_bytes),
      ultrac_anchor: fmtMiB(anchor.targets_all.linux_x86_64_bytes),
      ultrac_vs_anchor: fmtMiBDelta(cur.targets_all.linux_x86_64_bytes, anchor.targets_all.linux_x86_64_bytes),
      ultrac_vs_prev: fmtMiBDelta(cur.targets_all.linux_x86_64_bytes, prev.targets_all.linux_x86_64_bytes),
      ultra_size: fmtMiB(ultraBytes),
      ultra_vs_prev: fmtMiBDelta(ultraBytes, prev.self_host.ultra_size_bytes),
      target_macos_arm64: fmtMiB(cur.targets_all.macos_arm64_bytes),
      target_macos_x86_64: fmtMiB(cur.targets_all.macos_x86_64_bytes),
      target_macos_universal: fmtMiB(cur.targets_all.macos_universal_bytes),
      target_linux_arm64: fmtMiB(cur.targets_all.linux_arm64_bytes),
      target_linux_x86_64: fmtMiB(cur.targets_all.linux_x86_64_bytes),
      target_linux_riscv64: fmtMiB(cur.targets_all.linux_riscv64_bytes),
      target_windows_x86_64: fmtMiB(cur.targets_all.windows_x86_64_bytes),
      target_windows_arm64: fmtMiB(cur.targets_all.windows_arm64_bytes),
      target_wasm: fmtMiB(cur.targets_all.wasm_bytes),
      target_wasi: fmtMiB(cur.targets_all.wasi_bytes),
      wasm_simd_suite: `${reqNum(cur.targets_all.wasm_simd_suite_bytes, "wasm_simd_suite_bytes").toLocaleString("en-US")} B`,
      wasm_simd_vs_prev: fmtCell(dWasmSimdPrev, "B", 0),
      wasm_mvp_suite: `${reqNum(cur.targets_all.wasm_mvp_suite_bytes, "wasm_mvp_suite_bytes").toLocaleString("en-US")} B`,
      wasm_mvp_vs_prev: fmtCell(dWasmMvpPrev, "B", 0),
      wasi_suite: `${reqNum(cur.targets_all.wasi_suite_bytes, "wasi_suite_bytes").toLocaleString("en-US")} B`,
      wasi_vs_prev: fmtCell(dWasiPrev, "B", 0),
      ui_goldens: `${uiGoldPass}/${uiGoldTot}`,
      ui_alloc: `${uiAlloc} B/frame`,
      ui_kit8: `${Math.round(uiKit8)} us`,
      ui_gallery_dark: `${Math.round(uiDark)} us`,
      ui_gallery_light: `${Math.round(uiLight)} us`,
      mcu_rv32_hello: `${rvHello.toLocaleString("en-US")} B`,
      mcu_rv32_bench: `${rvBench.toLocaleString("en-US")} B`,
      mcu_cm4_hello: `${cm4Hello.toLocaleString("en-US")} B`,
      mcu_cm4_bench: `${cm4Bench.toLocaleString("en-US")} B`,
    },
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

function renderReadmeMetricsBlock(
  version: string,
  cur: ReleaseMetrics,
  anchor: ReleaseMetrics,
  prev: ReleaseMetrics
): string {
  const score = reqNum(cur.bench_index.score, "bench_index.score");
  const wall = reqNum(cur.bench_index.wall_ms, "bench_index.wall_ms");
  const compile = reqNum(cur.bench_index.compile_ms, "bench_index.compile_ms");
  const rss = reqNum(cur.bench_index.rss_geo_kib, "bench_index.rss_geo_kib");
  const emptyElf = reqNum(cur.bench_index.empty_elf_bytes, "bench_index.empty_elf_bytes");
  const suiteElf = reqNum(cur.bench_index.suite_elf_bytes, "bench_index.suite_elf_bytes");
  const passed = reqNum(cur.bench_index.passed, "bench_index.passed");
  const totalTasks = reqNum(cur.bench_index.total_tasks, "bench_index.total_tasks");
  const ext = reqNum(cur.bench_index.extern_count, "bench_index.extern_count");
  const tasksDelta = reqNum(cur.token_eval.canonical_tasks_delta_pct, "token_eval.canonical_tasks_delta_pct");
  const sameDelta = reqNum(cur.token_eval.program_same_files_delta_pct, "token_eval.program_same_files_delta_pct");
  const uiGoldPass = reqNum(cur.ui.goldens_passed, "ui.goldens_passed");
  const uiGoldTot = reqNum(cur.ui.goldens_total, "ui.goldens_total");
  const uiAlloc = reqNum(cur.ui.bench_sw_alloc_bytes_per_frame, "ui.bench_sw_alloc_bytes_per_frame");
  const rvHello = reqNum(cur.mcu.riscv32_virt_hello_bytes, "mcu.riscv32_virt_hello_bytes");
  const cm4Hello = reqNum(cur.mcu.cortex_m4_mps2_hello_bytes, "mcu.cortex_m4_mps2_hello_bytes");

  const dScorePrev = deltaObj(score, prev.bench_index.score);
  const dWallPrev = deltaObj(wall, prev.bench_index.wall_ms);
  const dCompilePrev = deltaObj(compile, prev.bench_index.compile_ms);
  const dRssPrev = deltaObj(rss, prev.bench_index.rss_geo_kib);
  const dEmptyAnchor = deltaObj(emptyElf, anchor.bench_index.empty_elf_bytes);
  const dTestsAnchor = deltaObj(cur.tests.total_passed, anchor.tests.total_passed);
  const dTestsPrev = deltaObj(cur.tests.total_passed, prev.tests.total_passed);

  const lines = [
    "<!-- ultra-release-metrics:start -->",
    `### Latest release snapshot (\`${version}\`, \`${cur.git_commit.slice(0, 7)}\`, \`${cur.host.target}\`)`,
    "",
    "| Metric | Value | Delta |",
    "| --- | ---: | --- |",
    `| Language-Index Ed.13 score (${passed}/${totalTasks}, \`ext=${ext}\`) | \`${score.toFixed(2)}\` | \`${fmtSigned(dScorePrev.delta ?? 0, 2)}\` (${fmtPct(dScorePrev.pct)}) vs \`${prev.tag}\` |`,
    `| Language-Index wall / compile / RSS | \`${wall.toFixed(1)} ms\` / \`${compile.toFixed(1)} ms\` / \`${rss.toFixed(1)} KiB\` | wall ${fmtPct(dWallPrev.pct)}, compile ${fmtPct(dCompilePrev.pct)}, RSS ${fmtPct(dRssPrev.pct)} vs \`${prev.tag}\` |`,
    `| Empty ELF / Suite ELF (\`linux-x86_64\`) | \`${emptyElf.toLocaleString("en-US")} B\` / \`${suiteElf.toLocaleString("en-US")} B\` | empty ELF ${fmtPct(dEmptyAnchor.pct)} vs \`${anchor.tag}\` (\`${anchor.bench_index.empty_elf_bytes.toLocaleString("en-US")} B\`) |`,
    `| Pure-Ultra tests (\`lib/\` + \`tests/lang\` + \`tests/compiler\`) | \`${cur.tests.total_passed.toLocaleString("en-US")}\` | \`${fmtSigned(dTestsAnchor.delta ?? 0)}\` (${fmtPct(dTestsAnchor.pct)}) vs \`${anchor.tag}\`; \`${fmtSigned(dTestsPrev.delta ?? 0)}\` vs \`${prev.tag}\` |`,
    `| Token gate (\`o200k_base\` vs \`${cur.token_eval.baseline}\`) | tasks \`${tasksDelta > 0 ? "+" : ""}${tasksDelta.toFixed(2)}%\`, program \`${sameDelta > 0 ? "+" : ""}${sameDelta.toFixed(2)}%\` | Program-facing corpus only |`,
    `| Self-host \`S2 == S3\` (\`ultrac\` / \`ultra\`) | \`PASS\` (\`${fmtMiB(cur.self_host.ultrac_size_bytes)}\` / \`${fmtMiB(reqNum(cur.self_host.ultra_size_bytes, "self_host.ultra_size_bytes"))}\`) | Self-compile \`${cur.self_host.self_compile_ms.toFixed(1)} ms\` · \`${Math.round(cur.self_host.self_compile_peak_rss_kib).toLocaleString("en-US")} KiB\` peak RSS |`,
    `| UI toolkit (SW goldens / warm alloc) | \`${uiGoldPass}/${uiGoldTot}\` · \`${uiAlloc} B/frame\` | Pure UltraLang (zero C/ObjC) |`,
    `| Bare-metal MCU hello ELF (\`rv32-virt\` / \`cm4-mps2\`) | \`${rvHello} B\` / \`${cm4Hello} B\` | Zero-OS ELF32 + \`--format bin\\|hex\\|uf2\` |`,
    "<!-- ultra-release-metrics:end -->",
  ];
  return lines.join("\n");
}

function patchReadme(
  original: string,
  version: string,
  cur: ReleaseMetrics,
  anchor: ReleaseMetrics,
  prev: ReleaseMetrics
): string {
  const block = renderReadmeMetricsBlock(version, cur, anchor, prev);
  let out = original;

  const markerRe = /<!-- ultra-release-metrics:start -->[\s\S]*?<!-- ultra-release-metrics:end -->/;
  if (markerRe.test(out)) {
    out = out.replace(markerRe, () => block);
  } else {
    const anchorHeading = "## Performance at a glance\n";
    const ix = out.indexOf(anchorHeading);
    if (ix < 0) fail("README.md missing '## Performance at a glance' heading");
    const insertAt = ix + anchorHeading.length;
    out = out.slice(0, insertAt) + "\n" + block + "\n" + out.slice(insertAt);
  }

  // Keep the tests/ row count synchronized with current verified total_passed
  const testsRowRe =
    /(\|\s*\[`tests\/`\]\(tests\/\)\s*\|\s*Native language, compiler, and CLI suites \()([0-9,]+\+?)(\s+dynamically discovered tests run across `lib\/`, `tests\/`, and `examples\/`\)\s*\|)/;
  if (!testsRowRe.test(out)) {
    fail("README.md missing expected tests/ inventory row");
  }
  out = out.replace(testsRowRe, `$1${cur.tests.total_passed.toLocaleString("en-US")}$3`);
  return out;
}

function replaceExactCount(content: string, re: RegExp, replacement: string, expectedMatches: number, label: string): string {
  const matches = content.match(re);
  const count = matches ? matches.length : 0;
  if (count !== expectedMatches) {
    fail(`${label}: expected ${expectedMatches} match(es) for ${re}, found ${count}`);
  }
  return content.replace(re, replacement);
}

function patchUltrabootRelease(content: string, version: string): string {
  const re =
    /ub_append m \(ub_text ",\\"tool\\":\\"ultraboot\\",\\"release_version\\":\\"v\d+\.\d+(?:\.\d+)?\\",\\"candidate_only\\":true,\\"seed_release\\":\\"(v\d+\.\d+(?:\.\d+)?)\\",\\"seed_sha256\\":"\s+(\d+)\)/g;
  const matches = [...content.matchAll(re)];
  if (matches.length !== 1) {
    fail(`tools/ultraboot/release.ultra: expected 1 release_version ub_text literal, found ${matches.length}`);
  }
  const seedRel = matches[0][1];
  const rawInner = `,"tool":"ultraboot","release_version":"${version}","candidate_only":true,"seed_release":"${seedRel}","seed_sha256":`;
  const byteLen = Buffer.byteLength(rawInner, "utf8");
  const escaped = rawInner.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return content.replace(re, `ub_append m (ub_text "${escaped}" ${byteLen})`);
}

interface SurfaceEdit {
  relPath: string;
  absPath: string;
  before: string | null;
  after: string;
  changed: boolean;
}

function computeUnifiedDiff(relPath: string, before: string | null, after: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-surfaces-diff-"));
  try {
    const aPath = path.join(tmp, "before");
    const bPath = path.join(tmp, "after");
    fs.writeFileSync(aPath, before ?? "", "utf8");
    fs.writeFileSync(bPath, after, "utf8");
    const res = spawnSync(
      "diff",
      ["-u", "--label", before === null ? "/dev/null" : `a/${relPath}`, "--label", `b/${relPath}`, aPath, bPath],
      { encoding: "utf8" }
    );
    return res.stdout ?? "";
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function planSurfaces(
  repo: string,
  version: string,
  cur: ReleaseMetrics,
  anchor: ReleaseMetrics,
  prev: ReleaseMetrics
): SurfaceEdit[] {
  const readReq = (rel: string): string => {
    const p = path.join(repo, rel);
    if (!fs.existsSync(p)) fail(`managed surface not found: ${rel}`);
    return fs.readFileSync(p, "utf8");
  };

  const makeEdit = (relPath: string, before: string | null, after: string): SurfaceEdit => ({
    relPath,
    absPath: path.join(repo, relPath),
    before,
    after,
    changed: before !== after,
  });

  const edits: SurfaceEdit[] = [];

  // 1. sites/ultra.leostera.dev/metrics.json
  const siteMetricsRel = "sites/ultra.leostera.dev/metrics.json";
  const siteMetricsAbs = path.join(repo, siteMetricsRel);
  const siteBefore = fs.existsSync(siteMetricsAbs) ? fs.readFileSync(siteMetricsAbs, "utf8") : null;
  edits.push(makeEdit(siteMetricsRel, siteBefore, buildSiteMetricsJson(version, cur, anchor, prev)));

  // 2. README.md
  const readmeBefore = readReq("README.md");
  edits.push(makeEdit("README.md", readmeBefore, patchReadme(readmeBefore, version, cur, anchor, prev)));

  // 3. sites/ultra.leostera.dev/install.sh
  const installShBefore = readReq("sites/ultra.leostera.dev/install.sh");
  let installShAfter = replaceExactCount(
    installShBefore,
    /(#   --version <tag>\s+Release tag to install, e\.g\. )v\d+\.\d+(?:\.\d+)?( \(default: latest\))/g,
    `$1${version}$2`,
    1,
    "install.sh header comment"
  );
  installShAfter = replaceExactCount(
    installShAfter,
    /(# Accept two-part \()v\d+\.\d+(?:\.\d+)?(\) and legacy three-part)/g,
    `$1${version}$2`,
    1,
    "install.sh validate comment"
  );
  installShAfter = replaceExactCount(
    installShAfter,
    /('vMAJOR\.MINOR' such as )v\d+\.\d+(?:\.\d+)?(, or legacy)/g,
    `$1${version}$2`,
    1,
    "install.sh error message"
  );
  edits.push(makeEdit("sites/ultra.leostera.dev/install.sh", installShBefore, installShAfter));

  // 4. sites/ultra.leostera.dev/install.ps1
  const installPs1Before = readReq("sites/ultra.leostera.dev/install.ps1");
  let installPs1After = replaceExactCount(
    installPs1Before,
    /(Release tag, e\.g\. )v\d+\.\d+(?:\.\d+)?( or \d+\.\d+ \(default: latest\)\.)/g,
    `$1${version}$2`,
    1,
    "install.ps1 header comment"
  );
  installPs1After = replaceExactCount(
    installPs1After,
    /(# Accept two-part \()v\d+\.\d+(?:\.\d+)?(\) and legacy three-part)/g,
    `$1${version}$2`,
    1,
    "install.ps1 validate comment"
  );
  installPs1After = replaceExactCount(
    installPs1After,
    /('vMAJOR\.MINOR' such as )v\d+\.\d+(?:\.\d+)?(, or legacy)/g,
    `$1${version}$2`,
    1,
    "install.ps1 error message"
  );
  edits.push(makeEdit("sites/ultra.leostera.dev/install.ps1", installPs1Before, installPs1After));

  // 5. lib/cli/manual.ultra
  const manualBefore = readReq("lib/cli/manual.ultra");
  let manualAfter = replaceExactCount(
    manualBefore,
    /(io_write 1 "ultra )v\d+\.\d+(?:\.\d+)?(\\n")/g,
    `$1${version}$2`,
    1,
    "lib/cli/manual.ultra ultra version"
  );
  manualAfter = replaceExactCount(
    manualAfter,
    /(io_write 1 "# ultralang )v\d+\.\d+(?:\.\d+)?( — Agent Spec\\n)/g,
    `$1${version}$2`,
    1,
    "lib/cli/manual.ultra spec header"
  );
  edits.push(makeEdit("lib/cli/manual.ultra", manualBefore, manualAfter));

  // 6. examples/ultrac/main.ultra
  const ultracBefore = readReq("examples/ultrac/main.ultra");
  let ultracAfter = replaceExactCount(
    ultracBefore,
    /(io_write 1 "ultrac )v\d+\.\d+(?:\.\d+)?(\\n")/g,
    `$1${version}$2`,
    1,
    "examples/ultrac/main.ultra ultrac version"
  );
  ultracAfter = replaceExactCount(
    ultracAfter,
    /(io_write 1 "# ultralang )v\d+\.\d+(?:\.\d+)?( — Agent Spec \(self-hosted ultrac, zero-cc, ext:0\)\\n")/g,
    `$1${version}$2`,
    1,
    "examples/ultrac/main.ultra spec header"
  );
  edits.push(makeEdit("examples/ultrac/main.ultra", ultracBefore, ultracAfter));

  // 7. tests/native_cli/fixtures/spec.txt
  const specBefore = readReq("tests/native_cli/fixtures/spec.txt");
  const specAfter = replaceExactCount(
    specBefore,
    /^(# ultralang )v\d+\.\d+(?:\.\d+)?( — Agent Spec)$/gm,
    `$1${version}$2`,
    1,
    "tests/native_cli/fixtures/spec.txt header"
  );
  edits.push(makeEdit("tests/native_cli/fixtures/spec.txt", specBefore, specAfter));

  // 8. tools/ultraboot/release.ultra (exact ub_text byte length preserved)
  const relUltraBefore = readReq("tools/ultraboot/release.ultra");
  edits.push(makeEdit("tools/ultraboot/release.ultra", relUltraBefore, patchUltrabootRelease(relUltraBefore, version)));

  // 9. tools/ultraboot/ci/stage-release-assets.sh
  const stageShBefore = readReq("tools/ultraboot/ci/stage-release-assets.sh");
  const stageShAfter = replaceExactCount(
    stageShBefore,
    /(expected vMAJOR\.MINOR such as )v\d+\.\d+(?:\.\d+)?(, or legacy)/g,
    `$1${version}$2`,
    1,
    "stage-release-assets.sh version hint"
  );
  edits.push(makeEdit("tools/ultraboot/ci/stage-release-assets.sh", stageShBefore, stageShAfter));

  // 10. lib/binfmt/pkg.ultra & lib/cli/bundle.ultra (two-part default version without leading 'v')
  const bareVer = version.replace(/^v/, "");
  const pkgUltraBefore = readReq("lib/binfmt/pkg.ultra");
  const pkgUltraAfter = replaceExactCount(
    pkgUltraBefore,
    /(s\.version\s*=\s*_pkg_bytes ")[0-9]+\.[0-9]+(?:\.[0-9]+)?(" )[0-9]+/g,
    `$1${bareVer}$2${bareVer.length}`,
    1,
    "lib/binfmt/pkg.ultra default version"
  );
  edits.push(makeEdit("lib/binfmt/pkg.ultra", pkgUltraBefore, pkgUltraAfter));

  const cliBunBefore = readReq("lib/cli/bundle.ultra");
  let cliBunAfter = replaceExactCount(
    cliBunBefore,
    /(--version <M\.m>\s+Two-part version string \(default: )[0-9]+\.[0-9]+(?:\.[0-9]+)?(\))/g,
    `$1${bareVer}$2`,
    1,
    "lib/cli/bundle.ultra usage default version"
  );
  cliBunAfter = replaceExactCount(
    cliBunAfter,
    /(bytes_push ver_b ")[0-9]+\.[0-9]+(?:\.[0-9]+)?(")/g,
    `$1${bareVer}$2`,
    1,
    "lib/cli/bundle.ultra ver_b default"
  );
  edits.push(makeEdit("lib/cli/bundle.ultra", cliBunBefore, cliBunAfter));

  return edits;
}

function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | null => {
    const ix = args.indexOf(flag);
    return ix >= 0 && ix + 1 < args.length ? args[ix + 1] : null;
  };
  const hasFlag = (flag: string): boolean => args.includes(flag);

  const modeFlags = [hasFlag("--dry-run"), hasFlag("--apply"), hasFlag("--check")].filter(Boolean).length;
  if (modeFlags !== 1) {
    fail("specify exactly one mode: --dry-run | --apply | --check");
  }
  const mode = hasFlag("--dry-run") ? "dry-run" : hasFlag("--apply") ? "apply" : "check";

  const metricsPath = getArg("--metrics");
  if (!metricsPath) fail("requires --metrics <release-metrics.json>");
  if (!fs.existsSync(metricsPath)) fail(`metrics file not found: ${metricsPath}`);
  const cur = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as ReleaseMetrics;

  const repo = path.resolve(getArg("--repo") ?? process.cwd());
  const version = getArg("--version") ?? (cur.tag && /^v\d+\.\d+/.test(cur.tag) ? cur.tag : "v0.89");
  parseVersionTuple(version);

  const baselinesDir = path.resolve(getArg("--baselines-dir") ?? path.join(repo, "evals/release-metrics"));
  const anchorPath = path.resolve(getArg("--anchor") ?? path.join(baselinesDir, "v0.83.0.json"));
  if (!fs.existsSync(anchorPath)) fail(`anchor baseline not found: ${anchorPath}`);
  const anchor = JSON.parse(fs.readFileSync(anchorPath, "utf8")) as ReleaseMetrics;

  const prevPath = getArg("--previous")
    ? path.resolve(getArg("--previous")!)
    : findPreviousBaseline(baselinesDir, version);
  if (!fs.existsSync(prevPath)) fail(`previous baseline not found: ${prevPath}`);
  const prev = JSON.parse(fs.readFileSync(prevPath, "utf8")) as ReleaseMetrics;

  const edits = planSurfaces(repo, version, cur, anchor, prev);
  const changed = edits.filter((e) => e.changed);
  const unchanged = edits.filter((e) => !e.changed);

  if (mode === "check") {
    if (changed.length > 0) {
      console.error(`surfaces.ts --check FAILED: ${changed.length}/${edits.length} surface(s) stale or missing:`);
      for (const e of changed) {
        console.error(`  - ${e.relPath} (${e.before === null ? "MISSING" : "STALE"})`);
      }
      process.exit(1);
    }
    console.log(`surfaces.ts --check PASS: all ${edits.length}/${edits.length} surfaces in sync for ${version} (${cur.git_commit.slice(0, 7)})`);
    return;
  }

  if (mode === "apply") {
    for (const e of changed) {
      fs.mkdirSync(path.dirname(e.absPath), { recursive: true });
      fs.writeFileSync(e.absPath, e.after, "utf8");
    }
    console.log(
      `surfaces.ts --apply complete: updated ${changed.length}/${edits.length} surface(s) for ${version} (${unchanged.length} already in sync)`
    );
    for (const e of changed) {
      console.log(`  WROTE ${e.relPath}`);
    }
    return;
  }

  // --dry-run
  console.log(
    `surfaces.ts --dry-run: ${changed.length}/${edits.length} surface(s) would change for ${version} (${cur.git_commit.slice(0, 7)}) vs anchor ${anchor.tag} & prev ${prev.tag}`
  );
  console.log(`In-sync (${unchanged.length}): ${unchanged.map((e) => e.relPath).join(", ") || "none"}`);
  console.log(`Would modify/create (${changed.length}): ${changed.map((e) => e.relPath).join(", ") || "none"}`);
  for (const e of changed) {
    console.log("");
    process.stdout.write(computeUnifiedDiff(e.relPath, e.before, e.after));
  }
  console.log("");
  console.log("External metadata (manual at cut time, NOT touched during freeze):");
  console.log(
    `  GitHub repo: gh repo edit leostera/ultralang --homepage "https://ultra.leostera.dev" --description "Agent-native, live-modifiable, model-checkable language for CPU/GPU/MCU"`
  );
}

main();
