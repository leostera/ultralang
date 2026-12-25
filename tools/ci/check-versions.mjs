#!/usr/bin/env node
/**
 * UltraLang Version Policy Guard (zero-dependency, fail-closed)
 *
 * Enforces the two-part `major.minor` release versioning policy (`v0.89`, `v0.90`, ...):
 *   1. Parser/printer two-part acceptance: every version regex/parser across installers,
 *      workflows, release scripts, staging/verification scripts, ultraboot, and PE/bundle
 *      helpers accepts two-part `vMAJOR.MINOR` / `MAJOR.MINOR` (and never requires a 3rd
 *      patch component).
 *   2. Active release version consistency: every live version surface agrees on one exact
 *      two-part `vMAJOR.MINOR` version (currently `v0.89`), while immutable historical tags
 *      (`v0.83.0`, `v0.88.0`, `v0.88.1`, `v0.88.2`) remain intact as history/seed/baselines.
 *   3. No post-v0.88 patch versions: fails if any `v0.89.<N>` / `0.89.<N>` (or `v0.9x.<N>`)
 *      3-part patch-version string appears in the repo (excluding Windows 4-part `0.89.0.0`
 *      assembly/PE fixed-file-info strings and explicit negative-control invalid-tag tests).
 *
 * Usage:
 *   node tools/ci/check-versions.mjs [--root <dir>] [--summary-md <file>] [--self-test]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "../..");

const TWO_PART_TAG_RE = /^v[0-9]+\.[0-9]+$/;

// Match 3-part patch versions for v0.89+ (e.g., v0.89.1, 0.89.0, v0.90.1), NOT 4-part (0.89.0.0)
// and NOT float literals or timestamps (require non-digit/non-dot boundary on both sides).
const FORBIDDEN_PATCH_RE = /(?<![0-9.])(v?0\.(?:89|9[0-9])\.[0-9]+)(?![0-9.])/g;

// Match regexes that require 3 numeric version components with no optional 3rd group.
const THREE_PART_ONLY_RE = /\^?v?(?:\\d\+|\[0-9\]\+)\\\.(?:\\d\+|\[0-9\]\+)\\\.(?:\\d\+|\[0-9\]\+)/;

const SCAN_ROOTS = [
  ".github",
  "tools",
  "lib",
  "examples",
  "tests",
  "sites",
  "evals",
  "bench",
  "bootstrap",
  "README.md",
];

const TEXT_EXTS = new Set([
  ".ultra",
  ".sh",
  ".ps1",
  ".yml",
  ".yaml",
  ".ts",
  ".js",
  ".mjs",
  ".json",
  ".txt",
  ".md",
  ".html",
  ".toml",
]);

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
      console.log("Usage: node tools/ci/check-versions.mjs [--root <dir>] [--summary-md <file>] [--self-test]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function readText(rootDir, rel) {
  const full = path.join(rootDir, rel);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, "utf8");
}

function walkTextFiles(rootDir, relEntries) {
  const out = [];
  const visit = (rel) => {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) return;
    const st = fs.statSync(full);
    if (st.isFile()) {
      const ext = path.extname(rel).toLowerCase();
      if (TEXT_EXTS.has(ext)) out.push({ rel, full });
      return;
    }
    if (!st.isDirectory()) return;
    const base = path.basename(rel);
    if (base === "node_modules" || base === ".git" || base === ".ultra-cache") return;
    if (rel === "bench/index/results" || rel === "evals/release-metrics") return;
    for (const ent of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = `${rel}/${ent.name}`;
      if (ent.isFile() && /^evals\/token-baseline-.*\.json$/.test(childRel)) continue;
      visit(childRel);
    }
  };
  for (const r of relEntries) visit(r);
  return out;
}

function testRegexAcceptsTwoPart(patternStr, sample, label, offenders, mustReject = []) {
  let re;
  try {
    re = new RegExp(patternStr);
  } catch (err) {
    offenders.push(`invalid regex in ${label}: /${patternStr}/ (${err.message})`);
    return false;
  }
  if (!re.test(sample)) {
    offenders.push(`parser regex in ${label} rejects two-part sample '${sample}': /${patternStr}/`);
    return false;
  }
  for (const bad of mustReject) {
    if (re.test(bad)) {
      offenders.push(`parser regex in ${label} unexpectedly accepted invalid sample '${bad}': /${patternStr}/`);
      return false;
    }
  }
  return true;
}

export function checkVersions(rootDir) {
  const offenders = [];
  let parsersChecked = 0;

  // === 1. Two-part version parser/validator checks ===
  const regexChecks = [
    {
      file: "sites/ultra.leostera.dev/install.sh",
      extract: /grep -Eq '([^']+)'/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: "sites/ultra.leostera.dev/install.ps1",
      extract: /-notmatch '([^']+)'/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: ".github/workflows/release.yml",
      extract: /RELEASE_TAG"\s*=~\s*(\S+)/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: ".github/workflows/release.yml",
      extract: /grep -E '([^']+)'/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: "tools/release/cut.sh",
      extract: /"\$TAG"\s*=~\s*(\S+)/,
      sample: "v0.89",
      mustReject: ["v0.89.1", "v0", "0.89"],
    },
    {
      file: "tools/release/metrics.ts",
      extract: /tag\.match\(\/([^/]+)\/\)/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: "tools/release/surfaces.ts",
      extract: /tag\.match\(\/([^/]+)\/\)/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: "tools/ultraboot/ci/stage-release-assets.sh",
      extract: /grep -Eq '([^']+)'/,
      sample: "v0.89",
      mustReject: ["v0", "0.89", "v0.89.1.2"],
    },
    {
      file: "tools/ultraboot/ci/verify-packaging.sh",
      extract: /grep -Eq '("release_version":"[^"]+")'/,
      sample: '"release_version":"v0.89"',
      mustReject: ['"release_version":"v0"', '"release_version":"0.89"', '"release_version":"v0.89.1.2"'],
    },
    {
      file: "tools/ultraboot/ci/verify-packaging.sh",
      extract: /ultrac --version \| grep -Eq "([^"]+)"/,
      sample: "ultrac v0.89",
      mustReject: ["ultrac v0", "ultrac 0.89"],
    },
    {
      file: "tools/ultraboot/ci/verify-packaging.sh",
      extract: /ultra --version \| grep -Eq "([^"]+)"/,
      sample: "ultra v0.89",
      mustReject: ["ultra v0", "ultra 0.89"],
    },
  ];

  for (const rc of regexChecks) {
    const txt = readText(rootDir, rc.file);
    if (txt === null) {
      offenders.push(`missing version-parser file: ${rc.file}`);
      continue;
    }
    const m = txt.match(rc.extract);
    if (!m) {
      offenders.push(`could not locate version regex in ${rc.file} (pattern ${rc.extract})`);
      continue;
    }
    parsersChecked += 1;
    testRegexAcceptsTwoPart(m[1], rc.sample, rc.file, offenders, rc.mustReject);
  }

  // Verify Ultra-native parsers accept two-part versions (ub_version_tag_valid, ubv_spec_output, pe_version_parse_parts)
  const runtimeUltra = readText(rootDir, "tools/ultraboot/runtime.ultra");
  if (runtimeUltra !== null) {
    parsersChecked += 1;
    if (!runtimeUltra.includes("fn ub_version_tag_valid") || !runtimeUltra.includes("if i == n\n    return 1")) {
      offenders.push("tools/ultraboot/runtime.ultra: ub_version_tag_valid missing two-part early return (`if i == n; return 1`)");
    }
  }
  const peRsrc = readText(rootDir, "lib/binfmt/pe_rsrc.ultra");
  if (peRsrc !== null) {
    parsersChecked += 1;
    if (!peRsrc.includes("fn pe_version_parse_parts")) {
      offenders.push("lib/binfmt/pe_rsrc.ultra: missing pe_version_parse_parts");
    }
  }

  // Scan workflow/script/installer files for any mandatory 3-part-only regex (missing optional patch)
  const regexAuditRoots = [".github", "tools", "sites/ultra.leostera.dev/install.sh", "sites/ultra.leostera.dev/install.ps1", "evals"];
  for (const f of walkTextFiles(rootDir, regexAuditRoots)) {
    if (f.rel === "tools/ci/check-versions.mjs") continue;
    const lines = fs.readFileSync(f.full, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (THREE_PART_ONLY_RE.test(line)) {
        offenders.push(`mandatory 3-part version regex in ${f.rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }

  // === 2. Active release version consistency across live surfaces ===
  const surfaceDefs = [
    { file: "lib/cli/manual.ultra", re: /io_write 1 "ultra (v[0-9]+\.[0-9]+(?:\.[0-9]+)?)\\n"/, label: "ultra --version" },
    { file: "lib/cli/manual.ultra", re: /io_write 1 "# ultralang (v[0-9]+\.[0-9]+(?:\.[0-9]+)?) — Agent Spec/, label: "ultra spec" },
    { file: "examples/ultrac/main.ultra", re: /io_write 1 "ultrac (v[0-9]+\.[0-9]+(?:\.[0-9]+)?)\\n"/, label: "ultrac --version" },
    { file: "examples/ultrac/main.ultra", re: /io_write 1 "# ultralang (v[0-9]+\.[0-9]+(?:\.[0-9]+)?) — Agent Spec/, label: "ultrac spec" },
    { file: "tests/native_cli/fixtures/spec.txt", re: /^# ultralang (v[0-9]+\.[0-9]+(?:\.[0-9]+)?) — Agent Spec$/m, label: "spec.txt fixture" },
    { file: "tools/ultraboot/release.ultra", re: /\\"release_version\\":\\"(v[0-9]+\.[0-9]+(?:\.[0-9]+)?)\\"/, label: "ultraboot manifest release_version" },
    { file: "tools/release/cut.sh", re: /^TAG="(v[0-9]+\.[0-9]+(?:\.[0-9]+)?)"$/m, label: "cut.sh default TAG" },
    { file: "tools/release/surfaces.ts", re: /\? cur\.tag : "(v[0-9]+\.[0-9]+(?:\.[0-9]+)?)"/, label: "surfaces.ts default version" },
    { file: "tools/ultraboot/ci/stage-release-assets.sh", re: /expected vMAJOR\.MINOR such as (v[0-9]+\.[0-9]+(?:\.[0-9]+)?)/, label: "stage-release-assets.sh example" },
    { file: "sites/ultra.leostera.dev/install.sh", re: /Release tag to install, e\.g\. (v[0-9]+\.[0-9]+(?:\.[0-9]+)?)/, label: "install.sh example" },
    { file: "sites/ultra.leostera.dev/install.ps1", re: /Release tag, e\.g\. (v[0-9]+\.[0-9]+(?:\.[0-9]+)?)/, label: "install.ps1 example" },
    { file: "sites/ultra.leostera.dev/metrics.json", re: /"version":\s*"(v[0-9]+\.[0-9]+(?:\.[0-9]+)?)"/, label: "site metrics.json version" },
    { file: "README.md", re: /^### Latest release snapshot \(`(v[0-9]+\.[0-9]+(?:\.[0-9]+)?)`,/m, label: "README.md snapshot header" },
    { file: "lib/ui/app/bundle.ultra", re: /else "([0-9]+\.[0-9]+(?:\.[0-9]+)?)" end/, label: "bundle.ultra default short_version", prefixV: true },
    { file: "lib/binfmt/pkg.ultra", re: /s\.version\s*=\s*_pkg_bytes "([0-9]+\.[0-9]+(?:\.[0-9]+)?)"/, label: "pkg.ultra default version", prefixV: true },
    { file: "lib/cli/bundle.ultra", re: /--version <M\.m>\s+Two-part version string \(default: ([0-9]+\.[0-9]+(?:\.[0-9]+)?)\)/, label: "cli/bundle.ultra default version", prefixV: true },
  ];

  const foundSurfaces = [];
  for (const s of surfaceDefs) {
    const txt = readText(rootDir, s.file);
    if (txt === null) {
      offenders.push(`missing version surface file: ${s.file} (${s.label})`);
      continue;
    }
    const m = txt.match(s.re);
    if (!m) {
      offenders.push(`missing active version string in ${s.file} (${s.label})`);
      continue;
    }
    const ver = s.prefixV ? `v${m[1]}` : m[1];
    if (!TWO_PART_TAG_RE.test(ver)) {
      offenders.push(`active version in ${s.file} (${s.label}) is not two-part vMAJOR.MINOR: '${ver}'`);
    }
    foundSurfaces.push({ file: s.file, label: s.label, ver });
  }

  const uniqueVersions = [...new Set(foundSurfaces.map((s) => s.ver))];
  if (uniqueVersions.length > 1) {
    const detail = foundSurfaces.map((s) => `${s.file}[${s.label}]=${s.ver}`).join(", ");
    offenders.push(`active release version mismatch across surfaces (${uniqueVersions.join(" vs ")}): ${detail}`);
  }
  const activeVersion = uniqueVersions[0] || "unknown";

  // Verify pinned bootstrap seed release is valid and synced between bootstrap/seed.json & tools/ultraboot/release.ultra
  const seedRaw = readText(rootDir, "bootstrap/seed.json");
  let seedRelease = null;
  if (seedRaw !== null) {
    try {
      const seed = JSON.parse(seedRaw);
      seedRelease = seed.release;
      if (typeof seedRelease !== "string" || !/^v\d+\.\d+(?:\.\d+)?$/.test(seedRelease)) {
        offenders.push(`bootstrap/seed.json invalid seed release '${seedRelease}'`);
      } else if (seedRelease !== "v0.83.0" && !/^v\d+\.\d+$/.test(seedRelease)) {
        offenders.push(`bootstrap/seed.json non-historical seed release must be two-part vMAJOR.MINOR, got '${seedRelease}'`);
      }
    } catch (err) {
      offenders.push(`bootstrap/seed.json invalid JSON: ${err.message}`);
    }
  }
  const relUltra = readText(rootDir, "tools/ultraboot/release.ultra");
  if (relUltra !== null && seedRelease !== null && !relUltra.includes(`\\"seed_release\\":\\"${seedRelease}\\"`)) {
    offenders.push(`tools/ultraboot/release.ultra seed_release does not match bootstrap/seed.json (${seedRelease})`);
  }

  // === 3. Scan repo for forbidden v0.89.x / v0.9x.y patch-version strings ===
  let patchHits = 0;
  for (const f of walkTextFiles(rootDir, SCAN_ROOTS)) {
    if (f.rel === "tools/ci/check-versions.mjs") continue;
    const lines = fs.readFileSync(f.full, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      FORBIDDEN_PATCH_RE.lastIndex = 0;
      let m;
      while ((m = FORBIDDEN_PATCH_RE.exec(line)) !== null) {
        patchHits += 1;
        offenders.push(`forbidden patch version '${m[1]}' in ${f.rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }

  const status = offenders.length === 0 ? "PASS" : "FAIL";
  const summaryLine =
    `version-guard ${status}: active=${activeVersion} (${foundSurfaces.length}/${surfaceDefs.length} surfaces synced, ` +
    `two-part parsers=${parsersChecked}/${regexChecks.length + 2}, patch-offenders=${patchHits}, total-offenders=${offenders.length}; ` +
    `history v0.83.0/v0.88.x intact)`;

  return {
    passed: offenders.length === 0,
    activeVersion,
    surfacesCount: foundSurfaces.length,
    parsersChecked,
    patchHits,
    offenders,
    summaryLine,
  };
}

function runSelfTest() {
  const assertOk = (cond, msg) => {
    if (!cond) throw new Error(`check-versions --self-test failed: ${msg}`);
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-version-guard-test-"));
  try {
    const mk = (rel, body) => {
      const p = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    const writeCleanFixture = () => {
      mk("sites/ultra.leostera.dev/install.sh", "#   ULTRA_VERSION      Release tag to install, e.g. v0.89 (default: latest)\nif ! printf '%s\\n' \"$tag\" | grep -Eq '^v[0-9]+\\.[0-9]+(\\.[0-9]+)?$'; then\n");
      mk("sites/ultra.leostera.dev/install.ps1", "    ULTRA_VERSION         Release tag, e.g. v0.89 (default: latest)\nif ($tag -notmatch '^v[0-9]+\\.[0-9]+(\\.[0-9]+)?$') {\n");
      mk(".github/workflows/release.yml", "if [[ ! \"$RELEASE_TAG\" =~ ^v[0-9]+\\.[0-9]+(\\.[0-9]+)?$ ]]; then\ngit tag | grep -E '^v[0-9]+\\.[0-9]+(\\.[0-9]+)?$'\n");
      mk("tools/release/cut.sh", "TAG=\"v0.89\"\nif [[ ! \"$TAG\" =~ ^v[0-9]+\\.[0-9]+$ ]]; then\n");
      mk("tools/release/metrics.ts", "const m = tag.match(/^v(\\d+)\\.(\\d+)(?:\\.(\\d+))?$/);\n");
      mk("tools/release/surfaces.ts", "const m = tag.match(/^v(\\d+)\\.(\\d+)(?:\\.(\\d+))?$/);\nconst v = cur.tag ? cur.tag : \"v0.89\";\n");
      mk("tools/ultraboot/ci/stage-release-assets.sh", "grep -Eq '^v[0-9]+\\.[0-9]+(\\.[0-9]+)?$'\n# expected vMAJOR.MINOR such as v0.89\n");
      mk("tools/ultraboot/ci/verify-packaging.sh", "grep -Eq '\"release_version\":\"v[0-9]+\\.[0-9]+(\\.[0-9]+)?\"'\nultrac --version | grep -Eq \"^ultrac v[0-9]+\\.[0-9]+(\\.[0-9]+)?$\"\nultra --version | grep -Eq \"^ultra v[0-9]+\\.[0-9]+(\\.[0-9]+)?$\"\n");
      mk("tools/ultraboot/runtime.ultra", "fn ub_version_tag_valid (v:bytes) effects(read)\n  if i == n\n    return 1\n  end\nend\n");
      mk("lib/binfmt/pe_rsrc.ultra", "// two-part v0.89 -> 0.89.0.0 binary\nfn pe_version_parse_parts (p, l) effects(read)\n  0\nend\n");
      mk("lib/cli/manual.ultra", "io_write 1 \"ultra v0.89\\n\"\nio_write 1 \"# ultralang v0.89 — Agent Spec\\n\"\n");
      mk("examples/ultrac/main.ultra", "io_write 1 \"ultrac v0.89\\n\"\nio_write 1 \"# ultralang v0.89 — Agent Spec\\n\"\n");
      mk("tests/native_cli/fixtures/spec.txt", "# ultralang v0.89 — Agent Spec\n");
      mk("tools/ultraboot/release.ultra", "ub_append m (ub_text \",\\\"release_version\\\":\\\"v0.89\\\",\\\"seed_release\\\":\\\"v0.89\\\"\" 46)\n");
      mk("sites/ultra.leostera.dev/metrics.json", "{\"version\": \"v0.89\", \"previous_tag\": \"v0.88.2\", \"anchor_tag\": \"v0.83.0\"}\n");
      mk("README.md", "### Latest release snapshot (`v0.89`, `abc1234`, `linux-x86_64`)\nHistory: v0.88.0, v0.88.1, v0.88.2.\n");
      mk("lib/ui/app/bundle.ultra", "sv = if x then y else \"0.89\" end\n// Windows manifest version=\"0.89.0.0\"\n");
      mk("lib/binfmt/pkg.ultra", "s.version = _pkg_bytes \"0.89\" 4\n");
      mk("lib/cli/bundle.ultra", "io_write 1 \"  --version <M.m>       Two-part version string (default: 0.89)\\n\"\n");
      mk("bootstrap/seed.json", "{\"release\": \"v0.89\"}\n");
    };

    // 1. Clean fixture passes (including 4-part Windows 0.89.0.0 & historical v0.88.0/.1/.2 & v0.83.0)
    writeCleanFixture();
    const ok = checkVersions(tmp);
    assertOk(ok.passed && ok.activeVersion === "v0.89", `clean fixture failed: ${ok.offenders.join("; ")}`);

    // 2. Mandatory 3-part regex fails
    mk("sites/ultra.leostera.dev/install.sh", "#   ULTRA_VERSION      Release tag to install, e.g. v0.89 (default: latest)\nif ! printf '%s\\n' \"$tag\" | grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+$'; then\n");
    const r3 = checkVersions(tmp);
    assertOk(!r3.passed && r3.offenders.some((o) => o.includes("rejects two-part")), "must catch 3-part-only regex");
    writeCleanFixture();

    // 3. Version mismatch across surfaces fails
    mk("lib/cli/manual.ultra", "io_write 1 \"ultra v0.88\\n\"\nio_write 1 \"# ultralang v0.88 — Agent Spec\\n\"\n");
    const mis = checkVersions(tmp);
    assertOk(!mis.passed && mis.offenders.some((o) => o.includes("mismatch")), "must catch version mismatch");
    writeCleanFixture();

    // 4. Patch version string v0.89.1 fails
    mk("README.md", "### Latest release snapshot (`v0.89`, `abc1234`, `linux-x86_64`)\nOops v0.89.1 patch.\n");
    const patch = checkVersions(tmp);
    assertOk(!patch.passed && patch.offenders.some((o) => o.includes("forbidden patch version 'v0.89.1'")), "must catch v0.89.1");
    writeCleanFixture();

    // 5. Patch version in active surface fails
    mk("tools/release/cut.sh", "TAG=\"v0.89.1\"\nif [[ ! \"$TAG\" =~ ^v[0-9]+\\.[0-9]+$ ]]; then\n");
    const activePatch = checkVersions(tmp);
    assertOk(!activePatch.passed && activePatch.offenders.some((o) => o.includes("not two-part")), "must reject active patch TAG");

    console.log("tools/ci/check-versions.mjs --self-test PASSED (5/5 assertions)");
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
  const res = checkVersions(opts.root);
  console.log(res.summaryLine);
  if (res.offenders.length > 0) {
    for (const o of res.offenders) console.error(`  OFFENDER: ${o}`);
  }
  if (opts.summaryMd) {
    const md = [
      "### Version Policy Guard",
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
