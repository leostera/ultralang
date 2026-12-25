#!/usr/bin/env node
// Pure-Ultra TLS 1.3 + HTTP/1.1 end-to-end test & benchmark harness (Track T3, RFD0039).
// Spins up local OpenSSL-backed TLS 1.3 & HTTP/1.1 servers on ephemeral ports to verify:
//   - AES-128-GCM (0x1301) with ECDSA P-256 & RSA-2048 chains
//   - ChaCha20-Poly1305 (0x1303)
//   - Rejections: untrusted CA, expired cert, wrong hostname
//   - HTTP/1.1: 301/302/307 redirects, >5 redirect loop cap, HTTPS->HTTP downgrade block,
//     cross-host redirect block, chunked encoding + streaming SHA-256, max_body_bytes cap, timeout
//   - 4 MiB TLS 1.3 streaming throughput (AES-GCM & ChaCha20)
//   - Optional `--live`: live GETs to `https://ultra.leostera.dev/` and `https://codeload.github.com/...`

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

const args = process.argv.slice(2);
let clientBin = "";
let runLive = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--client" && i + 1 < args.length) {
    clientBin = args[++i];
  } else if (args[i] === "--live") {
    runLive = true;
  }
}
if (!clientBin) {
  console.error("usage: run_e2e.mjs --client <compiled_e2e_client> [--live]");
  process.exit(2);
}

function sh(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: "utf8", ...opts });
}

function parseKv(stdout) {
  const out = {};
  for (const line of stdout.trim().split("\n")) {
    if (line.startsWith("body_head=")) {
      out.body_head = line.slice("body_head=".length);
      continue;
    }
    for (const tok of line.trim().split(/\s+/)) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        const k = tok.slice(0, eq);
        const v = tok.slice(eq + 1);
        out[k] = /^-?\d+$/.test(v) ? Number(v) : v;
      }
    }
  }
  return out;
}

async function runClient(url, extraArgs = []) {
  const { stdout } = await execFileAsync(clientBin, [url, ...extraArgs], { encoding: "utf8", timeout: 30000 });
  return parseKv(stdout);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-tls13-e2e-"));

function genCerts() {
  const caKey = path.join(tmpDir, "ca.key");
  const caCert = path.join(tmpDir, "ca.pem");
  sh("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", caKey, "-out", caCert, "-days", "365",
    "-subj", "/CN=UltraTestRootCA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ], { stdio: "pipe" });

  // Helper to sign leaf cert
  function signLeaf(name, keyArgs, san, days = "30", caK = caKey, caC = caCert) {
    const key = path.join(tmpDir, `${name}.key`);
    const csr = path.join(tmpDir, `${name}.csr`);
    const cert = path.join(tmpDir, `${name}.pem`);
    const ext = path.join(tmpDir, `${name}.ext`);
    fs.writeFileSync(
      ext,
      `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`
    );
    sh("openssl", ["req", "-new", "-newkey", ...keyArgs, "-nodes", "-keyout", key, "-out", csr, "-subj", `/CN=${name}`], { stdio: "pipe" });
    sh("openssl", ["x509", "-req", "-in", csr, "-CA", caC, "-CAkey", caK, "-CAcreateserial", "-out", cert, "-days", days, "-sha256", "-extfile", ext], { stdio: "pipe" });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  }

  // 1. Valid ECDSA P-256 leaf for localhost / 127.0.0.1
  const validEc = signLeaf("valid-ec", ["ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"], "DNS:localhost,IP:127.0.0.1");
  // 2. Valid RSA-2048 leaf for localhost / 127.0.0.1
  const validRsa = signLeaf("valid-rsa", ["rsa:2048"], "DNS:localhost,IP:127.0.0.1");
  // 3. Wrong hostname leaf (signed by valid CA, SAN only wrong.example.com)
  const wrongHost = signLeaf("wrong-host", ["ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"], "DNS:wrong.example.com");
  // 4. Untrusted self-signed leaf (NOT signed by caCert)
  const untrustedKey = path.join(tmpDir, "untrusted.key");
  const untrustedCert = path.join(tmpDir, "untrusted.pem");
  sh("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", untrustedKey, "-out", untrustedCert, "-days", "30",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { stdio: "pipe" });
  const untrusted = { key: fs.readFileSync(untrustedKey), cert: fs.readFileSync(untrustedCert) };

  // 5. Expired leaf (valid only for 1 day, checked with `--now` = now + 10 days)
  const shortLived = signLeaf("short-lived", ["ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"], "DNS:localhost,IP:127.0.0.1", "1");

  return { caCert, validEc, validRsa, wrongHost, untrusted, shortLived };
}

// Deterministic 4 MiB payload for throughput + streaming SHA-256 benchmark
const BIG_SIZE = 4 * 1024 * 1024;
const bigBuf = Buffer.allocUnsafe(BIG_SIZE);
for (let i = 0; i < BIG_SIZE; i++) bigBuf[i] = (i * 131 + 17) & 0xff;
const bigSha = crypto.createHash("sha256").update(bigBuf).digest("hex");

const chunkParts = ["Hello ", "from ", "UltraLang ", "pure-TLS-1.3 ", "chunked ", "HTTP/1.1!"];
const chunkFull = Buffer.from(chunkParts.join(""));
const chunkSha = crypto.createHash("sha256").update(chunkFull).digest("hex");

function makeHandler(plainPortRef) {
  return (req, res) => {
    if (req.url === "/ok") {
      const body = "ultra-tls13-ok";
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    } else if (req.url === "/redir/1") {
      res.writeHead(301, { Location: "/redir/2" });
      res.end();
    } else if (req.url === "/redir/2") {
      res.writeHead(302, { Location: "/redir/3" });
      res.end();
    } else if (req.url === "/redir/3") {
      res.writeHead(307, { Location: "/ok" });
      res.end();
    } else if (req.url === "/redir/loop") {
      res.writeHead(302, { Location: "/redir/loop" });
      res.end();
    } else if (req.url === "/redir/downgrade") {
      res.writeHead(302, { Location: `http://localhost:${plainPortRef.port}/ok` });
      res.end();
    } else if (req.url === "/redir/xhost") {
      res.writeHead(302, { Location: "https://example.com/ok" });
      res.end();
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "Content-Type": "text/plain", "Transfer-Encoding": "chunked" });
      for (const p of chunkParts) res.write(p);
      res.end();
    } else if (req.url === "/big") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": BIG_SIZE });
      res.end(bigBuf);
    } else if (req.url === "/stall") {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": 100 });
      res.write("partial");
      // Intentionally never finish; client must time out cleanly
      setTimeout(() => { try { res.end(); } catch {} }, 5000);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  };
}

function listen(srv) {
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv.address().port)));
}

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  PASS ${name} (${detail})`);
  } else {
    failed++;
    console.error(`  FAIL ${name} (${detail})`);
  }
}

async function main() {
  const certs = genCerts();
  const nowUnix = Math.floor(Date.now() / 1000) + 60;
  const plainPortRef = { port: 0 };
  const handler = makeHandler(plainPortRef);

  const srvPlain = http.createServer(handler);
  const srvAesEc = https.createServer({
    key: certs.validEc.key, cert: certs.validEc.cert,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
    ciphers: "TLS_AES_128_GCM_SHA256",
  }, handler);
  const srvAesRsa = https.createServer({
    key: certs.validRsa.key, cert: certs.validRsa.cert,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
    ciphers: "TLS_AES_128_GCM_SHA256",
  }, handler);
  const srvChacha = https.createServer({
    key: certs.validEc.key, cert: certs.validEc.cert,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
    ciphers: "TLS_CHACHA20_POLY1305_SHA256",
  }, handler);
  const srvUntrusted = https.createServer({
    key: certs.untrusted.key, cert: certs.untrusted.cert,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
  }, handler);
  const srvWrongHost = https.createServer({
    key: certs.wrongHost.key, cert: certs.wrongHost.cert,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
  }, handler);
  const srvShort = https.createServer({
    key: certs.shortLived.key, cert: certs.shortLived.cert,
    minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
  }, handler);

  const pPlain = await listen(srvPlain);
  plainPortRef.port = pPlain;
  const pAesEc = await listen(srvAesEc);
  const pAesRsa = await listen(srvAesRsa);
  const pChacha = await listen(srvChacha);
  const pUntrusted = await listen(srvUntrusted);
  const pWrongHost = await listen(srvWrongHost);
  const pShort = await listen(srvShort);

  const caArgs = ["--ca", certs.caCert, "--now", String(nowUnix)];

  try {
    console.log("=== Local TLS 1.3 + HTTP/1.1 E2E Matrix ===");

    // 1. Plain HTTP/1.1 sanity
    const rPlain = await runClient(`http://localhost:${pPlain}/ok`);
    check("http1_plain_get", rPlain.rc === 0 && rPlain.status === 200 && rPlain.body_head === "ultra-tls13-ok",
      `rc=${rPlain.rc} status=${rPlain.status}`);

    // 2. TLS 1.3 AES-128-GCM + ECDSA P-256
    const rAesEc = await runClient(`https://localhost:${pAesEc}/ok`, [...caArgs, "--cipher", "aes"]);
    check("tls13_aes128_gcm_ecdsa_p256",
      rAesEc.rc === 0 && rAesEc.status === 200 && rAesEc.cipher === 0x1301 && rAesEc.body_head === "ultra-tls13-ok",
      `rc=${rAesEc.rc} status=${rAesEc.status} cipher=0x${(rAesEc.cipher || 0).toString(16)} hs=${rAesEc.handshake_us}us tx=${rAesEc.hs_tx}B rx=${rAesEc.hs_rx}B`);

    // 3. TLS 1.3 AES-128-GCM + RSA-2048
    const rAesRsa = await runClient(`https://localhost:${pAesRsa}/ok`, [...caArgs, "--cipher", "aes"]);
    check("tls13_aes128_gcm_rsa2048",
      rAesRsa.rc === 0 && rAesRsa.status === 200 && rAesRsa.cipher === 0x1301 && rAesRsa.body_head === "ultra-tls13-ok",
      `rc=${rAesRsa.rc} status=${rAesRsa.status} hs=${rAesRsa.handshake_us}us`);

    // 4. TLS 1.3 ChaCha20-Poly1305 + ECDSA P-256
    const rChacha = await runClient(`https://localhost:${pChacha}/ok`, [...caArgs, "--cipher", "chacha"]);
    check("tls13_chacha20_poly1305_ecdsa_p256",
      rChacha.rc === 0 && rChacha.status === 200 && rChacha.cipher === 0x1303 && rChacha.body_head === "ultra-tls13-ok",
      `rc=${rChacha.rc} status=${rChacha.status} cipher=0x${(rChacha.cipher || 0).toString(16)} hs=${rChacha.handshake_us}us`);

    // 5. Reject untrusted self-signed cert
    const rBadCert = await runClient(`https://localhost:${pUntrusted}/ok`, caArgs);
    check("tls13_reject_untrusted_cert", rBadCert.rc === -4 && rBadCert.tls_err === -2,
      `rc=${rBadCert.rc} tls_err=${rBadCert.tls_err}`);

    // 6. Reject expired cert (now = nowUnix + 10 days > 1 day validity)
    const rExp = await runClient(`https://localhost:${pShort}/ok`, ["--ca", certs.caCert, "--now", String(nowUnix + 10 * 86400)]);
    check("tls13_reject_expired_cert", rExp.rc === -4 && rExp.tls_err === -2,
      `rc=${rExp.rc} tls_err=${rExp.tls_err}`);

    // 7. Reject wrong hostname
    const rWrong = await runClient(`https://localhost:${pWrongHost}/ok`, caArgs);
    check("tls13_reject_wrong_hostname", rWrong.rc === -4 && rWrong.tls_err === -2,
      `rc=${rWrong.rc} tls_err=${rWrong.tls_err}`);

    // 8. Multi-hop redirect (301 -> 302 -> 307 -> 200)
    const rRedir = await runClient(`https://localhost:${pAesEc}/redir/1`, caArgs);
    check("http1_redirects_301_302_307",
      rRedir.rc === 0 && rRedir.status === 200 && rRedir.redirects === 3 && rRedir.body_head === "ultra-tls13-ok",
      `rc=${rRedir.rc} status=${rRedir.status} redirects=${rRedir.redirects}`);

    // 9. Redirect loop > 5 hops rejected
    const rLoop = await runClient(`https://localhost:${pAesEc}/redir/loop`, caArgs);
    check("http1_redirect_max5_cap", rLoop.rc === -8 && rLoop.redirects === 5,
      `rc=${rLoop.rc} redirects=${rLoop.redirects}`);

    // 10. HTTPS -> HTTP downgrade redirect blocked
    const rDown = await runClient(`https://localhost:${pAesEc}/redir/downgrade`, caArgs);
    check("http1_block_https_downgrade_redirect", rDown.rc === -9,
      `rc=${rDown.rc}`);

    // 11. Cross-host redirect blocked by default
    const rXhost = await runClient(`https://localhost:${pAesEc}/redir/xhost`, caArgs);
    check("http1_block_cross_host_redirect", rXhost.rc === -9,
      `rc=${rXhost.rc}`);

    // 12. Chunked transfer-encoding + streaming SHA-256
    const rChunk = await runClient(`https://localhost:${pAesEc}/chunked`, [...caArgs, "--stream-sha"]);
    check("http1_chunked_streaming_sha256",
      rChunk.rc === 0 && rChunk.status === 200 && rChunk.body_bytes === chunkFull.length && rChunk.sha256 === chunkSha,
      `rc=${rChunk.rc} bytes=${rChunk.body_bytes} sha_match=${rChunk.sha256 === chunkSha}`);

    // 13. Max body size cap enforced
    const rCap = await runClient(`https://localhost:${pAesEc}/big`, [...caArgs, "--max-body", "1024", "--stream-sha"]);
    check("http1_max_body_cap", rCap.rc === -10, `rc=${rCap.rc}`);

    // 14. Timeout enforced on stalled server
    const rTo = await runClient(`https://localhost:${pAesEc}/stall`, [...caArgs, "--timeout", "400"]);
    check("http1_timeout_enforced", rTo.rc === -6, `rc=${rTo.rc} total_us=${rTo.total_us}`);

    // 15. 4 MiB TLS 1.3 AES-128-GCM streaming throughput benchmark
    const rBigAes = await runClient(`https://localhost:${pAesEc}/big`, [...caArgs, "--cipher", "aes", "--stream-sha"]);
    const aesBodySec = Math.max((rBigAes.total_us - rBigAes.handshake_us) / 1e6, 1e-6);
    const aesMBs = (BIG_SIZE / (1024 * 1024)) / aesBodySec;
    check("tls13_4mib_aes128_gcm_stream",
      rBigAes.rc === 0 && rBigAes.body_bytes === BIG_SIZE && rBigAes.sha256 === bigSha,
      `4MiB sha_match=${rBigAes.sha256 === bigSha} hs=${(rBigAes.handshake_us / 1000).toFixed(2)}ms body=${(aesBodySec * 1000).toFixed(1)}ms throughput=${aesMBs.toFixed(2)} MB/s`);

    // 16. 4 MiB TLS 1.3 ChaCha20-Poly1305 streaming throughput benchmark
    const rBigCha = await runClient(`https://localhost:${pChacha}/big`, [...caArgs, "--cipher", "chacha", "--stream-sha"]);
    const chaBodySec = Math.max((rBigCha.total_us - rBigCha.handshake_us) / 1e6, 1e-6);
    const chaMBs = (BIG_SIZE / (1024 * 1024)) / chaBodySec;
    check("tls13_4mib_chacha20_poly1305_stream",
      rBigCha.rc === 0 && rBigCha.body_bytes === BIG_SIZE && rBigCha.sha256 === bigSha,
      `4MiB sha_match=${rBigCha.sha256 === bigSha} hs=${(rBigCha.handshake_us / 1000).toFixed(2)}ms body=${(chaBodySec * 1000).toFixed(1)}ms throughput=${chaMBs.toFixed(2)} MB/s`);

    if (runLive) {
      console.log("\n=== Live Internet HTTPS GETs ===");
      // Combine system roots + macOS System Root / local custom roots (e.g. corporate Zero Trust if present)
      const combinedCa = path.join(tmpDir, "combined-roots.pem");
      let rootPem = fs.existsSync("/etc/ssl/cert.pem") ? fs.readFileSync("/etc/ssl/cert.pem", "utf8") : "";
      if (process.platform === "darwin") {
        try {
          rootPem += "\n" + sh("security", ["find-certificate", "-a", "-p", "/Library/Keychains/System.keychain"]);
        } catch {}
      }
      fs.writeFileSync(combinedCa, rootPem);

      // Live 1: https://ultra.leostera.dev/
      const rUltra = await runClient("https://ultra.leostera.dev/", ["--ca", combinedCa, "--now", String(nowUnix)]);
      check("live_get_ultra_leostera_dev",
        rUltra.rc === 0 && rUltra.status === 200 && rUltra.body_bytes > 0,
        `rc=${rUltra.rc} status=${rUltra.status} tls_err=${rUltra.tls_err} cipher=0x${(rUltra.cipher || 0).toString(16)} bytes=${rUltra.body_bytes} hs=${(rUltra.handshake_us / 1000).toFixed(2)}ms total=${(rUltra.total_us / 1000).toFixed(2)}ms hs_tx=${rUltra.hs_tx}B hs_rx=${rUltra.hs_rx}B`);

      // Live 2: https://codeload.github.com/leostera/ultralang/tar.gz/8c67bcb
      const rGh = await runClient("https://codeload.github.com/leostera/ultralang/tar.gz/8c67bcb", [
        "--ca", "/etc/ssl/cert.pem", "--now", String(nowUnix), "--stream-sha", "--max-body", "268435456"
      ]);
      const ghBodySec = Math.max((rGh.total_us - rGh.handshake_us) / 1e6, 1e-6);
      const ghMBs = ((rGh.body_bytes || 0) / (1024 * 1024)) / ghBodySec;
      check("live_get_codeload_github_tarball",
        rGh.rc === 0 && rGh.status === 200 && rGh.body_bytes > 100000,
        `rc=${rGh.rc} status=${rGh.status} tls_err=${rGh.tls_err} cipher=0x${(rGh.cipher || 0).toString(16)} bytes=${rGh.body_bytes} hs=${(rGh.handshake_us / 1000).toFixed(2)}ms total=${(rGh.total_us / 1000).toFixed(2)}ms throughput=${ghMBs.toFixed(2)} MB/s hs_tx=${rGh.hs_tx}B hs_rx=${rGh.hs_rx}B sha256=${rGh.sha256}`);
    }
  } finally {
    srvPlain.close();
    srvAesEc.close();
    srvAesRsa.close();
    srvChacha.close();
    srvUntrusted.close();
    srvWrongHost.close();
    srvShort.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nE2E Summary: ${passed}/${passed + failed} passed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
