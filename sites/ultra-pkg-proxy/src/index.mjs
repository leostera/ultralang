// UltraLang Package Proxy & CDN Worker (`sites/ultra-pkg-proxy/` -> `https://ultra.leostera.dev/pkg/*`)
// Implements RFD0039 Section 4:
//   - L1 Edge Cache (`caches.default`) -> L2 Write-Once R2 (`PKG_CACHE`) -> L3 Single-Flight Origin Fetch
//   - Case-escaped `!a` module paths, deterministic USTAR `.tar.gz` + `.zip`, Go-compatible `h1:` dirhash
//   - Strict SSRF protection, archive bomb caps, per-IP rate limiting, KV takedown denylist (410 Gone)

import {
  MAX_COMPRESSED_BYTES,
  normalizePackageArchive,
  sha256Hex,
} from "./archive.mjs";
import {
  isValidPackageVersion,
  isValidReleaseAsset,
  isValidSha256Hex,
  isValidTwoPartVersion,
  parseEscapedModule,
} from "./encoding.mjs";
import {
  fetchOriginVersionList,
  resolveArchiveOrigin,
  resolveReleaseAssetUrl,
} from "./origin.mjs";
import { safeOriginFetch } from "./ssrf.mjs";

const IMMUTABLE_CC = "public, max-age=31536000, immutable";
const MUTABLE_CC = "public, max-age=300, stale-while-revalidate=600";
const INDEX_CC = "public, max-age=60";
const NEGATIVE_CC = "public, max-age=60";

const HIT_LIMIT_PER_MIN = 600;
const MISS_LIMIT_PER_MIN = 20;
const MISS_LIMIT_PER_DAY = 200;

const enc = new TextEncoder();

// Isolate-local single-flight map to coalesce concurrent cold misses per artifact key.
const inFlight = new Map();

// Isolate-local rate-limit window counters (fast path + KV-backed cross-isolate accounting).
const localRateWindows = new Map();

function securityHeaders(extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };
}

function errorResponse(status, message, extraHeaders = {}) {
  return new Response(`${message}\n`, {
    status,
    headers: securityHeaders({
      "Content-Type": "text/plain; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

function r2PrefixForModule(mod) {
  if (mod.kind === "std") return "std";
  if (mod.kind === "first-party") return `ultralang/${mod.pkg}`;
  return `mod/${mod.escaped}`;
}

function contentTypeForArtifact(ext) {
  switch (ext) {
    case "tar.gz":
      return "application/gzip";
    case "zip":
      return "application/zip";
    case "info":
    case "ultra.json":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "0.0.0.0";
}

/**
 * Increment a fixed-window rate counter (in-isolate + optional KV mirror).
 */
async function checkRateLimit(env, bucketKey, limit, windowSec) {
  const nowSec = Math.floor(Date.now() / 1000);
  const slot = Math.floor(nowSec / windowSec);
  const fullKey = `${bucketKey}:${slot}`;
  const retryAfter = Math.max(1, (slot + 1) * windowSec - nowSec);

  // Prune old local entries lazily
  if (localRateWindows.size > 4096) {
    localRateWindows.clear();
  }

  let count = localRateWindows.get(fullKey) || 0;
  if (count === 0 && env.RATE_LIMIT) {
    try {
      const kvVal = await env.RATE_LIMIT.get(fullKey);
      if (kvVal !== null) {
        const parsed = parseInt(kvVal, 10);
        if (Number.isFinite(parsed) && parsed > count) count = parsed;
      }
    } catch {
      // Fail open on transient KV read error; local isolate counter still enforces
    }
  }

  count += 1;
  localRateWindows.set(fullKey, count);

  if (env.RATE_LIMIT) {
    // Update KV counter (best-effort; TTL >= 60s per Workers KV minimum)
    const ttl = Math.max(60, windowSec + 10);
    env.RATE_LIMIT.put(fullKey, String(count), { expirationTtl: ttl }).catch(() => {});
  }

  return { allowed: count <= limit, count, limit, retryAfter };
}

/**
 * Check KV takedown denylist for `<mod>` or `<mod>@<ver>`.
 * Returns takedown reason string if denied, or null if allowed.
 */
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

/**
 * Strip `/pkg/_staging/` or `/pkg/` prefix and parse the route.
 */
export function parseRoute(pathname) {
  let rest = null;
  if (pathname.startsWith("/pkg/_staging/")) {
    rest = pathname.slice("/pkg/_staging/".length);
  } else if (pathname.startsWith("/pkg/")) {
    rest = pathname.slice("/pkg/".length);
  } else {
    return { kind: "not-found" };
  }

  if (!rest || rest.includes("//") || rest.includes("\\") || rest.includes("\0")) {
    return { kind: "bad-request", error: "malformed path" };
  }

  // 1. GET /pkg/blobs/sha256/<64-hex>
  if (rest.startsWith("blobs/")) {
    const m = /^blobs\/sha256\/([^/]+)$/.exec(rest);
    if (!m || !isValidSha256Hex(m[1])) {
      return { kind: "bad-request", error: "expected /pkg/blobs/sha256/<64-lowercase-hex>" };
    }
    return { kind: "blob", sha256: m[1] };
  }

  // 2. GET /pkg/index
  if (rest === "index") {
    return { kind: "index" };
  }

  // 3. GET /pkg/releases/<vMAJOR.MINOR>/<asset>
  if (rest.startsWith("releases/")) {
    const parts = rest.split("/");
    if (parts.length !== 3) {
      return { kind: "bad-request", error: "expected /pkg/releases/<vMAJOR.MINOR>/<asset>" };
    }
    const [, version, asset] = parts;
    if (!isValidTwoPartVersion(version)) {
      return { kind: "bad-request", error: `invalid release version '${version}' (expected vMAJOR.MINOR)` };
    }
    if (!isValidReleaseAsset(asset)) {
      return { kind: "bad-request", error: `invalid release asset name '${asset}'` };
    }
    return { kind: "release", version, asset };
  }

  // 4. GET /pkg/<mod>/@latest
  if (rest.endsWith("/@latest")) {
    const escapedMod = rest.slice(0, -("/@latest".length));
    const mod = parseEscapedModule(escapedMod);
    if (!mod.ok) return { kind: "bad-request", error: mod.error };
    return { kind: "latest", mod };
  }

  // 5. GET /pkg/<mod>/@v/...
  const vIdx = rest.lastIndexOf("/@v/");
  if (vIdx > 0) {
    const escapedMod = rest.slice(0, vIdx);
    const tail = rest.slice(vIdx + 4);
    const mod = parseEscapedModule(escapedMod);
    if (!mod.ok) return { kind: "bad-request", error: mod.error };

    if (tail === "list") {
      return { kind: "list", mod };
    }

    let ext = null;
    let version = null;
    for (const candidate of ["ultra.json", "tar.gz", "info", "zip"]) {
      const suffix = `.${candidate}`;
      if (tail.endsWith(suffix)) {
        ext = candidate;
        version = tail.slice(0, -suffix.length);
        break;
      }
    }
    if (!ext || !version) {
      return { kind: "bad-request", error: "unsupported /@v/ artifact extension (expected .info, .ultra.json, .tar.gz, .zip, or list)" };
    }
    if (mod.kind === "std") {
      if (!isValidTwoPartVersion(version)) {
        return { kind: "bad-request", error: `invalid std version '${version}' (expected vMAJOR.MINOR)` };
      }
    } else if (!isValidPackageVersion(version)) {
      return { kind: "bad-request", error: `invalid package version '${version}'` };
    }
    return { kind: "artifact", mod, version, ext };
  }

  return { kind: "not-found" };
}

/**
 * Write an immutable object to R2 using write-once preconditions (`etagDoesNotMatch: "*"`).
 * Returns true if newly created, false if already committed by an earlier writer.
 */
async function putWriteOnce(bucket, key, body, contentType, customMetadata = {}) {
  const res = await bucket.put(key, body, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: {
      contentType,
      cacheControl: IMMUTABLE_CC,
    },
    customMetadata,
  });
  return res !== null;
}

/**
 * Build an immutable Response from an R2ObjectBody (or raw bytes + metadata),
 * honoring `If-None-Match` -> `304 Not Modified` and `HEAD`.
 */
function buildImmutableResponse(request, bodyBytes, { contentType, sha256, h1, cacheState }) {
  const etag = `"sha256:${sha256}"`;
  const headers = securityHeaders({
    "Content-Type": contentType,
    "Cache-Control": IMMUTABLE_CC,
    ETag: etag,
    "X-Ultra-Sha256": sha256,
    "X-Ultra-Cache": cacheState,
  });
  if (h1) {
    headers["X-Ultra-DirHash"] = h1;
  }

  const inm = request.headers.get("If-None-Match");
  if (inm && (inm.trim() === etag || inm.trim() === `W/${etag}` || inm.trim() === "*")) {
    return new Response(null, { status: 304, headers });
  }

  if (request.method === "HEAD") {
    headers["Content-Length"] = String(bodyBytes.byteLength);
    return new Response(null, { status: 200, headers });
  }
  return new Response(bodyBytes, { status: 200, headers });
}

/**
 * L1 cache helper: build normalized GET cache key URL (stripping irrelevant headers).
 */
function l1CacheKey(request) {
  const u = new URL(request.url);
  return new Request(u.toString(), { method: "GET" });
}

async function matchL1(request) {
  if (typeof caches === "undefined" || !caches.default) return null;
  try {
    return await caches.default.match(l1CacheKey(request));
  } catch {
    return null;
  }
}

function putL1(ctx, request, response) {
  if (typeof caches === "undefined" || !caches.default) return;
  if (response.status !== 200 && response.status !== 404 && response.status !== 410) return;
  const clone = response.clone();
  const p = caches.default.put(l1CacheKey(request), clone).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(p);
  }
}

/**
 * Single-flight wrapper: coalesces concurrent cold fetches for the same key.
 */
function singleFlight(key, fn) {
  if (inFlight.has(key)) {
    return inFlight.get(key);
  }
  const p = Promise.resolve()
    .then(fn)
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, p);
  return p;
}

/**
 * Ingest `<mod>@<ver>` from upstream origin on cold miss, normalize, hash,
 * and write-once commit all 4 artifacts + content-addressed blob + index entry to R2.
 */
async function ingestModuleVersion(env, mod, version, fetchImpl = fetch) {
  const prefix = r2PrefixForModule(mod);
  const flightKey = `ingest:${prefix}@${version}`;

  return singleFlight(flightKey, async () => {
    // Re-check R2 inside single-flight in case another worker committed first
    const existingInfo = await env.PKG_CACHE.get(`${prefix}/@v/${version}.info`);
    if (existingInfo) {
      const infoJson = await existingInfo.json();
      return { ok: true, fromR2Race: true, info: infoJson };
    }

    const originSpec = resolveArchiveOrigin(mod, version);
    if (!originSpec.ok) return originSpec;

    const fetched = await safeOriginFetch(originSpec.url, {
      maxBytes: MAX_COMPRESSED_BYTES,
      fetchImpl,
    });
    if (!fetched.ok) return fetched;

    const norm = await normalizePackageArchive(fetched.bytes, mod.unescaped, version, {
      subpath: mod.subpath || "",
    });
    if (!norm.ok) return norm;

    const nowIso = new Date().toISOString();
    const infoObj = {
      version,
      time: nowIso,
      h1: norm.h1,
      tar_sha256: norm.tarSha256,
      zip_sha256: norm.zipSha256,
      origin: originSpec.origin,
      commit: originSpec.commit,
    };
    const infoBytes = enc.encode(JSON.stringify(infoObj) + "\n");
    const infoSha256 = await sha256Hex(infoBytes);

    // Write-once commit to R2: blobs + all 4 versioned module artifacts
    await putWriteOnce(
      env.PKG_CACHE,
      `blobs/sha256/${norm.tarSha256}`,
      norm.tarGz,
      "application/octet-stream",
      { sha256: norm.tarSha256, h1: norm.h1, mod: mod.unescaped, version }
    );
    await putWriteOnce(
      env.PKG_CACHE,
      `${prefix}/@v/${version}.tar.gz`,
      norm.tarGz,
      "application/gzip",
      { sha256: norm.tarSha256, h1: norm.h1 }
    );
    await putWriteOnce(
      env.PKG_CACHE,
      `${prefix}/@v/${version}.zip`,
      norm.zip,
      "application/zip",
      { sha256: norm.zipSha256, h1: norm.h1 }
    );
    await putWriteOnce(
      env.PKG_CACHE,
      `${prefix}/@v/${version}.ultra.json`,
      norm.manifestBytes,
      "application/json; charset=utf-8",
      { sha256: norm.manifestSha256, h1: norm.h1 }
    );
    const createdInfo = await putWriteOnce(
      env.PKG_CACHE,
      `${prefix}/@v/${version}.info`,
      infoBytes,
      "application/json; charset=utf-8",
      { sha256: infoSha256, h1: norm.h1 }
    );

    // Append immutable discovery feed entry to R2 `index/` when first committed
    if (createdInfo) {
      const tsPad = String(Date.now()).padStart(15, "0");
      const indexKey = `index/${tsPad}-${mod.escaped}@${version}.json`;
      const indexRec = JSON.stringify({
        path: mod.unescaped,
        version,
        h1: norm.h1,
        timestamp: nowIso,
      });
      await putWriteOnce(env.PKG_CACHE, indexKey, enc.encode(indexRec + "\n"), "application/x-ndjson", {
        timestamp: nowIso,
      });
    }

    return { ok: true, fromR2Race: !createdInfo, info: infoObj };
  });
}

async function handleArtifact(request, env, ctx, mod, version, ext, ip, fetchImpl) {
  const denied = await checkDenylist(env, mod, version);
  if (denied !== null) {
    return errorResponse(410, `Gone: package '${mod.unescaped}@${version}' has been removed`, {
      "Cache-Control": NEGATIVE_CC,
    });
  }

  // L1 Edge Cache check
  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const headers = new Headers(l1.headers);
    headers.set("X-Ultra-Cache", "HIT-L1");
    const etag = headers.get("ETag");
    const inm = request.headers.get("If-None-Match");
    if (l1.status === 200 && etag && inm && (inm.trim() === etag || inm.trim() === "*")) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === "HEAD") {
      return new Response(null, { status: l1.status, headers });
    }
    return new Response(l1.body, { status: l1.status, headers });
  }

  // L2 R2 check
  const prefix = r2PrefixForModule(mod);
  const r2Key = `${prefix}/@v/${version}.${ext}`;
  let obj = await env.PKG_CACHE.get(r2Key);
  if (obj) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const sha256 = obj.customMetadata?.sha256 || (await sha256Hex(bytes));
    const h1 = obj.customMetadata?.h1 || "";
    const resp = buildImmutableResponse(request, bytes, {
      contentType: obj.httpMetadata?.contentType || contentTypeForArtifact(ext),
      sha256,
      h1,
      cacheState: "HIT-L2",
    });
    if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
    return resp;
  }

  // L3 Cold Miss -> enforce cold-miss per-IP rate limits (20/min and 200/day)
  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) {
    return errorResponse(429, "Rate limit exceeded (cold origin fetches/min)", {
      "Retry-After": String(rlMin.retryAfter),
    });
  }
  const rlDay = await checkRateLimit(env, `missday:${ip}`, MISS_LIMIT_PER_DAY, 86_400);
  if (!rlDay.allowed) {
    return errorResponse(429, "Rate limit exceeded (cold origin fetches/day)", {
      "Retry-After": String(rlDay.retryAfter),
    });
  }

  const ingested = await ingestModuleVersion(env, mod, version, fetchImpl);
  if (!ingested.ok) {
    const errResp = errorResponse(ingested.status || 502, ingested.error || "upstream error", {
      ...(ingested.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}),
      "X-Ultra-Cache": "MISS",
    });
    if (ingested.negativeCacheable) {
      putL1(ctx, request, errResp);
    }
    return errResp;
  }

  // Always read back the canonical write-once object from R2 so concurrent writers cannot diverge.
  obj = await env.PKG_CACHE.get(r2Key);
  if (!obj) {
    return errorResponse(500, "internal error: committed artifact missing from R2");
  }
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const sha256 = obj.customMetadata?.sha256 || (await sha256Hex(bytes));
  const h1 = obj.customMetadata?.h1 || ingested.info?.h1 || "";
  const resp = buildImmutableResponse(request, bytes, {
    contentType: obj.httpMetadata?.contentType || contentTypeForArtifact(ext),
    sha256,
    h1,
    cacheState: ingested.fromR2Race ? "HIT-L2" : "MISS",
  });
  if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleVersionList(request, env, ctx, mod, ip, fetchImpl) {
  const denied = await checkDenylist(env, mod);
  if (denied !== null) {
    return errorResponse(410, `Gone: package '${mod.unescaped}' has been removed`, {
      "Cache-Control": NEGATIVE_CC,
    });
  }

  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const headers = new Headers(l1.headers);
    headers.set("X-Ultra-Cache", "HIT-L1");
    return request.method === "HEAD"
      ? new Response(null, { status: l1.status, headers })
      : new Response(l1.body, { status: l1.status, headers });
  }

  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) {
    return errorResponse(429, "Rate limit exceeded (cold origin fetches/min)", {
      "Retry-After": String(rlMin.retryAfter),
    });
  }

  const res = await singleFlight(`list:${mod.escaped}`, () => fetchOriginVersionList(mod, { fetchImpl }));
  if (!res.ok) {
    const errResp = errorResponse(res.status || 502, res.error || "upstream error", {
      ...(res.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}),
      "X-Ultra-Cache": "MISS",
    });
    if (res.negativeCacheable) putL1(ctx, request, errResp);
    return errResp;
  }

  const bodyText = res.versions.length > 0 ? res.versions.join("\n") + "\n" : "";
  const resp = new Response(request.method === "HEAD" ? null : bodyText, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": MUTABLE_CC,
      "X-Ultra-Cache": "MISS",
    }),
  });
  if (request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleLatest(request, env, ctx, mod, ip, fetchImpl) {
  const denied = await checkDenylist(env, mod);
  if (denied !== null) {
    return errorResponse(410, `Gone: package '${mod.unescaped}' has been removed`, {
      "Cache-Control": NEGATIVE_CC,
    });
  }

  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const headers = new Headers(l1.headers);
    headers.set("X-Ultra-Cache", "HIT-L1");
    return request.method === "HEAD"
      ? new Response(null, { status: l1.status, headers })
      : new Response(l1.body, { status: l1.status, headers });
  }

  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) {
    return errorResponse(429, "Rate limit exceeded (cold origin fetches/min)", {
      "Retry-After": String(rlMin.retryAfter),
    });
  }

  const listRes = await singleFlight(`list:${mod.escaped}`, () => fetchOriginVersionList(mod, { fetchImpl }));
  if (!listRes.ok) {
    const errResp = errorResponse(listRes.status || 502, listRes.error || "upstream error", {
      ...(listRes.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}),
      "X-Ultra-Cache": "MISS",
    });
    if (listRes.negativeCacheable) putL1(ctx, request, errResp);
    return errResp;
  }

  if (listRes.versions.length === 0) {
    const nf = errorResponse(404, `no versions found for '${mod.unescaped}'`, {
      "Cache-Control": NEGATIVE_CC,
      "X-Ultra-Cache": "MISS",
    });
    putL1(ctx, request, nf);
    return nf;
  }

  // Pick highest non-prerelease version, falling back to highest overall
  const stable = listRes.versions.filter((v) => !v.includes("-"));
  const latestVer = stable.length > 0 ? stable[stable.length - 1] : listRes.versions[listRes.versions.length - 1];

  const verDenied = await checkDenylist(env, mod, latestVer);
  if (verDenied !== null) {
    return errorResponse(410, `Gone: package '${mod.unescaped}@${latestVer}' has been removed`, {
      "Cache-Control": NEGATIVE_CC,
    });
  }

  // Ensure latest version is ingested so `@latest` returns exact {version, time, h1, tar_sha256}
  const ingested = await ingestModuleVersion(env, mod, latestVer, fetchImpl);
  if (!ingested.ok) {
    return errorResponse(ingested.status || 502, ingested.error || "failed to ingest latest version");
  }

  const payload = JSON.stringify({
    version: ingested.info.version,
    time: ingested.info.time,
    h1: ingested.info.h1,
    tar_sha256: ingested.info.tar_sha256,
  }) + "\n";

  const resp = new Response(request.method === "HEAD" ? null : payload, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": MUTABLE_CC,
      "X-Ultra-DirHash": ingested.info.h1,
      "X-Ultra-Sha256": ingested.info.tar_sha256,
      "X-Ultra-Cache": "MISS",
    }),
  });
  if (request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleBlob(request, env, ctx, sha256, ip) {
  if (env.DENYLIST && (await env.DENYLIST.get(`sha256:${sha256}`)) !== null) {
    return errorResponse(410, `Gone: blob sha256:${sha256} has been removed`, { "Cache-Control": NEGATIVE_CC });
  }

  const l1 = await matchL1(request);
  if (l1) {
    const l1Mod = l1.headers.get("X-Ultra-Module") || "";
    const l1Ver = l1.headers.get("X-Ultra-Version") || "";
    if (env.DENYLIST && l1Mod) {
      if ((await env.DENYLIST.get(l1Mod)) !== null || (l1Ver && (await env.DENYLIST.get(`${l1Mod}@${l1Ver}`)) !== null)) {
        return errorResponse(410, `Gone: blob for '${l1Mod}' has been removed`, { "Cache-Control": NEGATIVE_CC });
      }
    }
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const headers = new Headers(l1.headers);
    headers.set("X-Ultra-Cache", "HIT-L1");
    return request.method === "HEAD"
      ? new Response(null, { status: l1.status, headers })
      : new Response(l1.body, { status: l1.status, headers });
  }

  const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
  if (!rl.allowed) {
    return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
  }

  const obj = await env.PKG_CACHE.get(`blobs/sha256/${sha256}`);
  if (!obj) {
    const nf = errorResponse(404, `blob sha256:${sha256} not found`, {
      "Cache-Control": NEGATIVE_CC,
      "X-Ultra-Cache": "MISS",
    });
    putL1(ctx, request, nf);
    return nf;
  }

  // Respect denylist if blob metadata links to a removed module
  const blobMod = obj.customMetadata?.mod || "";
  const blobVer = obj.customMetadata?.version || "";
  if (blobMod && env.DENYLIST) {
    if ((await env.DENYLIST.get(blobMod)) !== null || (blobVer && (await env.DENYLIST.get(`${blobMod}@${blobVer}`)) !== null)) {
      return errorResponse(410, `Gone: blob for '${blobMod}' has been removed`, { "Cache-Control": NEGATIVE_CC });
    }
  }

  const bytes = new Uint8Array(await obj.arrayBuffer());
  const resp = buildImmutableResponse(request, bytes, {
    contentType: "application/octet-stream",
    sha256,
    h1: obj.customMetadata?.h1 || "",
    cacheState: "HIT-L2",
  });
  if (blobMod) {
    const headers = new Headers(resp.headers);
    headers.set("X-Ultra-Module", blobMod);
    if (blobVer) headers.set("X-Ultra-Version", blobVer);
    const tagged = new Response(resp.body, { status: resp.status, headers });
    if (tagged.status === 200 && request.method === "GET") putL1(ctx, request, tagged);
    return tagged;
  }
  if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

async function handleIndex(request, env, ip) {
  const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
  if (!rl.allowed) {
    return errorResponse(429, "Rate limit exceeded", { "Retry-After": String(rl.retryAfter) });
  }

  const url = new URL(request.url);
  const sinceRaw = url.searchParams.get("since") || "";
  let sinceMs = 0;
  if (sinceRaw) {
    const parsed = Date.parse(sinceRaw);
    if (!Number.isFinite(parsed)) {
      return errorResponse(400, `invalid 'since' RFC3339 timestamp '${sinceRaw}'`);
    }
    sinceMs = parsed;
  }

  const limitRaw = url.searchParams.get("limit");
  let limit = 100;
  if (limitRaw !== null && limitRaw !== "") {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1 || n > 2000) {
      return errorResponse(400, "invalid 'limit' (expected integer 1..2000)");
    }
    limit = n;
  }

  const listed = await env.PKG_CACHE.list({ prefix: "index/", limit: 1000 });
  const lines = [];
  for (const item of listed.objects) {
    if (lines.length >= limit) break;
    // Key format: index/<15-digit-epoch-ms>-<escaped-mod>@<ver>.json
    const base = item.key.slice("index/".length);
    const tsPart = parseInt(base.slice(0, 15), 10);
    if (Number.isFinite(tsPart) && sinceMs > 0 && tsPart < sinceMs) continue;
    const obj = await env.PKG_CACHE.get(item.key);
    if (!obj) continue;
    const txt = (await obj.text()).trim();
    if (!txt) continue;
    if (sinceMs > 0) {
      try {
        const rec = JSON.parse(txt);
        if (Date.parse(rec.timestamp) < sinceMs) continue;
      } catch {
        continue;
      }
    }
    lines.push(txt);
  }

  const body = lines.length > 0 ? lines.join("\n") + "\n" : "";
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": INDEX_CC,
      "X-Ultra-Cache": "HIT-L2",
    }),
  });
}

async function handleReleaseMirror(request, env, ctx, version, asset, ip, fetchImpl) {
  const l1 = await matchL1(request);
  if (l1) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const headers = new Headers(l1.headers);
    headers.set("X-Ultra-Cache", "HIT-L1");
    return request.method === "HEAD"
      ? new Response(null, { status: l1.status, headers })
      : new Response(l1.body, { status: l1.status, headers });
  }

  const r2Key = `releases/${version}/${asset}`;
  let obj = await env.PKG_CACHE.get(r2Key);
  if (obj) {
    const rl = await checkRateLimit(env, `hit:${ip}`, HIT_LIMIT_PER_MIN, 60);
    if (!rl.allowed) {
      return errorResponse(429, "Rate limit exceeded (cache hits)", { "Retry-After": String(rl.retryAfter) });
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const sha256 = obj.customMetadata?.sha256 || (await sha256Hex(bytes));
    const resp = buildImmutableResponse(request, bytes, {
      contentType: obj.httpMetadata?.contentType || "application/octet-stream",
      sha256,
      h1: "",
      cacheState: "HIT-L2",
    });
    if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
    return resp;
  }

  const rlMin = await checkRateLimit(env, `miss:${ip}`, MISS_LIMIT_PER_MIN, 60);
  if (!rlMin.allowed) {
    return errorResponse(429, "Rate limit exceeded (cold origin fetches/min)", {
      "Retry-After": String(rlMin.retryAfter),
    });
  }

  const fetched = await singleFlight(`release:${version}/${asset}`, async () => {
    const originUrl = resolveReleaseAssetUrl(version, asset);
    const res = await safeOriginFetch(originUrl, { maxBytes: MAX_COMPRESSED_BYTES, fetchImpl });
    if (!res.ok) return res;
    const sha256 = await sha256Hex(res.bytes);
    const ct = asset.endsWith(".tar.gz")
      ? "application/gzip"
      : asset.endsWith(".zip")
        ? "application/zip"
        : asset.endsWith(".json")
          ? "application/json; charset=utf-8"
          : asset.endsWith(".txt") || asset === "SHA256SUMS"
            ? "text/plain; charset=utf-8"
            : "application/octet-stream";

    await putWriteOnce(env.PKG_CACHE, `blobs/sha256/${sha256}`, res.bytes, "application/octet-stream", { sha256 });
    const created = await putWriteOnce(env.PKG_CACHE, r2Key, res.bytes, ct, { sha256 });
    return { ok: true, created, sha256, contentType: ct };
  });

  if (!fetched.ok) {
    const errResp = errorResponse(fetched.status || 502, fetched.error || "upstream release fetch failed", {
      ...(fetched.negativeCacheable ? { "Cache-Control": NEGATIVE_CC } : {}),
      "X-Ultra-Cache": "MISS",
    });
    if (fetched.negativeCacheable) putL1(ctx, request, errResp);
    return errResp;
  }

  obj = await env.PKG_CACHE.get(r2Key);
  if (!obj) return errorResponse(500, "internal error: committed release asset missing from R2");
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const sha256 = obj.customMetadata?.sha256 || fetched.sha256;
  const resp = buildImmutableResponse(request, bytes, {
    contentType: obj.httpMetadata?.contentType || fetched.contentType,
    sha256,
    h1: "",
    cacheState: fetched.created ? "MISS" : "HIT-L2",
  });
  if (resp.status === 200 && request.method === "GET") putL1(ctx, request, resp);
  return resp;
}

export async function handleRequest(request, env, ctx, { fetchImpl = fetch } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
  }

  const url = new URL(request.url);
  const route = parseRoute(url.pathname);
  if (route.kind === "bad-request") {
    return errorResponse(400, `Bad Request: ${route.error}`);
  }
  if (route.kind === "not-found") {
    return errorResponse(404, "Not Found");
  }

  const ip = getClientIp(request);

  switch (route.kind) {
    case "artifact":
      return handleArtifact(request, env, ctx, route.mod, route.version, route.ext, ip, fetchImpl);
    case "list":
      return handleVersionList(request, env, ctx, route.mod, ip, fetchImpl);
    case "latest":
      return handleLatest(request, env, ctx, route.mod, ip, fetchImpl);
    case "blob":
      return handleBlob(request, env, ctx, route.sha256, ip);
    case "index":
      return handleIndex(request, env, ip);
    case "release":
      return handleReleaseMirror(request, env, ctx, route.version, route.asset, ip, fetchImpl);
    default:
      return errorResponse(404, "Not Found");
  }
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
