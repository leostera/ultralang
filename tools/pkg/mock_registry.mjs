#!/usr/bin/env node
// Local mock RFD0039 package proxy + optional direct GitHub origin + fault injector.
// Pure Node built-ins only (zero external npm packages, zero ULTRA_* env vars).
//
// CLI usage:
//   node tools/pkg/mock_registry.mjs --fixtures tools/pkg/fixtures --port 0 --print-ready
//   node tools/pkg/mock_registry.mjs --fixtures tools/pkg/fixtures --tls --port 0 --print-ready
//   node tools/pkg/mock_registry.mjs --fixtures tools/pkg/fixtures --fail-503 --fail-count 2
//   node tools/pkg/mock_registry.mjs --fixtures tools/pkg/fixtures --corrupt-blob
//   node tools/pkg/mock_registry.mjs --fixtures tools/pkg/fixtures --redirect-to-http http://127.0.0.1:9/evil.tar.gz
//   node tools/pkg/mock_registry.mjs --fixtures tools/pkg/fixtures --hang 5000

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildAttackPackages,
  buildModuleTarGz,
  collectDirFiles,
  compareVersions,
  computeDirHashH1,
  escapeModulePath,
  sha256Hex,
  unescapeModulePath,
  validateModulePath,
  validateVersion,
} from "./archive.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FIXTURES_DIR = path.join(HERE, "fixtures");

// Discover all <mod>@<ver> directories under fixturesDir (recursively, stopping at @-named dirs).
export function loadFixtures(fixturesDir, { includeAttacks = true } = {}) {
  const modules = new Map(); // modPath -> Map(version -> pkgRecord)
  const blobs = new Map(); // sha256Hex -> { tarGz, h1, mod, version }
  const indexEntries = [];

  function registerPkg(pkg) {
    if (!modules.has(pkg.mod)) modules.set(pkg.mod, new Map());
    modules.get(pkg.mod).set(pkg.version, pkg);
    blobs.set(pkg.tarSha256, {
      tarGz: pkg.tarGz,
      h1: pkg.h1,
      mod: pkg.mod,
      version: pkg.version,
    });
    indexEntries.push({
      path: pkg.mod,
      version: pkg.version,
      h1: pkg.h1,
      timestamp: pkg.time,
    });
  }

  function scan(absDir, relPrefix) {
    if (!fs.existsSync(absDir)) return;
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")));
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const atIdx = ent.name.lastIndexOf("@");
      if (atIdx > 0) {
        const modSeg = ent.name.slice(0, atIdx);
        const version = ent.name.slice(atIdx + 1);
        const rawMod = relPrefix ? `${relPrefix}/${modSeg}` : modSeg;
        const files = collectDirFiles(abs);
        const manifestFile = files.find((f) => f.relPath === "ultra.json");
        let mod = rawMod.includes("!") ? (unescapeModulePath(rawMod) ?? rawMod) : rawMod;
        if (manifestFile) {
          try {
            const parsed = JSON.parse(manifestFile.content.toString("utf8"));
            if (typeof parsed.name === "string" && parsed.name.length > 0) {
              mod = parsed.name;
            }
          } catch {
            // Keep directory-derived module name if fixture manifest is intentionally malformed
          }
        }
        if (!validateModulePath(mod) || !validateVersion(version)) continue;

        const manifestJson = manifestFile
          ? manifestFile.content
          : Buffer.from(JSON.stringify({ name: mod, version, requires: {} }, null, 2) + "\n", "utf8");
        const h1 = computeDirHashH1(files);
        const tarGz = buildModuleTarGz(files, `${mod}@${version}`);
        const tarSha256 = sha256Hex(tarGz);
        const repoName = mod.split("/").pop();
        const ghTarGz = buildModuleTarGz(files, `${repoName}-${version}`);
        const commit = sha256Hex(Buffer.from(`${mod}@${version}`, "utf8")).slice(0, 40);
        registerPkg({
          mod,
          version,
          files,
          manifestJson,
          tarGz,
          ghTarGz,
          tarSha256,
          h1,
          commit,
          time: "2026-12-25T00:00:00Z",
          origin: mod === "std" || mod.startsWith("ultralang/") ? "first-party" : `https://${mod}`,
        });
      } else {
        scan(abs, rel);
      }
    }
  }

  scan(fixturesDir, "");

  if (includeAttacks) {
    for (const atk of buildAttackPackages()) {
      registerPkg({
        ...atk,
        files: [],
        ghTarGz: atk.tarGz,
        commit: sha256Hex(Buffer.from(`${atk.mod}@${atk.version}`, "utf8")).slice(0, 40),
        time: "2026-12-25T00:00:01Z",
        origin: `https://${atk.mod}`,
      });
    }
  }

  indexEntries.sort((a, b) => {
    const t = a.timestamp.localeCompare(b.timestamp);
    if (t !== 0) return t;
    const p = a.path.localeCompare(b.path);
    if (p !== 0) return p;
    return compareVersions(a.version, b.version);
  });

  return { modules, blobs, indexEntries };
}

// Generate ephemeral self-signed test CA + localhost/127.0.0.1 leaf certificate via openssl.
function generateEphemeralTlsCerts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-mock-tls-"));
  const caKey = path.join(dir, "ca.key");
  const caPem = path.join(dir, "ca.pem");
  const leafKey = path.join(dir, "leaf.key");
  const leafCsr = path.join(dir, "leaf.csr");
  const leafPem = path.join(dir, "leaf.pem");
  const extCfg = path.join(dir, "ext.cnf");

  fs.writeFileSync(
    extCfg,
    [
      "[v3_ca]",
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign,cRLSign",
      "[v3_leaf]",
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "",
    ].join("\n"),
    "utf8"
  );

  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", caKey, "-out", caPem, "-days", "2",
    "-subj", "/CN=UltraLang Mock Test CA",
    "-config", extCfg, "-extensions", "v3_ca",
  ], { stdio: "pipe" });

  execFileSync("openssl", [
    "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", leafKey, "-out", leafCsr,
    "-subj", "/CN=127.0.0.1",
  ], { stdio: "pipe" });

  execFileSync("openssl", [
    "x509", "-req", "-in", leafCsr, "-CA", caPem, "-CAkey", caKey,
    "-CAcreateserial", "-out", leafPem, "-days", "2",
    "-extfile", extCfg, "-extensions", "v3_leaf",
  ], { stdio: "pipe" });

  return {
    dir,
    caPath: caPem,
    ca: fs.readFileSync(caPem),
    key: fs.readFileSync(leafKey),
    cert: fs.readFileSync(leafPem),
  };
}

function sendResponse(req, res, status, headers, body, logEntry) {
  const fullHeaders = {
    "X-Content-Type-Options": "nosniff",
    ...headers,
  };
  const buf = body === undefined || body === null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  if (!("Content-Length" in fullHeaders) && status !== 304) {
    fullHeaders["Content-Length"] = String(buf.length);
  }
  logEntry.status = status;
  res.writeHead(status, fullHeaders);
  if (req.method === "HEAD" || status === 304) {
    res.end();
  } else {
    res.end(buf);
  }
}

export async function startMockRegistry(options = {}) {
  const fixturesDir = options.fixturesDir ?? DEFAULT_FIXTURES_DIR;
  const port = options.port ?? 0;
  const host = options.host ?? "127.0.0.1";
  const tls = Boolean(options.tls);
  const tls12Only = Boolean(options.tls12Only);
  const githubOrigin = Boolean(options.githubOrigin);
  const includeAttacks = options.includeAttacks !== false;
  const logFile = options.logFile ?? null;

  const store = loadFixtures(fixturesDir, { includeAttacks });
  const requests = [];
  const activeTimers = new Set();

  let faults = {
    failStatus: options.failStatus ?? null,
    failCount: options.failCount ?? Infinity,
    failMatch: options.failMatch ?? "",
    corruptBlob: Boolean(options.corruptBlob),
    corruptDirhash: Boolean(options.corruptDirhash),
    redirectToHttp: options.redirectToHttp ?? null,
    hangMs: options.hangMs ?? 0,
  };
  let failTriggered = 0;

  function recordRequest(entry) {
    requests.push(entry);
    if (logFile) {
      fs.appendFileSync(logFile, JSON.stringify(entry) + "\n", "utf8");
    }
  }

  function handler(req, res) {
    const parsedUrl = new URL(req.url || "/", `http://${host}`);
    const pathname = parsedUrl.pathname;
    const logEntry = {
      ts: new Date().toISOString(),
      method: req.method || "GET",
      url: req.url || "/",
      pathname,
      status: 0,
    };

    // Loopback control endpoints (never fault-injected)
    if (pathname === "/__requests" && req.method === "GET") {
      sendResponse(req, res, 200, { "Content-Type": "application/json" }, JSON.stringify(requests, null, 2), logEntry);
      return;
    }
    if (pathname === "/__reset" && req.method === "POST") {
      requests.length = 0;
      failTriggered = 0;
      sendResponse(req, res, 200, { "Content-Type": "application/json" }, '{"ok":true}', logEntry);
      return;
    }

    res.on("finish", () => recordRequest(logEntry));

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendResponse(req, res, 405, { "Content-Type": "text/plain" }, "method not allowed\n", logEntry);
      return;
    }

    // Reject path traversal in raw request URL immediately
    if (pathname.includes("..") || pathname.includes("\\")) {
      sendResponse(req, res, 400, { "Content-Type": "text/plain" }, "bad path\n", logEntry);
      return;
    }

    // Fault injection: --hang
    if (faults.hangMs > 0 && (!faults.failMatch || pathname.includes(faults.failMatch))) {
      const t = setTimeout(() => {
        activeTimers.delete(t);
        if (!res.writableEnded) {
          sendResponse(req, res, 504, { "Content-Type": "text/plain" }, "mock hang timeout\n", logEntry);
        }
      }, faults.hangMs);
      t.unref?.();
      activeTimers.add(t);
      return;
    }

    // Fault injection: --redirect-to-http
    if (faults.redirectToHttp && (!faults.failMatch || pathname.includes(faults.failMatch))) {
      sendResponse(
        req,
        res,
        302,
        { Location: faults.redirectToHttp, "Content-Type": "text/plain" },
        "redirecting\n",
        logEntry
      );
      return;
    }

    // Fault injection: --fail-<n>
    if (
      faults.failStatus &&
      failTriggered < faults.failCount &&
      (!faults.failMatch || pathname.includes(faults.failMatch))
    ) {
      failTriggered++;
      sendResponse(
        req,
        res,
        faults.failStatus,
        { "Content-Type": "text/plain" },
        `injected failure ${faults.failStatus}\n`,
        logEntry
      );
      return;
    }

    // Optional Mock Direct GitHub Origin routes (for proxy-down -> direct fallback tests)
    if (githubOrigin) {
      const tagsMatch = /^\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/tags$/.exec(pathname);
      if (tagsMatch) {
        const mod = `github.com/${tagsMatch[1]}/${tagsMatch[2]}`;
        const vers = store.modules.get(mod);
        if (!vers) {
          sendResponse(req, res, 404, { "Content-Type": "application/json" }, '{"message":"Not Found"}', logEntry);
          return;
        }
        const arr = [...vers.values()]
          .sort((a, b) => compareVersions(b.version, a.version))
          .map((p) => ({ name: p.version, commit: { sha: p.commit } }));
        sendResponse(req, res, 200, { "Content-Type": "application/json" }, JSON.stringify(arr), logEntry);
        return;
      }

      const tarMatch = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/tar\.gz\/(?:refs\/tags\/)?([A-Za-z0-9._-]+)$/.exec(pathname);
      if (tarMatch) {
        const mod = `github.com/${tarMatch[1]}/${tarMatch[2]}`;
        const ref = tarMatch[3];
        const vers = store.modules.get(mod);
        if (!vers) {
          sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "not found\n", logEntry);
          return;
        }
        let pkg = vers.get(ref);
        if (!pkg) {
          for (const p of vers.values()) {
            if (p.commit.startsWith(ref)) {
              pkg = p;
              break;
            }
          }
        }
        if (!pkg) {
          sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "ref not found\n", logEntry);
          return;
        }
        sendResponse(
          req,
          res,
          200,
          { "Content-Type": "application/gzip", "Cache-Control": "public, max-age=300" },
          pkg.ghTarGz,
          logEntry
        );
        return;
      }
    }

    // RFD0039 Proxy routes: /pkg/...
    if (!pathname.startsWith("/pkg/")) {
      sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "not found\n", logEntry);
      return;
    }

    const sub = pathname.slice("/pkg/".length);

    // 1. GET /pkg/index?since=<RFC3339>&limit=<N>
    if (sub === "index") {
      const since = parsedUrl.searchParams.get("since") || "";
      const limitParam = parsedUrl.searchParams.get("limit");
      const limit = limitParam ? Math.max(0, Math.min(2000, Number(limitParam) || 0)) : 2000;
      let items = store.indexEntries;
      if (since) items = items.filter((e) => e.timestamp > since);
      items = items.slice(0, limit);
      const body = items.map((e) => JSON.stringify(e)).join("\n") + (items.length ? "\n" : "");
      sendResponse(
        req,
        res,
        200,
        { "Content-Type": "application/x-ndjson", "Cache-Control": "public, max-age=60" },
        body,
        logEntry
      );
      return;
    }

    // 2. GET /pkg/blobs/sha256/<64-hex>
    if (sub.startsWith("blobs/sha256/")) {
      const hex = sub.slice("blobs/sha256/".length);
      if (!/^[0-9a-f]{64}$/.test(hex)) {
        sendResponse(req, res, 400, { "Content-Type": "text/plain" }, "invalid sha256 hex\n", logEntry);
        return;
      }
      const blob = store.blobs.get(hex);
      if (!blob) {
        sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "blob not found\n", logEntry);
        return;
      }
      const etag = `"sha256:${hex}"`;
      if (req.headers["if-none-match"] === etag) {
        sendResponse(
          req,
          res,
          304,
          { ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" },
          null,
          logEntry
        );
        return;
      }
      let body = blob.tarGz;
      if (faults.corruptBlob) {
        body = Buffer.from(blob.tarGz);
        body[body.length - 1] ^= 0xff;
      }
      const dirHash = faults.corruptDirhash ? "h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" : blob.h1;
      sendResponse(
        req,
        res,
        200,
        {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: etag,
          "X-Ultra-DirHash": dirHash,
          "X-Ultra-Sha256": hex,
        },
        body,
        logEntry
      );
      return;
    }

    // 3. GET /pkg/<escaped-mod>/@latest
    if (sub.endsWith("/@latest")) {
      const escapedMod = sub.slice(0, -("/@latest".length));
      const mod = unescapeModulePath(escapedMod);
      if (!mod || !validateModulePath(mod)) {
        sendResponse(req, res, 400, { "Content-Type": "text/plain" }, "invalid module path\n", logEntry);
        return;
      }
      const vers = store.modules.get(mod);
      if (!vers || vers.size === 0) {
        sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "module not found\n", logEntry);
        return;
      }
      const sorted = [...vers.values()].sort((a, b) => compareVersions(a.version, b.version));
      const nonPre = sorted.filter((p) => !p.version.includes("-"));
      const best = nonPre.length ? nonPre[nonPre.length - 1] : sorted[sorted.length - 1];
      const payload = JSON.stringify({
        version: best.version,
        time: best.time,
        h1: best.h1,
        tar_sha256: best.tarSha256,
      });
      sendResponse(
        req,
        res,
        200,
        {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
        },
        payload,
        logEntry
      );
      return;
    }

    // 4. GET /pkg/<escaped-mod>/@v/<item>
    const vSplit = sub.indexOf("/@v/");
    if (vSplit <= 0) {
      sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "not found\n", logEntry);
      return;
    }
    const escapedMod = sub.slice(0, vSplit);
    const item = sub.slice(vSplit + "/@v/".length);
    const mod = unescapeModulePath(escapedMod);
    if (!mod || !validateModulePath(mod)) {
      sendResponse(req, res, 400, { "Content-Type": "text/plain" }, "invalid module path\n", logEntry);
      return;
    }
    const vers = store.modules.get(mod);
    if (!vers) {
      sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "module not found\n", logEntry);
      return;
    }

    // /@v/list
    if (item === "list") {
      const list = [...vers.keys()].sort(compareVersions).join("\n") + "\n";
      sendResponse(
        req,
        res,
        200,
        {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
        },
        list,
        logEntry
      );
      return;
    }

    // /@v/<ver>.info | <ver>.ultra.json | <ver>.tar.gz
    let ver = "";
    let kind = "";
    if (item.endsWith(".ultra.json")) {
      ver = item.slice(0, -".ultra.json".length);
      kind = "ultra.json";
    } else if (item.endsWith(".info")) {
      ver = item.slice(0, -".info".length);
      kind = "info";
    } else if (item.endsWith(".tar.gz")) {
      ver = item.slice(0, -".tar.gz".length);
      kind = "tar.gz";
    } else {
      sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "unknown version asset\n", logEntry);
      return;
    }

    if (!validateVersion(ver)) {
      sendResponse(req, res, 400, { "Content-Type": "text/plain" }, "invalid version\n", logEntry);
      return;
    }
    const pkg = vers.get(ver);
    if (!pkg) {
      sendResponse(req, res, 404, { "Content-Type": "text/plain" }, "version not found\n", logEntry);
      return;
    }

    if (kind === "info") {
      const infoBuf = Buffer.from(
        JSON.stringify({
          version: pkg.version,
          time: pkg.time,
          h1: pkg.h1,
          tar_sha256: pkg.tarSha256,
          origin: pkg.origin,
          commit: pkg.commit,
        }),
        "utf8"
      );
      const etag = `"sha256:${sha256Hex(infoBuf)}"`;
      if (req.headers["if-none-match"] === etag) {
        sendResponse(req, res, 304, { ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" }, null, logEntry);
        return;
      }
      sendResponse(
        req,
        res,
        200,
        {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: etag,
        },
        infoBuf,
        logEntry
      );
      return;
    }

    if (kind === "ultra.json") {
      const etag = `"sha256:${sha256Hex(pkg.manifestJson)}"`;
      if (req.headers["if-none-match"] === etag) {
        sendResponse(req, res, 304, { ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" }, null, logEntry);
        return;
      }
      sendResponse(
        req,
        res,
        200,
        {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: etag,
        },
        pkg.manifestJson,
        logEntry
      );
      return;
    }

    if (kind === "tar.gz") {
      const etag = `"sha256:${pkg.tarSha256}"`;
      if (req.headers["if-none-match"] === etag) {
        sendResponse(req, res, 304, { ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" }, null, logEntry);
        return;
      }
      let body = pkg.tarGz;
      if (faults.corruptBlob) {
        body = Buffer.from(pkg.tarGz);
        body[body.length - 1] ^= 0xff;
      }
      const dirHash = faults.corruptDirhash ? "h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" : pkg.h1;
      sendResponse(
        req,
        res,
        200,
        {
          "Content-Type": "application/gzip",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: etag,
          "X-Ultra-DirHash": dirHash,
          "X-Ultra-Sha256": pkg.tarSha256,
        },
        body,
        logEntry
      );
      return;
    }
  }

  let tlsInfo = null;
  let server;
  if (tls) {
    tlsInfo = generateEphemeralTlsCerts();
    server = https.createServer(
      {
        key: tlsInfo.key,
        cert: tlsInfo.cert,
        minVersion: tls12Only ? "TLSv1.2" : "TLSv1.3",
        maxVersion: tls12Only ? "TLSv1.2" : "TLSv1.3",
      },
      handler
    );
  } else {
    server = http.createServer(handler);
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const scheme = tls ? "https" : "http";
  const baseUrl = `${scheme}://${host}:${actualPort}`;

  return {
    server,
    scheme,
    host,
    port: actualPort,
    baseUrl,
    proxyUrl: `${baseUrl}/pkg`,
    caPath: tlsInfo?.caPath ?? null,
    caPem: tlsInfo?.ca ?? null,
    store,
    escapeModulePath,
    getRequests: () => [...requests],
    reset: () => {
      requests.length = 0;
      failTriggered = 0;
    },
    setFaults: (next) => {
      faults = {
        failStatus: null,
        failCount: Infinity,
        failMatch: "",
        corruptBlob: false,
        corruptDirhash: false,
        redirectToHttp: null,
        hangMs: 0,
        ...next,
      };
      failTriggered = 0;
    },
    close: async () => {
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      await new Promise((resolve) => server.close(resolve));
      if (tlsInfo?.dir) {
        fs.rmSync(tlsInfo.dir, { recursive: true, force: true });
      }
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    fixturesDir: DEFAULT_FIXTURES_DIR,
    port: 0,
    host: "127.0.0.1",
    tls: false,
    tls12Only: false,
    githubOrigin: false,
    includeAttacks: true,
    failStatus: null,
    failCount: Infinity,
    failMatch: "",
    corruptBlob: false,
    corruptDirhash: false,
    redirectToHttp: null,
    hangMs: 0,
    logFile: null,
    printReady: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fixtures" && i + 1 < argv.length) opts.fixturesDir = path.resolve(argv[++i]);
    else if (a === "--port" && i + 1 < argv.length) opts.port = Number(argv[++i]);
    else if (a === "--host" && i + 1 < argv.length) opts.host = argv[++i];
    else if (a === "--tls") opts.tls = true;
    else if (a === "--tls12-only") {
      opts.tls = true;
      opts.tls12Only = true;
    } else if (a === "--github-origin") opts.githubOrigin = true;
    else if (a === "--no-attacks") opts.includeAttacks = false;
    else if (/^--fail-([0-9]{3})$/.test(a)) opts.failStatus = Number(a.slice("--fail-".length));
    else if (a === "--fail-count" && i + 1 < argv.length) opts.failCount = Number(argv[++i]);
    else if (a === "--fail-match" && i + 1 < argv.length) opts.failMatch = argv[++i];
    else if (a === "--corrupt-blob") opts.corruptBlob = true;
    else if (a === "--corrupt-dirhash") opts.corruptDirhash = true;
    else if (a === "--redirect-to-http" && i + 1 < argv.length) opts.redirectToHttp = argv[++i];
    else if (a === "--hang") {
      const nxt = argv[i + 1];
      if (nxt && /^[0-9]+$/.test(nxt)) {
        opts.hangMs = Number(argv[++i]);
      } else {
        opts.hangMs = 60000;
      }
    } else if (a === "--log-file" && i + 1 < argv.length) opts.logFile = path.resolve(argv[++i]);
    else if (a === "--print-ready") opts.printReady = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: node tools/pkg/mock_registry.mjs [options]",
          "  --fixtures <dir>         Fixture directory (default: tools/pkg/fixtures)",
          "  --host <addr>            Bind host (default: 127.0.0.1)",
          "  --port <n>               Bind port (default: 0 = ephemeral)",
          "  --tls                    Serve HTTPS (TLS 1.3) with ephemeral test CA",
          "  --tls12-only             Serve HTTPS locked to TLS 1.2 (for negative tests)",
          "  --github-origin          Also serve mock GitHub tags/tar.gz endpoints",
          "  --no-attacks             Disable synthetic traversal/symlink/huge attack fixtures",
          "  --fail-<n>               Fault inject HTTP status <n> (e.g. --fail-503)",
          "  --fail-count <k>         Fail first <k> matching requests then recover",
          "  --fail-match <substr>    Limit fault injection to paths containing <substr>",
          "  --corrupt-blob           Flip 1 byte of .tar.gz / blob responses (keep headers)",
          "  --corrupt-dirhash        Forge X-Ultra-DirHash header on archive responses",
          "  --redirect-to-http <url> Emit 302 redirect to <url>",
          "  --hang [ms]              Stall matching requests for [ms] (default 60000)",
          "  --log-file <path>        Append NDJSON request log to <path>",
          "  --print-ready            Print single-line JSON readiness info on stdout",
        ].join("\n")
      );
      process.exit(0);
    } else {
      console.error(`mock_registry: unknown flag: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const reg = await startMockRegistry(opts);
  const readyInfo = {
    url: reg.baseUrl,
    proxyUrl: reg.proxyUrl,
    port: reg.port,
    caPath: reg.caPath,
    modules: reg.store.modules.size,
    blobs: reg.store.blobs.size,
  };
  if (opts.printReady) {
    console.log(JSON.stringify(readyInfo));
  } else {
    console.log(`mock_registry listening at ${reg.proxyUrl} (modules=${readyInfo.modules}, blobs=${readyInfo.blobs})`);
    if (reg.caPath) console.log(`mock_registry test CA: ${reg.caPath}`);
  }
  const shutdown = async () => {
    await reg.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
