import wasmMod from "./proxy_core.wasm";

const IMM_CC = "public, max-age=31536000, immutable", MUT_CC = "public, max-age=300, stale-while-revalidate=600", NEG_CC = "public, max-age=60";
const MAX_COMP = 16 << 20, MAX_UNPACK = 64 << 20;
const enc = new TextEncoder(), dec = new TextDecoder(), inFlight = new Map(), localRl = new Map();
let _inst;
const wx = () => (_inst ??= new WebAssembly.Instance(wasmMod, {})).exports;
const wIn = (x, b) => { const p = Number(x.wasm_in_ptr(BigInt(b.byteLength))); new Uint8Array(x.memory.buffer, p, b.byteLength).set(b); return BigInt(b.byteLength); };
const rBytes = (x, pS, lS) => new Uint8Array(x.memory.buffer, Number(x.wasm_meta(pS)), Number(x.wasm_meta(lS)));
const rStr = (x, pS, lS) => dec.decode(rBytes(x, pS, lS));

export const parseRoute = (p) => { const x = wx(); x.wasm_parse_route(wIn(x, enc.encode(p))); return JSON.parse(rStr(x, 0n, 1n)); };
export const validateOriginUrl = (u) => { const x = wx(), s = Number(x.wasm_validate_origin(wIn(x, enc.encode(u)))); return s === 200 ? { ok: true } : { ok: false, status: s, error: rStr(x, 2n, 3n) }; };
const isValidVer = (v, two) => { const x = wx(); return Number(x.wasm_is_valid_version(wIn(x, enc.encode(v)), two ? 1n : 0n)) !== 0; };
const cmpVer = (a, b) => { const x = wx(), ab = enc.encode(a), bb = enc.encode(b), p = Number(x.wasm_in_ptr(BigInt(ab.byteLength + bb.byteLength))), m = new Uint8Array(x.memory.buffer); m.set(ab, p); m.set(bb, p + ab.byteLength); return Number(x.wasm_compare_versions(BigInt(ab.byteLength), BigInt(bb.byteLength))); };
const sha256Hex = (b) => { const x = wx(); x.wasm_sha256_hex(wIn(x, b)); return rStr(x, 0n, 1n); };
const kindCh = (m) => (m.kind === "std" ? "1" : m.kind === "first-party" ? "2" : "3");
const r2Pfx = (m) => (m.kind === "std" ? "std" : m.kind === "first-party" ? `ultralang/${m.pkg}` : `mod/${m.escaped}`);
const ctFor = (n) => (n.endsWith("tar.gz") ? "application/gzip" : n.endsWith("zip") ? "application/zip" : n.endsWith("info") || n.endsWith("json") ? "application/json; charset=utf-8" : n.endsWith(".txt") || n === "SHA256SUMS" ? "text/plain; charset=utf-8" : "application/octet-stream");
const hdrs = (e = {}) => ({ "X-Content-Type-Options": "nosniff", "X-Ultra-Engine": "ultra-wasm", ...e });
const errR = (s, m, e = {}) => new Response(`${m}\n`, { status: s, headers: hdrs({ "Content-Type": "text/plain; charset=utf-8", ...e }) });
const clientIp = (r) => r.headers.get("CF-Connecting-IP")?.trim() || r.headers.get("X-Forwarded-For")?.split(",")[0].trim() || "0.0.0.0";
const sf = (k, fn) => inFlight.get(k) ?? (() => { const p = Promise.resolve().then(fn).finally(() => inFlight.delete(k)); inFlight.set(k, p); return p; })();
const l1Req = (r) => new Request(new URL(r.url).toString(), { method: "GET" });
const getL1 = async (r) => { try { return typeof caches !== "undefined" && caches.default ? await caches.default.match(l1Req(r)) : null; } catch { return null; } };
const setL1 = (ctx, r, resp) => { if (typeof caches !== "undefined" && caches.default && [200, 404, 410].includes(resp.status)) ctx?.waitUntil?.(caches.default.put(l1Req(r), resp.clone()).catch(() => {})); };
const putOnce = async (b, k, body, ct, meta = {}) => (await b.put(k, body, { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: ct, cacheControl: IMM_CC }, customMetadata: meta })) !== null;
const is304 = (req, et) => { const inm = req.headers.get("If-None-Match")?.trim(); return !!(inm && et && (inm === "*" || inm === et || inm === `W/${et}`)); };

async function drainCap(stream, cap) {
  const rd = stream.getReader(), ch = []; let tot = 0;
  for (;;) {
    const { value, done } = await rd.read(); if (done) break;
    if ((tot += value.byteLength) > cap) { await rd.cancel().catch(() => {}); return null; }
    ch.push(value);
  }
  const out = new Uint8Array(tot); let o = 0; for (const c of ch) { out.set(c, o); o += c.byteLength; }
  return out;
}

async function pipeGzip(Ctor, bytes, cap) {
  const s = new Ctor("gzip"), wr = s.writable.getWriter();
  const wp = wr.write(bytes).then(() => wr.close()).catch(() => {});
  const out = await drainCap(s.readable, cap); await wp;
  return out;
}

async function safeFetch(u, { maxBytes = MAX_COMP, headers = {}, fetchImpl = fetch } = {}) {
  for (let hop = 0; hop <= 3; hop++) {
    const ck = validateOriginUrl(u); if (!ck.ok) return ck;
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 15_000);
    let res;
    try { res = await fetchImpl(u, { method: "GET", redirect: "manual", signal: ac.signal, headers: { "User-Agent": "ultra-pkg-proxy/0.90", ...headers } }); }
    catch (e) { clearTimeout(tm); return { ok: false, status: e?.name === "AbortError" ? 504 : 502, error: "upstream fetch failed" }; }
    if (res.status >= 300 && res.status < 400) {
      clearTimeout(tm); const loc = res.headers.get("location");
      if (!loc || hop >= 3) return { ok: false, status: 502, error: "invalid redirect" };
      try { u = new URL(loc, u).toString(); } catch { return { ok: false, status: 400, error: "bad redirect URL" }; }
      continue;
    }
    if (res.status === 404 || res.status === 410) { clearTimeout(tm); return { ok: false, status: 404, error: `upstream ${res.status}`, negativeCacheable: true }; }
    if (!res.ok) { clearTimeout(tm); return { ok: false, status: 502, error: `upstream HTTP ${res.status}` }; }
    const cl = res.headers.get("content-length");
    if (cl !== null && +cl > maxBytes) { clearTimeout(tm); return { ok: false, status: 413, error: "upstream too large" }; }
    try {
      const b = res.body ? await drainCap(res.body, maxBytes) : new Uint8Array(await res.arrayBuffer());
      clearTimeout(tm);
      return !b || b.byteLength > maxBytes ? { ok: false, status: 413, error: "upstream too large" } : { ok: true, bytes: b };
    } catch (e) { clearTimeout(tm); return { ok: false, status: e?.name === "AbortError" ? 504 : 502, error: "upstream read failed" }; }
  }
  return { ok: false, status: 502, error: "redirect loop" };
}

async function rl(env, key, lim, win) {
  const now = Math.floor(Date.now() / 1000), slot = Math.floor(now / win), fk = `${key}:${slot}`;
  if (localRl.size > 4096) localRl.clear();
  let c = localRl.get(fk) || 0;
  if (!c && env.RATE_LIMIT) { try { const v = await env.RATE_LIMIT.get(fk); if (v !== null && Number.isFinite(+v)) c = Math.max(c, +v); } catch {} }
  localRl.set(fk, ++c);
  env.RATE_LIMIT?.put(fk, String(c), { expirationTtl: Math.max(60, win + 10) }).catch(() => {});
  return c <= lim ? null : errR(429, "Rate limit exceeded", { "Retry-After": String(Math.max(1, (slot + 1) * win - now)) });
}

const hitRl = (env, ip) => rl(env, `hit:${ip}`, 600, 60);
const missRl = async (env, ip, day) => (await rl(env, `miss:${ip}`, 20, 60)) || (day ? rl(env, `missday:${ip}`, 200, 86_400) : null);

async function deny(env, keys, label) {
  if (!env.DENYLIST) return null;
  for (const k of keys) if (k && (await env.DENYLIST.get(k)) !== null) return errR(410, `Gone: ${label} removed`, { "Cache-Control": NEG_CC });
  return null;
}

const modDeny = (env, m, v = "") => deny(env, [m.unescaped, m.escaped !== m.unescaped ? m.escaped : "", v && `${m.unescaped}@${v}`, v && m.escaped !== m.unescaped ? `${m.escaped}@${v}` : ""], v ? `${m.unescaped}@${v}` : m.unescaped);

function immResp(req, bytes, ct, sha, h1, cs, extra = {}) {
  const et = `"sha256:${sha}"`, hs = hdrs({ "Content-Type": ct, "Cache-Control": IMM_CC, ETag: et, "X-Ultra-Sha256": sha, "X-Ultra-Cache": cs, ...(h1 ? { "X-Ultra-DirHash": h1 } : {}), ...extra });
  if (is304(req, et)) return new Response(null, { status: 304, headers: hs });
  if (req.method === "HEAD") hs["Content-Length"] = String(bytes.byteLength);
  return new Response(req.method === "HEAD" ? null : bytes, { status: 200, headers: hs });
}

function l1Resp(req, l1) {
  const hs = new Headers(l1.headers); hs.set("X-Ultra-Cache", "HIT-L1"); hs.set("X-Ultra-Engine", "ultra-wasm");
  if (l1.status === 404 || l1.status === 410) hs.set("Cache-Control", NEG_CC);
  if (l1.status === 200 && is304(req, hs.get("ETag"))) return new Response(null, { status: 304, headers: hs });
  return new Response(req.method === "HEAD" ? null : l1.body, { status: l1.status, headers: hs });
}

const negErr = (ctx, req, res) => { const r = errR(res.status || 502, res.error || "upstream error", { ...(res.negativeCacheable ? { "Cache-Control": NEG_CC } : {}), "X-Ultra-Cache": "MISS" }); if (res.negativeCacheable) setL1(ctx, req, r); return r; };

function ingestModule(env, mod, ver, fetchImpl) {
  return sf(`ingest:${r2Pfx(mod)}@${ver}`, async () => {
    const x = wx();
    const init = [kindCh(mod), mod.escaped, mod.unescaped, mod.host || "", mod.owner || "", mod.repo || "", mod.pkg || "", mod.subpath || "", ver, new Date().toISOString(), String(Date.now()).padStart(15, "0")].join("\0");
    const ctxH = x.wasm_ingest_start(wIn(x, enc.encode(init)));
    let act = 20, gzBuf = null;
    while (act > 0) {
      if (act === 20) {
        const obj = await env.PKG_CACHE.get(JSON.parse(rStr(x, 4n, 5n)).key);
        act = Number(obj ? x.wasm_ingest_resume(ctxH, 1n, wIn(x, new Uint8Array(await obj.arrayBuffer()))) : x.wasm_ingest_resume(ctxH, 0n, 0n));
      } else if (act === 60) {
        const op = JSON.parse(rStr(x, 4n, 5n)), f = await safeFetch(op.url, { maxBytes: op.maxBytes || MAX_COMP, fetchImpl });
        gzBuf = f.ok ? f.bytes : null;
        act = Number(x.wasm_ingest_resume(ctxH, BigInt(f.ok ? 200 : (f.status || 502)), wIn(x, f.ok ? f.bytes : enc.encode(f.error || "upstream error"))));
      } else if (act === 61) {
        let u;
        try { const b = await pipeGzip(DecompressionStream, gzBuf, MAX_UNPACK); u = b ? { ok: true, bytes: b } : { ok: false, status: 413, error: "unpacked > 64 MiB" }; }
        catch { u = { ok: false, status: 422, error: "corrupt gzip" }; }
        gzBuf = null;
        act = Number(x.wasm_ingest_resume(ctxH, BigInt(u.ok ? 200 : u.status), wIn(x, u.ok ? u.bytes : enc.encode(u.error))));
      } else if (act === 62) {
        const out = await pipeGzip(CompressionStream, rBytes(x, 6n, 7n).slice(), MAX_UNPACK);
        if (out.byteLength >= 10 && out[0] === 0x1f && out[1] === 0x8b) { out.fill(0, 4, 9); out[9] = 255; }
        act = Number(x.wasm_ingest_resume(ctxH, 200n, wIn(x, out)));
      } else if (act === 21) {
        const op = JSON.parse(rStr(x, 4n, 5n));
        const ok = await putOnce(env.PKG_CACHE, op.key, rBytes(x, 6n, 7n).slice(), op.ct, op.meta || {});
        act = Number(x.wasm_ingest_resume(ctxH, ok ? 1n : 0n, 0n));
      } else return { ok: false, status: 500, error: `bad op ${act}` };
    }
    return act < 0
      ? { ok: false, status: Number(x.wasm_meta(8n)) || 502, negativeCacheable: Number(x.wasm_meta(9n)) !== 0, error: rStr(x, 2n, 3n) }
      : { ok: true, fromR2Race: Number(x.wasm_meta(10n)) !== 0, info: JSON.parse(rStr(x, 0n, 1n)) };
  });
}

async function fetchVerList(mod, fetchImpl) {
  const x = wx();
  x.wasm_resolve_list_url(wIn(x, enc.encode([kindCh(mod), mod.host || "", mod.owner || "", mod.repo || ""].join("\0"))));
  const { url, fmt } = JSON.parse(rStr(x, 0n, 1n));
  const res = await safeFetch(url, { maxBytes: 2 << 20, headers: { Accept: "application/json, text/plain" }, fetchImpl });
  if (!res.ok) return res;
  const txt = dec.decode(res.bytes);
  try {
    const vs = fmt === "plain" ? txt.split(/\r?\n/).map((s) => s.trim()).filter((v) => isValidVer(v))
      : (() => { const d = JSON.parse(txt); return !Array.isArray(d) ? [] : fmt === "gh_rel" ? d.filter((r) => !r.draft && typeof r.tag_name === "string").map((r) => r.tag_name).filter((v) => isValidVer(v, mod.kind === "std")) : d.map((t) => t?.name).filter((v) => typeof v === "string" && isValidVer(v)); })();
    return { ok: true, versions: [...new Set(vs)].sort(cmpVer) };
  } catch { return { ok: false, status: 502, error: "invalid version list JSON" }; }
}

async function serveImmutable(req, env, ctx, key, ctFb, ip, dayCap, onMiss) {
  const l1 = await getL1(req); if (l1) return (await hitRl(env, ip)) || l1Resp(req, l1);
  let obj = await env.PKG_CACHE.get(key), cs = "HIT-L2", h1Fb = "", shaFb = "";
  if (obj) { const r = await hitRl(env, ip); if (r) return r; }
  else {
    const r = await missRl(env, ip, dayCap); if (r) return r;
    const m = await onMiss(); if (!m.ok) return negErr(ctx, req, m);
    obj = await env.PKG_CACHE.get(key); if (!obj) return errR(500, "R2 commit missing");
    cs = m.fromR2Race ? "HIT-L2" : "MISS"; h1Fb = m.h1 || ""; shaFb = m.sha || "";
  }
  const b = new Uint8Array(await obj.arrayBuffer());
  const resp = immResp(req, b, obj.httpMetadata?.contentType || ctFb, obj.customMetadata?.sha256 || shaFb || sha256Hex(b), obj.customMetadata?.h1 || h1Fb, cs);
  if (resp.status === 200 && req.method === "GET") setL1(ctx, req, resp);
  return resp;
}

async function handleListOrLatest(req, env, ctx, mod, isLatest, ip, fetchImpl) {
  const dn = await modDeny(env, mod); if (dn) return dn;
  const l1 = await getL1(req); if (l1) return (await hitRl(env, ip)) || l1Resp(req, l1);
  const rlm = await missRl(env, ip, false); if (rlm) return rlm;
  const res = await sf(`list:${mod.escaped}`, () => fetchVerList(mod, fetchImpl)); if (!res.ok) return negErr(ctx, req, res);
  let r;
  if (!isLatest) {
    r = new Response(req.method === "HEAD" ? null : (res.versions.length ? res.versions.join("\n") + "\n" : ""), { status: 200, headers: hdrs({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": MUT_CC, "X-Ultra-Cache": "MISS" }) });
  } else {
    if (!res.versions.length) { const nf = errR(404, "no versions found", { "Cache-Control": NEG_CC, "X-Ultra-Cache": "MISS" }); setL1(ctx, req, nf); return nf; }
    const st = res.versions.filter((v) => !v.includes("-")), ver = st.length ? st[st.length - 1] : res.versions[res.versions.length - 1];
    const vdn = await modDeny(env, mod, ver); if (vdn) return vdn;
    const ing = await ingestModule(env, mod, ver, fetchImpl); if (!ing.ok) return errR(ing.status || 502, ing.error || "ingest failed");
    const body = JSON.stringify({ version: ing.info.version, time: ing.info.time, h1: ing.info.h1, tar_sha256: ing.info.tar_sha256 }) + "\n";
    r = new Response(req.method === "HEAD" ? null : body, { status: 200, headers: hdrs({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": MUT_CC, "X-Ultra-DirHash": ing.info.h1, "X-Ultra-Sha256": ing.info.tar_sha256, "X-Ultra-Cache": "MISS" }) });
  }
  if (req.method === "GET") setL1(ctx, req, r);
  return r;
}

const blobModDeny = (env, m, v) => (m ? deny(env, [m, v && `${m}@${v}`], `blob for '${m}'`) : null);

async function handleBlob(req, env, ctx, sha, ip) {
  const dn = await deny(env, [`sha256:${sha}`], `blob sha256:${sha}`); if (dn) return dn;
  const l1 = await getL1(req);
  if (l1) return (await blobModDeny(env, l1.headers.get("X-Ultra-Module") || "", l1.headers.get("X-Ultra-Version") || "")) || (await hitRl(env, ip)) || l1Resp(req, l1);
  const r = await hitRl(env, ip); if (r) return r;
  const obj = await env.PKG_CACHE.get(`blobs/sha256/${sha}`);
  if (!obj) { const nf = errR(404, "blob not found", { "Cache-Control": NEG_CC, "X-Ultra-Cache": "MISS" }); setL1(ctx, req, nf); return nf; }
  const m = obj.customMetadata?.mod || "", v = obj.customMetadata?.version || "", mdn = await blobModDeny(env, m, v);
  if (mdn) return mdn;
  const resp = immResp(req, new Uint8Array(await obj.arrayBuffer()), "application/octet-stream", sha, obj.customMetadata?.h1 || "", "HIT-L2", m ? { "X-Ultra-Module": m, ...(v ? { "X-Ultra-Version": v } : {}) } : {});
  if (resp.status === 200 && req.method === "GET") setL1(ctx, req, resp);
  return resp;
}

async function handleIndex(req, env, ip) {
  const r = await hitRl(env, ip); if (r) return r;
  const u = new URL(req.url), sr = u.searchParams.get("since") || "", lr = u.searchParams.get("limit");
  const sinceMs = sr ? Date.parse(sr) : 0, lim = lr !== null && lr !== "" ? +lr : 100;
  if (sr && !Number.isFinite(sinceMs)) return errR(400, "invalid 'since'");
  if (!Number.isInteger(lim) || lim < 1 || lim > 2000) return errR(400, "invalid 'limit'");
  const lines = [];
  for (const it of (await env.PKG_CACHE.list({ prefix: "index/", limit: 1000 })).objects) {
    if (lines.length >= lim) break;
    const ts = parseInt(it.key.slice(6, 21), 10); if (Number.isFinite(ts) && sinceMs > 0 && ts < sinceMs) continue;
    const o = await env.PKG_CACHE.get(it.key), t = o ? (await o.text()).trim() : ""; if (!t) continue;
    if (sinceMs > 0) { try { if (Date.parse(JSON.parse(t).timestamp) < sinceMs) continue; } catch { continue; } }
    lines.push(t);
  }
  return new Response(req.method === "HEAD" ? null : (lines.length ? lines.join("\n") + "\n" : ""), { status: 200, headers: hdrs({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": NEG_CC, "X-Ultra-Cache": "HIT-L2" }) });
}

export async function handleRequest(req, env, ctx, { fetchImpl = fetch } = {}) {
  if (req.method !== "GET" && req.method !== "HEAD") return errR(405, "Method Not Allowed", { Allow: "GET, HEAD" });
  const rt = parseRoute(new URL(req.url).pathname);
  if (rt.kind === "bad-request") return errR(400, `Bad Request: ${rt.error}`);
  if (rt.kind === "not-found") return errR(404, "Not Found");
  const ip = clientIp(req);
  if (rt.kind === "artifact") {
    const dn = await modDeny(env, rt.mod, rt.version); if (dn) return dn;
    return serveImmutable(req, env, ctx, `${r2Pfx(rt.mod)}/@v/${rt.version}.${rt.ext}`, ctFor(rt.ext), ip, true, async () => {
      const ing = await ingestModule(env, rt.mod, rt.version, fetchImpl);
      return ing.ok ? { ok: true, fromR2Race: ing.fromR2Race, h1: ing.info?.h1 || "" } : ing;
    });
  }
  if (rt.kind === "release") {
    const ct = ctFor(rt.asset), key = `releases/${rt.version}/${rt.asset}`;
    return serveImmutable(req, env, ctx, key, ct, ip, false, () => sf(`rel:${rt.version}/${rt.asset}`, async () => {
      const res = await safeFetch(`https://github.com/leostera/ultralang/releases/download/${rt.version}/${rt.asset}`, { maxBytes: MAX_COMP, fetchImpl });
      if (!res.ok) return res;
      const sha = sha256Hex(res.bytes);
      await putOnce(env.PKG_CACHE, `blobs/sha256/${sha}`, res.bytes, "application/octet-stream", { sha256: sha });
      return { ok: true, fromR2Race: !(await putOnce(env.PKG_CACHE, key, res.bytes, ct, { sha256: sha })), sha };
    }));
  }
  if (rt.kind === "list" || rt.kind === "latest") return handleListOrLatest(req, env, ctx, rt.mod, rt.kind === "latest", ip, fetchImpl);
  if (rt.kind === "blob") return handleBlob(req, env, ctx, rt.sha256, ip);
  if (rt.kind === "index") return handleIndex(req, env, ip);
  return errR(404, "Not Found");
}

export default { fetch(req, env, ctx) { return handleRequest(req, env, ctx); } };
