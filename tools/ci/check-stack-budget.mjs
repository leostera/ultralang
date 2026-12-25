#!/usr/bin/env node
/**
 * UltraLang Static Stack-Budget CI Guard (zero-dependency, fail-closed)
 *
 * Runs `ultra check <target> --target <arch_target> --stack-report --lib-dir <lib>`
 * for both arm64 (`macos-arm64`) and x86-64 (`linux-x86_64`) across a fixed
 * corpus and asserts:
 *   - bench/index/suite.ultra      <=  4096 B (4 KiB), acyclic
 *   - examples/ultrac/main.ultra   <= 16384 B (16 KiB), cycle reported
 *   - 5 representative examples    <=  8192 B (8 KiB), expected cycle status
 *
 * Usage:
 *   node tools/ci/check-stack-budget.mjs --ultra <path/to/ultra> [--root <repo>] [--lib-dir <lib>]
 *   node tools/ci/check-stack-budget.mjs --self-test
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ARCHES = [
  { name: "arm64", flag: "macos-arm64" },
  { name: "x86_64", flag: "linux-x86_64" },
];

export const BUDGET_SPEC = [
  {
    path: "bench/index/suite.ultra",
    budgetBytes: 4096,
    expectCycle: false,
  },
  {
    path: "examples/ultrac/main.ultra",
    budgetBytes: 16384,
    expectCycle: true,
    expectedCycleHint: "uc_collect_ultra_recursive",
  },
  {
    path: "examples/http_server",
    budgetBytes: 8192,
    expectCycle: false,
  },
  {
    path: "examples/redis",
    budgetBytes: 8192,
    expectCycle: false,
  },
  {
    path: "examples/ultracsv",
    budgetBytes: 8192,
    expectCycle: false,
  },
  {
    path: "examples/ultrajq",
    budgetBytes: 8192,
    expectCycle: true,
    expectedCycleHint: "ast_parse_unary",
  },
  {
    path: "examples/ultragrep",
    budgetBytes: 8192,
    expectCycle: true,
    expectedCycleHint: "__ure_p_alt",
  },
];

export function parseStackReport(output) {
  const lines = String(output || "").split(/\r?\n/);
  let summary = null;
  let cycleLine = null;
  const top = [];

  const sumRe =
    /^stack-budget OK \[([^\]]+)\]: max_depth=(\d+)B, max_frame=(\d+)B(?:, budget=(\d+)B)?, fns=(\d+)(?:, cycles=(yes|no))?(?:, worst=([^\s,]+))?(?:, max_frame_fn=([^\s,]+))?/;
  const topRe = /^\s+(\d+)\.\s+([^:]+):\s+frame=(\d+)B\s+depth=(\d+)B(\s+\[cycle\])?/;
  const cycRe = /^stack-budget FAIL: unbounded recursion cycle detected:\s*(.+)$/;

  for (const line of lines) {
    const cm = line.match(cycRe);
    if (cm) {
      cycleLine = cm[1].trim();
      continue;
    }
    const sm = line.match(sumRe);
    if (sm) {
      summary = {
        arch: sm[1],
        maxDepth: Number(sm[2]),
        maxFrame: Number(sm[3]),
        budget: sm[4] ? Number(sm[4]) : null,
        fns: Number(sm[5]),
        hasCycle: sm[6] === "yes" || cycleLine !== null,
        worstFn: sm[7] || "-",
        maxFrameFn: sm[8] || "-",
        cycleDetail: cycleLine,
      };
      continue;
    }
    const tm = line.match(topRe);
    if (tm) {
      top.push({
        rank: Number(tm[1]),
        fn: tm[2],
        frame: Number(tm[3]),
        depth: Number(tm[4]),
        inCycle: Boolean(tm[5]),
      });
    }
  }
  if (summary && cycleLine && !summary.cycleDetail) {
    summary.cycleDetail = cycleLine;
    summary.hasCycle = true;
  }
  return { summary, top };
}

export function evaluateBudgetEntry(spec, archName, parsed) {
  const errors = [];
  if (!parsed || !parsed.summary) {
    return {
      ok: false,
      errors: [`${spec.path} [${archName}]: missing stack-budget summary line`],
      row: {
        path: spec.path,
        arch: archName,
        maxDepth: -1,
        maxFrame: -1,
        budget: spec.budgetBytes,
        hasCycle: false,
        worstFn: "-",
        maxFrameFn: "-",
        status: "FAIL",
      },
    };
  }
  const s = parsed.summary;
  if (s.maxDepth > spec.budgetBytes) {
    errors.push(
      `${spec.path} [${archName}]: max_depth=${s.maxDepth}B exceeds budget=${spec.budgetBytes}B (worst=${s.worstFn}, max_frame=${s.maxFrame}B in ${s.maxFrameFn})`,
    );
  }
  if (s.maxFrame > spec.budgetBytes) {
    errors.push(
      `${spec.path} [${archName}]: max_frame=${s.maxFrame}B exceeds budget=${spec.budgetBytes}B (${s.maxFrameFn})`,
    );
  }
  if (spec.expectCycle && !s.hasCycle) {
    errors.push(
      `${spec.path} [${archName}]: expected recursion cycle (${spec.expectedCycleHint || "any"}) to be reported, got none`,
    );
  }
  if (!spec.expectCycle && s.hasCycle) {
    errors.push(
      `${spec.path} [${archName}]: unexpected recursion cycle reported (${s.cycleDetail || "unknown"})`,
    );
  }
  return {
    ok: errors.length === 0,
    errors,
    row: {
      path: spec.path,
      arch: archName,
      maxDepth: s.maxDepth,
      maxFrame: s.maxFrame,
      budget: spec.budgetBytes,
      hasCycle: s.hasCycle,
      worstFn: s.worstFn,
      maxFrameFn: s.maxFrameFn,
      status: errors.length === 0 ? "PASS" : "FAIL",
    },
  };
}

function formatTable(rows) {
  const headers = [
    "Target",
    "Arch",
    "Depth",
    "MaxFrame",
    "Budget",
    "Cycles",
    "WorstDepthFn",
    "MaxFrameFn",
    "Status",
  ];
  const data = rows.map((r) => [
    r.path,
    r.arch,
    r.maxDepth >= 0 ? `${r.maxDepth}B` : "ERR",
    r.maxFrame >= 0 ? `${r.maxFrame}B` : "ERR",
    `${r.budget}B`,
    r.hasCycle ? "yes" : "no",
    r.worstFn,
    r.maxFrameFn,
    r.status,
  ]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...data.map((row) => row[i].length)),
  );
  const pad = (s, w, right = false) => (right ? s.padStart(w) : s.padEnd(w));
  const sep = widths.map((w) => "-".repeat(w)).join(" | ");
  const out = [];
  out.push(headers.map((h, i) => pad(h, widths[i], i >= 2 && i <= 4)).join(" | "));
  out.push(sep);
  for (const row of data) {
    out.push(row.map((c, i) => pad(c, widths[i], i >= 2 && i <= 4)).join(" | "));
  }
  return out.join("\n");
}

function runSelfTest() {
  const okSample = [
    "stack-budget OK: max=2352B chain=main(48B) -> run(48B) -> q47(2128B) -> <rt>(128B)",
    "stack-budget OK [arm64]: max_depth=2352B, max_frame=2128B, fns=98, worst=main, max_frame_fn=q47",
    "  1. main: frame=48B depth=2352B",
    "  2. q47: frame=2128B depth=2256B",
  ].join("\n");
  const p1 = parseStackReport(okSample);
  const e1 = evaluateBudgetEntry(
    { path: "bench/index/suite.ultra", budgetBytes: 4096, expectCycle: false },
    "arm64",
    p1,
  );
  if (!e1.ok || e1.row.maxDepth !== 2352 || e1.row.maxFrame !== 2128 || p1.top.length !== 2) {
    throw new Error(`self-test 1 failed: ${JSON.stringify(e1)}`);
  }

  // Over-budget must fail closed.
  const e2 = evaluateBudgetEntry(
    { path: "bench/index/suite.ultra", budgetBytes: 2048, expectCycle: false },
    "arm64",
    p1,
  );
  if (e2.ok || !e2.errors[0].includes("exceeds budget=2048B")) {
    throw new Error(`self-test 2 (over-budget) failed: ${JSON.stringify(e2)}`);
  }

  // Expected cycle present -> PASS.
  const cycSample = [
    "stack-budget FAIL: unbounded recursion cycle detected: uc_collect_ultra_recursive -> uc_collect_ultra_recursive",
    "stack-budget OK [arm64]: max_depth=14496B, max_frame=12944B, fns=3263, cycles=yes, worst=main, max_frame_fn=__zlib_inflate_raw",
  ].join("\n");
  const p3 = parseStackReport(cycSample);
  const e3 = evaluateBudgetEntry(
    { path: "examples/ultrac/main.ultra", budgetBytes: 16384, expectCycle: true },
    "arm64",
    p3,
  );
  if (!e3.ok || !e3.row.hasCycle) {
    throw new Error(`self-test 3 (expected cycle) failed: ${JSON.stringify(e3)}`);
  }

  // Unexpected cycle on acyclic target -> FAIL CLOSED.
  const e4 = evaluateBudgetEntry(
    { path: "examples/redis", budgetBytes: 16384, expectCycle: false },
    "arm64",
    p3,
  );
  if (e4.ok || !e4.errors[0].includes("unexpected recursion cycle")) {
    throw new Error(`self-test 4 (unexpected cycle) failed: ${JSON.stringify(e4)}`);
  }

  // Expected cycle missing -> FAIL CLOSED.
  const e5 = evaluateBudgetEntry(
    { path: "examples/ultrajq", budgetBytes: 8192, expectCycle: true },
    "arm64",
    p1,
  );
  if (e5.ok || !e5.errors[0].includes("expected recursion cycle")) {
    throw new Error(`self-test 5 (missing expected cycle) failed: ${JSON.stringify(e5)}`);
  }

  // Missing summary line -> FAIL CLOSED.
  const e6 = evaluateBudgetEntry(
    { path: "examples/redis", budgetBytes: 8192, expectCycle: false },
    "x86_64",
    parseStackReport("error: failed to parse"),
  );
  if (e6.ok) {
    throw new Error("self-test 6 (missing summary) failed");
  }

  console.log("stack-budget-guard self-test PASS: 6/6 assertions");
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    libDir: "lib",
    ultra: null,
    selfTest: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-test") {
      opts.selfTest = true;
    } else if (a === "--ultra" && i + 1 < argv.length) {
      opts.ultra = argv[++i];
    } else if (a.startsWith("--ultra=")) {
      opts.ultra = a.slice(8);
    } else if (a === "--root" && i + 1 < argv.length) {
      opts.root = argv[++i];
    } else if (a.startsWith("--root=")) {
      opts.root = a.slice(7);
    } else if (a === "--lib-dir" && i + 1 < argv.length) {
      opts.libDir = argv[++i];
    } else if (a.startsWith("--lib-dir=")) {
      opts.libDir = a.slice(10);
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node tools/ci/check-stack-budget.mjs --ultra <path> [--root <repo>] [--lib-dir <lib>] [--self-test]",
      );
      process.exit(0);
    } else {
      console.error(`stack-budget-guard FAIL: unknown option '${a}'`);
      process.exit(2);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    runSelfTest();
    return;
  }
  if (!opts.ultra || !fs.existsSync(opts.ultra)) {
    console.error(
      "stack-budget-guard FAIL: executable 'ultra' binary required (pass --ultra <path>)",
    );
    process.exit(1);
  }
  const ultraBin = path.resolve(opts.ultra);
  const rootDir = path.resolve(opts.root);
  const rows = [];
  const allErrors = [];

  for (const spec of BUDGET_SPEC) {
    for (const arch of ARCHES) {
      let stdout = "";
      try {
        stdout = execFileSync(
          ultraBin,
          [
            "check",
            spec.path,
            "--target",
            arch.flag,
            "--stack-report",
            "--lib-dir",
            opts.libDir,
          ],
          { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (err) {
        const msg = (err.stderr || err.stdout || String(err)).trim();
        allErrors.push(`${spec.path} [${arch.name}]: ultra check failed: ${msg}`);
        rows.push({
          path: spec.path,
          arch: arch.name,
          maxDepth: -1,
          maxFrame: -1,
          budget: spec.budgetBytes,
          hasCycle: false,
          worstFn: "-",
          maxFrameFn: "-",
          status: "FAIL",
        });
        continue;
      }
      const parsed = parseStackReport(stdout);
      const res = evaluateBudgetEntry(spec, arch.name, parsed);
      rows.push(res.row);
      allErrors.push(...res.errors);
    }
  }

  console.log(formatTable(rows));
  if (allErrors.length > 0) {
    console.error("\nstack-budget-guard FAIL:");
    for (const e of allErrors) {
      console.error(`  - ${e}`);
    }
    process.exit(1);
  }
  console.log(
    `\nstack-budget-guard PASS: ${rows.length}/${rows.length} target-arch checks within budget`,
  );
}

main();
