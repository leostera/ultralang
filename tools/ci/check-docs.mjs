#!/usr/bin/env node
/**
 * UltraLang Docs Policy Guard (zero-dependency, fail-closed)
 *
 * Enforces the RFD-only documentation policy under `docs/`:
 *   1. FAIL if any `.md` exists under `docs/` other than `docs/rfds/RFDNNNN-<slug>.md`
 *   2. FAIL if any top-level file exists directly under `docs/`
 *   3. FAIL if any new top-level `docs/` subdirectory exists other than `rfds/`
 *      (the existing non-markdown UI reference asset directory `docs/screenshots/`
 *      is grandfathered for PNG/JSON/Ultra assets only; any `.md` inside it fails)
 *   4. FAIL if any entry under `docs/rfds/` is malformed (must match
 *      `^RFD[0-9]{4}-[a-z0-9][a-z0-9-]*\.md$`) or reuses an `RFDNNNN` number
 *   5. REPORT ONLY (non-failing) on root `*.md` files (`README.md`, `AGENTS.md`, etc.)
 *      so accidental design prose in root docs is visible in CI logs/summaries
 *
 * Usage:
 *   node tools/ci/check-docs.mjs [--root <repo>] [--summary-md <file>] [--self-test]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "../..");

const RFD_NAME_RE = /^RFD([0-9]{4})-([a-z0-9][a-z0-9-]*)\.md$/;
const ALLOWED_TOP_SUBDIRS = new Set(["rfds", "screenshots"]);
const EXPECTED_ROOT_DOCS = new Set(["README.md", "AGENTS.md", "LICENSE.md", "SECURITY.md"]);
const ROOT_PROSE_WARN_LINES = 400;

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    summaryMd: null,
    selfTest: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" && i + 1 < argv.length) opts.root = path.resolve(argv[++i]);
    else if (a === "--summary-md" && i + 1 < argv.length) opts.summaryMd = path.resolve(argv[++i]);
    else if (a === "--self-test") opts.selfTest = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node tools/ci/check-docs.mjs [--root <dir>] [--summary-md <file>] [--self-test]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function walkFiles(dir, relPrefix = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(full, rel));
    } else {
      out.push({ rel, full });
    }
  }
  return out;
}

export function checkDocs(rootDir) {
  const offenders = [];
  const docsDir = path.join(rootDir, "docs");
  const rfds = [];
  const byNumber = new Map();
  let screenshotsCount = 0;

  if (!fs.existsSync(docsDir)) {
    offenders.push("missing docs/ directory");
  } else {
    // 1. Top-level entries in docs/
    const topEntries = fs
      .readdirSync(docsDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of topEntries) {
      if (ent.name === ".DS_Store") continue;
      if (ent.isDirectory()) {
        if (!ALLOWED_TOP_SUBDIRS.has(ent.name)) {
          offenders.push(`forbidden top-level docs/ subdir: docs/${ent.name}/ (only docs/rfds/ allowed; docs/screenshots/ is grandfathered non-md assets)`);
        }
      } else {
        offenders.push(`forbidden top-level file under docs/: docs/${ent.name} (only docs/rfds/RFDNNNN-*.md allowed)`);
      }
    }

    // 2. Scan all files under docs/ for forbidden .md files
    const allDocsFiles = walkFiles(docsDir, "docs");
    for (const f of allDocsFiles) {
      if (f.rel.startsWith("docs/screenshots/")) {
        screenshotsCount += 1;
      }
      if (f.rel.toLowerCase().endsWith(".md")) {
        if (!f.rel.startsWith("docs/rfds/")) {
          offenders.push(`forbidden non-RFD markdown: ${f.rel}`);
        } else {
          const rest = f.rel.slice("docs/rfds/".length);
          if (rest.includes("/")) {
            offenders.push(`forbidden nested markdown under docs/rfds/: ${f.rel}`);
          }
        }
      }
    }

    // 3. Validate docs/rfds/ entries (no subdirs, valid RFDNNNN-slug.md, unique numbers)
    const rfdsDir = path.join(docsDir, "rfds");
    if (!fs.existsSync(rfdsDir)) {
      offenders.push("missing docs/rfds/ directory");
    } else {
      const rfdEntries = fs
        .readdirSync(rfdsDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of rfdEntries) {
        if (ent.name === ".DS_Store") continue;
        if (ent.isDirectory()) {
          offenders.push(`forbidden subdir under docs/rfds/: docs/rfds/${ent.name}/`);
          continue;
        }
        const m = ent.name.match(RFD_NAME_RE);
        if (!m) {
          offenders.push(`malformed RFD filename: docs/rfds/${ent.name} (expected RFDNNNN-lowercase-slug.md)`);
          continue;
        }
        const num = m[1];
        const rel = `docs/rfds/${ent.name}`;
        rfds.push({ num, name: ent.name, rel });
        if (!byNumber.has(num)) byNumber.set(num, []);
        byNumber.get(num).push(rel);
      }
      for (const [num, files] of [...byNumber.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (files.length > 1) {
          offenders.push(`duplicate RFD number RFD${num}: ${files.join(", ")}`);
        }
      }
    }
  }

  // 4. Root markdown report (informational only — never fails)
  const rootDocs = [];
  const rootNotes = [];
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".md")) continue;
    const full = path.join(rootDir, ent.name);
    const text = fs.readFileSync(full, "utf8");
    const lines = text.length === 0 ? 0 : text.split("\n").length;
    const bytes = Buffer.byteLength(text, "utf8");
    const unexpected = !EXPECTED_ROOT_DOCS.has(ent.name);
    const oversized = lines > ROOT_PROSE_WARN_LINES;
    rootDocs.push({ name: ent.name, lines, bytes, unexpected, oversized });
    if (unexpected) rootNotes.push(`unexpected root markdown: ${ent.name} (${lines} lines)`);
    if (oversized) rootNotes.push(`large root markdown (${lines} > ${ROOT_PROSE_WARN_LINES} lines): ${ent.name}`);
  }

  const minRfd = rfds.length > 0 ? `RFD${rfds[0].num}` : "none";
  const maxRfd = rfds.length > 0 ? `RFD${rfds[rfds.length - 1].num}` : "none";
  const rootStr = rootDocs.map((d) => `${d.name} (${d.lines}L)`).join(", ") || "none";
  const status = offenders.length === 0 ? "PASS" : "FAIL";
  const summaryLine =
    `docs-guard ${status}: ${rfds.length} RFDs (${minRfd}..${maxRfd}), ${offenders.length} offenders` +
    (screenshotsCount > 0 ? `, docs/screenshots: ${screenshotsCount} non-md assets` : "") +
    `; root docs [info]: ${rootStr}` +
    (rootNotes.length > 0 ? ` [notes: ${rootNotes.join("; ")}]` : "");

  return {
    passed: offenders.length === 0,
    rfds,
    offenders,
    screenshotsCount,
    rootDocs,
    rootNotes,
    summaryLine,
  };
}

function runSelfTest() {
  const assertOk = (cond, msg) => {
    if (!cond) throw new Error(`check-docs --self-test failed: ${msg}`);
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-docs-guard-test-"));
  try {
    const mk = (rel, body = "") => {
      const p = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    // Valid baseline tree
    mk("README.md", "# Readme\n");
    mk("AGENTS.md", "# Agents\n");
    mk("docs/rfds/RFD0001-alpha.md", "# RFD0001\n");
    mk("docs/rfds/RFD0002-beta.md", "# RFD0002\n");
    mk("docs/screenshots/reference/a.png", "png");
    const ok = checkDocs(tmp);
    assertOk(ok.passed && ok.rfds.length === 2 && ok.offenders.length === 0, `valid tree failed: ${ok.summaryLine}`);

    // Extra root doc is reported only, does not fail
    mk("DESIGN_NOTES.md", "# Notes\n".repeat(405));
    const rootInfo = checkDocs(tmp);
    assertOk(rootInfo.passed && rootInfo.rootNotes.length === 2, "root docs should report without failing");
    fs.rmSync(path.join(tmp, "DESIGN_NOTES.md"));

    // Forbidden non-RFD markdown + new subdir + malformed RFD + duplicate RFD
    mk("docs/cli.md", "# bad\n");
    mk("docs/studies/notes.md", "# bad\n");
    mk("docs/screenshots/readme.md", "# bad\n");
    mk("docs/rfds/bad_name.md", "# bad\n");
    mk("docs/rfds/RFD0002-duplicate.md", "# dup\n");
    const bad = checkDocs(tmp);
    assertOk(!bad.passed, "offenders should fail");
    assertOk(bad.offenders.some((o) => o.includes("docs/cli.md")), "catch top-level docs/cli.md");
    assertOk(bad.offenders.some((o) => o.includes("docs/studies/")), "catch new top-level subdir");
    assertOk(bad.offenders.some((o) => o.includes("docs/screenshots/readme.md")), "catch md in screenshots/");
    assertOk(bad.offenders.some((o) => o.includes("malformed RFD filename")), "catch malformed RFD filename");
    assertOk(bad.offenders.some((o) => o.includes("duplicate RFD number RFD0002")), "catch duplicate RFD number");

    console.log("tools/ci/check-docs.mjs --self-test PASSED (6/6 assertions)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    runSelfTest();
    return;
  }
  const res = checkDocs(opts.root);
  console.log(res.summaryLine);
  if (res.offenders.length > 0) {
    for (const o of res.offenders) console.error(`  OFFENDER: ${o}`);
  }
  if (opts.summaryMd) {
    const md = [
      "### Docs Policy Guard",
      "",
      `- ${res.summaryLine}`,
      ...(res.offenders.length > 0 ? res.offenders.map((o) => `  - Offender: \`${o}\``) : []),
      "",
    ].join("\n");
    fs.appendFileSync(opts.summaryMd, md);
  }
  if (!res.passed) process.exit(1);
}

main();
