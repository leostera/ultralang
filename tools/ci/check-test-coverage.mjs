#!/usr/bin/env node
// UltraLang CI Test Coverage Guard (`tools/ci/check-test-coverage.mjs`)
//
// Fails closed if any test file under `tests/**/*.ultra`, `tests/**/*.mjs`, or
// `sites/**/test/**/*.mjs` is neither covered by `.github/workflows/ci.yml`
// (directly or via `tools/ultraboot/pure_tests.ultra` / covered test helpers)
// nor listed in the explicit, documented SKIP registry below.
//
// Usage:
//   node tools/ci/check-test-coverage.mjs [--root <dir>] [--summary-md <file>]
//   node tools/ci/check-test-coverage.mjs --self-test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "../..");

// Explicit, documented SKIP list for platform-only, host-required, or tracked
// pre-existing broken tests. Every entry is printed in output and checked for
// staleness (missing file or already covered -> fail closed).
export const SKIP_TESTS = new Map([
  [
    "tests/native_heap/run-slab-mapping-check.mjs",
    "macOS ARM64 host-only vmmap/sandbox-exec oracle (requires interactive host vmmap)",
  ],
  [
    "tests/rfd0020_phase_a_errors.ultra",
    "pre-existing stale COI/comptime assertions (2/9 failing; tracked for follow-up)",
  ],
  [
    "tests/rfd0020_phase_b_modules_and_calls.ultra",
    "pre-existing stale COI paren-call assertion (1/4 failing; tracked for follow-up)",
  ],
]);

// Fixture-only directories consumed by covered test suites (never executed standalone).
const FIXTURE_PREFIXES = [
  "tests/fixtures/",
  "tests/native_cli/fixtures/",
  "tests/net/fixtures/",
];

function walkFiles(absDir, relPrefix, out) {
  if (!fs.existsSync(absDir)) return;
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === "node_modules" || ent.name === ".git" || ent.name === ".cloudflare") continue;
    const abs = path.join(absDir, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      walkFiles(abs, rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
}

export function discoverTestFiles(rootDir) {
  const testFiles = [];
  const allTests = [];
  walkFiles(path.join(rootDir, "tests"), "tests", allTests);
  for (const rel of allTests) {
    if (rel.endsWith(".ultra") || rel.endsWith(".mjs")) {
      testFiles.push(rel);
    }
  }

  const allSites = [];
  walkFiles(path.join(rootDir, "sites"), "sites", allSites);
  for (const rel of allSites) {
    if ((rel.includes("/test/") && rel.endsWith(".mjs")) || rel.endsWith(".test.mjs")) {
      testFiles.push(rel);
    }
  }

  testFiles.sort();
  return testFiles;
}

function readIfExists(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
}

// Parse CI workflows + ultraboot pure_tests driver to extract covered dirs & exact files.
export function extractCiReferences(rootDir) {
  const sources = [];
  const ciYml = path.join(rootDir, ".github/workflows/ci.yml");
  const pureTests = path.join(rootDir, "tools/ultraboot/pure_tests.ultra");
  if (fs.existsSync(ciYml)) sources.push({ name: ".github/workflows/ci.yml", text: fs.readFileSync(ciYml, "utf8") });
  if (fs.existsSync(pureTests)) sources.push({ name: "tools/ultraboot/pure_tests.ultra", text: fs.readFileSync(pureTests, "utf8") });

  const coveredDirs = new Set();
  const coveredFiles = new Set();

  // Match paths like tests/crypto, tests/net, tests/e2e/pkg/run.mjs, sites/ultra-pkg-proxy/test/proxy.test.mjs
  const pathRe = /\b((?:tests|sites)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)/g;

  for (const src of sources) {
    let m;
    while ((m = pathRe.exec(src.text)) !== null) {
      const candidate = m[1].replace(/\/+$/, "");
      const abs = path.join(rootDir, candidate);
      if (!fs.existsSync(abs)) continue;
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        coveredDirs.add(candidate);
      } else if (st.isFile()) {
        coveredFiles.add(candidate);
      }
    }
  }

  return { coveredDirs, coveredFiles };
}

// Scan covered test files for relative helper/script references (e.g. `use ../cli_harness`,
// `./verify-alloc-oom.mjs`, `tests/observed_tx.mjs`).
function expandHelperReferences(rootDir, directlyCoveredFiles) {
  const helperCovered = new Map(); // relPath -> callerRelPath
  const queue = [...directlyCoveredFiles];
  const visited = new Set(directlyCoveredFiles);

  while (queue.length > 0) {
    const caller = queue.shift();
    const absCaller = path.join(rootDir, caller);
    const callerDir = path.dirname(caller);
    const text = readIfExists(absCaller);
    if (!text) continue;

    // 1. Ultra `use <spec>` relative imports
    const useRe = /^use\s+("?)(\.\.?\/[A-Za-z0-9_./-]+)\1/gm;
    let m;
    while ((m = useRe.exec(text)) !== null) {
      const spec = m[2];
      const joined = path.posix.normalize(path.posix.join(callerDir, spec));
      for (const cand of [joined, `${joined}.ultra`, `${joined}/lib.ultra`]) {
        if (cand.startsWith("tests/") && fs.existsSync(path.join(rootDir, cand)) && !visited.has(cand)) {
          visited.add(cand);
          helperCovered.set(cand, caller);
          queue.push(cand);
        }
      }
    }

    // 2. Relative `./foo.mjs` or explicit `tests/...` references inside covered .mjs / .ultra tests
    const relJsRe = /['"`](\.\.?\/[A-Za-z0-9_./-]+\.(?:mjs|ultra))['"`]/g;
    while ((m = relJsRe.exec(text)) !== null) {
      const cand = path.posix.normalize(path.posix.join(callerDir, m[1]));
      if (cand.startsWith("tests/") && fs.existsSync(path.join(rootDir, cand)) && !visited.has(cand)) {
        visited.add(cand);
        helperCovered.set(cand, caller);
        queue.push(cand);
      }
    }

    const absTestRe = /\b(tests\/[A-Za-z0-9_./-]+\.(?:mjs|ultra))\b/g;
    while ((m = absTestRe.exec(text)) !== null) {
      const cand = m[1];
      if (fs.existsSync(path.join(rootDir, cand)) && !visited.has(cand)) {
        visited.add(cand);
        helperCovered.set(cand, caller);
        queue.push(cand);
      }
    }
  }

  return helperCovered;
}

export function auditTestCoverage(rootDir, skipMap = SKIP_TESTS) {
  const discovered = discoverTestFiles(rootDir);
  const { coveredDirs, coveredFiles } = extractCiReferences(rootDir);

  const directlyCovered = new Set();
  for (const rel of discovered) {
    if (coveredFiles.has(rel)) {
      directlyCovered.add(rel);
      continue;
    }
    // Directory coverage (e.g. `ultra test tests/net`) only runs `.ultra` files;
    // `.mjs` scripts MUST be explicitly referenced by file path in CI or by a covered caller.
    if (rel.endsWith(".ultra")) {
      for (const dir of coveredDirs) {
        if (rel.startsWith(`${dir}/`)) {
          directlyCovered.add(rel);
          break;
        }
      }
    }
  }

  const helperCovered = expandHelperReferences(rootDir, directlyCovered);

  const covered = [];
  const fixtures = [];
  const skipped = [];
  const uncovered = [];
  const staleSkips = [];

  for (const [skipPath, reason] of skipMap.entries()) {
    if (!fs.existsSync(path.join(rootDir, skipPath))) {
      staleSkips.push({ path: skipPath, reason: `SKIP entry does not exist on disk (${reason})` });
    } else if (directlyCovered.has(skipPath)) {
      staleSkips.push({ path: skipPath, reason: `SKIP entry is already covered by CI (${reason})` });
    }
  }

  for (const rel of discovered) {
    if (FIXTURE_PREFIXES.some((p) => rel.startsWith(p))) {
      fixtures.push(rel);
    } else if (directlyCovered.has(rel)) {
      covered.push({ path: rel, via: "ci" });
    } else if (helperCovered.has(rel)) {
      covered.push({ path: rel, via: `helper:${helperCovered.get(rel)}` });
    } else if (skipMap.has(rel)) {
      skipped.push({ path: rel, reason: skipMap.get(rel) });
    } else {
      uncovered.push(rel);
    }
  }

  return {
    discoveredCount: discovered.length,
    coveredDirs: [...coveredDirs].sort(),
    coveredFiles: [...coveredFiles].sort(),
    covered,
    fixtures,
    skipped,
    uncovered,
    staleSkips,
    ok: uncovered.length === 0 && staleSkips.length === 0,
  };
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-test-cov-self-"));
  try {
    const mk = (rel, content) => {
      const abs = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    };

    mk(".github/workflows/ci.yml", [
      "steps:",
      "  - run: ultra test --lib-dir lib tests/crypto",
      "  - run: node tests/e2e/pkg/run.mjs",
      "  - run: node sites/ultra-pkg-proxy/test/proxy.test.mjs",
    ].join("\n"));
    mk("tools/ultraboot/pure_tests.ultra", '  vec_push targets (ub_path root (ub_text "tests/lang" 10))\n');
    mk("tests/crypto/a_test.ultra", "test a\n  assert_eq 1 1\nend\n");
    mk("tests/lang/b_test.ultra", "use ../helper_lib\ntest b\n  assert_eq 1 1\nend\n");
    mk("tests/helper_lib.ultra", "fn h () -> i64 effects(pure)\n  1\n");
    mk("tests/fixtures/bad.ultra", "invalid\n");
    mk("tests/e2e/pkg/run.mjs", "console.log('ok')\n");
    mk("tests/manual/host_only.mjs", "console.log('host')\n");
    mk("sites/ultra-pkg-proxy/test/proxy.test.mjs", "console.log('proxy')\n");

    const skip = new Map([["tests/manual/host_only.mjs", "host-only"]]);

    // 1. All covered + valid SKIP -> PASS
    const r1 = auditTestCoverage(tmp, skip);
    assert.equal(r1.ok, true, `expected pass, got uncovered=${r1.uncovered} stale=${r1.staleSkips}`);
    assert.equal(r1.covered.length, 5);
    assert.equal(r1.fixtures.length, 1);
    assert.equal(r1.skipped.length, 1);

    // 2. Unwired .ultra test -> FAIL
    mk("tests/orphan/unwired_test.ultra", "test x\n  assert_eq 1 1\nend\n");
    const r2 = auditTestCoverage(tmp, skip);
    assert.equal(r2.ok, false);
    assert.deepEqual(r2.uncovered, ["tests/orphan/unwired_test.ultra"]);
    fs.rmSync(path.join(tmp, "tests/orphan"), { recursive: true, force: true });

    // 3. Unwired .mjs test -> FAIL
    mk("tests/orphan_js/unwired.mjs", "console.log(1)\n");
    const r3 = auditTestCoverage(tmp, skip);
    assert.equal(r3.ok, false);
    assert.deepEqual(r3.uncovered, ["tests/orphan_js/unwired.mjs"]);
    fs.rmSync(path.join(tmp, "tests/orphan_js"), { recursive: true, force: true });

    // 4. Unwired .mjs inside an already-covered .ultra directory -> FAIL
    mk("tests/crypto/unwired_driver.mjs", "console.log(1)\n");
    const r3b = auditTestCoverage(tmp, skip);
    assert.equal(r3b.ok, false);
    assert.deepEqual(r3b.uncovered, ["tests/crypto/unwired_driver.mjs"]);
    fs.rmSync(path.join(tmp, "tests/crypto/unwired_driver.mjs"), { force: true });

    // 5. Stale SKIP entry -> FAIL
    const badSkip = new Map([["tests/does_not_exist.mjs", "stale"]]);
    const r4 = auditTestCoverage(tmp, badSkip);
    assert.equal(r4.ok, false);
    assert.equal(r4.staleSkips.length, 1);

    console.log("test-coverage-guard SELF-TEST PASS (5/5)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = { root: DEFAULT_ROOT, selfTest: false, summaryMd: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-test") opts.selfTest = true;
    else if (a === "--root" && i + 1 < argv.length) opts.root = path.resolve(argv[++i]);
    else if (a === "--summary-md" && i + 1 < argv.length) opts.summaryMd = argv[++i];
    else {
      console.error(`check-test-coverage: unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    runSelfTest();
    process.exit(0);
  }

  const res = auditTestCoverage(opts.root);
  const statusLine = `test-coverage-guard ${res.ok ? "PASS" : "FAIL"}: discovered=${res.discoveredCount} covered=${res.covered.length} fixtures=${res.fixtures.length} skipped=${res.skipped.length} uncovered=${res.uncovered.length} stale_skips=${res.staleSkips.length}`;
  console.log(statusLine);
  console.log(`  CI-covered dirs (${res.coveredDirs.length}): ${res.coveredDirs.join(", ")}`);
  console.log(`  CI-covered files (${res.coveredFiles.length}): ${res.coveredFiles.join(", ")}`);
  if (res.skipped.length > 0) {
    console.log(`  Documented SKIP (${res.skipped.length}):`);
    for (const s of res.skipped) {
      console.log(`    - ${s.path}: ${s.reason}`);
    }
  }
  if (res.uncovered.length > 0) {
    console.error(`  UNCOVERED test files (${res.uncovered.length}):`);
    for (const u of res.uncovered) console.error(`    - ${u}`);
  }
  if (res.staleSkips.length > 0) {
    console.error(`  STALE SKIP entries (${res.staleSkips.length}):`);
    for (const s of res.staleSkips) console.error(`    - ${s.path}: ${s.reason}`);
  }

  if (opts.summaryMd) {
    const md = [
      "### CI Test Coverage Guard",
      `- Status: **${res.ok ? "PASS" : "FAIL"}**`,
      `- Discovered: ${res.discoveredCount} | Covered: ${res.covered.length} | Fixtures: ${res.fixtures.length} | Documented SKIP: ${res.skipped.length} | Uncovered: ${res.uncovered.length}`,
      ...res.skipped.map((s) => `  - SKIP \`${s.path}\`: ${s.reason}`),
      "",
    ].join("\n");
    fs.appendFileSync(opts.summaryMd, md, "utf8");
  }

  if (!res.ok) process.exit(1);
}
