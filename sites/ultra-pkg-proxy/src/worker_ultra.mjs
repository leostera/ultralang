// UltraLang Package Proxy & CDN — Pure-Ultra Wasm Worker Shim (`sites/ultra-pkg-proxy/src/worker_ultra.mjs`)
// Delegates 100% of routing, !a case-escaping, version validation/comparison, SSRF URL
// validation, USTAR/PAX parsing, ultra.json/glob filtering, deterministic USTAR tar & ZIP
// packing, Go-compatible h1: dirhash, and SHA-256 to `proxy_core.wasm` (compiled from
// `src/ultra/*.ultra` with `--target wasm --strip --deny-legacy-ptrs`, zero imports).
// Only async Cloudflare Workers I/O (caches.default, R2, KV, fetch, streaming gzip) lives here.

import wasmMod from "./proxy_core.wasm";

const IMMUTABLE_CC = "public, max-age=31536000, immutable";
const MUTABLE_CC = "public, max-age=300, stale-while-revalidate=600";
const INDEX_CC = "public, max-age=60";
const NEGATIVE_CC = "public, max-age=60";

const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const ORIGIN_TIMEOUT_MS = 15_000;
const HIT_LIMIT_PER_MIN = 600;
const MISS_LIMIT_PER_MIN = 20;
const MISS_LIMIT_PER_DAY = 200;
const FIRST_PARTY_OWNER = "leostera";
const FIRST_PARTY_REPO = "ultralang";

const enc = new TextEncoder();
const dec = new TextDecoder();
const inFlight = new Map();
const localRateWindows = new Map();

let _inst = null;
function wx() {
  if (!_inst) _inst = new WebAssembly.Instance(wasmMod, {});
  return _inst.exports;
}

function writeIn(x, bytes) {
  const ptr = Number(x.wasm_in_ptr(BigInt(bytes.byteLength)));
  new Uint8Array(x.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return bytes.byteLength;
}

function readStr(x, ptr, len) {
  return dec.decode(new Uint8Array(x.memory.buffer, Number(ptr), Number(len)));
}

function readBytesCopy(x, ptr, len) {
  const n = Number(len);
  const out = new Uint8Array(n);
  out.set(new Uint8Array(x.memory.buffer, Number(ptr), n));
  return out;
}

export function parseRoute(pathname) {
  const x = wx();
  const n = writeIn(x, enc.encode(pathname));
  x.wasm_parse_route(BigInt(n));
  return JSON.parse(readStr(x, x.wasm_out_ptr(), x.wasm_out_len()));
}

export function validateOriginUrl(rawUrl) {
  const x = wx();
  const n = writeIn(x, enc.encode(rawUrl));
  const status = Number(x.wasm_validate_origin(BigInt(n)));
  if (status === 200) return { ok: true };
  return { ok: false, status, error: readStr(x, x.wasm_err_ptr(), x.wasm_err_len()) };
}

function isValidVersion(v, twoPart = false) {
  const x = wx();
  const n = writeIn(x, enc.encode(v));
  return Number(x.wasm_is_valid_version(BigInt(n), BigInt(twoPart ? 1 : 0))) !== 0;
}

function compareVersions(a, b) {
  const x = wx();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const ptr = Number(x.wasm_in_ptr(BigInt(ab.byteLength + bb.byteLength)));
  const mem = new Uint8Array(x.memory.buffer);
  mem.set(ab, ptr);
  mem.set(bb, ptr + ab.byteLength);
  return Number(x.wasm_compare_versions(BigInt(ab.byteLength), BigInt(bb.byteLength)));
}

function extractPseudoCommit(v) {
  const x = wx();
  const n = writeIn(x, enc.encode(v));
  const len = Number(x.wasm_extract_pseudo_commit(BigInt(n)));
  return len === 12 ? readStr(x, x.wasm_out_ptr(), 12) : "";
}

function sha256Hex(bytes) {
  const x = wx();
  const n = writeIn(x, bytes);
  x.wasm_sha256_hex(BigInt(n));
  return readStr(x, x.wasm_out_ptr(), 64);
}

// Streaming gzip decompression with strict 64 MiB bomb abort (zero Wasm heap spike).
async function gunzipBounded(gzBytes) {
  if (gzBytes.byteLength > MAX_COMPRESSED_BYTES) {
    return { ok: false, status: 413, error: "compressed archive exceeds 16 MiB limit" };
  }
  if (gzBytes.byteLength < 18 || gzBytes[0] !== 0x1f || gzBytes[1] !== 0x8b) {
    return { ok: false, status: 422, error: "invalid gzip archive" };
  }
  try {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const writeP = writer.write(gzBytes).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_UNPACKED_BYTES) {
        await reader.cancel().catch(() => {});
        await writeP;
        return { ok: false, status: 413, error: "unpacked archive exceeds 64 MiB limit" };
      }
      chunks.push(value);
    }
    await writeP;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return { ok: true, bytes: out };
  } catch {
    return { ok: false, status: 422, error: "invalid or corrupt gzip stream" };
  }
}

// Canonical gzip compression (mtime=0, xfl=0, os=255 for bit-determinism).
async function gzipCanonical(rawBytes) {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const writeP = writer.write(rawBytes).then(() => writer.close());
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writeP;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  if (out.byteLength >= 10 && out[0] === 0x1f && out[1] === 0x8b) {
    out[4] = 0; out[5] = 0; out[6] = 0; out[7] = 0; out[8] = 0; out[9] = 255;
  }
  return out;
}

async function normalizePackageArchive(gzBytes, modPath, version, subpath = "") {
  const unz = await gunzipBounded(gzBytes);
  if (!unz.ok) return unz;

  const tarBytes = unz.bytes;
  const modB = enc.encode(modPath);
  const verB = enc.encode(version);
  const subB = enc.encode(subpath || "");
  const totalIn = tarBytes.byteLength + modB.byteLength + verB.byteLength + subB.byteLength;

  const x = wx();
  const ptr = Number(x.wasm_in_ptr(BigInt(totalIn)));
  const mem = new Uint8Array(x.memory.buffer);
  mem.set(tarBytes, ptr);
  mem.set(modB, ptr + tarBytes.byteLength);
  mem.set(verB, ptr + tarBytes.byteLength + modB.byteLength);
  mem.set(subB, ptr + tarBytes.byteLength + modB.byteLength + verB.byteLength);

  const rc = Number(x.wasm_normalize_tar(
    BigInt(tarBytes.byteLength),
    BigInt(modB.byteLength),
    BigInt(verB.byteLength),
    BigInt(subB.byteLength),
  ));
  if (rc !== 200) {
    return { ok: false, status: rc, error: readStr(x, x.wasm_err_ptr(), x.wasm_err_len()) };
  }

  const canonicalTar = readBytesCopy(x, x.wasm_tar_ptr(), x.wasm_tar_len());
  const zipBytes = readBytesCopy(x, x.wasm_zip_ptr(), x.wasm_zip_len());
  const manifestBytes = readBytesCopy(x, x.wasm_man_ptr(), x.wasm_man_len());
  const h1 = readStr(x, x.wasm_h1_ptr(), x.wasm_h1_len());
  const zipSha256 = readStr(x, x.wasm_zip_sha_ptr(), 64);
  const manifestSha256 = readStr(x, x.wasm_man_sha_ptr(), 64);

  const tarGzBytes = await gzipCanonical(canonicalTar);
  const tarSha256 = sha256Hex(tarGzBytes);

  return { ok: true, tarGzBytes, zipBytes, manifestBytes, h1, tarSha256, zipSha256, manifestSha256 };
}

async function safeOriginFetch(initialUrl, { maxBytes = MAX_COMPRESSED_BYTES, headers = {}, fetchImpl = fetch } = {}) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = validateOriginUrl(currentUrl);
    if (!check.ok) return check;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ORIGIN_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": "ultra-pkg-proxy/0.90 (+https://ultra.leostera.dev/pkg)", ...headers },
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === "AbortError") {
        return { ok: false, status: 504, error: `upstream origin timed out after ${ORIGIN_TIMEOUT_MS}ms` };
      }
      return { ok: false, status: 502, error: `upstream fetch error: ${err?.message || "network error"}` };
    }

    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timer);
      const loc = res.headers.get("location");
      if (!loc) return { ok: false, status: 502, error: `upstream ${res.status} without Location` };
      if (hop >= MAX_REDIRECTS) return { ok: false, status: 502, error: `upstream exceeded ${MAX_REDIRECTS} redirect hops` };
      try { currentUrl = new URL(loc, currentUrl).toString(); } catch { return { ok: false, status: 400, error: "malformed redirect URL" }; }
      continue;
    }

    if (res.status === 404 || res.status === 410) {
      clearTimeout(timer);
      return { ok: false, status: 404, error: `upstream returned ${res.status}`, negativeCacheable: true };
    }
    if (!res.ok) {
      clearTimeout(timer);
      return { ok: false, status: 502, error: `upstream returned HTTP ${res.status}` };
    }

    const cl = res.headers.get("content-length");
    if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
      clearTimeout(timer);
      return { ok: false, status: 413, error: `upstream response exceeds ${maxBytes} byte limit` };
    }

    try {
      const reader = res.body?.getReader();
      if (!reader) {
        const buf = new Uint8Array(await res.arrayBuffer());
        clearTimeout(timer);
        if (buf.byteLength > maxBytes) return { ok: false, status: 413, error: `upstream response exceeds ${maxBytes} byte limit` };
        return { ok: true, status: res.status, bytes: buf };
      }
      const chunks = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          clearTimeout(timer);
          return { ok: false, status: 413, error: `upstream response exceeds ${maxBytes} byte limit` };
        }
        chunks.push(value);
      }
      clearTimeout(timer);
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.byteLength; }
      return { ok: true, status: res.status, bytes: out };
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === "AbortError") {
        return { ok: false, status: 504, error: `upstream body timed out after ${ORIGIN_TIMEOUT_MS}ms` };
      }
      return { ok: false, status: 502, error: `upstream body read failed: ${err?.message || "stream error"}` };
    }
  }
  return { ok: false, status: 502, error: "redirect loop" };
}

function resolveArchiveOrigin(mod, version) {
  if (mod.kind === "std") {
    if (!isValidVersion(version, true)) {
      return { ok: false, status: 400, error: "std version must be two-part vMAJOR.MINOR" };
    }
    return {
      ok: true,
      url: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases/download/${version}/ultralang-std-${version}.tar.gz`,
      origin: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}`,
      commit: "",
    };
  }
  if (mod.kind === "first-party") {
    return {
      ok: true,
      url: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases/download/${version}/ultralang-${mod.pkg}-${version}.tar.gz`,
      origin: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}`,
      commit: "",
    };
  }
  const pseudoCommit = extractPseudoCommit(version);
  const ref = pseudoCommit || version;
  if (mod.host === "github.com") {
    const url = pseudoCommit
      ? `https://github.com/${mod.owner}/${mod.repo}/archive/${pseudoCommit}.tar.gz`
      : `https://github.com/${mod.owner}/${mod.repo}/archive/refs/tags/${version}.tar.gz`;
    return { ok: true, url, origin: `https://github.com/${mod.owner}/${mod.repo}`, commit: pseudoCommit };
  }
  if (mod.host === "gitlab.com") {
    return { ok: true, url: `https://gitlab.com/${mod.owner}/${mod.repo}/-/archive/${ref}/${mod.repo}-${ref}.tar.gz`, origin: `https://gitlab.com/${mod.owner}/${mod.repo}`, commit: pseudoCommit };
  }
  if (mod.host === "codeberg.org") {
    return { ok: true, url: `https://codeberg.org/${mod.owner}/${mod.repo}/archive/${ref}.tar.gz`, origin: `https://codeberg.org/${mod.owner}/${mod.repo}`, commit: pseudoCommit };
  }
  return { ok: true, url: `https://${mod.host}/${mod.owner}/${mod.repo}/archive/${ref}.tar.gz`, origin: `https://${mod.host}/${mod.owner}/${mod.repo}`, commit: pseudoCommit };
}

async function fetchOriginVersionList(mod, fetchImpl) {
  let apiUrl, parser;
  if (mod.kind === "std" || mod.kind === "first-party") {
    apiUrl = `https://api.github.com/repos/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases?per_page=100`;
    parser = (d) => Array.isArray(d) ? d.filter((r) => !r.draft && typeof r.tag_name === "string").map((r) => r.tag_name).filter((v) => isValidVersion(v, mod.kind === "std")) : [];
  } else if (mod.host === "github.com") {
    apiUrl = `https://api.github.com/repos/${mod.owner}/${mod.repo}/tags?per_page=100`;
    parser = (d) => Array.isArray(d) ? d.map((t) => t?.name).filter((v) => typeof v === "string" && isValidVersion(v)) : [];
  } else if (mod.host === "gitlab.com") {
    apiUrl = `https://gitlab.com/api/v4/projects/${encodeURIComponent(`${mod.owner}/${mod.repo}`)}/repository/tags?per_page=100`;
    parser = (d) => Array.isArray(d) ? d.map((t) => t?.name).filter((v) => typeof v === "string" && isValidVersion(v)) : [];
  } else if (mod.host === "codeberg.org") {
    apiUrl = `https://codeberg.org/api/v1/repos/${mod.owner}/${mod.repo}/tags?limit=100`;
    parser = (d) => Array.isArray(d) ? d.map((t) => t?.name).filter((v) => typeof v === "string" && isValidVersion(v)) : [];
  } else {
    apiUrl = `https://${mod.host}/${mod.owner}/${mod.repo}/@v/list`;
    parser = (t) => String(t).split(/\r?\n/).map((s) => s.trim()).filter((v) => isValidVersion(v));
  }
  const res = await safeOriginFetch(apiUrl, { maxBytes: 2 * 1024 * 1024, headers: { Accept: "application/json, text/plain" }, fetchImpl });
  if (!res.ok) return res;
  const text = dec.decode(res.bytes);
  let versions;
  try { versions = apiUrl.endsWith("/@v/list") ? parser(text) : parser(JSON.parse(text)); } catch { return { ok: false, status: 502, error: "upstream version list returned invalid JSON" }; }
  return { ok: true, versions: [...new Set(versions)].sort(compareVersions) };
}

const secHeaders = (extra = {}) => ({ "X-Content-Type-Options": "nosniff", "X-Ultra-Engine": "ultra-wasm", ...extra });
const errResp = (status, msg, extra = {}) => new Response(`${msg}\n`, { status, headers: secHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra }) });
const r2Prefix = (mod) => mod.kind === "std" ? "std" : mod.kind === "first-party" ? `ultralang/${mod.pkg}` : `mod/${mod.escaped}`;
const ctFor = (ext) => ext === "tar.gz" ? "application/gzip" : ext === "zip" ? "application/zip" : ext === "info" || ext === "ultra.json" ? "application/json; charset=utf-8" : "application/octet-stream";
const clientIp = (req) => req.headers.get("CF-Connecting-IP")?.trim() || req.headers.get("X-Forwarded-For")?.split(",")[0].trim() || "0.0.0.0";

async function checkRateLimit(env, bucketKey, limit, windowSec) {
  const nowSec = Math.floor(Date.now() / 1000);
  const slot = Math.floor(nowSec / windowSec);
  const fullKey = `${bucketKey}:${slot}`;
  const retryAfter = Math.max(1, (slot + 1) * windowSec - nowSec);
  if (localRateWindows.size > 4096) localRateWindows.clear();
  let count = localRateWindows.get(fullKey) || 0;
  if (count === 0 && env.RATE_LIMIT) {
    try {
      const v = await env.RATE_LIMIT.get(fullKey);
      if (v !== null && Number.isFinite(parseInt(v, 10))) count = Math.max(count, parseInt(v, 10));
    } catch {}
  }
  count += 1;
  localRateWindows.set(fullKey, count);
  if (env.RATE_LIMIT) env.RATE_LIMIT.put(fullKey, String(count), { expirationTtl: Math.max(60, windowSec + 10) }).catch(() => {});
  return { allowed: count <= limit, retryAfter };
}

async function checkDenylist(env, mod, version = "") {
  if (!env.DENYLIST) return null;
  const keys = [mod.unescaped];
  if (mod.escaped !== mod.unescaped) keys.push(mod.escaped);
  if (version) {
    keys.push(`${mod.unescaped}@${version}`);
    if (mod.escaped !== mod.unescaped) keys.push(`${mod.escaped}@${version}`);
  }
  for (const k of keys) {
    const val = await env.DENYLIST.get(k);
    if (val !== null) return val || "removed";
  }
  return null;
}

const putWriteOnce = async (bucket, key, body, contentType, customMetadata = {}) =>
  (await bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType, cacheControl: IMMUTABLE_CC }, customMetadata })) !== null;

function buildImmutable(request, bodyBytes, { contentType, sha256, h1, cacheState }) {
  const etag = `"sha256:${sha256}"`;
  const headers = secHeaders({ "Content-Type": contentType, "Cache-Control": IMMUTABLE_CC, ETag: etag, "X-Ultra-Sha256": sha256, "X-Ultra-Cache": cacheState });
  if (h1) headers["X-Ultra-DirHash"] = h1;
  const inm = request.headers.get("If-None-Match")?.trim();
  if (inm && (inm === etag || inm === `W/${etag}` || inm === "*")) return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") { headers["Content-Length"] = String(bodyBytes.byteLength); return new Response(null, { status: 200, headers }); }
  return new Response(bodyBytes, { status: 200, headers });
}

function respondL1(request, l1) {
  const headers = new Headers(l1.headers);
  headers.set("X-Ultra-Cache", "HIT-L1");
  headers.set("X-Ultra-Engine", "ultra-wasm");
  if (l1.status === 404 || l1.status === 410) headers.set("Cache-Control", NEGATIVE_CC);
  const etag = headers.get("ETag");
  const inm = request.headers.get("If-None-Match")?.trim();
  if (l1.status === 200 && etag && inm && (inm === "*" || inm === etag || inm === `W/${etag}`)) return new Response(null, { status: 304, headers });
  return request.method === "HEAD" ? new Response(null, { status: l1.status, headers }) : new Response(l1.body, { status: l1.status, headers });
}

const l1Key = (req) => new Request(new URL(req.url).toString(), { method: "GET" });
const matchL1 = async (req) => { if (typeof caches === "undefined" || !caches.default) return null; try { return await caches.default.match(l1Key(req)); } catch { return null; } };
function putL1(ctx, req, resp) {
  if (typeof caches === "undefined" || !caches.default) return;
  if (resp.status !== 200 && resp.status !== 404 && resp.status !== 410) return;
  const p = caches.default.put(l1Key(req), resp.clone()).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(p);
}

function singleFlight(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function ingestModuleVersion(env, mod, version, fetchImpl) {
  const prefix = r2Prefix(mod);
  return singleFlight(`ingest:${prefix}@${version}`, async () => {
    const existing = await env.PKG_CACHE.get(`${prefix}/@v/${version}.info`);
    if (existing) return { ok: true, fromR2Race: true, info: await existing.json() };

    const originSpec = resolveArchiveOrigin(mod, version);
    if (!originSpec.ok) return originSpec;
    const fetched = await safeOriginFetch(originSpec.url, { maxBytes: MAX_COMPRESSED_BYTES, fetchImpl });
    if (!fetched.ok) return fetched;

    const norm = await normalizePackageArchive(fetched.bytes, mod.unescaped, version, mod.subpath || "");
    if (!norm.ok) return norm;

    const nowIso = new Date().toISOString();
    const infoObj = { version, time: nowIso, h1: norm.h1, tar_sha256: norm.tarSha256, zip_sha256: norm.zipSha256, origin: originSpec.origin, commit: originSpec.commit };
    const infoBytes = enc.encode(JSON.stringify(infoObj) + "\n");
    const infoSha256 = sha256Hex(infoBytes);

    await putWriteOnce(env.PKG_CACHE, `blobs/sha256/${norm.tarSha256}`, norm.tarGzBytes, "application/octet-stream", { sha256: norm.tarSha256, h1: norm.h1, mod: mod.unescaped, version });
    await putWriteOnce(env.PKG_CACHE, `${prefix}/@v/${version}.tar.gz`, norm.tarGzBytes, "application/gzip", { sha256: norm.tarSha256, h1: norm.h1 });
    await putWriteOnce(env.PKG_CACHE, `${prefix}/@v/${version}.zip`, norm.zipBytes, "application/zip", { sha256: norm.zipSha256, h1: norm.h1 });
    await putWriteOnce(env.PKG_CACHE, `${prefix}/@v/${version}.ultra.json`, norm.manifestBytes, "application/json; charset=utf-8", { sha256: norm.manifestSha256, h1: norm.h1 });
    const created = await putWriteOnce(env.PKG_CACHE, `${prefix}/@v/${version}.info`, infoBytes, "application/json; charset=utf-8", { sha256: infoSha256, h1: norm.h1 });
    if (created) {
      const tsPad = String(Date.now()).padStart(15, "0");
      await putWriteOnce(env.PKG_CACHE, `index/${tsPad}-${mod.escaped}@${version}.json`, enc.encode(JSON.stringify({ path: mod.unescaped, version, h1: norm.h1, timestamp: nowIso }) + "\n"), "application/json; charset=utf-8");
    }
    return { ok: true, fromR2Race: !created, info: infoObj };
  });
}

async function handleArtifact(request, env, ctx, mod, version, ext, ip, fetchImpl) {
  if ((await checkDenylist(env, mod, version)) !== null) return errResp(410, `Gone: package '${mod.unescaped}@${version}' has been removed`, { "Cache-Control": NEGATIVE_CC });
  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    return respondL1(request, l1);
  }
  const r2Key = `${r2Prefix(mod)}/@v/${version}.${ext}`;
  let obj = await env.PKG_CACHE.get(r2Key);
  if (obj) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const resp = buildImmutable(request, bytes, { contentType: obj.httpMetadata?.contentType || ctFor(ext), sha256: obj.customMetadata?.sha256 || sha256Hex(bytes), h1: obj.customMetadata?.h1 || "", cacheState: "HIT-L2" });
    if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
    return resp;
  }
  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) return errResp(429, "Rate limit exceeded (cold origin fetches/min)", { "Retry-After": String(rlMin.retryAfter) });
  const rlDay = await checkRateLimit(env, `missday:${ip}`, MISS_LIMIT_PER_DAY, 86_400);
  if (!rlDay.allowed) return errResp(429, "Rate limit exceeded (cold origin fetches/day)", { "Retry-After": String(rlDay.retryAfter) });

  const ing = await ingestModuleVersion(env, mod, version, fetchImpl);
  if (!ing.ok) {
    const r = errResp(ing.status || 502, ing.error || "upstream error", { ...(ing.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}), "X-Ultra-Cache": "MISS" });
    if (ing.negativeCacheable) putL1(ctx, request, r);
    return r;
  }
  obj = await env.PKG_CACHE.get(r2Key);
  if (!obj) return errResp(500, "internal error: committed artifact missing from R2");
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const resp = buildImmutable(request, bytes, { contentType: obj.httpMetadata?.contentType || ctFor(ext), sha256: obj.customMetadata?.sha256 || sha256Hex(bytes), h1: obj.customMetadata?.h1 || ing.info?.h1 || "", cacheState: ing.fromR2Race ? "HIT-L2" : "MISS" });
  if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleVersionList(request, env, ctx, mod, ip, fetchImpl) {
  if ((await checkDenylist(env, mod)) !== null) return errResp(410, `Gone: package '${mod.unescaped}' has been removed`, { "Cache-Control": NEGATIVE_CC });
  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    return respondL1(request, l1);
  }
  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) return errResp(429, "Rate limit exceeded (cold origin fetches/min)", { "Retry-After": String(rlMin.retryAfter) });
  const res = await singleFlight(`list:${mod.escaped}`, () => fetchOriginVersionList(mod, fetchImpl));
  if (!res.ok) {
    const r = errResp(res.status || 502, res.error || "upstream error", { ...(res.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}), "X-Ultra-Cache": "MISS" });
    if (res.negativeCacheable) putL1(ctx, request, r);
    return r;
  }
  const body = res.versions.length > 0 ? res.versions.join("\n") + "\n" : "";
  const resp = new Response(request.method === "HEAD" ? null : body, { status: 200, headers: secHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": MUTABLE_CC, "X-Ultra-Cache": "MISS" }) });
  if (request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleLatest(request, env, ctx, mod, ip, fetchImpl) {
  if ((await checkDenylist(env, mod)) !== null) return errResp(410, `Gone: package '${mod.unescaped}' has been removed`, { "Cache-Control": NEGATIVE_CC });
  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    return respondL1(request, l1);
  }
  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) return errResp(429, "Rate limit exceeded (cold origin fetches/min)", { "Retry-After": String(rlMin.retryAfter) });
  const listRes = await singleFlight(`list:${mod.escaped}`, () => fetchOriginVersionList(mod, fetchImpl));
  if (!listRes.ok) {
    const r = errResp(listRes.status || 502, listRes.error || "upstream error", { ...(listRes.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}), "X-Ultra-Cache": "MISS" });
    if (listRes.negativeCacheable) putL1(ctx, request, r);
    return r;
  }
  if (listRes.versions.length === 0) {
    const nf = errResp(404, `no versions found for '${mod.unescaped}'`, { "Cache-Control": NEGATIVE_CC, "X-Ultra-Cache": "MISS" });
    putL1(ctx, request, nf);
    return nf;
  }
  const stable = listRes.versions.filter((v) => !v.includes("-"));
  const latestVer = stable.length > 0 ? stable[stable.length - 1] : listRes.versions[listRes.versions.length - 1];
  if ((await checkDenylist(env, mod, latestVer)) !== null) return errResp(410, `Gone: package '${mod.unescaped}@${latestVer}' has been removed`, { "Cache-Control": NEGATIVE_CC });
  const ing = await ingestModuleVersion(env, mod, latestVer, fetchImpl);
  if (!ing.ok) return errResp(ing.status || 502, ing.error || "failed to ingest latest version");
  const payload = JSON.stringify({ version: ing.info.version, time: ing.info.time, h1: ing.info.h1, tar_sha256: ing.info.tar_sha256 }) + "\n";
  const resp = new Response(request.method === "HEAD" ? null : payload, { status: 200, headers: secHeaders({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": MUTABLE_CC, "X-Ultra-DirHash": ing.info.h1, "X-Ultra-Sha256": ing.info.tar_sha256, "X-Ultra-Cache": "MISS" }) });
  if (request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleBlob(request, env, ctx, sha256, ip) {
  if (env.DENYLIST && (await env.DENYLIST.get(`sha256:${sha256}`)) !== null) return errResp(410, `Gone: blob sha256:${sha256} has been removed`, { "Cache-Control": NEGATIVE_CC });
  const l1 = await matchL1(request);
  if (l1) {
    const m = l1.headers.get("X-Ultra-Module") || "", v = l1.headers.get("X-Ultra-Version") || "";
    if (env.DENYLIST && m && ((await env.DENYLIST.get(m)) !== null || (v && (await env.DENYLIST.get(`${m}@${v}`)) !== null))) return errResp(410, `Gone: blob for '${m}' has been removed`, { "Cache-Control": NEGATIVE_CC });
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    return respondL1(request, l1);
  }
  const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
  if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
  const obj = await env.PKG_CACHE.get(`blobs/sha256/${sha256}`);
  if (!obj) {
    const nf = errResp(404, `blob sha256:${sha256} not found`, { "Cache-Control": NEGATIVE_CC, "X-Ultra-Cache": "MISS" });
    putL1(ctx, request, nf);
    return nf;
  }
  const m = obj.customMetadata?.mod || "", v = obj.customMetadata?.version || "";
  if (m && env.DENYLIST && ((await env.DENYLIST.get(m)) !== null || (v && (await env.DENYLIST.get(`${m}@${v}`)) !== null))) return errResp(410, `Gone: blob for '${m}' has been removed`, { "Cache-Control": NEGATIVE_CC });
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const resp = buildImmutable(request, bytes, { contentType: "application/octet-stream", sha256, h1: obj.customMetadata?.h1 || "", cacheState: "HIT-L2" });
  if (m) {
    const headers = new Headers(resp.headers);
    headers.set("X-Ultra-Module", m);
    if (v) headers.set("X-Ultra-Version", v);
    const tagged = new Response(resp.body, { status: resp.status, headers });
    if (tagged.status === 200 && request.method === "GET") putL1(ctx, request, tagged);
    return tagged;
  }
  if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleIndex(request, env, ip) {
  const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
  if (!rl.allowed) return errResp(429, "Rate limit exceeded", { "Retry-After": String(rl.retryAfter) });
  const url = new URL(request.url);
  const sinceRaw = url.searchParams.get("since") || "";
  let sinceMs = 0;
  if (sinceRaw) {
    const p = Date.parse(sinceRaw);
    if (!Number.isFinite(p)) return errResp(400, `invalid 'since' RFC3339 timestamp '${sinceRaw}'`);
    sinceMs = p;
  }
  const limitRaw = url.searchParams.get("limit");
  let limit = 100;
  if (limitRaw !== null && limitRaw !== "") {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1 || n > 2000) return errResp(400, "invalid 'limit' (expected integer 1..2000)");
    limit = n;
  }
  const listed = await env.PKG_CACHE.list({ prefix: "index/", limit: 1000 });
  const lines = [];
  for (const item of listed.objects) {
    if (lines.length >= limit) break;
    const tsPart = parseInt(item.key.slice("index/".length, "index/".length + 15), 10);
    if (Number.isFinite(tsPart) && sinceMs > 0 && tsPart < sinceMs) continue;
    const obj = await env.PKG_CACHE.get(item.key);
    if (!obj) continue;
    const txt = (await obj.text()).trim();
    if (!txt) continue;
    if (sinceMs > 0) {
      try { if (Date.parse(JSON.parse(txt).timestamp) < sinceMs) continue; } catch { continue; }
    }
    lines.push(txt);
  }
  return new Response(request.method === "HEAD" ? null : (lines.length > 0 ? lines.join("\n") + "\n" : ""), {
    status: 200,
    headers: secHeaders({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": INDEX_CC, "X-Ultra-Cache": "HIT-L2" }),
  });
}

async function handleRelease(request, env, ctx, version, asset, ip, fetchImpl) {
  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    return respondL1(request, l1);
  }
  const r2Key = `releases/${version}/${asset}`;
  let obj = await env.PKG_CACHE.get(r2Key);
  if (obj) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) return errResp(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const resp = buildImmutable(request, bytes, { contentType: obj.httpMetadata?.contentType || "application/octet-stream", sha256: obj.customMetadata?.sha256 || sha256Hex(bytes), h1: "", cacheState: "HIT-L2" });
    if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
    return resp;
  }
  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) return errResp(429, "Rate limit exceeded (cold origin fetches/min)", { "Retry-After": String(rlMin.retryAfter) });
  const fetched = await singleFlight(`release:${version}/${asset}`, async () => {
    const url = `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases/download/${version}/${asset}`;
    const res = await safeOriginFetch(url, { maxBytes: MAX_COMPRESSED_BYTES, fetchImpl });
    if (!res.ok) return res;
    const sha256 = sha256Hex(res.bytes);
    const ct = asset.endsWith(".tar.gz") ? "application/gzip" : asset.endsWith(".zip") ? "application/zip" : asset.endsWith(".json") ? "application/json; charset=utf-8" : asset.endsWith(".txt") || asset === "SHA256SUMS" ? "text/plain; charset=utf-8" : "application/octet-stream";
    await putWriteOnce(env.PKG_CACHE, `blobs/sha256/${sha256}`, res.bytes, "application/octet-stream", { sha256 });
    const created = await putWriteOnce(env.PKG_CACHE, r2Key, res.bytes, ct, { sha256 });
    return { ok: true, created, sha256, contentType: ct };
  });
  if (!fetched.ok) {
    const r = errResp(fetched.status || 502, fetched.error || "upstream release fetch failed", { ...(fetched.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}), "X-Ultra-Cache": "MISS" });
    if (fetched.negativeCacheable) putL1(ctx, request, r);
    return r;
  }
  obj = await env.PKG_CACHE.get(r2Key);
  if (!obj) return errResp(500, "internal error: committed release asset missing from R2");
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const resp = buildImmutable(request, bytes, { contentType: obj.httpMetadata?.contentType || fetched.contentType, sha256: obj.customMetadata?.sha256 || fetched.sha256, h1: "", cacheState: fetched.created ? "MISS" : "HIT-L2" });
  if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

export async function handleRequest(request, env, ctx, { fetchImpl = fetch } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") return errResp(405, "Method Not Allowed", { Allow: "GET, HEAD" });
  const route = parseRoute(new URL(request.url).pathname);
  if (route.kind === "bad-request") return errResp(400, `Bad Request: ${route.error}`);
  if (route.kind === "not-found") return errResp(404, "Not Found");
  const ip = clientIp(request);
  switch (route.kind) {
    case "artifact": return handleArtifact(request, env, ctx, route.mod, route.version, route.ext, ip, fetchImpl);
    case "list": return handleVersionList(request, env, ctx, route.mod, ip, fetchImpl);
    case "latest": return handleLatest(request, env, ctx, route.mod, ip, fetchImpl);
    case "blob": return handleBlob(request, env, ctx, route.sha256, ip);
    case "index": return handleIndex(request, env, ip);
    case "release": return handleRelease(request, env, ctx, route.version, route.asset, ip, fetchImpl);
    default: return errResp(404, "Not Found");
  }
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
