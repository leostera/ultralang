#!/usr/bin/env node
/**
 * UltraLang First-Party Package Builder (`tools/release/build-pkgs.mjs`)
 *
 * Builds canonical, deterministic, verifiable USTAR `.tar.gz` packages +
 * `.ultra.json` + `.info` metadata for:
 *   1. `std`          (`lib/**`, excluding `lib/cf/**`, plus `pkg/UltraEngine/**`)
 *   2. `ultralang/cf` (`lib/cf/**`, including `glue/worker_shim.mjs`, when present)
 *
 * Implements RFD0039 §3.5 (`h1:` dirhash compatible with Go `dirhash.Hash1`),
 * §3.7 (compiler-only releases + air-gapped GitHub Release mirrors),
 * §3.8 (`ultralang/cf`), and §4.2 (`/pkg/*` proxy & R2 object layout).
 *
 * Computes and prints exact `h1:` and `sha256:` pins for `lib/compiler/std_pin.ultra`
 * without editing `lib/compiler/std_pin.ultra`.
 *
 * Zero external dependencies; works identically under Node.js and Bun.
 *
 * Usage:
 *   node tools/release/build-pkgs.mjs --version v0.90 --out /tmp/pkgs [--root .] [--commit <sha>] [--time <RFC3339>]
 *   node tools/release/build-pkgs.mjs --self-test
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "../..");

const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10_000;

const TWO_PART_TAG_RE = /^v[0-9]+\.[0-9]+$/;

function fail(msg) {
  console.error(`build-pkgs.mjs error: ${msg}`);
  process.exit(1);
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256Raw(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

/**
 * Recursively collect regular files under `srcDir` with relative POSIX paths.
 * Rejects symlinks, FIFOs, sockets, device nodes, absolute paths, and `..`.
 */
export function collectPackageFiles(srcDir, excludePrefixes = [], workspaceLibraries = []) {
  const files = [];
  let totalBytes = 0;

  function walk(absDir, relPrefix) {
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")));

    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === ".DS_Store") continue;
      if (ent.name === "." || ent.name === ".." || ent.name.includes("/") || ent.name.includes("\\")) {
        throw new Error(`illegal entry name: ${ent.name}`);
      }
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (excludePrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;

      const abs = path.join(absDir, ent.name);
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink()) {
        throw new Error(`symlinks are forbidden in packages: ${rel}`);
      }
      if (lst.isDirectory()) {
        walk(abs, rel);
      } else if (lst.isFile()) {
        const data = fs.readFileSync(abs);
        totalBytes += data.length;
        if (totalBytes > MAX_UNPACKED_BYTES) {
          throw new Error(`unpacked size exceeds 64 MiB limit (${totalBytes} bytes)`);
        }
        files.push({ rel, data });
        if (files.length > MAX_FILES) {
          throw new Error(`file count exceeds ${MAX_FILES} limit`);
        }
      } else {
        throw new Error(`non-regular file forbidden in packages: ${rel}`);
      }
    }
  }

  walk(srcDir, "");
  // Keep the installed import paths stable without copying the source tree.
  // Only explicitly selected libraries ship in std. Applications stay separate.
  if (workspaceLibraries.length) {
    const pkg = path.join(srcDir, "..", "pkg");
    const root = fs.lstatSync(pkg, { throwIfNoEntry: false });
    if (root) {
      if (!root.isDirectory()) throw new Error("expected a real pkg/ directory");
      for (const name of workspaceLibraries) {
        if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error(`invalid library name: ${name}`);
        if (fs.existsSync(path.join(srcDir, name)) || fs.existsSync(path.join(srcDir, `${name}.ultra`))) {
          throw new Error(`duplicate library in lib and pkg: ${name}`);
        }
        const dir = path.join(pkg, name);
        if (!fs.lstatSync(dir).isDirectory()) throw new Error(`expected a real pkg/${name} directory`);
        walk(dir, name);
      }
    }
  }
  files.sort((a, b) => Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8")));
  return { files, totalBytes };
}

/**
 * Compute RFD0039 §3.5 `h1:` directory hash (Go `dirhash.Hash1` compatible):
 * sorted lines of `<sha256_hex>  <rel_path>\n`, then `h1:` + base64(sha256_raw(manifest)).
 */
export function computeDirHashH1(files) {
  const sorted = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8"))
  );
  let manifest = "";
  for (const f of sorted) {
    manifest += `${sha256Hex(f.data)}  ${f.rel}\n`;
  }
  const digest = sha256Raw(Buffer.from(manifest, "utf8"));
  return {
    h1: `h1:${digest.toString("base64")}`,
    h1Hex: digest.toString("hex"),
  };
}

function writeOctal(buf, offset, length, value) {
  const oct = value.toString(8).padStart(length - 1, "0");
  if (oct.length > length - 1) {
    throw new Error(`tar octal field overflow: ${value} into ${length} bytes`);
  }
  buf.write(oct, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function splitUstarPath(tarPath) {
  const pathBytes = Buffer.from(tarPath, "utf8");
  if (pathBytes.length <= 100) {
    return { prefix: Buffer.alloc(0), name: pathBytes };
  }
  // Split on last '/' where prefix <= 155 and name <= 100
  let splitIdx = -1;
  for (let i = 0; i < pathBytes.length; i++) {
    if (pathBytes[i] === 0x2f) {
      const preLen = i;
      const nameLen = pathBytes.length - i - 1;
      if (preLen <= 155 && nameLen > 0 && nameLen <= 100) {
        splitIdx = i;
      }
    }
  }
  if (splitIdx < 0) {
    throw new Error(`USTAR path too long (>100 name / >155 prefix): ${tarPath}`);
  }
  return {
    prefix: pathBytes.subarray(0, splitIdx),
    name: pathBytes.subarray(splitIdx + 1),
  };
}

function makeUstarHeader(tarPath, size, mode, typeflag) {
  const hdr = Buffer.alloc(512, 0);
  const { prefix, name } = splitUstarPath(tarPath);
  name.copy(hdr, 0);
  writeOctal(hdr, 100, 8, mode);
  writeOctal(hdr, 108, 8, 0); // uid
  writeOctal(hdr, 116, 8, 0); // gid
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, 0); // mtime = 0 (deterministic)
  hdr.fill(0x20, 148, 156); // checksum placeholder
  hdr[156] = typeflag.charCodeAt(0);
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");
  prefix.copy(hdr, 345);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  const chk = sum.toString(8).padStart(6, "0");
  hdr.write(chk, 148, 6, "ascii");
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

/**
 * Pack sorted files into a deterministic USTAR `.tar.gz` rooted at `<rootPrefix>/`.
 */
export function buildDeterministicTarGz(rootPrefix, files) {
  const chunks = [];
  const dirs = new Set();

  for (const f of files) {
    const full = `${rootPrefix}/${f.rel}`;
    const parts = full.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(`${parts.slice(0, i).join("/")}/`);
    }
  }

  const sortedDirs = [...dirs].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
  for (const d of sortedDirs) {
    chunks.push(makeUstarHeader(d, 0, 0o755, "5"));
  }

  const sortedFiles = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8"))
  );
  for (const f of sortedFiles) {
    const full = `${rootPrefix}/${f.rel}`;
    chunks.push(makeUstarHeader(full, f.data.length, 0o644, "0"));
    chunks.push(f.data);
    const rem = f.data.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }

  // Two 512-byte EOF zero blocks
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gzBuf = Buffer.from(zlib.gzipSync(tarBuf, { level: 9 }));
  // Normalize gzip header bytes 4..7 (mtime = 0) and byte 9 (OS = 3 Unix) for cross-OS determinism.
  gzBuf[4] = 0;
  gzBuf[5] = 0;
  gzBuf[6] = 0;
  gzBuf[7] = 0;
  gzBuf[9] = 3;

  if (gzBuf.length > MAX_COMPRESSED_BYTES) {
    throw new Error(`compressed archive exceeds 16 MiB limit (${gzBuf.length} bytes)`);
  }
  return gzBuf;
}

function buildOnePackage({ name, relSlug, srcDir, excludePrefixes, workspaceLibraries, version, commit, time, outDir, defaultManifest }) {
  const { files, totalBytes } = collectPackageFiles(srcDir, excludePrefixes, workspaceLibraries);
  if (files.length === 0) {
    throw new Error(`package '${name}' has zero files in ${srcDir}`);
  }
  const { h1, h1Hex } = computeDirHashH1(files);
  const rootPrefix = `${name}@${version}`;
  const tarGz = buildDeterministicTarGz(rootPrefix, files);
  const tarSha256 = sha256Hex(tarGz);

  // Merge existing ultra.json if present; attach deterministic version + hashes.
  let manifest = { ...defaultManifest };
  const existingManifestPath = path.join(srcDir, "ultra.json");
  if (fs.existsSync(existingManifestPath)) {
    const parsed = JSON.parse(fs.readFileSync(existingManifestPath, "utf8"));
    manifest = { ...manifest, ...parsed };
  }
  manifest.name = name;
  manifest.version = version;
  manifest.h1 = h1;
  manifest.tar_sha256 = tarSha256;
  if (!manifest.requires) manifest.requires = {};

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const infoObj = {
    version,
    time,
    h1,
    tar_sha256: tarSha256,
    origin: `https://github.com/leostera/ultralang`,
    commit,
  };
  const infoJson = `${JSON.stringify(infoObj, null, 2)}\n`;
  const latestJson = `${JSON.stringify({ version, time, h1, tar_sha256: tarSha256 }, null, 2)}\n`;

  // 1. Proxy / R2 tree layout (`<out>/pkg/...`)
  const pkgVDir = path.join(outDir, "pkg", name, "@v");
  const blobsDir = path.join(outDir, "pkg", "blobs", "sha256");
  fs.mkdirSync(pkgVDir, { recursive: true });
  fs.mkdirSync(blobsDir, { recursive: true });

  fs.writeFileSync(path.join(pkgVDir, `${version}.tar.gz`), tarGz);
  fs.writeFileSync(path.join(pkgVDir, `${version}.ultra.json`), manifestJson, "utf8");
  fs.writeFileSync(path.join(pkgVDir, `${version}.info`), infoJson, "utf8");
  fs.writeFileSync(path.join(pkgVDir, "list"), `${version}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "pkg", name, "@latest"), latestJson, "utf8");
  fs.writeFileSync(path.join(blobsDir, tarSha256), tarGz);

  // 2. GitHub Release air-gapped mirror files (`<out>/release/...`)
  const relDir = path.join(outDir, "release");
  fs.mkdirSync(relDir, { recursive: true });
  const relTarName = `${relSlug}-${version}.tar.gz`;
  const relMetaName = `${relSlug}-${version}.ultra.json`;
  fs.writeFileSync(path.join(relDir, relTarName), tarGz);
  fs.writeFileSync(path.join(relDir, relMetaName), manifestJson, "utf8");

  return {
    present: true,
    name,
    version,
    file_count: files.length,
    unpacked_bytes: totalBytes,
    tar_gz_bytes: tarGz.length,
    h1,
    h1_hex: h1Hex,
    tar_sha256: tarSha256,
    proxy_tar_path: `/pkg/${name}/@v/${version}.tar.gz`,
    proxy_manifest_path: `/pkg/${name}/@v/${version}.ultra.json`,
    release_tar_name: relTarName,
    release_manifest_name: relMetaName,
  };
}

export function buildAllPackages({ root, version, outDir, commit, time }) {
  if (!TWO_PART_TAG_RE.test(version)) {
    throw new Error(`invalid --version '${version}': must be two-part vMAJOR.MINOR (e.g. v0.90; patch versions forbidden)`);
  }
  const libDir = path.join(root, "lib");
  if (!fs.existsSync(libDir)) {
    throw new Error(`lib/ directory not found under ${root}`);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const stdResult = buildOnePackage({
    name: "std",
    relSlug: "ultralang-std",
    srcDir: libDir,
    excludePrefixes: ["cf"],
    workspaceLibraries: ["UltraEngine"],
    version,
    commit,
    time,
    outDir,
    defaultManifest: {
      name: "std",
      version,
      license: "MIT",
      description: "UltraLang standard library",
      requires: {},
    },
  });

  const cfDir = path.join(libDir, "cf");
  let cfResult = {
    present: false,
    name: "ultralang/cf",
    version,
    reason: "lib/cf/ not present at this revision",
  };
  if (fs.existsSync(cfDir) && fs.statSync(cfDir).isDirectory()) {
    const cfCheck = collectPackageFiles(cfDir, []);
    if (cfCheck.files.length > 0) {
      cfResult = buildOnePackage({
        name: "ultralang/cf",
        relSlug: "ultralang-cf",
        srcDir: cfDir,
        excludePrefixes: [],
        version,
        commit,
        time,
        outDir,
        defaultManifest: {
          name: "ultralang/cf",
          version,
          license: "MIT",
          description: "UltraLang Cloudflare Workers & Durable Objects runtime and bindings",
          targets: ["wasm", "wasi"],
          requires: {},
        },
      });
    }
  }

  const stdPinSnippet = [
    `  // ULTRA_STD_VERSION`,
    `  bytes_push out "${version}" ${Buffer.byteLength(version, "utf8")}`,
    `  // ULTRA_STD_H1`,
    `  bytes_push out "${stdResult.h1}" ${Buffer.byteLength(stdResult.h1, "utf8")}`,
    `  // ULTRA_STD_SHA256`,
    `  bytes_push out "${stdResult.tar_sha256}" ${Buffer.byteLength(stdResult.tar_sha256, "utf8")}`,
  ].join("\n");

  const pins = {
    schema_version: 1,
    version,
    commit,
    time,
    std: stdResult,
    cf: cfResult,
    std_pin_ultra: stdPinSnippet,
  };

  fs.writeFileSync(path.join(outDir, "pins.json"), `${JSON.stringify(pins, null, 2)}\n`, "utf8");
  return pins;
}

function stampStdPinFile(pinFilePath, pins) {
  if (!fs.existsSync(pinFilePath)) {
    fail(`--stamp target not found: ${pinFilePath}`);
  }
  const orig = fs.readFileSync(pinFilePath, "utf8");
  const replacements = [
    { marker: "ULTRA_STD_VERSION", value: pins.version },
    { marker: "ULTRA_STD_H1", value: pins.std.h1 },
    { marker: "ULTRA_STD_SHA256", value: pins.std.tar_sha256 },
  ];
  let updated = orig;
  for (const { marker, value } of replacements) {
    const byteLen = Buffer.byteLength(value, "utf8");
    const re = new RegExp(
      `([ \\t]*// ${marker}\\r?\\n[ \\t]*bytes_push out )"[^"]*" \\d+`,
      "g"
    );
    const matches = [...updated.matchAll(re)];
    if (matches.length !== 1) {
      fail(
        `${pinFilePath}: expected exactly 1 '// ${marker}' bytes_push marker, found ${matches.length}`
      );
    }
    updated = updated.replace(re, `$1"${value}" ${byteLen}`);
  }
  fs.writeFileSync(pinFilePath, updated, "utf8");
  return { path: pinFilePath, changed: updated !== orig };
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-build-pkgs-test-"));
  try {
    const fakeRoot = path.join(tmp, "repo");
    fs.mkdirSync(path.join(fakeRoot, "lib", "std"), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, "lib", "cf", "glue"), { recursive: true });
    fs.writeFileSync(path.join(fakeRoot, "lib", "std", "math.ultra"), "fn abs_i64 (x:i64) -> i64 effects(pure); return x; end\n");
    fs.writeFileSync(path.join(fakeRoot, "lib", "cf", "worker.ultra"), "fn worker_ok () -> i64 effects(pure); return 1; end\n");
    fs.writeFileSync(path.join(fakeRoot, "lib", "cf", "glue", "worker_shim.mjs"), "export default { fetch() { return new Response('ok'); } };\n");

    const out1 = path.join(tmp, "out1");
    const out2 = path.join(tmp, "out2");
    const p1 = buildAllPackages({ root: fakeRoot, version: "v0.90", outDir: out1, commit: "0".repeat(40), time: "2026-12-25T00:00:00Z" });
    const p2 = buildAllPackages({ root: fakeRoot, version: "v0.90", outDir: out2, commit: "0".repeat(40), time: "2026-12-25T00:00:00Z" });

    // 1. Determinism
    if (p1.std.h1 !== p2.std.h1 || p1.std.tar_sha256 !== p2.std.tar_sha256) {
      throw new Error("std build is not deterministic");
    }
    if (!p1.cf.present || p1.cf.h1 !== p2.cf.h1 || p1.cf.tar_sha256 !== p2.cf.tar_sha256) {
      throw new Error("ultralang/cf build is missing or not deterministic");
    }
    // Verify std excludes lib/cf/
    if (p1.std.file_count !== 1) {
      throw new Error(`expected std to exclude lib/cf/ (got file_count=${p1.std.file_count})`);
    }
    // Verify cf includes glue/worker_shim.mjs
    if (p1.cf.file_count !== 2) {
      throw new Error(`expected cf to include worker.ultra + glue/worker_shim.mjs (got ${p1.cf.file_count})`);
    }
    // Moving a library from lib to pkg must preserve the archive byte for byte.
    const buildFixture = (dir) => buildAllPackages({
      root: fakeRoot, version: "v0.90", outDir: path.join(tmp, dir),
      commit: "0".repeat(40), time: "2026-12-25T00:00:00Z",
    });
    const oldEngine = path.join(fakeRoot, "lib", "UltraEngine");
    const engine = path.join(fakeRoot, "pkg", "UltraEngine");
    fs.mkdirSync(oldEngine);
    fs.writeFileSync(path.join(oldEngine, "lib.ultra"), "use UltraEngine/core\n");
    fs.writeFileSync(path.join(oldEngine, "core.ultra"), "const UNIT = 1\n");
    const before = buildFixture("before");
    fs.mkdirSync(path.join(fakeRoot, "pkg", "UltraStudio"), { recursive: true });
    fs.writeFileSync(path.join(fakeRoot, "pkg", "UltraStudio", "main.ultra"), "use UltraEngine\n");
    fs.renameSync(oldEngine, engine);
    const after = buildFixture("after");
    if (before.std.h1 !== after.std.h1 || before.std.tar_sha256 !== after.std.tar_sha256) {
      throw new Error("workspace package relocation changed std");
    }
    const outside = path.join(tmp, "external");
    fs.renameSync(engine, outside);
    fs.symlinkSync(outside, engine, "dir");
    let rejectedRoot = false;
    try {
      buildFixture("linked");
    } catch {
      rejectedRoot = true;
    }
    if (!rejectedRoot) throw new Error("failed to reject a linked workspace package");
    fs.unlinkSync(engine);
    fs.renameSync(outside, engine);

    // 2. Three-part patch version rejected
    let rejectedPatch = false;
    try {
      buildAllPackages({ root: fakeRoot, version: "v1.2.3", outDir: path.join(tmp, "out3"), commit: "0".repeat(40), time: "2026-12-25T00:00:00Z" });
    } catch {
      rejectedPatch = true;
    }
    if (!rejectedPatch) throw new Error("failed to reject 3-part patch version");

    // 3. Symlink rejected
    fs.symlinkSync(path.join(fakeRoot, "lib", "std", "math.ultra"), path.join(fakeRoot, "lib", "std", "bad_link.ultra"));
    let rejectedLink = false;
    try {
      buildAllPackages({ root: fakeRoot, version: "v0.90", outDir: path.join(tmp, "out4"), commit: "0".repeat(40), time: "2026-12-25T00:00:00Z" });
    } catch {
      rejectedLink = true;
    }
    if (!rejectedLink) throw new Error("failed to reject symlink in package tree");

    // 4. --stamp deterministic round-trip & idempotency
    const fakePin = path.join(tmp, "std_pin.ultra");
    fs.writeFileSync(
      fakePin,
      [
        "fn ultra_std_version_push (out:bytes) effects(read,write,alloc)",
        "  // ULTRA_STD_VERSION",
        '  bytes_push out "v0.89" 5',
        "  return 0",
        "end",
        "fn ultra_std_h1_push (out:bytes) effects(read,write,alloc)",
        "  // ULTRA_STD_H1",
        '  bytes_push out "" 0',
        "  return 0",
        "end",
        "fn ultra_std_sha256_push (out:bytes) effects(read,write,alloc)",
        "  // ULTRA_STD_SHA256",
        '  bytes_push out "" 0',
        "  return 0",
        "end",
        "",
      ].join("\n"),
      "utf8"
    );
    const s1 = stampStdPinFile(fakePin, p1);
    if (!s1.changed) throw new Error("--stamp should report changed=true on first stamp");
    const stamped1 = fs.readFileSync(fakePin, "utf8");
    if (!stamped1.includes(`bytes_push out "v0.90" 5`)) throw new Error("--stamp missing version");
    if (!stamped1.includes(`bytes_push out "${p1.std.h1}" 47`)) throw new Error("--stamp missing h1");
    if (!stamped1.includes(`bytes_push out "${p1.std.tar_sha256}" 64`)) throw new Error("--stamp missing sha256");
    const s2 = stampStdPinFile(fakePin, p1);
    if (s2.changed) throw new Error("--stamp is not idempotent");

    console.log("build-pkgs.mjs --self-test PASS (determinism, std/cf split, workspace relocation, worker_shim.mjs, patch-tag rejection, symlink rejection, --stamp idempotency)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    version: "",
    outDir: "",
    commit: "0000000000000000000000000000000000000000",
    time: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    stampPath: "",
    selfTest: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" && i + 1 < argv.length) opts.root = path.resolve(argv[++i]);
    else if (a === "--version" && i + 1 < argv.length) opts.version = argv[++i];
    else if (a === "--out" && i + 1 < argv.length) opts.outDir = path.resolve(argv[++i]);
    else if (a === "--commit" && i + 1 < argv.length) opts.commit = argv[++i];
    else if (a === "--time" && i + 1 < argv.length) opts.time = argv[++i];
    else if (a === "--stamp" && i + 1 < argv.length) opts.stampPath = path.resolve(argv[++i]);
    else if (a === "--json") opts.json = true;
    else if (a === "--self-test") opts.selfTest = true;
    else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node tools/release/build-pkgs.mjs --version <vMAJOR.MINOR> --out <dir> [--root <repo>] [--commit <sha>] [--time <RFC3339>] [--stamp <path/to/std_pin.ultra>] [--json] [--self-test]"
      );
      process.exit(0);
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    runSelfTest();
    process.exit(0);
  }
  if (!opts.version) fail("--version <vMAJOR.MINOR> is required");
  if (!opts.outDir) fail("--out <dir> is required");

  const pins = buildAllPackages(opts);
  let stampInfo = null;
  if (opts.stampPath) {
    stampInfo = stampStdPinFile(opts.stampPath, pins);
  }
  if (opts.json) {
    console.log(JSON.stringify(stampInfo ? { ...pins, stamped: stampInfo } : pins, null, 2));
  } else {
    console.log(`=== UltraLang Package Build (${pins.version}) ===`);
    console.log(
      `std:          ${pins.std.file_count} files, ${pins.std.unpacked_bytes} B unpacked -> ${pins.std.tar_gz_bytes} B tar.gz`
    );
    console.log(`  h1:         ${pins.std.h1}`);
    console.log(`  sha256:     ${pins.std.tar_sha256}`);
    console.log(`  mirror:     ${path.join(opts.outDir, "release", pins.std.release_tar_name)}`);
    if (pins.cf.present) {
      console.log(
        `ultralang/cf: ${pins.cf.file_count} files, ${pins.cf.unpacked_bytes} B unpacked -> ${pins.cf.tar_gz_bytes} B tar.gz`
      );
      console.log(`  h1:         ${pins.cf.h1}`);
      console.log(`  sha256:     ${pins.cf.tar_sha256}`);
      console.log(`  mirror:     ${path.join(opts.outDir, "release", pins.cf.release_tar_name)}`);
    } else {
      console.log(`ultralang/cf: skipped (${pins.cf.reason})`);
    }
    console.log("");
    if (stampInfo) {
      console.log(`Stamped ${stampInfo.path} (changed=${stampInfo.changed})`);
    } else {
      console.log("# Pins for lib/compiler/std_pin.ultra (pass --stamp <file> at release cut to rewrite):");
      console.log(pins.std_pin_ultra);
    }
  }
}
