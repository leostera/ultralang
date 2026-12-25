#!/usr/bin/env bun
/**
 * UltraLang Joined Token x Speed Pareto Suite
 *
 * Joins `evals/token-eval.ts` (program tokens + optional LLM generation tokens)
 * and `bench/index/run.mjs` (runtime, CPU, peak RSS, binary size, compile time,
 * Edition 13 rubric) side-by-side per task in one combined report + JSON data file.
 *
 * Flags over env: every knob is an explicit CLI flag (zero custom env vars).
 *
 * Usage:
 *   bun evals/pareto.ts --ultrac /path/to/ultrac [--runs 1] [--warmup 0] [--compile-runs 3]
 *   bun evals/pareto.ts --ultrac /path/to/ultrac --compare evals/pareto-baseline.json
 *   bun evals/pareto.ts --ultrac /path/to/ultrac --update-baseline
 *   bun evals/pareto.ts --ultrac /path/to/ultrac --skip-c --skip-bench
 *   bun evals/pareto.ts --token-json token.json --bench-json bench.json [--gen-results eval.json]
 */

import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLibOrCompilerSource, type TokenReport, type FileMetric } from "./token-eval.ts";
import { buildMeterTools, measurePeakVmHwm, runMetered } from "../bench/index/score.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..");
const DEFAULT_BASELINE = path.join(HERE, "pareto-baseline.json");

export interface GenerationSummary {
  model: string;
  suite: string;
  output_tokens: number;
  prompt_tokens: number;
  pass_at_1: boolean;
  pass_at_3: boolean;
  turns_used: number;
  verify_ms: number;
  tokens_per_prog_token: number | null;
}

export interface CanonicalParetoTask {
  id: string;
  path: string;
  loc: number;
  code_loc: number;
  source_bytes: number;
  tokens_o200k: number;
  passed: boolean | null;
  compile_ms: number | null;
  host_bytes: number | null;
  elf_bytes: number | null;
  wall_ms: number | null;
  cpu_ms: number | null;
  rss_kib: number | null;
  generation: GenerationSummary | null;
}

export interface BenchKernelParetoTask {
  index: number;
  name: string;
  family: string;
  uses_array: boolean;
  tokens_o200k: number;
  wall_ms: number;
  cpu_ms: number;
  rss_kib: number;
  index_score: number | null;
  time_score: number | null;
  memory_score: number | null;
  source_score: number | null;
}

export interface BenchFamilyParetoRow {
  family: string;
  tasks: number;
  tokens_o200k: number;
  geomean_wall_ms: number;
  geomean_cpu_ms: number;
  geomean_rss_kib: number;
  index_score: number | null;
  time_score: number | null;
  memory_score: number | null;
  source_score: number | null;
}

export interface GenerationParetoTask {
  suite: string;
  model: string;
  task_id: string;
  task_title: string;
  pass_at_1: boolean;
  pass_at_3: boolean;
  turns_used: number;
  output_tokens: number;
  prompt_tokens: number;
  verify_ms: number;
  total_latency_ms: number;
}

export interface ParetoSummary {
  canonical_tokens_o200k: number;
  canonical_tasks_count: number;
  canonical_tasks_passed: number;
  canonical_geomean_compile_ms: number | null;
  canonical_geomean_wall_ms: number | null;
  canonical_geomean_cpu_ms: number | null;
  canonical_geomean_rss_kib: number | null;
  canonical_total_elf_bytes: number | null;
  program_facing_tokens_o200k: number;
  program_facing_files: number;
  corpus_tokens_o200k: number;
  bench_passed: number | null;
  bench_total: number | null;
  bench_index_score: number | null;
  bench_time_score: number | null;
  bench_memory_score: number | null;
  bench_source_score: number | null;
  bench_kernel_tokens_o200k: number | null;
  bench_geomean_wall_ms: number | null;
  bench_geomean_cpu_ms: number | null;
  bench_geomean_rss_kib: number | null;
  bench_compile_ms: number | null;
  bench_suite_elf_bytes: number | null;
  bench_empty_elf_bytes: number | null;
  gen_model: string | null;
  gen_tasks_count: number;
  gen_pass_at_1_rate: number | null;
  gen_total_output_tokens: number | null;
  gen_mean_output_tokens: number | null;
}

export interface ParetoReport {
  schema_version: 1;
  generated_at: string;
  git: {
    commit: string;
    short: string;
    branch: string;
    dirty: boolean;
  };
  host: {
    platform: string;
    arch: string;
    cpu: string;
    cpus: number;
    loadavg_start: number[];
    loadavg_end: number[];
  };
  config: {
    runs: number;
    warmup: number;
    compile_runs: number;
    skip_c: boolean;
    skip_bench: boolean;
    ultrac_sha256: string | null;
  };
  summary: ParetoSummary;
  canonical_tasks: CanonicalParetoTask[];
  bench_families: BenchFamilyParetoRow[];
  bench_tasks: BenchKernelParetoTask[];
  generation_tasks: GenerationParetoTask[];
}

export type ParetoVerdictKind =
  | "DOMINATES"
  | "REGRESSED"
  | "TRADEOFF(tok-,spd+)"
  | "TRADEOFF(tok+,spd-)"
  | "EQUAL";

export interface ParetoAxisDelta {
  tokens_delta: number;
  tokens_pct: number;
  speed_pct: number | null;
  rss_pct: number | null;
  elf_delta: number | null;
  verdict: ParetoVerdictKind;
}

export interface CliOptions {
  root: string;
  ultrac: string | null;
  libDir: string | null;
  runs: number;
  warmup: number;
  compileRuns: number;
  skipC: boolean;
  skipBench: boolean;
  benchJson: string | null;
  tokenJson: string | null;
  genResults: string[];
  compare: string | null;
  out: string | null;
  updateBaseline: boolean;
  emitJson: boolean;
  quiet: boolean;
  allKernels: boolean;
  failOnRegression: number | null;
  noiseBandPct: number;
  tempDir: string | null;
  keepScratch: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    root: DEFAULT_ROOT,
    ultrac: null,
    libDir: null,
    runs: 1,
    warmup: 0,
    compileRuns: 3,
    skipC: false,
    skipBench: false,
    benchJson: null,
    tokenJson: null,
    genResults: [],
    compare: null,
    out: null,
    updateBaseline: false,
    emitJson: false,
    quiet: false,
    allKernels: false,
    failOnRegression: null,
    noiseBandPct: 5,
    tempDir: null,
    keepScratch: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--root" && i + 1 < argv.length) {
      opts.root = path.resolve(argv[++i]);
    } else if (a === "--ultrac" && i + 1 < argv.length) {
      opts.ultrac = path.resolve(argv[++i]);
    } else if (a === "--lib-dir" && i + 1 < argv.length) {
      opts.libDir = path.resolve(argv[++i]);
    } else if (a === "--runs" && i + 1 < argv.length) {
      opts.runs = Number(argv[++i]);
    } else if (a === "--warmup" && i + 1 < argv.length) {
      opts.warmup = Number(argv[++i]);
    } else if (a === "--compile-runs" && i + 1 < argv.length) {
      opts.compileRuns = Number(argv[++i]);
    } else if (a === "--skip-c") {
      opts.skipC = true;
    } else if (a === "--skip-bench") {
      opts.skipBench = true;
    } else if (a === "--bench-json" && i + 1 < argv.length) {
      opts.benchJson = path.resolve(argv[++i]);
    } else if (a === "--token-json" && i + 1 < argv.length) {
      opts.tokenJson = path.resolve(argv[++i]);
    } else if (a === "--gen-results" && i + 1 < argv.length) {
      const items = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
      for (const item of items) opts.genResults.push(path.resolve(item));
    } else if (a === "--compare") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        opts.compare = path.resolve(argv[++i]);
      } else {
        opts.compare = DEFAULT_BASELINE;
      }
    } else if (a === "--out" && i + 1 < argv.length) {
      opts.out = path.resolve(argv[++i]);
    } else if (a === "--update-baseline") {
      opts.updateBaseline = true;
    } else if (a === "--json") {
      opts.emitJson = true;
    } else if (a === "--quiet") {
      opts.quiet = true;
    } else if (a === "--all-kernels") {
      opts.allKernels = true;
    } else if (a === "--fail-on-regression") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        opts.failOnRegression = Number(argv[++i]);
      } else {
        opts.failOnRegression = 0;
      }
    } else if (a === "--noise-band-pct" && i + 1 < argv.length) {
      opts.noiseBandPct = Number(argv[++i]);
    } else if (a === "--temp-dir" && i + 1 < argv.length) {
      opts.tempDir = path.resolve(argv[++i]);
    } else if (a === "--keep-scratch") {
      opts.keepScratch = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (!Number.isInteger(opts.runs) || opts.runs < 1) throw new Error("--runs must be an integer >= 1");
  if (!Number.isInteger(opts.warmup) || opts.warmup < 0) throw new Error("--warmup must be an integer >= 0");
  if (!Number.isInteger(opts.compileRuns) || opts.compileRuns < 1) {
    throw new Error("--compile-runs must be an integer >= 1");
  }
  if (opts.failOnRegression !== null && !Number.isFinite(opts.failOnRegression)) {
    throw new Error("--fail-on-regression threshold must be numeric");
  }
  if (!Number.isFinite(opts.noiseBandPct) || opts.noiseBandPct < 0) {
    throw new Error("--noise-band-pct must be >= 0");
  }
  return opts;
}

function usage(): void {
  console.log(
    [
      "Usage: bun evals/pareto.ts [options]",
      "",
      "Options:",
      "  --ultrac <path>              Path to ultrac compiler binary (auto-detected on PATH if omitted)",
      "  --lib-dir <dir>              UltraLang stdlib directory (default: <root>/lib)",
      "  --runs <N>                   Measured runs per task (default: 1)",
      "  --warmup <W>                 Warmup runs per task (default: 0)",
      "  --compile-runs <C>           Compile timing samples per task (default: 3)",
      "  --skip-c                     Skip same-host C reference build inside bench/index",
      "  --skip-bench                 Skip 96-kernel bench/index run (canonical tasks + token-eval only)",
      "  --bench-json <file>          Join an existing bench/index JSON report instead of re-running",
      "  --token-json <file>          Join an existing token-eval JSON report instead of re-running",
      "  --gen-results <file[,...]>   Join LLM generation-token JSON artifact(s) from evals/run.ts",
      "  --compare [baseline.json]    Compare against pareto baseline (default: evals/pareto-baseline.json)",
      "  --out <file>                 Write combined Pareto JSON report to <file>",
      "  --update-baseline            Write combined Pareto JSON report to evals/pareto-baseline.json",
      "  --all-kernels                Print all 96 bench/index kernel rows in the table",
      "  --fail-on-regression [pct]   Fail if canonical tokens regress > pct (default 0) or tests fail",
      "  --noise-band-pct <pct>       Timing noise band for Pareto classification (default: 5)",
      "  --temp-dir <dir>             Scratch directory for compiled probes",
      "  --keep-scratch               Keep scratch directory after completion",
      "  --json                       Print JSON report to stdout",
      "  --quiet                      Suppress human-readable tables",
      "  -h, --help                   Show this help",
    ].join("\n"),
  );
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function geomean(values: number[]): number | null {
  const pos = values.filter((v) => Number.isFinite(v) && v > 0);
  if (pos.length === 0) return null;
  const logSum = pos.reduce((acc, v) => acc + Math.log(v), 0);
  return Math.exp(logSum / pos.length);
}

function round(v: number | null, digits = 2): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

export function classifyParetoDelta(
  base: { tokens_o200k: number; wall_ms: number | null; rss_kib?: number | null; elf_bytes?: number | null },
  cur: { tokens_o200k: number; wall_ms: number | null; rss_kib?: number | null; elf_bytes?: number | null },
  noiseBandPct = 5,
): ParetoAxisDelta {
  const tokens_delta = cur.tokens_o200k - base.tokens_o200k;
  const tokens_pct = base.tokens_o200k > 0 ? (tokens_delta / base.tokens_o200k) * 100 : 0;

  let speed_pct: number | null = null;
  if (base.wall_ms !== null && base.wall_ms > 0 && cur.wall_ms !== null) {
    speed_pct = ((cur.wall_ms - base.wall_ms) / base.wall_ms) * 100;
  }

  let rss_pct: number | null = null;
  if (base.rss_kib && base.rss_kib > 0 && cur.rss_kib != null) {
    rss_pct = ((cur.rss_kib - base.rss_kib) / base.rss_kib) * 100;
  }

  const elf_delta =
    base.elf_bytes != null && cur.elf_bytes != null ? cur.elf_bytes - base.elf_bytes : null;

  // Lower is better on both axes. Tokens are deterministic (0% band); timing uses noiseBandPct.
  const tokBetter = tokens_delta < 0;
  const tokWorse = tokens_delta > 0;
  const spdBetter = speed_pct !== null && speed_pct < -noiseBandPct;
  const spdWorse = speed_pct !== null && speed_pct > noiseBandPct;

  let verdict: ParetoVerdictKind = "EQUAL";
  if ((tokBetter && !spdWorse) || (spdBetter && !tokWorse)) {
    verdict = "DOMINATES";
  } else if ((tokWorse && !spdBetter) || (spdWorse && !tokBetter)) {
    verdict = "REGRESSED";
  } else if (tokBetter && spdWorse) {
    verdict = "TRADEOFF(tok-,spd+)";
  } else if (tokWorse && spdBetter) {
    verdict = "TRADEOFF(tok+,spd-)";
  }

  return {
    tokens_delta,
    tokens_pct: round(tokens_pct, 2) ?? 0,
    speed_pct: round(speed_pct, 2),
    rss_pct: round(rss_pct, 2),
    elf_delta,
    verdict,
  };
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function gitInfo(rootDir: string): ParetoReport["git"] {
  const run = (args: string[], fallback: string) => {
    try {
      return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
    } catch {
      return fallback;
    }
  };
  return {
    commit: run(["rev-parse", "HEAD"], "unknown"),
    short: run(["rev-parse", "--short", "HEAD"], "unknown"),
    branch: run(["rev-parse", "--abbrev-ref", "HEAD"], "unknown"),
    dirty: run(["status", "--porcelain"], "").length > 0,
  };
}

function resolveUltrac(explicitPath: string | null): string | null {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`--ultrac binary not found: ${explicitPath}`);
    }
    return explicitPath;
  }
  const found = Bun.which("ultrac");
  return found ? path.resolve(found) : null;
}

export function synthesizeTaskDriver(src: string): string {
  const replaced = src.replace(
    /^test\s+[A-Za-z0-9_]+\s*$/m,
    "fn main () -> i64 effects(read,write,alloc,io,state,trap)",
  );
  if (replaced === src) {
    throw new Error("Canonical task source does not contain a top-level `test <name>` block");
  }
  return replaced.replace(/\nend\s*$/, "\n  0\nend\n");
}

function runTokenEval(rootDir: string, scratchDir: string): TokenReport {
  const outPath = path.join(scratchDir, "token-eval.json");
  const scriptPath = path.join(rootDir, "evals/token-eval.ts");
  const res = spawnSync(process.execPath, [scriptPath, "--root", rootDir, "--out", outPath, "--quiet"], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`token-eval failed (exit ${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
  }
  return JSON.parse(fs.readFileSync(outPath, "utf8")) as TokenReport;
}

function runBenchIndex(
  rootDir: string,
  scratchDir: string,
  ultrac: string,
  opts: CliOptions,
): any {
  const outDir = path.join(scratchDir, "bench-out");
  fs.mkdirSync(outDir, { recursive: true });
  const scriptPath = path.join(rootDir, "bench/index/run.mjs");
  const args = [
    scriptPath,
    "--ultrac",
    ultrac,
    "--runs",
    String(opts.runs),
    "--warmup",
    String(opts.warmup),
    "--compile-runs",
    String(opts.compileRuns),
    "--out-dir",
    outDir,
  ];
  if (opts.skipC) args.push("--skip-c");
  const jsRuntime = Bun.which("node") ?? process.execPath;
  const res = spawnSync(jsRuntime, args, { encoding: "utf8", cwd: rootDir });
  if (res.status !== 0) {
    throw new Error(
      `bench/index/run.mjs failed (exit ${res.status}):\n${(res.stderr || res.stdout || "").trim()}`,
    );
  }
  const jsonFile = fs.readdirSync(outDir).find((f) => f.endsWith(".json"));
  if (!jsonFile) {
    throw new Error(`bench/index/run.mjs produced no JSON file in ${outDir}`);
  }
  return JSON.parse(fs.readFileSync(path.join(outDir, jsonFile), "utf8"));
}

function measureCanonicalTask(
  task: FileMetric,
  rootDir: string,
  libDir: string,
  ultrac: string,
  scratchDir: string,
  meter: { meterBin: string; peakBin: string | null } | null,
  opts: CliOptions,
): Omit<CanonicalParetoTask, "generation"> {
  const id = path.basename(task.path, ".ultra");
  const absSrc = path.join(rootDir, task.path);
  const src = fs.readFileSync(absSrc, "utf8");
  const driverSrc = synthesizeTaskDriver(src);
  const taskDir = path.join(scratchDir, "tasks", id);
  fs.mkdirSync(taskDir, { recursive: true });
  const driverName = `${id}.ultra`;
  const driverPath = path.join(taskDir, driverName);
  const nativeBin = path.join(taskDir, id);
  const elfBin = path.join(taskDir, `${id}.linux-x86_64.elf`);
  fs.writeFileSync(driverPath, driverSrc, "utf8");

  // Warmup build (stabilizes OS page cache / macOS AMFI on ultrac; relative path keeps capsule size deterministic)
  const warmRes = spawnSync(
    ultrac,
    ["build", "--native", driverName, "-o", nativeBin, "--lib-dir", libDir],
    { encoding: "utf8", cwd: taskDir },
  );
  if (warmRes.status !== 0) {
    return {
      id,
      path: task.path,
      loc: task.loc,
      code_loc: task.code_loc,
      source_bytes: task.bytes,
      tokens_o200k: task.tokens_o200k,
      passed: false,
      compile_ms: null,
      host_bytes: null,
      elf_bytes: null,
      wall_ms: null,
      cpu_ms: null,
      rss_kib: null,
    };
  }

  // Timed native builds
  const compileSamples: number[] = [];
  for (let i = 0; i < opts.compileRuns; i++) {
    const t0 = performance.now();
    const r = spawnSync(
      ultrac,
      ["build", "--native", driverName, "-o", nativeBin, "--lib-dir", libDir],
      { encoding: "utf8", cwd: taskDir },
    );
    const dt = performance.now() - t0;
    if (r.status !== 0) throw new Error(`Failed compiling ${task.path}: ${r.stderr}`);
    compileSamples.push(dt);
  }
  const host_bytes = fs.statSync(nativeBin).size;

  // Deterministic cross-compiled linux-x86_64 ELF size (independent of host OS and temp path)
  let elf_bytes: number | null = null;
  const elfRes = spawnSync(
    ultrac,
    ["build", "--target", "linux-x86_64", driverName, "-o", elfBin, "--lib-dir", libDir],
    { encoding: "utf8", cwd: taskDir },
  );
  if (elfRes.status === 0 && fs.existsSync(elfBin)) {
    elf_bytes = fs.statSync(elfBin).size;
  }

  // Warmup (at least 1 run on canonical tasks to eliminate macOS AMFI first-launch tax) + timed execution
  let passed = true;
  const wallSamplesMs: number[] = [];
  const cpuSamplesMs: number[] = [];
  const rssSamplesKib: number[] = [];

  const canonicalWarmups = Math.max(1, opts.warmup);
  for (let i = 0; i < canonicalWarmups; i++) {
    const r = spawnSync(nativeBin, [], { encoding: "utf8" });
    if (r.status !== 0) passed = false;
  }

  for (let i = 0; i < opts.runs; i++) {
    if (meter) {
      try {
        const m = runMetered(meter.meterBin, nativeBin, [], null);
        wallSamplesMs.push(m.wall_ms);
        cpuSamplesMs.push(m.cpu_ms);
        let rssKib = m.rss_kib;
        if (meter.peakBin) {
          const vmHwm = measurePeakVmHwm(meter.peakBin, nativeBin, [], null);
          if (vmHwm && vmHwm.rss_kib > 0) rssKib = vmHwm.rss_kib;
        }
        if (rssKib > 0) rssSamplesKib.push(rssKib);
      } catch {
        passed = false;
      }
    } else {
      const t0 = performance.now();
      const r = spawnSync(nativeBin, [], { encoding: "utf8" });
      const dt = performance.now() - t0;
      if (r.status !== 0) passed = false;
      wallSamplesMs.push(dt);
    }
  }

  return {
    id,
    path: task.path,
    loc: task.loc,
    code_loc: task.code_loc,
    source_bytes: task.bytes,
    tokens_o200k: task.tokens_o200k,
    passed,
    compile_ms: round(median(compileSamples), 2),
    host_bytes,
    elf_bytes,
    wall_ms: wallSamplesMs.length > 0 ? round(median(wallSamplesMs), 3) : null,
    cpu_ms: cpuSamplesMs.length > 0 ? round(median(cpuSamplesMs), 3) : null,
    rss_kib: rssSamplesKib.length > 0 ? Math.round(median(rssSamplesKib)) : null,
  };
}

export function loadGenerationArtifacts(paths: string[]): GenerationParetoTask[] {
  const rows: GenerationParetoTask[] = [];
  for (const p of paths) {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const results = Array.isArray(raw.results) ? raw.results : [];
    for (const r of results) {
      rows.push({
        suite: String(r.suite ?? raw.suite ?? "unknown"),
        model: String(r.model ?? raw.model ?? "unknown"),
        task_id: String(r.taskId ?? r.task_id ?? "unknown"),
        task_title: String(r.taskTitle ?? r.task_title ?? ""),
        pass_at_1: Boolean(r.passAt1 ?? r.pass_at_1),
        pass_at_3: Boolean(r.passAt3 ?? r.pass_at_3),
        turns_used: Number(r.turnsUsed ?? r.turns_used ?? 0),
        output_tokens: Number(r.totalOutputTokens ?? r.output_tokens ?? 0),
        prompt_tokens: Number(r.totalPromptTokens ?? r.prompt_tokens ?? 0),
        verify_ms: Number(r.avgVerifyMs ?? r.verify_ms ?? 0),
        total_latency_ms: Number(r.totalLatencyMs ?? r.total_latency_ms ?? 0),
      });
    }
  }
  return rows;
}

export function buildJoinedReport(args: {
  tokenReport: TokenReport;
  benchReport: any | null;
  canonicalMeasured: Omit<CanonicalParetoTask, "generation">[];
  genTasks: GenerationParetoTask[];
  git: ParetoReport["git"];
  host: ParetoReport["host"];
  config: ParetoReport["config"];
}): ParetoReport {
  const { tokenReport, benchReport, canonicalMeasured, genTasks, git, host, config } = args;

  // Index generation tasks by normalized task ID for optional direct join onto canonical tasks
  const genById = new Map<string, GenerationParetoTask>();
  for (const g of genTasks) {
    genById.set(g.task_id.toLowerCase(), g);
  }

  const canonical_tasks: CanonicalParetoTask[] = canonicalMeasured.map((t) => {
    const shortId = t.id.split("_")[0].toLowerCase();
    const match = genById.get(t.id.toLowerCase()) ?? genById.get(shortId) ?? null;
    const generation: GenerationSummary | null = match
      ? {
          model: match.model,
          suite: match.suite,
          output_tokens: match.output_tokens,
          prompt_tokens: match.prompt_tokens,
          pass_at_1: match.pass_at_1,
          pass_at_3: match.pass_at_3,
          turns_used: match.turns_used,
          verify_ms: round(match.verify_ms, 2) ?? 0,
          tokens_per_prog_token:
            t.tokens_o200k > 0 ? round(match.output_tokens / t.tokens_o200k, 2) : null,
        }
      : null;
    return { ...t, generation };
  });

  // Bench kernels + family rollups
  const bench_tasks: BenchKernelParetoTask[] = [];
  const bench_families: BenchFamilyParetoRow[] = [];

  if (benchReport && Array.isArray(benchReport.tasks)) {
    const taskScores = benchReport.rubric?.tasks ?? {};
    const famMap = new Map<string, BenchKernelParetoTask[]>();
    for (const t of benchReport.tasks) {
      const sc = taskScores[t.name] ?? null;
      const row: BenchKernelParetoTask = {
        index: Number(t.index),
        name: String(t.name),
        family: String(t.family),
        uses_array: Boolean(t.uses_array),
        tokens_o200k: Number(t.tokens?.o200k_base ?? 0),
        wall_ms: round(Number(t.wall_ms), 3) ?? 0,
        cpu_ms: round(Number(t.cpu_ms), 3) ?? 0,
        rss_kib: Math.round(Number(t.rss_kib ?? 0)),
        index_score: sc ? round(Number(sc.index_score), 2) : null,
        time_score: sc ? round(Number(sc.time_score), 2) : null,
        memory_score: sc ? round(Number(sc.memory_score), 2) : null,
        source_score: sc ? round(Number(sc.source_score), 2) : null,
      };
      bench_tasks.push(row);
      const arr = famMap.get(row.family) ?? [];
      arr.push(row);
      famMap.set(row.family, arr);
    }

    const famScores = benchReport.rubric?.families ?? {};
    for (const [family, rows] of famMap) {
      const fsc = famScores[family] ?? null;
      bench_families.push({
        family,
        tasks: rows.length,
        tokens_o200k: rows.reduce((a, r) => a + r.tokens_o200k, 0),
        geomean_wall_ms: round(geomean(rows.map((r) => r.wall_ms)), 3) ?? 0,
        geomean_cpu_ms: round(geomean(rows.map((r) => r.cpu_ms)), 3) ?? 0,
        geomean_rss_kib: round(geomean(rows.map((r) => r.rss_kib)), 1) ?? 0,
        index_score: fsc ? round(Number(fsc.index_score), 2) : null,
        time_score: fsc ? round(Number(fsc.time_score), 2) : null,
        memory_score: fsc ? round(Number(fsc.memory_score), 2) : null,
        source_score: fsc ? round(Number(fsc.source_score), 2) : null,
      });
    }
  }

  // Program-facing corpus tokens (excluding lib/**)
  const progFiles = tokenReport.corpus.files.filter((f) => !isLibOrCompilerSource(f.path));
  const progTokens = progFiles.reduce((a, f) => a + f.tokens_o200k, 0);

  const compileVals = canonical_tasks.map((t) => t.compile_ms).filter((v): v is number => v !== null);
  const wallVals = canonical_tasks.map((t) => t.wall_ms).filter((v): v is number => v !== null);
  const cpuVals = canonical_tasks.map((t) => t.cpu_ms).filter((v): v is number => v !== null);
  const rssVals = canonical_tasks.map((t) => t.rss_kib).filter((v): v is number => v !== null);
  const elfVals = canonical_tasks.map((t) => t.elf_bytes).filter((v): v is number => v !== null);

  const overallRubric = benchReport?.rubric?.overall ?? null;
  const bSum = benchReport?.summary ?? null;
  const bSuiteElf = benchReport?.binaries?.suite?.["linux-x86_64"]?.bytes ?? null;
  const bEmptyElf = benchReport?.binaries?.empty?.["linux-x86_64"]?.bytes ?? null;

  const genPass1 = genTasks.filter((g) => g.pass_at_1).length;
  const genOutSum = genTasks.reduce((a, g) => a + g.output_tokens, 0);

  const summary: ParetoSummary = {
    canonical_tokens_o200k: tokenReport.canonical_tasks.totals.tokens_o200k,
    canonical_tasks_count: canonical_tasks.length,
    canonical_tasks_passed: canonical_tasks.filter((t) => t.passed === true).length,
    canonical_geomean_compile_ms: round(geomean(compileVals), 2),
    canonical_geomean_wall_ms: round(geomean(wallVals), 3),
    canonical_geomean_cpu_ms: round(geomean(cpuVals), 3),
    canonical_geomean_rss_kib: round(geomean(rssVals), 1),
    canonical_total_elf_bytes: elfVals.length === canonical_tasks.length && elfVals.length > 0
      ? elfVals.reduce((a, b) => a + b, 0)
      : null,
    program_facing_tokens_o200k: progTokens,
    program_facing_files: progFiles.length,
    corpus_tokens_o200k: tokenReport.corpus.totals.tokens_o200k,
    bench_passed: bSum ? Number(bSum.passed) : null,
    bench_total: bSum ? Number(bSum.total_tasks) : null,
    bench_index_score: overallRubric ? round(Number(overallRubric.index_score), 2) : null,
    bench_time_score: overallRubric ? round(Number(overallRubric.time_score), 2) : null,
    bench_memory_score: overallRubric ? round(Number(overallRubric.memory_score), 2) : null,
    bench_source_score: overallRubric ? round(Number(overallRubric.source_score), 2) : null,
    bench_kernel_tokens_o200k: bSum?.tokens_sum ? Number(bSum.tokens_sum.o200k_base) : null,
    bench_geomean_wall_ms: bSum ? round(Number(bSum.geomean_wall_ms), 3) : null,
    bench_geomean_cpu_ms: bSum ? round(Number(bSum.geomean_cpu_ms), 3) : null,
    bench_geomean_rss_kib: bSum ? round(Number(bSum.geomean_rss_kib), 1) : null,
    bench_compile_ms: bSum ? round(Number(bSum.host_compile_ms), 2) : null,
    bench_suite_elf_bytes: bSuiteElf !== null ? Number(bSuiteElf) : null,
    bench_empty_elf_bytes: bEmptyElf !== null ? Number(bEmptyElf) : null,
    gen_model: genTasks.length > 0 ? genTasks[0].model : null,
    gen_tasks_count: genTasks.length,
    gen_pass_at_1_rate: genTasks.length > 0 ? round((100 * genPass1) / genTasks.length, 1) : null,
    gen_total_output_tokens: genTasks.length > 0 ? genOutSum : null,
    gen_mean_output_tokens: genTasks.length > 0 ? round(genOutSum / genTasks.length, 1) : null,
  };

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    git,
    host,
    config,
    summary,
    canonical_tasks,
    bench_families,
    bench_tasks,
    generation_tasks: genTasks,
  };
}

function fmtNum(v: number | null, suffix = ""): string {
  if (v === null || !Number.isFinite(v)) return "—";
  return `${v.toLocaleString("en-US")}${suffix}`;
}

function fmtSigned(v: number | null, suffix = ""): string {
  if (v === null || !Number.isFinite(v)) return "—";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toLocaleString("en-US")}${suffix}`;
}

export function formatReportTable(
  report: ParetoReport,
  baseline: ParetoReport | null,
  opts: { allKernels: boolean; noiseBandPct: number },
): string {
  const lines: string[] = [];
  const s = report.summary;
  lines.push(
    `=== UltraLang Joined Token x Speed Pareto Report (${report.git.short}${report.git.dirty ? "-dirty" : ""}) ===`,
  );
  lines.push(
    `Host: ${report.host.platform}/${report.host.arch} (${report.host.cpu}) | runs=${report.config.runs} warmup=${report.config.warmup} compile_runs=${report.config.compile_runs}`,
  );
  lines.push("");

  // Section 1: Canonical Agent Tasks (5 tasks)
  lines.push("1. Canonical Agent Tasks (evals/token-tasks/*.ultra) — Tokens x Compile x Size x Runtime");
  const baseCanonById = new Map((baseline?.canonical_tasks ?? []).map((t) => [t.id, t]));
  const hdr1 = baseline
    ? "| Task | Prog Tok | Gen Tok | Compile ms | ELF B | Wall ms | CPU ms | RSS KiB | Status | Pareto vs Base |"
    : "| Task | Prog Tok | Gen Tok | Compile ms | ELF B | Wall ms | CPU ms | RSS KiB | Status |";
  const sep1 = baseline
    ? "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |"
    : "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |";
  lines.push(hdr1, sep1);
  for (const t of report.canonical_tasks) {
    const st = t.passed === null ? "—" : t.passed ? "PASS" : "FAIL";
    const genStr = t.generation ? `${t.generation.output_tokens}` : "—";
    let baseCol = "";
    if (baseline) {
      const bt = baseCanonById.get(t.id);
      if (bt) {
        const d = classifyParetoDelta(bt, t, opts.noiseBandPct);
        const elfStr = d.elf_delta !== null && d.elf_delta !== 0 ? ` elf ${fmtSigned(d.elf_delta)}B` : "";
        baseCol = ` ${d.verdict} (tok ${fmtSigned(d.tokens_delta)}, spd ${fmtSigned(d.speed_pct, "%")}${elfStr}) |`;
      } else {
        baseCol = " NEW |";
      }
    }
    lines.push(
      `| \`${t.id}\` | ${fmtNum(t.tokens_o200k)} | ${genStr} | ${fmtNum(t.compile_ms)} | ${fmtNum(t.elf_bytes)} | ${fmtNum(t.wall_ms)} | ${fmtNum(t.cpu_ms)} | ${fmtNum(t.rss_kib)} | ${st} |${baseCol}`,
    );
  }
  lines.push(
    `| **TOTAL / GEOMEAN** | **${fmtNum(s.canonical_tokens_o200k)}** | **${fmtNum(s.gen_total_output_tokens)}** | **${fmtNum(s.canonical_geomean_compile_ms)}** | **${fmtNum(s.canonical_total_elf_bytes)}** | **${fmtNum(s.canonical_geomean_wall_ms)}** | **${fmtNum(s.canonical_geomean_cpu_ms)}** | **${fmtNum(s.canonical_geomean_rss_kib)}** | **${s.canonical_tasks_passed}/${s.canonical_tasks_count}** |${baseline ? " — |" : ""}`,
  );
  lines.push("");

  // Section 2: Language-Index 24 Families (96 kernels rolled up)
  if (report.bench_families.length > 0) {
    const baseFamByName = new Map((baseline?.bench_families ?? []).map((f) => [f.family, f]));
    lines.push(
      `2. Language-Index (${s.bench_passed}/${s.bench_total} exact | Index=${fmtNum(s.bench_index_score)} T=${fmtNum(s.bench_time_score)} M=${fmtNum(s.bench_memory_score)} S=${fmtNum(s.bench_source_score)} | compile=${fmtNum(s.bench_compile_ms, "ms")} suite_elf=${fmtNum(s.bench_suite_elf_bytes, "B")} empty_elf=${fmtNum(s.bench_empty_elf_bytes, "B")})`,
    );
    const hdr2 = baseline
      ? "| Family | N | Tok (o200k) | Geo Wall ms | Geo CPU ms | Geo RSS KiB | Index | Pareto vs Base |"
      : "| Family | N | Tok (o200k) | Geo Wall ms | Geo CPU ms | Geo RSS KiB | Index |";
    const sep2 = baseline
      ? "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |"
      : "| --- | ---: | ---: | ---: | ---: | ---: | ---: |";
    lines.push(hdr2, sep2);
    for (const f of report.bench_families) {
      let baseCol = "";
      if (baseline) {
        const bf = baseFamByName.get(f.family);
        if (bf) {
          const d = classifyParetoDelta(
            { tokens_o200k: bf.tokens_o200k, wall_ms: bf.geomean_wall_ms, rss_kib: bf.geomean_rss_kib },
            { tokens_o200k: f.tokens_o200k, wall_ms: f.geomean_wall_ms, rss_kib: f.geomean_rss_kib },
            opts.noiseBandPct,
          );
          baseCol = ` ${d.verdict} (tok ${fmtSigned(d.tokens_delta)}, spd ${fmtSigned(d.speed_pct, "%")}) |`;
        } else {
          baseCol = " NEW |";
        }
      }
      lines.push(
        `| ${f.family} | ${f.tasks} | ${fmtNum(f.tokens_o200k)} | ${fmtNum(f.geomean_wall_ms)} | ${fmtNum(f.geomean_cpu_ms)} | ${fmtNum(f.geomean_rss_kib)} | ${fmtNum(f.index_score)} |${baseCol}`,
      );
    }
    lines.push(
      `| **ALL 96 KERNELS** | **${s.bench_total}** | **${fmtNum(s.bench_kernel_tokens_o200k)}** | **${fmtNum(s.bench_geomean_wall_ms)}** | **${fmtNum(s.bench_geomean_cpu_ms)}** | **${fmtNum(s.bench_geomean_rss_kib)}** | **${fmtNum(s.bench_index_score)}** |${baseline ? " — |" : ""}`,
    );
    lines.push("");

    if (opts.allKernels) {
      lines.push("3. All 96 Language-Index Kernels (per-task Tokens x Speed x RSS)");
      lines.push("| # | Kernel | Family | Tok (o200k) | Wall ms | CPU ms | RSS KiB | Index |");
      lines.push("| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |");
      for (const k of report.bench_tasks) {
        lines.push(
          `| ${k.index} | \`${k.name}\` | ${k.family} | ${fmtNum(k.tokens_o200k)} | ${fmtNum(k.wall_ms)} | ${fmtNum(k.cpu_ms)} | ${fmtNum(k.rss_kib)} | ${fmtNum(k.index_score)} |`,
        );
      }
      lines.push("");
    }
  }

  // Section 3: LLM Generation Eval Tasks (when --gen-results supplied)
  if (report.generation_tasks.length > 0) {
    lines.push(
      `Generation Eval (${s.gen_model} | Pass@1=${fmtNum(s.gen_pass_at_1_rate, "%")} | Total Out Tok=${fmtNum(s.gen_total_output_tokens)} | Mean=${fmtNum(s.gen_mean_output_tokens)})`,
    );
    lines.push("| Suite | Task | Pass@1 | Pass@3 | Turns | Out Tok | Prompt Tok | Verify ms |");
    lines.push("| --- | --- | :---: | :---: | ---: | ---: | ---: | ---: |");
    for (const g of report.generation_tasks) {
      lines.push(
        `| ${g.suite} | \`${g.task_id}\` | ${g.pass_at_1 ? "PASS" : "FAIL"} | ${g.pass_at_3 ? "PASS" : "FAIL"} | ${g.turns_used} | ${fmtNum(g.output_tokens)} | ${fmtNum(g.prompt_tokens)} | ${fmtNum(round(g.verify_ms, 1))} |`,
      );
    }
    lines.push("");
  }

  // Overall Pareto Summary Line
  const progLine = `Program-facing corpus: ${fmtNum(s.program_facing_tokens_o200k)} tok (${s.program_facing_files} files; full repo: ${fmtNum(s.corpus_tokens_o200k)} tok)`;
  lines.push(progLine);

  if (baseline) {
    const bs = baseline.summary;
    const canonDelta = classifyParetoDelta(
      {
        tokens_o200k: bs.canonical_tokens_o200k,
        wall_ms: bs.canonical_geomean_wall_ms,
        rss_kib: bs.canonical_geomean_rss_kib,
        elf_bytes: bs.canonical_total_elf_bytes,
      },
      {
        tokens_o200k: s.canonical_tokens_o200k,
        wall_ms: s.canonical_geomean_wall_ms,
        rss_kib: s.canonical_geomean_rss_kib,
        elf_bytes: s.canonical_total_elf_bytes,
      },
      opts.noiseBandPct,
    );
    lines.push(
      `PARETO vs ${baseline.git.short} (canonical): ${canonDelta.verdict} | tok=${fmtSigned(canonDelta.tokens_delta)} (${fmtSigned(canonDelta.tokens_pct, "%")}) | wall=${fmtSigned(canonDelta.speed_pct, "%")} | elf=${fmtSigned(canonDelta.elf_delta, "B")}`,
    );
    if (bs.bench_kernel_tokens_o200k !== null && s.bench_kernel_tokens_o200k !== null) {
      const benchDelta = classifyParetoDelta(
        {
          tokens_o200k: bs.bench_kernel_tokens_o200k,
          wall_ms: bs.bench_geomean_wall_ms,
          rss_kib: bs.bench_geomean_rss_kib,
          elf_bytes: bs.bench_suite_elf_bytes,
        },
        {
          tokens_o200k: s.bench_kernel_tokens_o200k,
          wall_ms: s.bench_geomean_wall_ms,
          rss_kib: s.bench_geomean_rss_kib,
          elf_bytes: s.bench_suite_elf_bytes,
        },
        opts.noiseBandPct,
      );
      lines.push(
        `PARETO vs ${baseline.git.short} (bench-96):  ${benchDelta.verdict} | tok=${fmtSigned(benchDelta.tokens_delta)} (${fmtSigned(benchDelta.tokens_pct, "%")}) | wall=${fmtSigned(benchDelta.speed_pct, "%")} | suite_elf=${fmtSigned(benchDelta.elf_delta, "B")}`,
      );
    }
  }

  return lines.join("\n");
}

export function checkParetoRegressionGate(
  report: ParetoReport,
  baseline: ParetoReport | null,
  maxTokenRegressPct: number,
): { passed: boolean; failures: string[] } {
  const failures: string[] = [];

  for (const t of report.canonical_tasks) {
    if (t.passed === false) {
      failures.push(`canonical task failed execution: ${t.id}`);
    }
  }

  if (report.summary.bench_total !== null && report.summary.bench_passed !== report.summary.bench_total) {
    failures.push(
      `bench/index correctness failed: ${report.summary.bench_passed}/${report.summary.bench_total}`,
    );
  }

  if (baseline) {
    const baseTok = baseline.summary.canonical_tokens_o200k;
    const curTok = report.summary.canonical_tokens_o200k;
    if (baseTok > 0) {
      const pct = ((curTok - baseTok) / baseTok) * 100;
      if (pct > maxTokenRegressPct) {
        failures.push(
          `canonical tokens regressed: ${baseTok} -> ${curTok} (+${pct.toFixed(2)}% > +${maxTokenRegressPct}%)`,
        );
      }
    }
    const baseBenchTok = baseline.summary.bench_kernel_tokens_o200k;
    const curBenchTok = report.summary.bench_kernel_tokens_o200k;
    if (baseBenchTok !== null && baseBenchTok > 0 && curBenchTok !== null) {
      const pct = ((curBenchTok - baseBenchTok) / baseBenchTok) * 100;
      if (pct > maxTokenRegressPct) {
        failures.push(
          `bench/index kernel tokens regressed: ${baseBenchTok} -> ${curBenchTok} (+${pct.toFixed(2)}% > +${maxTokenRegressPct}%)`,
        );
      }
    }
  }

  return { passed: failures.length === 0, failures };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    process.exit(0);
  }

  const rootDir = opts.root;
  const libDir = opts.libDir ?? path.join(rootDir, "lib");
  const loadStart = os.loadavg().map((x) => Number(x.toFixed(2)));
  const scratchDir = opts.tempDir
    ? (fs.mkdirSync(opts.tempDir, { recursive: true }), opts.tempDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "ultra-pareto-"));

  try {
    const ultrac = resolveUltrac(opts.ultrac);
    const needsUltrac = !opts.benchJson && !opts.skipBench;
    if (!ultrac && needsUltrac) {
      throw new Error(
        "No `ultrac` binary found. Pass --ultrac <path>, or use --bench-json <file> / --skip-bench.",
      );
    }

    // 1. Token evaluation (canonical tasks + corpus)
    const tokenReport: TokenReport = opts.tokenJson
      ? JSON.parse(fs.readFileSync(opts.tokenJson, "utf8"))
      : runTokenEval(rootDir, scratchDir);

    // 2. Canonical task compile + size + metered execution
    let meter: { meterBin: string; peakBin: string | null } | null = null;
    if (ultrac) {
      try {
        meter = buildMeterTools(scratchDir);
      } catch {
        meter = null;
      }
    }

    const canonicalMeasured = tokenReport.canonical_tasks.tasks.map((t) =>
      ultrac
        ? measureCanonicalTask(t, rootDir, libDir, ultrac, scratchDir, meter, opts)
        : {
            id: path.basename(t.path, ".ultra"),
            path: t.path,
            loc: t.loc,
            code_loc: t.code_loc,
            source_bytes: t.bytes,
            tokens_o200k: t.tokens_o200k,
            passed: null,
            compile_ms: null,
            host_bytes: null,
            elf_bytes: null,
            wall_ms: null,
            cpu_ms: null,
            rss_kib: null,
          },
    );

    // 3. Language-Index 96-kernel benchmark
    let benchReport: any | null = null;
    if (opts.benchJson) {
      benchReport = JSON.parse(fs.readFileSync(opts.benchJson, "utf8"));
    } else if (!opts.skipBench && ultrac) {
      benchReport = runBenchIndex(rootDir, scratchDir, ultrac, opts);
    }

    // 4. Optional LLM generation-token artifacts
    const genTasks = loadGenerationArtifacts(opts.genResults);

    const loadEnd = os.loadavg().map((x) => Number(x.toFixed(2)));
    const report = buildJoinedReport({
      tokenReport,
      benchReport,
      canonicalMeasured,
      genTasks,
      git: gitInfo(rootDir),
      host: {
        platform: process.platform,
        arch: process.arch,
        cpu: os.cpus()[0]?.model ?? "unknown",
        cpus: os.cpus().length,
        loadavg_start: loadStart,
        loadavg_end: loadEnd,
      },
      config: {
        runs: opts.runs,
        warmup: opts.warmup,
        compile_runs: opts.compileRuns,
        skip_c: opts.skipC,
        skip_bench: opts.skipBench,
        ultrac_sha256: ultrac ? sha256File(ultrac) : null,
      },
    });

    const outTarget = opts.updateBaseline ? DEFAULT_BASELINE : opts.out;
    if (outTarget) {
      fs.mkdirSync(path.dirname(outTarget), { recursive: true });
      fs.writeFileSync(outTarget, JSON.stringify(report, null, 2) + "\n", "utf8");
    }

    let baseline: ParetoReport | null = null;
    if (opts.compare) {
      if (!fs.existsSync(opts.compare)) {
        throw new Error(`Baseline file not found: ${opts.compare}`);
      }
      baseline = JSON.parse(fs.readFileSync(opts.compare, "utf8")) as ParetoReport;
    }

    if (opts.emitJson) {
      console.log(JSON.stringify(report, null, 2));
    } else if (!opts.quiet) {
      console.log(
        formatReportTable(report, baseline, {
          allKernels: opts.allKernels,
          noiseBandPct: opts.noiseBandPct,
        }),
      );
      if (outTarget) {
        console.log(`\nWrote Pareto JSON: ${path.relative(rootDir, outTarget)}`);
      }
    }

    if (opts.failOnRegression !== null) {
      const gate = checkParetoRegressionGate(report, baseline, opts.failOnRegression);
      if (!gate.passed) {
        for (const f of gate.failures) console.error(`FAIL: ${f}`);
        process.exit(1);
      }
      if (!opts.emitJson && !opts.quiet) {
        console.log(
          `PASS: Pareto gate (canonical=${report.summary.canonical_tasks_passed}/${report.summary.canonical_tasks_count}, token_budget <= +${opts.failOnRegression}%)`,
        );
      }
    }
  } finally {
    if (!opts.keepScratch && !opts.tempDir) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  await main();
}
