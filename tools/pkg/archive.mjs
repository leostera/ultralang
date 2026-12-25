// Pure-Node deterministic USTAR tarball + h1: dirhash + sha256 builder
// Implements RFD0039 Section 3.5 (Go dirhash.Hash1) & Section 4.2 (case escaping).
// Zero external dependencies (Node built-ins only).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
export const MAX_TARBALL_BYTES = 16 * 1024 * 1024;

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256Raw(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

// RFD0039 Section 4.2: uppercase ASCII A-Z -> "!<lower>"
export function escapeModulePath(modPath) {
  let out = "";
  for (let i = 0; i < modPath.length; i++) {
    const c = modPath.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      out += "!" + String.fromCharCode(c + 32);
    } else {
      out += modPath[i];
    }
  }
  return out;
}

// Inverse of escapeModulePath. Returns null if malformed (unescaped uppercase or invalid !x).
export function unescapeModulePath(escaped) {
  let out = "";
  for (let i = 0; i < escaped.length; i++) {
    const c = escaped.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      return null; // Unescaped uppercase is invalid on escaped proxy routes
    }
    if (escaped[i] === "!") {
      if (i + 1 >= escaped.length) return null;
      const nxt = escaped.charCodeAt(i + 1);
      if (nxt < 97 || nxt > 122) return null;
      out += String.fromCharCode(nxt - 32);
      i++;
    } else {
      out += escaped[i];
    }
  }
  return out;
}

export function validateModulePath(modPath) {
  if (!modPath || modPath.length > 256) return false;
  if (modPath.startsWith("/") || modPath.endsWith("/") || modPath.includes("\\")) return false;
  const segs = modPath.split("/");
  for (const s of segs) {
    if (!s || s === "." || s === "..") return false;
    if (!/^[A-Za-z0-9._-]+$/.test(s)) return false;
  }
  return true;
}

export function validateVersion(ver) {
  if (!ver || ver.length > 128) return false;
  if (ver.includes("/") || ver.includes("\\") || ver.includes("..")) return false;
  return /^v[0-9]+\.[0-9]+(\.[0-9]+)?(-[A-Za-z0-9._-]+)?$/.test(ver) || /^[0-9a-f]{7,40}$/.test(ver);
}

// Compare versions (vMAJOR.MINOR.PATCH, two-part vMAJOR.MINOR normalized to .0, prerelease < release).
export function parseVersionTuple(v) {
  const m = /^v([0-9]+)\.([0-9]+)(?:\.([0-9]+))?(?:-(.+))?$/.exec(v);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] ? Number(m[3]) : 0,
    pre: m[4] || "",
  };
}

export function compareVersions(a, b) {
  const pa = parseVersionTuple(a);
  const pb = parseVersionTuple(b);
  if (!pa || !pb) return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return Buffer.compare(Buffer.from(pa.pre, "utf8"), Buffer.from(pb.pre, "utf8"));
}

// Collect regular files recursively under rootDir, returning [{ relPath, content }] sorted by raw UTF-8 bytes.
export function collectDirFiles(rootDir) {
  const out = [];
  function walk(absDir, relPrefix) {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === ".git") continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        out.push({ relPath: rel, content: fs.readFileSync(abs) });
      }
    }
  }
  walk(rootDir, "");
  out.sort((a, b) => Buffer.compare(Buffer.from(a.relPath, "utf8"), Buffer.from(b.relPath, "utf8")));
  return out;
}

// RFD0039 Section 3.5 / Go dirhash.Hash1:
// For each file sorted lexicographically by raw UTF-8 path:
//   "{sha256_hex(bytes)}  {rel_path}\n"
// Output: "h1:" + base64(sha256_raw(manifest))
export function computeDirHashH1(files) {
  const sorted = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.relPath, "utf8"), Buffer.from(b.relPath, "utf8"))
  );
  const parts = [];
  for (const f of sorted) {
    const hex = sha256Hex(f.content);
    parts.push(Buffer.from(`${hex}  ${f.relPath}\n`, "utf8"));
  }
  const manifest = Buffer.concat(parts);
  return "h1:" + sha256Raw(manifest).toString("base64");
}

function writeOctal(buf, offset, length, val) {
  const s = val.toString(8).padStart(length - 1, "0");
  buf.write(s, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function makeUstarHeader({ name, mode = 0o644, size = 0, typeflag = "0", linkname = "" }) {
  const hdr = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  if (nameBuf.length <= 100) {
    nameBuf.copy(hdr, 0);
  } else {
    // Split into prefix (155) + name (100) at '/'
    const splitAt = name.lastIndexOf("/", 155);
    if (splitAt <= 0 || name.length - splitAt - 1 > 100) {
      throw new Error(`USTAR path too long: ${name}`);
    }
    const prefix = name.slice(0, splitAt);
    const shortName = name.slice(splitAt + 1);
    Buffer.from(shortName, "utf8").copy(hdr, 0);
    Buffer.from(prefix, "utf8").copy(hdr, 345);
  }
  writeOctal(hdr, 100, 8, mode);
  writeOctal(hdr, 108, 8, 0); // uid
  writeOctal(hdr, 116, 8, 0); // gid
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, 0); // deterministic mtime=0
  hdr.fill(0x20, 148, 156); // checksum placeholder spaces
  hdr.write(typeflag, 156, 1, "ascii");
  if (linkname) {
    Buffer.from(linkname, "utf8").copy(hdr, 157, 0, Math.min(linkname.length, 100));
  }
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");

  let chksum = 0;
  for (let i = 0; i < 512; i++) chksum += hdr[i];
  const chkStr = chksum.toString(8).padStart(6, "0");
  hdr.write(chkStr, 148, 6, "ascii");
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

// Build deterministic USTAR tar buffer from entries: [{ name, content, mode?, typeflag?, linkname? }]
export function buildTar(entries) {
  const chunks = [];
  for (const e of entries) {
    const content = e.content ? Buffer.from(e.content) : Buffer.alloc(0);
    const hdr = makeUstarHeader({
      name: e.name,
      mode: e.mode ?? (e.typeflag === "5" ? 0o755 : 0o644),
      size: e.typeflag && e.typeflag !== "0" ? 0 : content.length,
      typeflag: e.typeflag ?? "0",
      linkname: e.linkname ?? "",
    });
    chunks.push(hdr);
    if ((!e.typeflag || e.typeflag === "0") && content.length > 0) {
      chunks.push(content);
      const rem = content.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // EOF 2x512 zero blocks
  return Buffer.concat(chunks);
}

export function gzipDeterministic(buf) {
  const gz = zlib.gzipSync(buf, { level: 9 });
  // Zero gzip header mtime (bytes 4..7) and OS byte (byte 9) for determinism
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3; // Unix
  return gz;
}

// Build canonical module .tar.gz rooted at `${prefix}/${relPath}`
export function buildModuleTarGz(files, prefix) {
  const sorted = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.relPath, "utf8"), Buffer.from(b.relPath, "utf8"))
  );
  const entries = sorted.map((f) => ({
    name: prefix ? `${prefix}/${f.relPath}` : f.relPath,
    content: f.content,
    mode: 0o644,
    typeflag: "0",
  }));
  return gzipDeterministic(buildTar(entries));
}

// Parse USTAR tar.gz back into [{ name, typeflag, linkname, content }] (for test verification)
export function parseTarGz(gzBuf) {
  const tar = zlib.gunzipSync(gzBuf);
  const entries = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const hdr = tar.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const rawName = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeStr = hdr.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const typeflag = String.fromCharCode(hdr[156] || 0x30);
    const linkname = hdr.subarray(157, 257).toString("utf8").replace(/\0.*$/, "");
    off += 512;
    const content = typeflag === "0" || typeflag === "\0" ? tar.subarray(off, off + size) : Buffer.alloc(0);
    entries.push({ name, typeflag, linkname, content: Buffer.from(content) });
    off += Math.ceil(size / 512) * 512;
  }
  return entries;
}

// Synthetic attack fixtures (generated in memory so git never stores malicious archives/symlinks)
export function buildAttackPackages() {
  const attacks = [];

  // 1. Path traversal attack tarball (../escape and /abs)
  {
    const mod = "github.com/evil/traversal";
    const version = "v1.0.0";
    const manifestObj = { name: mod, version, ultra: ">=0.91", requires: {} };
    const manifestJson = Buffer.from(JSON.stringify(manifestObj, null, 2) + "\n", "utf8");
    const entries = [
      { name: `${mod}@${version}/ultra.json`, content: manifestJson, typeflag: "0" },
      { name: `${mod}@${version}/../../escape.ultra`, content: Buffer.from("fn pwn () -> i64 effects(pure)\n  1\n"), typeflag: "0" },
      { name: `/etc/evil_ultra_escape.ultra`, content: Buffer.from("fn pwn2 () -> i64 effects(pure)\n  2\n"), typeflag: "0" },
    ];
    const tarGz = gzipDeterministic(buildTar(entries));
    attacks.push({
      mod,
      version,
      manifestJson,
      tarGz,
      tarSha256: sha256Hex(tarGz),
      h1: computeDirHashH1([{ relPath: "ultra.json", content: manifestJson }]),
      attackKind: "path-traversal",
    });
  }

  // 2. Symlink escape attack tarball
  {
    const mod = "github.com/evil/symlink";
    const version = "v1.0.0";
    const manifestObj = { name: mod, version, ultra: ">=0.91", requires: {} };
    const manifestJson = Buffer.from(JSON.stringify(manifestObj, null, 2) + "\n", "utf8");
    const entries = [
      { name: `${mod}@${version}/ultra.json`, content: manifestJson, typeflag: "0" },
      { name: `${mod}@${version}/lib.ultra`, content: Buffer.alloc(0), typeflag: "2", linkname: "/etc/passwd" },
    ];
    const tarGz = gzipDeterministic(buildTar(entries));
    attacks.push({
      mod,
      version,
      manifestJson,
      tarGz,
      tarSha256: sha256Hex(tarGz),
      h1: computeDirHashH1([{ relPath: "ultra.json", content: manifestJson }]),
      attackKind: "symlink",
    });
  }

  // 3. Huge unpacked tarball bomb (66 MiB zeros > 64 MiB RFD0039 limit; compresses to ~66 KiB)
  {
    const mod = "github.com/evil/huge";
    const version = "v1.0.0";
    const manifestObj = { name: mod, version, ultra: ">=0.91", requires: {} };
    const manifestJson = Buffer.from(JSON.stringify(manifestObj, null, 2) + "\n", "utf8");
    const bigBytes = Buffer.alloc(66 * 1024 * 1024, 0x20); // 66 MiB spaces
    const entries = [
      { name: `${mod}@${version}/ultra.json`, content: manifestJson, typeflag: "0" },
      { name: `${mod}@${version}/huge_blob.ultra`, content: bigBytes, typeflag: "0" },
    ];
    const tarGz = gzipDeterministic(buildTar(entries));
    attacks.push({
      mod,
      version,
      manifestJson,
      tarGz,
      tarSha256: sha256Hex(tarGz),
      h1: computeDirHashH1([
        { relPath: "ultra.json", content: manifestJson },
        { relPath: "huge_blob.ultra", content: bigBytes },
      ]),
      attackKind: "huge-tarball",
    });
  }

  return attacks;
}
