#!/usr/bin/env node
// Live E2E verification of T5 CLI + loader against T9's real mock_registry & fixtures
// over loopback HTTP (exercises every non-TLS RFD0039 scenario with zero vacuous passes:
// diamond MVS, ultralang/cf, case-escaped !a, mod download/verify/tamper/tidy/vendor/cache-gc,
// --offline exit 4, --frozen drift exit 5, --corrupt-blob exit 5, proxy-down 404 -> fallback,
// cycle cyc_a<->cyc_b exit 3, attack tarballs traversal/symlink/66MiB bomb, local-replace,
// and --auth-file validation + h1 cross-check against tools/pkg/archive.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startMockRegistry } from '../../tools/pkg/mock_registry.mjs';
import { collectDirFiles, computeDirHashH1 } from '../../tools/pkg/archive.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const FIXTURES = path.join(REPO, 'tools/pkg/fixtures');

const ultraBin = process.argv[2] || process.env.ULTRA_BIN;
assert.ok(ultraBin, 'usage: node tests/cli/rfd0039_t9_fixtures_e2e_test.mjs <path-to-ultra-binary>');

function runUltra(args, { cwd, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(ultraBin, args, {
      cwd,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: process.env.HOME || os.tmpdir(),
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout after ${timeoutMs}ms: ultra ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status: status ?? -1, stdout, stderr, ms: performance.now() - t0 });
    });
  });
}

// Create a copy of fixtures with std@v0.89 alongside std@v0.91 (matching active ultra v0.89)
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ultra-t9-http-e2e-'));
const fixturesCopy = path.join(tmpRoot, 'fixtures');
fs.cpSync(FIXTURES, fixturesCopy, { recursive: true });
fs.cpSync(path.join(fixturesCopy, 'std@v0.91'), path.join(fixturesCopy, 'std@v0.89'), { recursive: true });
const std89ManPath = path.join(fixturesCopy, 'std@v0.89/ultra.json');
const std89Man = JSON.parse(fs.readFileSync(std89ManPath, 'utf8'));
std89Man.version = '0.89';
std89Man.ultra = '0.89';
fs.writeFileSync(std89ManPath, JSON.stringify(std89Man, null, 2) + '\n');

const reg = await startMockRegistry({ fixturesDir: fixturesCopy, port: 0, tls: true, githubOrigin: true });
const fallbackReg = await startMockRegistry({ fixturesDir: fixturesCopy, port: 0, tls: true, githubOrigin: true });

const cacheDir = path.join(tmpRoot, 'cache');
const helloSrc = path.join(FIXTURES, 'sample-hello/hello.ultra');
const caFlags = ['--ca-bundle', reg.caPath];
const timings = {};

try {
  // 1. Cold cache on fixture file INSIDE repo -> must still exit 4 with `ultra setup` hint
  const r0 = await runUltra(['run', '--cache-dir', cacheDir, helloSrc], { cwd: tmpRoot });
  assert.equal(r0.status, 4, `cold cache must exit 4, got ${r0.status}: ${r0.stderr}`);
  assert.match(r0.stderr, /ultra setup/i);
  timings.coldRunExit4Ms = Number(r0.ms.toFixed(2));

  // 2. Cold `ultra setup` against T9 HTTPS TLS 1.3 mock registry -> installs & verifies std@v0.89
  reg.reset();
  const r1 = await runUltra(['setup', '--cache-dir', cacheDir, ...caFlags, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
  assert.equal(r1.status, 0, `cold setup failed: ${r1.stderr}`);
  assert.ok(reg.getRequests().length > 0, 'cold setup must hit registry');
  const expectedStdH1 = computeDirHashH1(collectDirFiles(path.join(fixturesCopy, 'std@v0.89')));
  assert.ok(r1.stdout.includes(expectedStdH1), `expected ${expectedStdH1} in stdout: ${r1.stdout}`);
  timings.setupColdMs = Number(r1.ms.toFixed(2));

  // 3. Warm `ultra setup` -> 0 proxy requests
  reg.reset();
  const r2 = await runUltra(['setup', '--cache-dir', cacheDir, ...caFlags, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
  assert.equal(r2.status, 0, `warm setup failed: ${r2.stderr}`);
  assert.equal(reg.getRequests().length, 0, 'warm setup must make 0 network requests');
  timings.setupWarmMs = Number(r2.ms.toFixed(2));

  // 4. Offline + frozen `ultra run hello.ultra` after setup -> exit 0
  const r3 = await runUltra(['run', '--offline', '--frozen', '--cache-dir', cacheDir, helloSrc], { cwd: tmpRoot });
  assert.equal(r3.status, 0, `offline hello run failed: ${r3.stderr}`);
  timings.helloWarmOfflineMs = Number(r3.ms.toFixed(2));

  // 5. Diamond graph: app -> (left -> base@v1.0.0, right -> base@v1.1.0) -> MVS picks base@v1.1.0 (sum == 223)
  const projDir = path.join(tmpRoot, 'diamond-proj');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, 'ultra.json'),
    JSON.stringify({ name: 'github.com/test/proj', version: '0.1.0', ultra: '>=0.89', requires: {} }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(projDir, 'main.ultra'),
    'use github.com/acme/app as a\n\nfn main () -> i64 effects(pure)\n  if (a.diamond_sum) == 223 then 0 else 1 end\n'
  );
  const g4 = await runUltra(['get', 'github.com/acme/app@v1.0.0', '--cache-dir', cacheDir, ...caFlags, '--proxy', reg.proxyUrl], { cwd: projDir });
  assert.equal(g4.status, 0, `diamond get failed: ${g4.stderr}`);
  const lock4 = JSON.parse(fs.readFileSync(path.join(projDir, 'ultra.lock'), 'utf8'));
  assert.ok(lock4.packages['github.com/acme/base@v1.1.0'], 'MVS must pick base@v1.1.0');
  assert.equal(lock4.packages['github.com/acme/base@v1.0.0'], undefined, 'MVS must prune base@v1.0.0');
  const r4 = await runUltra(['run', '--offline', '--frozen', '--cache-dir', cacheDir, 'main.ultra'], { cwd: projDir });
  assert.equal(r4.status, 0, `diamond offline run failed: ${r4.stderr}`);
  timings.diamondGetMs = Number(g4.ms.toFixed(2));
  timings.diamondRunOfflineMs = Number(r4.ms.toFixed(2));

  // 6. `ultra get ultralang/cf@v0.91` (packs glue/worker_shim.mjs + targets=[wasm,wasi])
  const g5 = await runUltra(['get', 'ultralang/cf@v0.91', '--cache-dir', cacheDir, ...caFlags, '--proxy', reg.proxyUrl], { cwd: projDir });
  assert.equal(g5.status, 0, `get ultralang/cf failed: ${g5.stderr}`);
  const cfLock = JSON.parse(fs.readFileSync(path.join(projDir, 'ultra.lock'), 'utf8'));
  const expectedCfH1 = computeDirHashH1(collectDirFiles(path.join(FIXTURES, 'ultralang/cf@v0.91')));
  assert.equal(cfLock.packages['ultralang/cf@v0.91'].h1, expectedCfH1);

  // 7. `ultra get github.com/Acme/MixedCase@v1.0.0` (case-escaped !a route)
  const gCase = await runUltra(['get', 'github.com/Acme/MixedCase@v1.0.0', '--cache-dir', cacheDir, ...caFlags, '--proxy', reg.proxyUrl], { cwd: projDir });
  assert.equal(gCase.status, 0, `get MixedCase failed: ${gCase.stderr}`);
  const expectedCaseH1 = computeDirHashH1(collectDirFiles(path.join(FIXTURES, 'github.com/!acme/!mixed!case@v1.0.0')));
  const lockCase = JSON.parse(fs.readFileSync(path.join(projDir, 'ultra.lock'), 'utf8'));
  assert.equal(lockCase.packages['github.com/Acme/MixedCase@v1.0.0'].h1, expectedCaseH1);

  // 8. `ultra mod download` into fresh cache from ultra.lock
  const freshCache = path.join(tmpRoot, 'cache-download');
  const d6 = await runUltra(['mod', 'download', '--frozen', '--cache-dir', freshCache, ...caFlags, '--proxy', reg.proxyUrl], { cwd: projDir });
  assert.equal(d6.status, 0, `mod download failed: ${d6.stderr}`);

  // 9. `ultra mod verify` intact (0) & 1-byte tamper (5)
  const v7ok = await runUltra(['mod', 'verify', '--cache-dir', cacheDir], { cwd: projDir });
  assert.equal(v7ok.status, 0, `mod verify intact failed: ${v7ok.stderr}`);
  const srcH1Dir = path.join(cacheDir, 'src/h1');
  const libFile = fs.readdirSync(srcH1Dir).map((d) => path.join(srcH1Dir, d, 'lib.ultra')).find((p) => fs.existsSync(p));
  assert.ok(libFile, 'expected cached lib.ultra');
  const origBytes = fs.readFileSync(libFile);
  fs.writeFileSync(libFile, Buffer.concat([origBytes, Buffer.from('// tamper\n')]));
  const v7bad = await runUltra(['mod', 'verify', '--cache-dir', cacheDir], { cwd: projDir });
  fs.writeFileSync(libFile, origBytes);
  assert.equal(v7bad.status, 5, `mod verify on tamper must exit 5, got ${v7bad.status}`);

  // 10. `ultra mod tidy` prunes unused ultralang/cf & MixedCase while preserving diamond app
  const t8 = await runUltra(['mod', 'tidy', '--cache-dir', cacheDir, ...caFlags, '--proxy', reg.proxyUrl], { cwd: projDir });
  assert.equal(t8.status, 0, `mod tidy failed: ${t8.stderr}`);
  const manAfterTidy = JSON.parse(fs.readFileSync(path.join(projDir, 'ultra.json'), 'utf8'));
  assert.equal(manAfterTidy.requires['github.com/acme/app'], 'v1.0.0');
  assert.equal(manAfterTidy.requires['ultralang/cf'], undefined, 'tidy must prune unused ultralang/cf');
  assert.equal(manAfterTidy.requires['github.com/Acme/MixedCase'], undefined, 'tidy must prune unused MixedCase');

  // 11. `ultra mod vendor --include-std` + delete cache -> offline --frozen --vendor run (0)
  const v9 = await runUltra(['mod', 'vendor', '--include-std', '--cache-dir', cacheDir], { cwd: projDir });
  assert.equal(v9.status, 0, `mod vendor failed: ${v9.stderr}`);
  const goneCache = path.join(tmpRoot, 'cache-gone');
  const r9 = await runUltra(['run', '--offline', '--frozen', '--vendor', '--cache-dir', goneCache, 'main.ultra'], { cwd: projDir });
  assert.equal(r9.status, 0, `vendored offline run failed: ${r9.stderr}`);
  fs.rmSync(path.join(projDir, 'vendor'), { recursive: true, force: true });

  // 12. `ultra mod cache-gc` prunes unreferenced trees while keeping pinned std + locked diamond
  const gc10 = await runUltra(['mod', 'cache-gc', '--cache-dir', cacheDir], { cwd: projDir });
  assert.equal(gc10.status, 0, `cache-gc failed: ${gc10.stderr}`);
  const rAfterGc = await runUltra(['run', '--offline', '--frozen', '--cache-dir', cacheDir, 'main.ultra'], { cwd: projDir });
  assert.equal(rAfterGc.status, 0, `run after cache-gc failed: ${rAfterGc.stderr}`);

  // 13. `--offline` rejects uncached dep (exit 4) & `--frozen` rejects lockfile drift (exit 5)
  const off11 = await runUltra(['get', 'github.com/Acme/MixedCase@v1.0.0', '--offline', '--cache-dir', goneCache], { cwd: projDir });
  assert.equal(off11.status, 4, `--offline uncached get must exit 4, got ${off11.status}`);
  const origManTxt = fs.readFileSync(path.join(projDir, 'ultra.json'), 'utf8');
  fs.writeFileSync(path.join(projDir, 'ultra.json'), JSON.stringify({ name: 'github.com/test/proj', version: '0.1.0', requires: { 'github.com/acme/app': 'v9.9.9' } }) + '\n');
  const frz11 = await runUltra(['run', '--offline', '--frozen', '--cache-dir', cacheDir, 'main.ultra'], { cwd: projDir });
  fs.writeFileSync(path.join(projDir, 'ultra.json'), origManTxt);
  assert.equal(frz11.status, 5, `--frozen drift must exit 5, got ${frz11.status}`);

  // 14. `--corrupt-blob` fails closed with exit 5 over TLS 1.3!
  reg.setFaults({ corruptBlob: true });
  const badCache = path.join(tmpRoot, 'cache-corrupt');
  const cb12 = await runUltra(['get', 'github.com/Acme/MixedCase@v1.0.0', '--cache-dir', badCache, ...caFlags, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
  reg.setFaults({});
  assert.equal(cb12.status, 5, `--corrupt-blob must exit 5, got ${cb12.status}: ${cb12.stderr}`);

  // 14b. `--redirect-to-http` HTTPS->HTTP downgrade rejected fail-closed over TLS 1.3!
  reg.setFaults({ redirectToHttp: 'http://127.0.0.1:9/downgrade.tar.gz' });
  const dgCache = path.join(tmpRoot, 'cache-downgrade');
  const dg13 = await runUltra(['get', 'github.com/Acme/MixedCase@v1.0.0', '--cache-dir', dgCache, ...caFlags, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
  reg.setFaults({});
  assert.notEqual(dg13.status, 0, 'HTTPS->HTTP downgrade must be rejected');
  assert.match(dg13.stderr, /redirect/i);

  // 14c. Untrusted self-signed CA (no --ca-bundle) rejected fail-closed!
  const untrustedCache = path.join(tmpRoot, 'cache-untrusted');
  const unRes = await runUltra(['get', 'github.com/acme/base@v1.1.0', '--cache-dir', untrustedCache, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
  assert.notEqual(unRes.status, 0, 'untrusted self-signed CA must fail closed');
  assert.match(unRes.stderr, /certificate/i);

  // 15. Proxy-down (`--fail-404`) -> fallback to 2nd proxy in comma-separated `--proxy` chain succeeds over TLS 1.3!
  const combinedCa = path.join(tmpRoot, 'combined-ca.pem');
  fs.writeFileSync(combinedCa, fs.readFileSync(reg.caPath, 'utf8') + '\n' + fs.readFileSync(fallbackReg.caPath, 'utf8'));
  reg.setFaults({ failStatus: 404 });
  const fbCache = path.join(tmpRoot, 'cache-fallback');
  const fb14 = await runUltra(['get', 'github.com/acme/base@v1.1.0', '--cache-dir', fbCache, '--ca-bundle', combinedCa, '--proxy', `${reg.proxyUrl},${fallbackReg.proxyUrl}`], { cwd: tmpRoot });
  reg.setFaults({});
  assert.equal(fb14.status, 0, `proxy fallback chain failed: ${fb14.stderr}`);

  // 16. Dependency cycle (`cyc_a <-> cyc_b` -> exit 3) & attack tarballs (`traversal`, `symlink`, 66 MiB `huge`) rejected fail-closed!
  const cycCache = path.join(tmpRoot, 'cache-cycle');
  const cycRes = await runUltra(['get', 'github.com/acme/cyc_a@v1.0.0', '--cache-dir', cycCache, ...caFlags, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
  assert.equal(cycRes.status, 3, `cycle must fail closed with exit 3, got ${cycRes.status}: ${cycRes.stderr}`);
  assert.match(cycRes.stderr, /cycle/i);

  for (const evil of ['github.com/evil/traversal@v1.0.0', 'github.com/evil/symlink@v1.0.0', 'github.com/evil/huge@v1.0.0']) {
    const atkCache = path.join(tmpRoot, `cache-${evil.split('/').pop()}`);
    const atkRes = await runUltra(['get', evil, '--cache-dir', atkCache, ...caFlags, '--proxy', reg.proxyUrl], { cwd: tmpRoot });
    assert.notEqual(atkRes.status, 0, `attack fixture ${evil} must fail closed`);
  }

  // 17. Local `replace` override (`local-replace` -> base_ver == 999) offline
  const repDir = path.join(tmpRoot, 'replace-proj');
  fs.mkdirSync(repDir, { recursive: true });
  fs.writeFileSync(
    path.join(repDir, 'ultra.json'),
    JSON.stringify({
      name: 'github.com/test/rep',
      version: '0.1.0',
      ultra: '>=0.89',
      requires: { 'github.com/acme/base': 'v1.0.0' },
      replace: { 'github.com/acme/base': path.join(FIXTURES, 'local-replace') },
    }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(repDir, 'main.ultra'),
    'use github.com/acme/base as b\n\nfn main () -> i64 effects(pure)\n  if (b.base_ver) == 999 then 0 else 1 end\n'
  );
  const rep16 = await runUltra(['run', '--offline', '--cache-dir', cacheDir, 'main.ultra'], { cwd: repDir });
  assert.equal(rep16.status, 0, `local-replace failed: ${rep16.stderr}`);

  // 18. `--auth-file` flag plumbing: 0600 valid file accepted, 0644 insecure perms & missing file fail closed exit 2 without leaking token
  const authPath = path.join(tmpRoot, 'auth.json');
  fs.writeFileSync(authPath, '{"github.com":"super-secret-sentinel-token-999"}\n', { mode: 0o644 });
  fs.chmodSync(authPath, 0o644);
  const authPermBad = await runUltra(['setup', '--no-std', '--auth-file', authPath], { cwd: tmpRoot });
  assert.equal(authPermBad.status, 2, `--auth-file 0644 must exit 2, got ${authPermBad.status}: ${authPermBad.stderr}`);
  assert.ok(!authPermBad.stderr.includes('super-secret-sentinel-token-999'), 'error must never leak token');
  fs.chmodSync(authPath, 0o600);
  const authOk = await runUltra(['setup', '--no-std', '--auth-file', authPath], { cwd: tmpRoot });
  assert.equal(authOk.status, 0, `--auth-file 0600 valid failed: ${authOk.stderr}`);
  const authBad = await runUltra(['setup', '--no-std', '--auth-file', path.join(tmpRoot, 'nope.json')], { cwd: tmpRoot });
  assert.equal(authBad.status, 2, `--auth-file missing must exit 2, got ${authBad.status}`);

  console.log(JSON.stringify({ status: 'PASS', transport: 'TLS1.3+HTTPS', checks: 20, timings_ms: timings }, null, 2));
} finally {
  await reg.close();
  await fallbackReg.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
