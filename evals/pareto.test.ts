import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildJoinedReport,
  checkParetoRegressionGate,
  classifyParetoDelta,
  formatReportTable,
  loadGenerationArtifacts,
  parseArgs,
  synthesizeTaskDriver,
  type ParetoReport,
} from "./pareto.ts";
import type { TokenReport } from "./token-eval.ts";

function makeSyntheticTokenReport(tokensByTask: Record<string, number>): TokenReport {
  const tasks = Object.entries(tokensByTask).map(([name, tok]) => ({
    path: `evals/token-tasks/${name}.ultra`,
    bucket: "evals/token-tasks/",
    loc: 50,
    code_loc: 45,
    bytes: tok * 3,
    tokens_o200k: tok,
  }));
  const sum = tasks.reduce((a, t) => a + t.tokens_o200k, 0);
  return {
    schema_version: 1,
    generated_at: "2026-12-25T00:00:00.000Z",
    git_commit: "abc1234",
    git_branch: "main",
    git_dirty: false,
    tokenizer: "o200k_base (gpt-tokenizer)",
    elapsed_ms: 10,
    corpus: {
      totals: { files: 2, loc: 200, code_loc: 180, bytes: 3000, tokens_o200k: 1200 },
      buckets: {},
      top_files: [],
      files: [
        { path: "lib/compiler/ir.ultra", bucket: "lib/compiler/", loc: 100, code_loc: 90, bytes: 2000, tokens_o200k: 800 },
        { path: "examples/ultragit/main.ultra", bucket: "examples/other/", loc: 100, code_loc: 90, bytes: 1000, tokens_o200k: 400 },
      ],
    },
    canonical_tasks: {
      totals: { files: tasks.length, loc: tasks.length * 50, code_loc: tasks.length * 45, bytes: sum * 3, tokens_o200k: sum },
      tasks,
    },
  };
}

function makeSyntheticBenchReport(wallMs = 10, kernelTok = 50): any {
  return {
    summary: {
      passed: 2,
      total_tasks: 2,
      geomean_wall_ms: wallMs,
      geomean_cpu_ms: wallMs * 0.5,
      geomean_rss_kib: 64,
      host_compile_ms: 12.5,
      tokens_sum: { o200k_base: kernelTok * 2 },
    },
    binaries: {
      suite: { "linux-x86_64": { bytes: 24000 } },
      empty: { "linux-x86_64": { bytes: 724 } },
    },
    rubric: {
      overall: { index_score: 75.5, time_score: 69.0, memory_score: 97.5, source_score: 60.0 },
      families: {
        "Number theory": { index_score: 75.5, time_score: 69.0, memory_score: 97.5, source_score: 60.0 },
      },
      tasks: {
        zeros: { index_score: 76.0, time_score: 70.0, memory_score: 97.5, source_score: 60.5 },
        root: { index_score: 75.0, time_score: 68.0, memory_score: 97.5, source_score: 59.5 },
      },
    },
    tasks: [
      { index: 0, name: "zeros", family: "Number theory", uses_array: false, wall_ms: wallMs, cpu_ms: wallMs * 0.5, rss_kib: 64, tokens: { o200k_base: kernelTok } },
      { index: 1, name: "root", family: "Number theory", uses_array: false, wall_ms: wallMs, cpu_ms: wallMs * 0.5, rss_kib: 64, tokens: { o200k_base: kernelTok } },
    ],
  };
}

describe("pareto token x speed suite", () => {
  test("classifyParetoDelta distinguishes DOMINATES, REGRESSED, TRADEOFF, and EQUAL", () => {
    const base = { tokens_o200k: 500, wall_ms: 100, rss_kib: 1000, elf_bytes: 10000 };
    expect(classifyParetoDelta(base, { tokens_o200k: 480, wall_ms: 98 }, 5).verdict).toBe("DOMINATES");
    expect(classifyParetoDelta(base, { tokens_o200k: 500, wall_ms: 85 }, 5).verdict).toBe("DOMINATES");
    expect(classifyParetoDelta(base, { tokens_o200k: 520, wall_ms: 102 }, 5).verdict).toBe("REGRESSED");
    expect(classifyParetoDelta(base, { tokens_o200k: 500, wall_ms: 120 }, 5).verdict).toBe("REGRESSED");
    expect(classifyParetoDelta(base, { tokens_o200k: 470, wall_ms: 115 }, 5).verdict).toBe("TRADEOFF(tok-,spd+)");
    expect(classifyParetoDelta(base, { tokens_o200k: 530, wall_ms: 80 }, 5).verdict).toBe("TRADEOFF(tok+,spd-)");
    expect(classifyParetoDelta(base, { tokens_o200k: 500, wall_ms: 103 }, 5).verdict).toBe("EQUAL");
  });

  test("synthesizeTaskDriver rewrites test block into main returning 0", () => {
    const src = "fn helper () -> i64 effects(pure)\n  1\nend\n\ntest t1_demo\n  assert_eq(helper(), 1)\nend\n";
    const out = synthesizeTaskDriver(src);
    expect(out).toContain("fn main () -> i64 effects(read,write,alloc,io,state,trap)");
    expect(out).toContain("  0\nend\n");
    expect(out).not.toContain("test t1_demo");
  });

  test("buildJoinedReport joins token-eval, bench/index, and generation artifacts side-by-side", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-pareto-test-"));
    try {
      const genPath = path.join(tmp, "gen.json");
      fs.writeFileSync(
        genPath,
        JSON.stringify({
          suite: "browser-llm",
          model: "qwen2.5-coder:1.5b",
          results: [
            {
              suite: "browser-llm",
              model: "qwen2.5-coder:1.5b",
              taskId: "t1_cli_flags_io",
              taskTitle: "CLI flags",
              passAt1: true,
              passAt3: true,
              turnsUsed: 1,
              totalOutputTokens: 920,
              totalPromptTokens: 1500,
              avgVerifyMs: 14.2,
              totalLatencyMs: 1800,
            },
          ],
        }),
      );
      const genTasks = loadGenerationArtifacts([genPath]);
      const tok = makeSyntheticTokenReport({ t1_cli_flags_io: 770 });
      const bench = makeSyntheticBenchReport(10, 50);

      const report = buildJoinedReport({
        tokenReport: tok,
        benchReport: bench,
        canonicalMeasured: [
          {
            id: "t1_cli_flags_io",
            path: "evals/token-tasks/t1_cli_flags_io.ultra",
            loc: 50,
            code_loc: 45,
            source_bytes: 2310,
            tokens_o200k: 770,
            passed: true,
            compile_ms: 15.2,
            host_bytes: 17000,
            elf_bytes: 15024,
            wall_ms: 4.5,
            cpu_ms: 1.2,
            rss_kib: 1424,
          },
        ],
        genTasks,
        git: { commit: "abc1234", short: "abc1234", branch: "main", dirty: false },
        host: { platform: "linux", arch: "x64", cpu: "test", cpus: 4, loadavg_start: [0.1], loadavg_end: [0.1] },
        config: { runs: 1, warmup: 0, compile_runs: 3, skip_c: false, skip_bench: false, ultrac_sha256: "deadbeef" },
      });

      expect(report.summary.canonical_tokens_o200k).toBe(770);
      expect(report.summary.program_facing_tokens_o200k).toBe(400); // lib/** excluded
      expect(report.summary.bench_index_score).toBe(75.5);
      expect(report.summary.gen_total_output_tokens).toBe(920);
      expect(report.canonical_tasks[0].generation?.output_tokens).toBe(920);
      expect(report.canonical_tasks[0].generation?.tokens_per_prog_token).toBe(1.19);
      expect(report.bench_families).toHaveLength(1);
      expect(report.bench_tasks).toHaveLength(2);

      const table = formatReportTable(report, report, { allKernels: true, noiseBandPct: 5 });
      expect(table).toContain("t1_cli_flags_io");
      expect(table).toContain("920");
      expect(table).toContain("Number theory");
      expect(table).toContain("`zeros`");
      expect(table).toContain("PARETO vs abc1234");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("checkParetoRegressionGate fails on token growth or failing canonical/bench tasks", () => {
    const base: ParetoReport = buildJoinedReport({
      tokenReport: makeSyntheticTokenReport({ t1_cli_flags_io: 770 }),
      benchReport: makeSyntheticBenchReport(10, 50),
      canonicalMeasured: [
        {
          id: "t1_cli_flags_io",
          path: "evals/token-tasks/t1_cli_flags_io.ultra",
          loc: 50,
          code_loc: 45,
          source_bytes: 2310,
          tokens_o200k: 770,
          passed: true,
          compile_ms: 15,
          host_bytes: 17000,
          elf_bytes: 15000,
          wall_ms: 4.5,
          cpu_ms: 1.2,
          rss_kib: 1400,
        },
      ],
      genTasks: [],
      git: { commit: "aaa", short: "aaa", branch: "main", dirty: false },
      host: { platform: "linux", arch: "x64", cpu: "test", cpus: 4, loadavg_start: [0.1], loadavg_end: [0.1] },
      config: { runs: 1, warmup: 0, compile_runs: 3, skip_c: false, skip_bench: false, ultrac_sha256: null },
    });

    expect(checkParetoRegressionGate(base, base, 0).passed).toBe(true);

    const regressed: ParetoReport = structuredClone(base);
    regressed.summary.canonical_tokens_o200k = 800;
    const g1 = checkParetoRegressionGate(regressed, base, 2);
    expect(g1.passed).toBe(false);
    expect(g1.failures[0]).toContain("canonical tokens regressed");

    const badTask: ParetoReport = structuredClone(base);
    badTask.canonical_tasks[0].passed = false;
    expect(checkParetoRegressionGate(badTask, base, 2).passed).toBe(false);
  });

  test("parseArgs parses all flags cleanly and rejects unknown flags", () => {
    const opts = parseArgs([
      "--runs", "3",
      "--warmup", "1",
      "--compile-runs", "5",
      "--skip-c",
      "--skip-bench",
      "--fail-on-regression", "2",
      "--noise-band-pct", "7.5",
      "--all-kernels",
    ]);
    expect(opts.runs).toBe(3);
    expect(opts.warmup).toBe(1);
    expect(opts.compileRuns).toBe(5);
    expect(opts.skipC).toBe(true);
    expect(opts.skipBench).toBe(true);
    expect(opts.failOnRegression).toBe(2);
    expect(opts.noiseBandPct).toBe(7.5);
    expect(opts.allKernels).toBe(true);
    expect(() => parseArgs(["--not-a-flag"])).toThrow();
  });

  test("CLI joins --token-json + --bench-json + --compare and passes regression gate", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-pareto-cli-"));
    try {
      const tokPath = path.join(tmp, "tok.json");
      const benchPath = path.join(tmp, "bench.json");
      const outPath = path.join(tmp, "pareto.json");
      fs.writeFileSync(tokPath, JSON.stringify(makeSyntheticTokenReport({ t1_cli_flags_io: 770 })));
      fs.writeFileSync(benchPath, JSON.stringify(makeSyntheticBenchReport(10, 50)));

      const script = path.resolve(import.meta.dir, "pareto.ts");
      const r1 = spawnSync(
        process.execPath,
        [script, "--token-json", tokPath, "--bench-json", benchPath, "--out", outPath, "--quiet"],
        { encoding: "utf8" },
      );
      expect(r1.status).toBe(0);
      expect(fs.existsSync(outPath)).toBe(true);

      const r2 = spawnSync(
        process.execPath,
        [
          script,
          "--token-json",
          tokPath,
          "--bench-json",
          benchPath,
          "--compare",
          outPath,
          "--fail-on-regression",
          "0",
        ],
        { encoding: "utf8" },
      );
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain("PASS: Pareto gate");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
