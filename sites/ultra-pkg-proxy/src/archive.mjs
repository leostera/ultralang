// Deterministic USTAR .tar.gz + .zip archive normalizer, safety validator & h1: dirhash (RFD0039 §3.5, §4.2, §4.4).

export const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;   // 64 MiB
export const MAX_FILES = 10_000;
export const MAX_MANIFEST_BYTES = 64 * 1024;          // 64 KiB

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false });

export async function sha256Raw(data) {
  const buf = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(buf);
}

export async function sha256Hex(data) {
  const raw = await sha256Raw(data);
  let hex = "";
  for (let i = 0; i < raw.length; i++) {
    hex += raw[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * Decompress gzip bytes with a hard streaming cap (protects against gzip/tar bombs).
 */
export async function gunzipCapped(gzBytes, maxBytes = MAX_UNPACKED_BYTES) {
  if (gzBytes.byteLength > MAX_COMPRESSED_BYTES) {
    return { ok: false, status: 413, error: `compressed archive exceeds ${MAX_COMPRESSED_BYTES} bytes` };
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(gzBytes).then(() => writer.close()).catch(() => {});

  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return { ok: false, status: 413, error: `unpacked archive exceeds ${maxBytes} bytes` };
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } catch (err) {
    return { ok: false, status: 422, error: `invalid gzip stream: ${err?.message || String(err)}` };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes: out };
}

/**
 * Compress bytes with deterministic gzip header (zeroed mtime, OS=Unix 0x03).
 */
export async function gzipDeterministic(rawBytes) {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(rawBytes).then(() => writer.close());
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await writePromise;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  // Canonicalize gzip header bytes: mtime=0 (bytes 4..7), XFL=0 (byte 8), OS=3 (Unix, byte 9)
  if (out.length >= 10 && out[0] === 0x1f && out[1] === 0x8b) {
    out[4] = 0;
    out[5] = 0;
    out[6] = 0;
    out[7] = 0;
    out[8] = 0;
    out[9] = 3;
  }
  return out;
}

function readCString(buf, start, len) {
  let end = start;
  const max = start + len;
  while (end < max && buf[end] !== 0) end++;
  return dec.decode(buf.subarray(start, end));
}

function parseOctal(buf, start, len) {
  // Handle GNU base-256 big-endian integer if top bit is set
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < len; i++) {
      val = val * 256 + buf[start + i];
    }
    return val;
  }
  const s = readCString(buf, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) return NaN;
  return parseInt(s, 8);
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < 512; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function verifyTarChecksum(buf, offset) {
  const expected = parseOctal(buf, offset + 148, 8);
  if (!Number.isFinite(expected)) return false;
  let unsignedSum = 0;
  for (let i = 0; i < 512; i++) {
    unsignedSum += i >= 148 && i < 156 ? 32 : buf[offset + i];
  }
  return unsignedSum === expected;
}

function parsePaxRecords(bytes) {
  const text = dec.decode(bytes);
  const out = {};
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp <= pos) break;
    const recLen = parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > text.length) break;
    const body = text.slice(sp + 1, pos + recLen).replace(/\n$/, "");
    const eq = body.indexOf("=");
    if (eq > 0) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
    }
    pos += recLen;
  }
  return out;
}

/**
 * Compile a simple package glob (`*`, `**`, `?`) into a RegExp.
 */
function globToRegExp(glob) {
  let g = glob.replace(/^\.\//, "").replace(/^\/+/, "");
  let rx = "^";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          rx += "(?:.*/)?";
          i += 2;
        } else {
          rx += ".*";
          i += 1;
        }
      } else {
        rx += "[^/]*";
      }
    } else if (c === "?") {
      rx += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(c)) {
      rx += "\\" + c;
    } else {
      rx += c;
    }
  }
  rx += "$";
  return new RegExp(rx);
}

function matchesAnyGlob(relPath, patterns) {
  for (const re of patterns) {
    if (re.test(relPath)) return true;
  }
  return false;
}

/**
 * Parse a USTAR/PAX tarball strictly:
 *   - Rejects symlinks, hardlinks, device nodes, FIFOs, absolute paths, `..`, backslashes
 *   - Enforces MAX_FILES and MAX_UNPACKED_BYTES
 *   - Returns raw entries: Array<{ path: string, data: Uint8Array }>
 */
export function parseTarStrict(tarBytes) {
  if (tarBytes.length === 0 || tarBytes.length % 512 !== 0) {
    return { ok: false, status: 422, error: "tarball length is not a positive multiple of 512 bytes" };
  }

  const rawEntries = [];
  let offset = 0;
  let totalUnpacked = 0;
  let paxNext = null;
  let gnuLongName = null;

  while (offset + 512 <= tarBytes.length) {
    if (isZeroBlock(tarBytes, offset)) {
      offset += 512;
      continue;
    }

    if (!verifyTarChecksum(tarBytes, offset)) {
      return { ok: false, status: 422, error: `corrupt tar header checksum at offset ${offset}` };
    }

    const nameField = readCString(tarBytes, offset, 100);
    const prefixField = readCString(tarBytes, offset + 345, 155);
    const typeFlag = tarBytes[offset + 156];
    const typeChar = typeFlag === 0 ? "0" : String.fromCharCode(typeFlag);
    const size = parseOctal(tarBytes, offset + 124, 12);

    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > tarBytes.length) {
      return { ok: false, status: 422, error: `invalid tar entry size at offset ${offset}` };
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    // PAX global header ('g') — safe metadata (e.g. GitHub commit comment), skip
    if (typeChar === "g") {
      continue;
    }
    // PAX per-file extended header ('x')
    if (typeChar === "x") {
      paxNext = parsePaxRecords(tarBytes.subarray(dataStart, dataEnd));
      continue;
    }
    // GNU LongLink name ('L')
    if (typeChar === "L") {
      gnuLongName = readCString(tarBytes, dataStart, size);
      continue;
    }

    let entryPath = gnuLongName || (paxNext && paxNext.path) || (prefixField ? `${prefixField}/${nameField}` : nameField);
    const actualSize = paxNext && paxNext.size ? parseInt(paxNext.size, 10) : size;
    paxNext = null;
    gnuLongName = null;

    // Reject symlinks, hardlinks, char/block devices, FIFOs, unknown types
    if (typeChar === "1" || typeChar === "2") {
      return { ok: false, status: 422, error: `forbidden symlink/hardlink in tarball: '${entryPath}'` };
    }
    if (typeChar === "3" || typeChar === "4" || typeChar === "6") {
      return { ok: false, status: 422, error: `forbidden device/FIFO entry in tarball: '${entryPath}'` };
    }
    if (typeChar === "5") {
      // Directory entry: validate path safety even though only regular files are packed
      if (entryPath.startsWith("/") || entryPath.includes("\\") || entryPath.split("/").includes("..")) {
        return { ok: false, status: 422, error: `forbidden directory path in tarball: '${entryPath}'` };
      }
      continue;
    }
    if (typeChar !== "0") {
      return { ok: false, status: 422, error: `unsupported tar entry type '${typeChar}' for '${entryPath}'` };
    }

    if (!entryPath || entryPath.includes("\0") || entryPath.includes("\\") || entryPath.startsWith("/")) {
      return { ok: false, status: 422, error: `forbidden file path in tarball: '${entryPath}'` };
    }
    const segs = entryPath.replace(/^\.\//, "").split("/");
    if (segs.some((s) => s === "..")) {
      return { ok: false, status: 422, error: `path traversal '..' in tarball: '${entryPath}'` };
    }

    totalUnpacked += actualSize;
    if (totalUnpacked > MAX_UNPACKED_BYTES) {
      return { ok: false, status: 413, error: `unpacked file total exceeds ${MAX_UNPACKED_BYTES} bytes` };
    }
    if (rawEntries.length >= MAX_FILES) {
      return { ok: false, status: 413, error: `archive exceeds maximum ${MAX_FILES} files` };
    }

    rawEntries.push({
      path: entryPath.replace(/^\.\//, ""),
      data: tarBytes.slice(dataStart, dataStart + actualSize),
    });
  }

  return { ok: true, entries: rawEntries };
}

/**
 * Strip a single common top-level directory prefix (e.g. `repo-v1.0.0/`) when all
 * entries share it (standard for GitHub/GitLab/Codeberg source archives).
 */
function stripCommonTopDir(entries, subpath = "") {
  if (entries.length === 0) return entries;
  const firstSlash = entries[0].path.indexOf("/");
  if (firstSlash <= 0) return entries;
  const prefix = entries[0].path.slice(0, firstSlash + 1);
  if (!entries.every((e) => e.path.startsWith(prefix))) {
    return entries;
  }
  let stripped = entries
    .map((e) => ({ path: e.path.slice(prefix.length), data: e.data }))
    .filter((e) => e.path.length > 0);

  if (subpath) {
    const subPrefix = subpath.replace(/^\/+|\/+$/g, "") + "/";
    stripped = stripped
      .filter((e) => e.path.startsWith(subPrefix))
      .map((e) => ({ path: e.path.slice(subPrefix.length), data: e.data }))
      .filter((e) => e.path.length > 0);
  }
  return stripped;
}

function writeTarString(buf, offset, str, maxLen) {
  const b = enc.encode(str);
  const n = Math.min(b.length, maxLen);
  buf.set(b.subarray(0, n), offset);
}

function writeTarOctal(buf, offset, val, width) {
  const s = Math.max(0, Math.floor(val)).toString(8).padStart(width - 1, "0");
  writeTarString(buf, offset, s, width - 1);
  buf[offset + width - 1] = 0;
}

function splitUstarName(fullPath) {
  const b = enc.encode(fullPath);
  if (b.length <= 100) return { prefix: "", name: fullPath, needsPax: false };
  // Try splitting at a '/' boundary so prefix <= 155 and name <= 100
  for (let i = fullPath.length - 1; i > 0; i--) {
    if (fullPath[i] === "/") {
      const prefix = fullPath.slice(0, i);
      const name = fullPath.slice(i + 1);
      if (enc.encode(prefix).length <= 155 && enc.encode(name).length <= 100) {
        return { prefix, name, needsPax: false };
      }
    }
  }
  return { prefix: "", name: fullPath.slice(0, 100), needsPax: true };
}

function buildUstarHeader(name, prefix, size, typeFlag = "0") {
  const hdr = new Uint8Array(512);
  writeTarString(hdr, 0, name, 100);
  writeTarOctal(hdr, 100, 0o644, 8); // mode
  writeTarOctal(hdr, 108, 0, 8);     // uid = 0
  writeTarOctal(hdr, 116, 0, 8);     // gid = 0
  writeTarOctal(hdr, 124, size, 12); // size
  writeTarOctal(hdr, 136, 0, 12);    // mtime = 0
  for (let i = 148; i < 156; i++) hdr[i] = 32; // checksum placeholder
  hdr[156] = typeFlag.charCodeAt(0);
  writeTarString(hdr, 257, "ustar\0", 6);
  writeTarString(hdr, 263, "00", 2);
  writeTarString(hdr, 345, prefix, 155);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  const chk = sum.toString(8).padStart(6, "0");
  writeTarString(hdr, 148, chk, 6);
  hdr[154] = 0;
  hdr[155] = 32;
  return hdr;
}

function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = enc.encode(body).length;
  let len = bodyBytes + 1;
  while (String(len).length + bodyBytes !== len) {
    len = String(len).length + bodyBytes;
  }
  return enc.encode(`${len}${body}`);
}

/**
 * Pack sorted entries into a deterministic USTAR tarball rooted at `<rootPrefix>/`.
 */
export function packCanonicalTar(entries, rootPrefix) {
  const blocks = [];
  for (const e of entries) {
    const fullPath = rootPrefix ? `${rootPrefix}/${e.path}` : e.path;
    const split = splitUstarName(fullPath);
    if (split.needsPax) {
      const paxPayload = buildPaxRecord("path", fullPath);
      const paxHdr = buildUstarHeader(`PaxHeader/${e.path.slice(-80)}`, "", paxPayload.length, "x");
      blocks.push(paxHdr, paxPayload);
      const pad = (512 - (paxPayload.length % 512)) % 512;
      if (pad > 0) blocks.push(new Uint8Array(pad));
    }
    const hdr = buildUstarHeader(split.name, split.prefix, e.data.length, "0");
    blocks.push(hdr, e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad > 0) blocks.push(new Uint8Array(pad));
  }
  // Two trailing 512-byte zero blocks per USTAR spec
  blocks.push(new Uint8Array(1024));

  let total = 0;
  for (const b of blocks) total += b.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

// IEEE 802.3 CRC-32 table for ZIP packing
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const wp = writer.write(bytes).then(() => writer.close());
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await wp;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Pack sorted entries into a deterministic ZIP archive rooted at `<rootPrefix>/`.
 */
export async function packCanonicalZip(entries, rootPrefix) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  for (const e of entries) {
    const fullPath = rootPrefix ? `${rootPrefix}/${e.path}` : e.path;
    const nameBytes = enc.encode(fullPath);
    const checksum = crc32(e.data);
    const compressed = e.data.length > 0 ? await deflateRaw(e.data) : new Uint8Array(0);
    const useDeflate = compressed.length < e.data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? compressed : e.data;

    // Local file header (30 bytes + name)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);               // version needed (2.0)
    lv.setUint16(6, 0x0800, true);           // UTF-8 flag
    lv.setUint16(8, method, true);           // compression method
    lv.setUint16(10, 0, true);               // mod time = 0
    lv.setUint16(12, 0x0021, true);          // mod date = 1980-01-01
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    // Central directory header (46 bytes + name)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x0314, true);           // version made by (Unix, 2.0)
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);           // UTF-8 flag
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x0021, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0o100644 << 16, true);  // regular file 0644
    cv.setUint32(42, localOffset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, payload);
    centralParts.push(cdh);
    localOffset += lfh.length + payload.length;
  }

  let cdSize = 0;
  for (const c of centralParts) cdSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);

  const total = localOffset + cdSize + 22;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of localParts) {
    out.set(p, off);
    off += p.length;
  }
  for (const c of centralParts) {
    out.set(c, off);
    off += c.length;
  }
  out.set(eocd, off);
  return out;
}

/**
 * Compute Go-compatible `h1:` directory hash over sorted regular files (RFD0039 §3.5).
 */
export async function computeDirHashH1(sortedEntries) {
  let manifest = "";
  for (const e of sortedEntries) {
    const h = await sha256Hex(e.data);
    manifest += `${h}  ${e.path}\n`;
  }
  const digest = await sha256Raw(enc.encode(manifest));
  return `h1:${bytesToBase64(digest)}`;
}

/**
 * Full ingest normalization pipeline (RFD0039 §4.2):
 *   1. Gunzip with 64 MiB cap
 *   2. Strict USTAR parse (reject symlinks, hardlinks, devices, .., >10k files)
 *   3. Strip top-level host prefix (`<repo>-<tag>/`), drop `.git/**`
 *   4. Validate `ultra.json` (<= 64 KiB, apply include/exclude globs; synthesize if missing)
 *   5. Sort lexicographically by raw UTF-8 bytes & reject duplicate paths
 *   6. Pack canonical `.tar.gz` and `.zip` rooted at `<mod>@<ver>/`
 *   7. Compute `h1:` dirhash + `tar_sha256` + `zip_sha256`
 */
export async function normalizePackageArchive(gzBytes, modName, version, { subpath = "" } = {}) {
  const gunz = await gunzipCapped(gzBytes, MAX_UNPACKED_BYTES);
  if (!gunz.ok) return gunz;

  const parsed = parseTarStrict(gunz.bytes);
  if (!parsed.ok) return parsed;

  let entries = stripCommonTopDir(parsed.entries, subpath);
  entries = entries.filter((e) => !e.path.startsWith(".git/") && e.path !== ".git");

  // Locate and validate ultra.json if present
  const manifestEntry = entries.find((e) => e.path === "ultra.json");
  let manifestObj;
  let manifestText;
  if (manifestEntry) {
    if (manifestEntry.data.length > MAX_MANIFEST_BYTES) {
      return { ok: false, status: 422, error: `ultra.json exceeds ${MAX_MANIFEST_BYTES} bytes` };
    }
    try {
      manifestObj = JSON.parse(dec.decode(manifestEntry.data));
      if (!manifestObj || typeof manifestObj !== "object" || Array.isArray(manifestObj)) {
        return { ok: false, status: 422, error: "ultra.json must be a JSON object" };
      }
    } catch (err) {
      return { ok: false, status: 422, error: `invalid ultra.json: ${err?.message || String(err)}` };
    }

    // Apply include / exclude globs when declared
    const includes = Array.isArray(manifestObj.include)
      ? manifestObj.include.filter((x) => typeof x === "string").map(globToRegExp)
      : null;
    const excludes = Array.isArray(manifestObj.exclude)
      ? manifestObj.exclude.filter((x) => typeof x === "string").map(globToRegExp)
      : [];

    if (includes && includes.length > 0) {
      entries = entries.filter((e) => e.path === "ultra.json" || matchesAnyGlob(e.path, includes));
    }
    if (excludes.length > 0) {
      entries = entries.filter((e) => e.path === "ultra.json" || !matchesAnyGlob(e.path, excludes));
    }
    manifestText = JSON.stringify(manifestObj, null, 2) + "\n";
  } else {
    manifestObj = { name: modName, version, requires: {} };
    manifestText = JSON.stringify(manifestObj) + "\n";
  }

  // Sort lexicographically by raw UTF-8 path bytes and reject duplicate normalized paths
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].path === entries[i - 1].path) {
      return { ok: false, status: 422, error: `duplicate normalized path '${entries[i].path}'` };
    }
  }

  const rootPrefix = `${modName}@${version}`;
  const canonicalTar = packCanonicalTar(entries, rootPrefix);
  const canonicalTarGz = await gzipDeterministic(canonicalTar);
  if (canonicalTarGz.byteLength > MAX_COMPRESSED_BYTES) {
    return { ok: false, status: 413, error: `normalized archive exceeds ${MAX_COMPRESSED_BYTES} bytes` };
  }

  const canonicalZip = await packCanonicalZip(entries, rootPrefix);
  const h1 = await computeDirHashH1(entries);
  const tarSha256 = await sha256Hex(canonicalTarGz);
  const zipSha256 = await sha256Hex(canonicalZip);
  const manifestBytes = enc.encode(manifestText);
  const manifestSha256 = await sha256Hex(manifestBytes);

  return {
    ok: true,
    fileCount: entries.length,
    h1,
    tarGz: canonicalTarGz,
    tarSha256,
    zip: canonicalZip,
    zipSha256,
    manifestBytes,
    manifestSha256,
    manifestObj,
  };
}
