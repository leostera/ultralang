# RFD 0039: Go-Style Remote Packages by URL (`ultra.json`, `ultra get`, `ultra mod`, Pure-Ultra TLS 1.3, `/pkg/*`, Compiler-Only Releases)

- **Status:** Accepted (Plan of Record — Zero Open Questions Remaining)
- **Target Milestone:** `v0.91` (built on `v0.90` single-binary `ultra` per `RFD0038`)
- **Date:** 2026-12-25
- **Related:** `RFD0013` (Native CLI), `RFD0017` (Capability-Sealed Temp Artifacts), `RFD0038` (Single-Binary `ultra` CLI)

---

## 1. Decision Summary

**Goal:** Give UltraLang decentralized, Go-style remote packages addressed by URL/domain path with **zero external runtime dependencies** (no `curl`, no `git`, no OpenSSL/libcurl FFI), a **compiler-only single-binary release** (`ultra` alone — no bundled `lib/` or `share/ultralang/lib/`), on-demand content-addressed caching of `std` and first-party packages (including `ultralang/cf` for Cloudflare Workers & Durable Objects), a dedicated Cloudflare Worker proxy/CDN at `https://ultra.leostera.dev/pkg/*`, strict offline-by-default builds, and full compatibility across all targets (native, Wasm/WASI, GPU, MCU, and `ultraboot`).

### Settled Design Decisions

| Topic | Decision |
|---|---|
| **Import syntax** | Bare domain-qualified `use github.com/acme/jsonrpc` (flat-by-default + optional `as <alias>`, matching `use std/math`); **zero new core language syntax** |
| **Manifest & lockfile** | `ultra.json` (package root) + canonical sorted JSON `ultra.lock` (reusing in-tree pure-Ultra `lib/std/json.ultra`); inline `@v1.2.0` allowed for manifest-free single-file scripts |
| **Compiler-only release & `std` pin** | Releases ship **only the single `ultra` binary** (no `share/ultralang/lib/`). `std` is fetched from `/pkg/std/@v/<vMAJOR.MINOR>.tar.gz` and verified against `(ULTRA_STD_VERSION, ULTRA_STD_H1, ULTRA_STD_SHA256)` embedded strictly 1:1 per compiler `vMAJOR.MINOR` (mismatch = exit `5`); stale caches prunable via `ultra mod cache-gc` |
| **Installer bootstrap** | `install.sh` / `install.ps1` run `ultra setup` by default (`--no-std` / `-NoStd` to opt out); OS installers (`.deb`/`.rpm`/`.pkg`/`.msi`) stay offline and prompt `ultra setup` |
| **Cloudflare library (`./lib/cf`)** | First-class remote package `ultralang/cf` (`/pkg/ultralang/cf/@v/<ver>.tar.gz`, including tiny `workerd` JS glue/shim); zero CF code inside `ultra` or release archives |
| **Proxy Worker & default policy** | Separate Cloudflare Worker `sites/ultra-pkg-proxy/` routed on `ultra.leostera.dev/pkg/*`, deployed via `XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal`. Default `--proxy https://ultra.leostera.dev/pkg,direct` in Phase 1 |
| **Cache path** | `--cache-dir <dir>` overrides default XDG `$XDG_CACHE_HOME/ultra/pkg` (fallback `$HOME/.cache/ultra/pkg`) on Linux + macOS, `%LOCALAPPDATA%\ultra\cache\pkg` on Windows |
| **Transport (zero external deps)** | **100% pure-Ultra TLS 1.3 + HTTP/1.1 client** in `lib/` + HTTPS host archive/API adapters (zero `curl`, zero `git`, zero `dl_open`, 100% static Linux ELF); **strict TLS 1.3-only** (no TLS 1.2 fallback, documented for private mirrors) |
| **TLS trust store & crypto scope** | Embedded zlib-compressed Mozilla NSS server-auth CA bundle (~40 KiB in `ultra`, refreshed at release cut) + `--ca-bundle <pem>` override (zero OS trust-store FFI). Phase 1a ships both cipher suites (`TLS_AES_128_GCM_SHA256` + `TLS_CHACHA20_POLY1305_SHA256`) and both signature families (ECDSA P-256 + RSA-PSS/PKCS#1 v1.5) |
| **Private repo auth & phasing** | Phase 1a/1b split is the **plan of record**: Phase 1a is public-only; Phase 1b adds direct HTTPS host adapters + optional private repo auth via explicit `--auth-file <path>` flag (flags-over-env, zero secret env vars) |

---

## 2. Current Baseline (Grounded in `main`)

Today's module system (`lib/compiler/loader.ultra`, 1,500 LOC) and stdlib already provide key primitives we build directly on without changing the core IR or language grammar:

- **Parser (`uc_parse_use_line`):** Parses column-0 `use <spec> [as <alias>]` (unquoted, `kind=1`) and `use "<spec>" [as <alias>]` (`kind=2`). Unquoted specs stop at whitespace/`//`, so `use github.com/acme/jsonrpc as rpc` parses today with zero lexer/IR changes.
- **Per-module isolation (`uc_load_file_ex`):** Emits structured `#@mod <id> <path>`, `#@alias <name> <mid>`, `#@import <mid>`, and `#@export <syms>` headers. `_private` declarations and `export` whitelists are scoped per 1-based `mod_id`; qualified `alias.fn`, `x:alias.Struct`, `alias.CONST`, and `alias.eff` resolve cleanly per `mod_id`.
- **Cycle & ambiguity protection:** `uc_load_file_ex` detects cycles via DFS visited states; `uc_probe_in_root` resolves `<stem>.ultra` vs `<stem>/lib.ultra` and fails closed if both exist.
- **Pure-Ultra networking, parsing & crypto primitives already in `lib/`:**
  - `lib/std/json.ultra` (1,526 LOC, `ext:0`, RFC 8259 parser & writer)
  - `lib/net/{socket.ultra (174 LOC), dns.ultra (1,080 LOC), server.ultra (1,506 LOC)}`
  - `lib/web/http/{parser.ultra, chunked.ultra, url.ultra, errors.ultra, lib.ultra}`
  - `lib/encoding/{zlib, base64, hex}.ultra`, `tools/ultraboot/archive.ultra` (USTAR tar+gzip)
  - `lib/crypto/{sha256.ultra (734 LOC), sha512.ultra (238 LOC), hmac.ultra (344 LOC), blake3.ultra (202 LOC), sha1.ultra (149 LOC), md5.ultra (210 LOC)}`
- **Parallel crypto audit placeholder (`71df2e0c`):** *Exact existing signatures, constant-time guarantees, CSPRNG syscall coverage, and verified gaps in `lib/crypto/` will be reconciled with crypto inventory audit `71df2e0c` before Phase 1a implementation.*

---

## 3. Design Details

### 3.1 Import Syntax & Module Identity

**Rule:** A `use` specifier is classified strictly by its first path segment:

| Form | Example | Classification |
|---|---|---|
| Starts with `./`, `../`, `/` (or quoted) | `use ./wire`, `use ../shared/types` | Local relative / path import (unchanged) |
| First segment contains `.` (not starting with `.`) | `use github.com/acme/jsonrpc`, `use codeberg.org/dev/csvx/stream as csvx` | **Remote third-party module import** |
| First segment is `ultralang` | `use ultralang/cf/worker`, `use ultralang/cf/do` | **First-party remote package** (reserved namespace, fetched from `/pkg/ultralang/<pkg>/...`) |
| Other dotless first segment | `use std/math`, `use web/http`, `use ui`, `use cf/worker` | **Workspace `./lib/` or cached `std` package** (and `cf/...` shorthand if `ultralang/cf` is required or `./lib/cf` exists in workspace) |

**Module path rules:**
- **Third-party remote packages:** Lowercase ASCII hostname (`[a-z0-9.-]+` with at least one `.`) followed by `/`-separated path segments (`[a-zA-Z0-9._-]+`, no `.`, `..`, empty segments, or backslashes). Scheme (`https://`, `http://`) is omitted in source imports.
- **First-party UltraLang packages:** Reserved namespace `std` (at `/pkg/std/@v/<vMAJOR.MINOR>.*`, pinned by compiler) and `ultralang/<pkg>` (e.g. `ultralang/cf` at `/pkg/ultralang/cf/@v/<ver>.*`, explicitly required in `ultra.json`).
- **Semantic Import Versioning (SIV):** Major versions `v2+` append `/vN` to the module path: `use github.com/acme/jsonrpc/v2 as rpc2`.
- **Aliasing (settled):** Unaliased imports bring exported symbols flat into the importing file's scope (matching `use std/math`); optional `as <alias>` qualifies symbols (`rpc.encode`, `req:rpc.Request`, `rpc.ERR_PARSE`, `rpc.net_eff`). Conflicting unaliased symbols fail closed with an actionable `add 'as <alias>'` hint.
- **Program-facing token cost:** Adding a remote dependency costs **0 extra syntax tokens** beyond the path itself and requires **0** annotations at call sites.

---

### 3.2 Package Manifest (`ultra.json`) & Lockfile (`ultra.lock`)

#### `ultra.json` Schema

Every UltraLang package — user project, remote third-party module, `std`, or `ultralang/cf` — is defined by an `ultra.json` file at its package root.

**User project / remote package example:**

```json
{
  "name": "github.com/acme/myapp",
  "version": "0.1.0",
  "ultra": ">=0.91",
  "requires": {
    "ultralang/cf": "v0.91",
    "github.com/acme/jsonrpc": "v1.2.0",
    "codeberg.org/dev/csvx": "v0.4.1",
    "git.example.org/team/codec": "v0.0.0-20261220143000-a1b2c3d4e5f6"
  },
  "replace": {
    "github.com/acme/jsonrpc": "../local-jsonrpc"
  },
  "include": [
    "ultra.json",
    "*.ultra",
    "src/**/*.ultra"
  ],
  "exclude": [
    "**/*_test.ultra",
    "tests/**"
  ],
  "targets": ["all"],
  "effects": ["read", "write", "alloc", "io"]
}
```

**First-party Cloudflare package example (`lib/cf/ultra.json`):**

```json
{
  "name": "ultralang/cf",
  "version": "0.91",
  "ultra": ">=0.91",
  "requires": {},
  "include": [
    "ultra.json",
    "lib.ultra",
    "*.ultra",
    "glue/worker_shim.mjs"
  ],
  "exclude": [
    "**/*_test.ultra"
  ],
  "targets": ["wasm", "wasi"],
  "effects": ["read", "write", "alloc", "io"]
}
```

**First-party `std` package manifest (`lib/ultra.json`):**

```json
{
  "name": "std",
  "version": "0.91",
  "ultra": "0.91",
  "stdlib": true,
  "requires": {},
  "include": [
    "ultra.json",
    "std/**/*.ultra",
    "web/**/*.ultra",
    "crypto/**/*.ultra",
    "encoding/**/*.ultra",
    "binfmt/**/*.ultra",
    "fiber/**/*.ultra",
    "actor/**/*.ultra",
    "net/**/*.ultra",
    "auth/**/*.ultra",
    "storage/**/*.ultra",
    "trace/**/*.ultra",
    "fmt/**/*.ultra",
    "ui/**/*.ultra"
  ],
  "exclude": [
    "cf/**",
    "cli/**",
    "compiler/**",
    "ultralift/**",
    "**/*_test.ultra"
  ],
  "targets": ["all"]
}
```

**Field specification (strictly validated; unknown top-level keys fail closed with exit `2`):**

| Field | Type | Required | Semantics |
|---|---|---|---|
| `name` | `string` | **Yes** | Canonical module path (`github.com/owner/repo[/vN]`, `std`, or `ultralang/<pkg>`) |
| `version` | `string` | Optional (required for published pkgs) | Package version: semver (`1.2.0`) or UltraLang two-part (`0.91`) |
| `ultra` | `string` | Optional (recommended) | Toolchain version constraint (`"0.91"` or `">=0.91"`, two-part per release policy) |
| `requires` | `object<string, string>` | Optional (default `{}`) | Map of `<module-path>` -> minimum version constraint for MVS |
| `replace` | `object<string, string \| {path, version}>` | Optional (main module only) | Local directory (`"../local-pkg"` / `"file:///abs/path"`) or fork redirect (`{"path":"github.com/fork/pkg","version":"v1.2.1"}`); ignored in transitive deps |
| `include` | `string[]` | Optional | Relative globs of files packed into module archives (defaults to `["ultra.json", "**/*.ultra"]`; allows non-`.ultra` runtime glue such as `glue/worker_shim.mjs` in `ultralang/cf`) |
| `exclude` | `string[]` | Optional | Relative globs excluded from packed archives (always excludes `.git/**`, `vendor/**`, `*.uliv`) |
| `targets` | `string[]` | Optional (default `["all"]`) | Declared target compatibility (`macos-arm64`, `linux-x86_64`, `wasm`, `wasi`, `riscv32-bare`, `all`, etc.); checked by `ultra build`/`check` |
| `effects` | `string[]` | Optional | Declared capability/effect summary for auditing, docs, and proxy indexing |
| `stdlib` | `boolean` | Optional (default `false`) | Marks the compiler-pinned `std` package tree (only valid for `"name": "std"`) |

#### Trade-Off: `ultra.json` vs Go's Line-Oriented `go.mod`

- **Why `ultra.json` wins:** Native `JSON.parse` across `sites/ultra-pkg-proxy/`, `ultra.leostera.dev`, `cf` tooling, and editors/JSON Schema; **zero new parser to write** because `lib/std/json.ultra` (`1,526 LOC`, `ext:0`) is already in-tree (+25–35 KiB linked into `ultra`, also parsing `ultra.lock`, proxy `.info`, and GitHub/GitLab/Codeberg tag JSON responses).
- **Cost:** JSON lacks `//` comments and adds ~4–8 punctuation tokens per manifest, which sits outside program `.ultra` source and is tool-managed by `ultra get` / `ultra mod tidy`.

#### Lockfile (`ultra.lock`) — Canonical Sorted JSON

```json
{
  "schema_version": 1,
  "packages": {
    "codeberg.org/dev/csvx@v0.4.1": {
      "h1": "h1:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "source": "https://ultra.leostera.dev/pkg/codeberg.org/dev/csvx/@v/v0.4.1.tar.gz"
    },
    "github.com/acme/jsonrpc@v1.2.0": {
      "h1": "h1:n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=",
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "source": "https://ultra.leostera.dev/pkg/github.com/acme/jsonrpc/@v/v1.2.0.tar.gz"
    },
    "ultralang/cf@v0.91": {
      "h1": "h1:7xQ9v2p4n8kL1mR5tW0yC3zB6dF8gH2jK4lN6pQ8rS0=",
      "sha256": "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a",
      "source": "https://ultra.leostera.dev/pkg/ultralang/cf/@v/v0.91.tar.gz"
    }
  }
}
```

- Keys in `packages` are sorted lexicographically by `<module-path>@<version>` with 2-space indentation and trailing newline.
- `std` does **not** need an entry in every project's `ultra.lock` because the `ultra` binary itself pins `(ULTRA_STD_VERSION, ULTRA_STD_H1, ULTRA_STD_SHA256)`.

#### Single-File Scripts Without `ultra.json` (Settled)

- If **no** ancestor `ultra.json` exists, a standalone `.ultra` file may pin an exact version inline:
  ```ultra
  use github.com/acme/jsonrpc@v1.2.0 as rpc
  ```
  (`@latest` is rejected in source files — only exact tags or 12–40 hex commits are allowed).
- `ultra run script.ultra` still never fetches silently (exits `4`, prompting `ultra get script.ultra`).
- If an ancestor `ultra.json` **does** exist, inline `@ver` in `use` is a compile-time error (`pin versions in ultra.json, not in use directives`).

---

### 3.3 Version Selection

**Version forms:**
- **Semver tags:** `vMAJOR.MINOR.PATCH` (e.g. `v1.2.3`) with optional `-prerelease` (never auto-selected unless explicitly requested).
- **Two-part tags:** `vMAJOR.MINOR` (e.g. `v0.91`, matching UltraLang's own release policy) — normalized to `vMAJOR.MINOR.0` for ordering while preserving the original tag string for archive lookup.
- **Commit SHAs / pseudo-versions:** CLI accepts `@<commit-sha>` (7–40 hex); `ultra get` resolves it to `v0.0.0-<UTC-timestamp>-<12-hex-sha>` in `ultra.json` + `ultra.lock` so MVS can order commits chronologically.
- **`@latest`:** Valid **only** as CLI input to `ultra get <pkg>@latest`; immediately resolved to the highest non-prerelease tag (or default branch HEAD pseudo-version if untagged) and written concretely into `ultra.json` + `ultra.lock`.

**Selection algorithm — Minimal Version Selection (MVS):**
- `O(V + E)`, ~200 LOC, zero backtracking, 100% deterministic from the `ultra.json` graph alone; upgrades happen only on explicit `ultra get`.
- Each fetched module's `ultra.json` supplies its `requires` map; MVS picks `max(version)` across all edges for each `<module-path>`.
- `replace` entries in transitive modules are ignored (only the main module's `ultra.json` controls replacements).
- Incompatible major versions use distinct paths (`.../pkg` vs `.../pkg/v2`), so diamond dependencies across major versions coexist cleanly.

---

### 3.4 Pure-Ultra Transport (TLS 1.3 + HTTP/1.1, Zero `curl`/Zero `git`) & Cache Layout

#### Zero External Dependencies

`ultra` **never** spawns `curl`, `git`, `wget`, or `tar`, and **never** `dl_open`s OpenSSL / libcurl / SecureTransport / WinHTTP. The single static `ultra` binary carries a minimal, self-contained **pure-Ultra TLS 1.3 + HTTP/1.1 client** in `lib/`, preserving static Linux ELF output and 100% identical behavior across macOS, Linux, Windows, and minimal containers.

#### Pure-Ultra TLS 1.3 Client (`lib/net/tls/client.ultra`)

Strictly **TLS 1.3 client only (RFC 8446)** — zero TLS 1.2/1.1/1.0 fallback, zero server-side code in `ultra`, zero renegotiation, zero RSA key transport, zero CBC/RC4/SHA-1 cipher suites:

1. **Key exchange & transcript:**
   - Ephemeral **X25519** (`RFC 7748`, `supported_groups = [0x001d]`) using constant-time Montgomery ladder over `GF(2^255 - 19)`.
   - **HKDF-SHA256** (`RFC 5869`) + `HKDF-Expand-Label` (`RFC 8446 §7.1`) over SHA-256 transcript hashes (plus HKDF-SHA384 if `TLS_AES_256_GCM_SHA384` is negotiated).
   - Handshake extensions: **SNI** (`server_name`, `0x0000`), **ALPN** (`http/1.1`, `0x0010`), `supported_versions = [0x0304]` (`0x002b`), `supported_groups`, `key_share`, `signature_algorithms` (`ecdsa_secp256r1_sha256`, `rsa_pss_rsae_sha256`, `ed25519`).
   - Full RFC 8446 state machine: `ClientHello` -> optional `HelloRetryRequest` -> `ServerHello` -> handshake traffic keys -> `EncryptedExtensions` -> `Certificate` -> `CertificateVerify` -> server `Finished` -> application traffic keys -> client `Finished` -> `KeyUpdate` -> `close_notify`.
   - **Session resumption (PSK / `NewSessionTicket`):** Explicitly **optional / deferred to Phase 2** (CLI package fetches open only a handful of connections; omitting PSK keeps Phase 1a state-machine surface tiny).
2. **AEAD record layer:**
   - **`TLS_AES_128_GCM_SHA256` (`0x1301`):** Mandatory-to-implement per RFC 8446 §9.1; constant-time bitsliced AES-128 + branchless `GF(2^128)` GHASH.
   - **`TLS_CHACHA20_POLY1305_SHA256` (`0x1303`):** RFC 8439, naturally constant-time and fast in pure software on ARM64/x86_64/RISC-V; preferred by Cloudflare (`ultra.leostera.dev`) and supported by GitHub/GitLab/Codeberg.
3. **X.509 v3 Certificate Chain Verification (`lib/crypto/x509.ultra`):**
   - Strict ASN.1 DER parser (rejects indefinite lengths, non-minimal encodings, trailing garbage).
   - Verifies leaf -> intermediate(s) -> trust anchor signature chain (**ECDSA P-256** + **RSA-PSS / RSA-PKCS#1 v1.5** + optional **Ed25519**), `notBefore <= now <= notAfter`, `BasicConstraints` (`CA=true`, `pathLenConstraint`), `KeyUsage` (`keyCertSign`, `digitalSignature`), `ExtendedKeyUsage` (`id-kp-serverAuth`), and RFC 6125 hostname matching against `SubjectAlternativeName` (`dNSName`, single-label wildcard `*.example.com`).
   - **Trust store (recommended default + override):**
     - **Option A (Recommended):** Embed a release-refreshed **zlib-compressed Mozilla NSS server-auth root CA bundle** (~140 active roots: **~38–45 KiB compressed** in the `ultra` binary, decompressed on demand via `lib/encoding/zlib`) + explicit `--ca-bundle <pem>` CLI flag for corporate/private CAs and offline test servers. Works identically on Linux, macOS, Windows, and minimal scratch containers without OS-specific Keychain/CryptoAPI FFI.
     - **Option B (Rejected as sole store):** Pinning only Cloudflare + GitHub SPKIs (~1 KiB) breaks on Universal SSL issuer rotation (Google Trust Services / Let's Encrypt / DigiCert / SSL.com) and fails on Codeberg, GitLab, and vanity domains.
   - **Revocation:** Explicit non-goal (no OCSP/CRL network side-calls during handshake — matching Go `crypto/tls` and `rustls`, avoiding availability flakes and privacy leaks; short-lived ACME/Cloudflare certs + embedded `ULTRA_STD_H1` / `ultra.lock` pins provide stronger integrity guarantees).

#### Crypto Inventory Status (Reconciled with Parallel Audit `71df2e0c`)

| Primitive | Status in `main` | Needed for TLS 1.3 | Est. New LOC |
|---|---|---|---:|
| `SHA-256`, `SHA-512`, `HMAC` | **In-tree** (`lib/crypto/{sha256,sha512,hmac}.ultra`) | Add `SHA-384` IV wrapper (~40 LOC) if needed | ~40 |
| `CSPRNG` (`lib/crypto/rand.ultra`) | *Pending audit `71df2e0c`* | OS entropy syscall (`getrandom` / `getentropy` / `BCryptGenRandom`, zero `dl_open`) | ~80 |
| `HKDF-SHA256` (`lib/crypto/hkdf.ultra`) | *Pending audit `71df2e0c`* | RFC 5869 `Extract`/`Expand` + TLS `Expand-Label` | ~110 |
| `X25519` (`lib/crypto/x25519.ultra`) | New | Constant-time RFC 7748 Montgomery ladder (`GF(2^255-19)`) | ~260 |
| `ChaCha20-Poly1305` (`lib/crypto/chacha20_poly1305.ultra`) | New | RFC 8439 AEAD (`TLS_CHACHA20_POLY1305_SHA256`) | ~320 |
| `AES-128-GCM` (`lib/crypto/aes_gcm.ultra`) | New | Constant-time bitsliced AES-128 + GHASH (`TLS_AES_128_GCM_SHA256`) | ~480 |
| `ECDSA P-256` (`lib/crypto/p256.ultra`) | New | Curve P-256 verify for `CertificateVerify` & X.509 chains | ~480 |
| `RSA-PSS / PKCS#1 v1.5` (`lib/crypto/rsa.ultra`) | New | Bigint modular exponentiation + PSS/PKCS#1 v1.5 verify (most Root CAs use RSA-2048/4096) | ~360 |
| `ASN.1 DER + X.509 v3` (`lib/crypto/x509.ultra`) | New | Strict chain, validity, EKU, SAN hostname verification | ~550 |
| `TLS 1.3 Client` (`lib/net/tls/client.ultra`) | New | RFC 8446 record layer, handshake state machine, SNI/ALPN | ~650 |
| `Mozilla CA Bundle` (`lib/crypto/ca_roots.ultra`) | New | Zlib-compressed Mozilla NSS server-auth roots (generated at release cut) | ~40 KiB data |

*(Placeholder: exact existing primitives, constant-time utilities, and CSPRNG bindings will be reconciled with parallel crypto inventory audit `71df2e0c` before Phase 1a implementation begins.)*

#### Minimal Pure-Ultra HTTP/1.1 Client (`lib/web/http/client.ultra`, ~320 LOC)

Built directly over `lib/net/socket.ultra` + `lib/net/dns.ultra` + `lib/net/tls/client.ultra` + existing `lib/web/http/{parser,chunked,url}.ultra`:
- Supports `GET` and `HEAD` over `https://`, `http://` (loopback/explicit local mirror), and `file://`.
- Features: `Host`, `User-Agent: ultra/<ver>`, `If-None-Match`, `Content-Length` & `Transfer-Encoding: chunked`, bounded redirect following (`<= 5` hops; refuses `https://` -> `http://` downgrade), connect (`10s`) / read (`15s`) / total (`60s`) timeouts, hard body caps (`<= 16 MiB` archive, `<= 64 KiB` JSON), and **streaming SHA-256** directly to `<cache-dir>/tmp/` without holding full tarballs in memory.

#### Git-Free Direct Host Resolution (Zero `git` Binary Ever)

When `--proxy direct`, `--direct <glob>`, or `,direct` fallback is used, `ultra` talks directly to public HTTPS API + tarball endpoints — never spawning `git`:

| Module Host | Tag / Version Discovery (HTTPS JSON) | Archive Download (HTTPS `.tar.gz`) |
|---|---|---|
| `github.com/<owner>/<repo>` | `GET https://api.github.com/repos/<owner>/<repo>/tags?per_page=100` (and `/commits/<sha>` for pseudo-versions) | `GET https://codeload.github.com/<owner>/<repo>/tar.gz/refs/tags/<ver>` (or `/tar.gz/<sha>`) |
| `gitlab.com/<owner>/<repo>` | `GET https://gitlab.com/api/v4/projects/<urlenc(owner/repo)>/repository/tags` | `GET https://gitlab.com/<owner>/<repo>/-/archive/<ver>/<repo>-<ver>.tar.gz` |
| `codeberg.org/<owner>/<repo>` | `GET https://codeberg.org/api/v1/repos/<owner>/<repo>/tags` | `GET https://codeberg.org/<owner>/<repo>/archive/<ver>.tar.gz` |
| `std` / `ultralang/<pkg>` | Embedded `ULTRA_STD_VERSION` or GitHub Releases API | `GET https://github.com/leostera/ultralang/releases/download/<ver>/ultralang-<pkg>-<ver>.tar.gz` |
| Local `replace` | N/A | Local directory (`../local-pkg`) or `file:///abs/path` (zero network) |

#### Explicit Build-Time `net` Capability (Never Silent)

| Command | Network Allowed? | Behavior on Uncached `std` or Remote Module |
|---|---|---|
| `ultra build`, `run`, `test`, `check`, `effects`, `tidy` | **Never** (strictly offline by default) | Fail closed (exit `4`) with exact remediation: `run 'ultra setup'` (for `std`) or `run 'ultra mod download' / 'ultra get <pkg>@<ver>'` |
| `ultra build\|run\|test --fetch` (opt-in) | **Yes** (unless `--offline` or `--frozen` is set) | Explicitly allows one-shot fetch of missing pinned `std` or locked modules before compiling |
| `ultra setup`, `ultra get`, `ultra mod download`, `ultra mod tidy` | **Yes** (explicit build-time `net` capability) | Fetches missing packages via pure-Ultra TLS 1.3 + HTTP/1.1, verifies `h1:` hash, updates cache. `--offline` forbids network here too. |

#### Content-Addressed Cache Layout (Settled: XDG on Linux + macOS)

- **Location precedence (flags-over-env, 0 new required env vars):**
  1. Explicit `--cache-dir <dir>` CLI flag (always wins)
  2. Standard OS cache directory:
     - **Linux & macOS (settled):** `$XDG_CACHE_HOME/ultra/pkg` if `XDG_CACHE_HOME` is set, else `$HOME/.cache/ultra/pkg`
     - **Windows:** `%LOCALAPPDATA%\ultra\cache\pkg`
- **Directory layout:**
  ```text
  <cache-dir>/
    download/std/@v/<vMAJOR.MINOR>.tar.gz             # raw verified std archive
    download/<host>/<owner>/<repo>/@v/<ver>.tar.gz    # raw verified remote archive
    src/h1/<64-hex-sha256>/                           # immutable unpacked tree (chmod a-w), shared by std & remote pkgs
    index/std/@v/<vMAJOR.MINOR>.h1                    # 1-line text pointer -> <64-hex-sha256>
    index/<mod>/@v/<ver>.h1                           # 1-line text pointer -> <64-hex-sha256>
    tmp/<pid>-<clock_ns>/                             # ephemeral staging dir (removed on exit)
  ```
- **Atomic install & pruning:** Downloads stream into `tmp/<pid>-<ns>/archive.tar.gz` while hashing `sha256`, unpack in pure Ultra (`lib/encoding/zlib` + USTAR tar) rejecting symlinks/device nodes/absolute paths/`..`, verify `h1:`, strip write bits (`0555`/`0444`), and atomically `path_rename` into `src/h1/<hex>/`. Stale `std` or unused module trees from older toolchains are prunable via `ultra mod cache-gc [--keep-std <ver>]`.

---

### 3.5 Integrity & Supply Chain

1. **`h1:` directory hash algorithm** (compatible with Go's `dirhash.Hash1`):
   - Recursively collect all regular files inside the unpacked module root (excluding `.git/`).
   - Reject any symlink, hardlink outside tree, FIFO, socket, or device node (fail closed).
   - Enforce safety limits: `<= 16 MiB` compressed, `<= 64 MiB` unpacked, `<= 10,000` files.
   - Normalize paths to POSIX `/`, sort lexicographically by raw UTF-8 bytes, hash each file (`"{sha256_hex}  {rel_path}\n"`), output `h1:` + `base64_encode(sha256_raw(manifest))`.
2. **Compiler-embedded `std` hash pin (strict 1:1 per compiler `vMAJOR.MINOR`, settled):**
   - At release build time (`tools/release/cut.sh` / `.github/workflows/release.yml`), the release pipeline builds canonical `std-<vMAJOR.MINOR>.tar.gz` from repo `lib/` (per `lib/ultra.json`), computes its exact `h1:` and `tar_sha256`, and stamps `lib/compiler/std_pin.ultra`:
     ```ultra
     const ULTRA_STD_VERSION = "v0.91"
     const ULTRA_STD_H1      = "h1:<base64-sha256>"
     const ULTRA_STD_SHA256  = "<64-hex-sha256>"
     ```
   - In unreleased dev checkouts (`ULTRA_STD_H1 == ""`), workspace `./lib/` resolves directly; in every released `ultra` binary, `ULTRA_STD_H1` is non-empty and mandatory (strictly pinned 1:1 to that compiler's `vMAJOR.MINOR`).
   - On `ultra setup` / `ultra get std` and `--frozen` builds: `ultra` verifies the unpacked `std` tree against `ULTRA_STD_H1` and exits `5` on any 1-bit mismatch. A compromised proxy cannot swap `std`.
3. **Verification points for third-party & `ultralang/cf` packages:**
   - **On fetch:** Always computes `h1:`; mismatch against `ultra.lock` aborts with exit `5` (`ERR_HASH_MISMATCH`).
   - **On `ultra mod verify`:** Re-verifies `std` (against `ULTRA_STD_H1`) and every locked package in cache/`vendor/`.
   - **On `ultra build|run|test --frozen`:** Re-verifies `std`, every loaded remote module, and `ultra.json == ultra.lock` before compiling (exit `5` on drift or tamper).
4. **Zero install-time code execution:** Fetched modules are passive source/data files + `ultra.json` only — no post-install hooks, no `build.rs`, no proc-macros.
5. **Optional checksum DB (Phase 2):** `--sumdb <url>` + `--no-sumdb <glob>`.

---

### 3.6 Resolution Mechanics

1. **Module root discovery:** Walk ancestors from the target `.ultra` file's directory (or CWD) for `ultra.json`.
2. **Longest-prefix module match (remote & `ultralang/*`):** Match longest `<module-path>` in `ultra.json` + transitive `ultra.lock` graph -> resolve `mod_root` via `replace` -> `./vendor/<mod>` -> `<cache-dir>/src/h1/<lock-hex>` -> fail closed (`3`/`4`).
3. **File mapping & jailing:** Empty subpath -> `<mod_root>/lib.ultra`; non-empty `subpath` -> `<mod_root>/<subpath>.ultra` xor `<mod_root>/<subpath>/lib.ultra`. Relative `use ./wire` inside a fetched module is jailed strictly inside `mod_root` (any `use ../../escape` exits `3`).
4. **Cycles, diamond dedup & symbol isolation:** Canonical cache paths deduplicate diamonds automatically via `visited_paths` in `uc_load_file_ex`; DFS catches cycles; per-file `mod_id` isolates `_private` and `export`.
5. **Complete resolution precedence (flags-over-env):**
   - **Relative (`./`, `../`, `/`):** importing file's directory (jailed to `mod_root` if inside a fetched module).
   - **Remote (`first_seg` contains `.`, or `ultralang/*`):** `replace` -> `vendor/` -> `ultra.lock` cache -> fail closed (`3`/`4`).
   - **Bare `std` / workspace packages (dotless `first_seg`, e.g. `std/math`, `web/http`, `ui`):**
     1. Explicit `--lib-dir <dir>` (always wins — used by `ultraboot`, repo tests, custom overrides)
     2. Silent back-compat `ULTRA_LIB_PATH` / `ULTRA_LIB_DIR`
     3. Workspace ancestor `./lib/` (keeps in-repo development zero-ceremony & offline)
     4. Vendored `./vendor/std/` (when `--vendor` or `./vendor/std/` is present)
     5. **Content-addressed cached `std`** at `<cache-dir>/src/h1/<ULTRA_STD_H1>` (verified by embedded `ULTRA_STD_H1`)
     6. Local `<basedir>/<spec>` fallback
     7. Fail closed with **exit `4`** (`missing cached std@v0.91; run 'ultra setup' or pass --lib-dir <dir>`).

---

### 3.7 Compiler-Only Releases, `std` Bootstrap & Migration Touchpoints

#### What Ships in a Release (`v0.91+`)

| Artifact | Before (`v0.89`/`v0.90`) | After (`v0.91`, Compiler-Only Release) |
|---|---|---|
| Release tarball (`ultralang-<target>.tar.gz`) | `bin/ultra` (+ `ultrac`) + `share/ultralang/lib/**` (~2–4 MiB extra) + `manifest.json` | **Single `ultra` binary** (plus `ultrac` symlink/shim during RFD0038 window) + `manifest.json` |
| Native OS installers (`.deb`, `.rpm`, `.AppImage`, `.dmg`, `.pkg`, `.msi`, `.msix`, `.zip`) | Full `bin/` + `share/ultralang/lib/` + `--default-lib-dir` wrappers | **Compiler binary only** (`ultra` + desktop/metadata; zero `share/ultralang/lib/`, zero `--default-lib-dir` wrappers) |
| Standard library (`std`) | Duplicated inside every tarball + all 8 installers | Published **once** per release to `/pkg/std/@v/<vMAJOR.MINOR>.tar.gz` (+ GitHub Release attachment `ultralang-std-<vMAJOR.MINOR>.tar.gz`), hash-pinned 1:1 inside `ultra` |
| Cloudflare Workers/DO (`ultralang/cf`) | Not shipped | Published **once** per release to `/pkg/ultralang/cf/@v/<vMAJOR.MINOR>.tar.gz`; zero CF code in `ultra` binary or release archive |

#### Fresh-Machine Bootstrap & Upgrade Flow (Settled)

1. **`install.sh` / `install.ps1` (default):** Installs the single `ultra` binary directly into `$INSTALL_DIR` and invokes `ultra setup` to fetch + verify `std@<vMAJOR.MINOR>` into `~/.cache/ultra/pkg` (`%LOCALAPPDATA%\ultra\cache\pkg`). Passing `--no-std` / `-NoStd` or `--offline` skips `ultra setup`. On compiler upgrade (`v0.91` -> `v0.92`), `install.sh` fetches `std@v0.92`; old `src/h1/<v0.91>` stays intact for older binaries and can be reclaimed via `ultra mod cache-gc`.
2. **Native OS installers (`.deb`, `.rpm`, `.pkg`, `.dmg`, `.msi`, `.msix`, `.AppImage`, `.zip`):** Never perform network I/O inside `postinst`/MSI actions; install `ultra` cleanly and prompt `ultra setup` on first missing-`std` run (exit `4`).
3. **Air-gapped / pre-seeded / vendored machines:** Use `ultra setup --archive <ultralang-std.tar.gz>`, pre-seeded `--cache-dir`, `--lib-dir <dir>`, or `--vendor` (`./vendor/std/`).
4. **In-repo development:** Workspace `./lib/` resolves automatically at priority #3 with zero network or cache setup.

#### Repo Touchpoint Audit (Files Updated for Compiler-Only Releases)

| File / Surface | Current Behavior (`main`) | Updated Behavior (Compiler-Only Release) |
|---|---|---|
| `lib/compiler/std_pin.ultra` *(new)* | N/A | Holds `ULTRA_STD_VERSION`, `ULTRA_STD_H1`, `ULTRA_STD_SHA256` (empty in dev; stamped at release build) |
| `lib/compiler/loader.ultra` | Probes `--default-lib-dir` & installed `share/ultralang/lib` prefixes | Keeps `--lib-dir` + workspace `./lib/`; resolves `std` from `<cache-dir>/src/h1/<ULTRA_STD_H1>` |
| `sites/ultra.leostera.dev/install.sh` & `install.ps1` | Copies `share/ultralang/lib/`, creates `--default-lib-dir` wrappers | Installs `ultra` binary directly (zero wrappers), runs `ultra setup` by default (`--no-std`/`-NoStd`/`--offline`/`--std-archive` flags) |
| `lib/binfmt/pkg.ultra` | `--prefix` packages `bin/` + `share/ultralang/lib/` + `.cmd`/`AppRun` wrappers | Simplifies toolchain packaging to `ultra` binary + metadata (zero `share/ultralang/lib/`, zero `--default-lib-dir` shims) |
| `tools/release/cut.sh` | Cuts version bumps & triggers `release.yml` | Also builds canonical `std` & `ultralang/cf` tarballs, publishes to `https://ultra.leostera.dev/pkg/`, refreshes CA roots if needed, and stamps `lib/compiler/std_pin.ultra` |
| `.github/workflows/release.yml` | Stages `share/ultralang/lib/` into tarballs & all 8 installers; runs clean-env `ultra run` | Publishes `ultralang-std-<ver>.tar.gz` + `ultralang-cf-<ver>.tar.gz`; runs post-install smoke via `ultra setup --archive <std.tar.gz>` + `ultra run --offline --frozen` |
| `tools/ultraboot/release.ultra`, `installed.ultra`, `finish.ultra` | Stages `share/ultralang/lib` into bootstrap release tarball & tests installed phase | Stages compiler-only tarball + sibling `std` archive; installed-phase proof runs `ultra setup --archive <std.tar.gz> --cache-dir <tmp>` then verifies `ultra` offline under confinement |
| `tools/ultraboot/ci/verify-packaging.sh` | Asserts `share/ultralang/lib/std/lib.ultra` inside every tarball; tests `install.sh` | Asserts compiler-only tarballs (`bin/ultra`, zero `share/ultralang/lib/`), tests `install.sh --archive ... --std-archive ...` clean-env `ultra run --offline` |
| `tests/compiler/lib_loader_path_test.ultra` & `native_installers_test.ultra` | Tests `share/ultralang/lib` discovery & full-prefix installer entries | Verifies cached `std` (`h1:` checked), exit `4` on missing `std`, exit `5` on tampered `std`, and compiler-only installer payloads |

---

### 3.8 Cloudflare Library as a Remote Package (`./lib/cf` -> `ultralang/cf`)

The Cloudflare Workers & Durable Objects runtime + bindings library is a **normal first-party package**, NOT baked into the `ultra` compiler or release archives:

- **Repo home:** `./lib/cf/` (developed & tested in-tree via workspace `./lib/` with zero network).
- **Published package:** `ultralang/cf`, served at `https://ultra.leostera.dev/pkg/ultralang/cf/@v/<vMAJOR.MINOR>.tar.gz` (+ `.ultra.json`, `.info`), installed via `ultra get ultralang/cf` (`"requires": { "ultralang/cf": "v0.91" }`).
- **Expected package layout (`lib/cf/ultra.json`):**
  - `lib/cf/ultra.json` — `"name": "ultralang/cf"`, `"targets": ["wasm", "wasi"]`, `"include"` lists `.ultra` modules + `glue/worker_shim.mjs`.
  - `lib/cf/lib.ultra` — umbrella re-export (`use cf` / `use ultralang/cf`).
  - `lib/cf/worker.ultra` — Worker `fetch(req, env, ctx) -> Response` (plus `scheduled` / `queue`) entry contract.
  - `lib/cf/env.ultra` — typed `env` bindings accessor (KV, R2, D1, Durable Object namespaces, Queues, secrets).
  - `lib/cf/do.ultra` — Durable Object base/shim (`fetch`, transactional `storage` get/put/delete/list, `alarm`, WebSocket hibernation hooks).
  - `lib/cf/kv.ultra`, `lib/cf/r2.ultra`, `lib/cf/d1.ultra`, `lib/cf/queues.ultra` — pure-Ultra wrappers over host binding calls.
  - `lib/cf/http.ultra` — `Request` / `Response` / headers / status helpers bridging `web/http`.
  - `lib/cf/glue/worker_shim.mjs` — tiny JS glue module bundled alongside the compiled `.wasm` when deploying a Worker (`cf deploy`).
- **Zero compiler bloat:** `ultra` itself contains zero Cloudflare-specific code, zero embedded JS shims, and zero CF target special-cases beyond standard Wasm/WASI compilation.
- **Target validation:** Because `lib/cf/ultra.json` declares `"targets": ["wasm", "wasi"]`, `ultra build --target=cortex-m0-bare` importing `use cf/worker` fails cleanly at load time (exit `3`).
- **Spike placeholder (to be filled in before implementation):** *The exact Wasm export/import ABI, linear-memory handle/buffer passing convention, async suspension/Promise bridge, and `workerd` JS shim contract for `lib/cf` will be finalized from the Workers + Durable Objects spike (`3360706a` / `8ae103a7`) results.*

---

### 3.9 Targets, Sandboxing & `ultraboot`

- **All targets supported identically:** Remote modules, `std`, and `ultralang/cf` resolve into `.ultra` compilation units inside `lib/compiler/loader.ultra` before IR generation, compiling cleanly across `macos-{arm64,x86_64,universal}`, `linux-{arm64,x86_64,riscv64}`, `windows-{x86_64,arm64}`, `wasm`, `wasi`, GPU (`metal`/`ptx`/`wgsl`), MCU (`riscv32-bare`/`cortex-m4-bare`/`cortex-m0-bare`), and `emit-c`.
- **Wasm / WASI (including Cloudflare Workers):** Zero runtime package loader — modules compile AOT into the single `.wasm` image.
- **Offline CI & `ultraboot`:** Repo builds use `--lib-dir lib` (zero network); `ultraboot` runs 100% offline under `--network none` / Landlock / Seatbelt, and static Linux ELF output is preserved because pure-Ultra TLS 1.3 requires zero `dl_open`.
- **`ultra pull` capsules (`UPUL`):** Embedded merged source includes `#@mod` headers for resolved remote modules, preserving full recovery from compiled binaries.

---

### 3.10 Single-Binary `ultra` CLI Surface (v0.90+ / RFD0038)

All commands live in the single `ultra` binary with explicit flags (flags-over-env):

```text
ultra setup [--cache-dir <dir>] [--proxy <url|direct|off>] [--archive <std.tar.gz>] [--ca-bundle <pem>]
ultra mod init <module-path>
ultra get <module-path>[@<ver|sha|latest>] [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--ca-bundle <pem>] [--auth-file <path>] [--offline]
ultra get <script.ultra> [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--ca-bundle <pem>] [--auth-file <path>]
ultra mod tidy [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--ca-bundle <pem>] [--auth-file <path>] [--offline]
ultra mod download [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--ca-bundle <pem>] [--auth-file <path>] [--frozen]
ultra mod verify [--cache-dir <dir>] [--vendor]
ultra mod vendor [--cache-dir <dir>] [--include-std]
ultra mod cache-gc [--cache-dir <dir>] [--keep-std <ver,...>] [--dry-run]
ultra mod graph

# Flags added to ultra build | run | test | check | effects | tidy:
  --offline             Forbid all network I/O (default for build/run/test/check)
  --fetch               Explicit one-shot opt-in to fetch missing pinned std / locked deps (rejected with --offline/--frozen)
  --frozen              Verify ultra.json == ultra.lock, embedded std h1:, and cached hashes before compiling
  --vendor              Resolve remote modules (and vendor/std if present) exclusively from ./vendor/
  --cache-dir <dir>     Override default OS module cache directory
  --ca-bundle <pem>     Override or augment embedded CA root bundle for TLS 1.3 verification
  --auth-file <path>    (Phase 1b) Read credentials for private --direct hosts from file (flags-over-env; zero secret env vars)
  --lib-dir <dir>       Override stdlib/local library search root (always beats cache & silent back-compat env)
```

**Deterministic exit codes:**

| Code | Meaning |
|---:|---|
| `0` | Success |
| `1` | Compilation, verification, or runtime error |
| `2` | CLI usage error or malformed `ultra.json` / `ultra.lock` |
| `3` | Module resolution error (undeclared remote import, cycle, ambiguity, incompatible target, path-escape attempt) |
| `4` | Offline / uncached `std` or dependency (prints exact `ultra setup` / `ultra get` / `ultra mod download` command) |
| `5` | Integrity or TLS verification failure (embedded `std` `h1:` mismatch, `ultra.lock` `h1:` mismatch, invalid X.509 cert/chain, tampered cache/vendor, or `--frozen` drift) |

---

### 3.11 Non-Goals & Phased Split (Zero `curl`/`git` in Every Phase)

**Non-goals (explicitly excluded):**
- Zero external runtime binaries (`curl`, `git`, `wget`, `tar`) and zero OpenSSL/libcurl FFI in any phase.
- No TLS 1.2/1.1/1.0 legacy protocol support and no OCSP/CRL revocation lookups.
- No central mutable package registry or user account/token database.
- No bundled `share/ultralang/lib/` or Cloudflare runtime glue inside the `ultra` release binary or OS installers.
- No install-time or build-time lifecycle scripts (`preinstall`, `postinstall`, `build.rs`).
- No dynamic runtime package loading (`import()` over HTTP at runtime).
- No new user-facing `ULTRA_*` environment knobs without CLI flag equivalents (`check-env-flags.mjs --strict-no-gaps` stays at 0 gaps).

**Phased Split (Plan of Record — Zero `curl`/`git` in Every Phase):**

The **Phase 1a / Phase 1b split is the accepted plan of record**, keeping pure-Ultra TLS 1.3 + package management cleanly verifiable with zero `curl`/`git` fallback at any step:

- **Phase 1a — Pure-Ultra TLS 1.3 + Proxy/Tarball Fetch + Compiler-Only `std` (`v0.91`, public repos):**
  - Crypto & TLS (T1/T2 build tracks): `lib/crypto/{rand,hkdf,x25519,chacha20_poly1305,aes_gcm,p256,rsa,x509,ca_roots}.ultra` (both `TLS_AES_128_GCM_SHA256` and `TLS_CHACHA20_POLY1305_SHA256`; both ECDSA P-256 and RSA-PSS/PKCS#1 v1.5; embedded ~40 KiB zlib-compressed Mozilla NSS CA bundle), `lib/net/tls/client.ultra` (strict TLS 1.3-only), `lib/web/http/client.ultra` (RFC 8448 & RFC 7748/8439/5116 test vectors green).
  - Proxy Worker: `sites/ultra-pkg-proxy/` deployed to `ultra.leostera.dev/pkg/*` (R2 write-once cache + edge Cache API + upstream VCS ingest).
  - Package core: `ultra.json` + `ultra.lock` (via `lib/std/json.ultra`), compiler-pinned `std` (`lib/compiler/std_pin.ultra`), `ultralang/cf` (`lib/cf/ultra.json`), domain-qualified `use`, MVS, `h1:` dirhash, XDG content-addressed cache, single-file `@ver` support.
  - CLI & compiler-only releases: `ultra setup`, `ultra get` (via default `--proxy https://ultra.leostera.dev/pkg`, `http://`, `file://`), `ultra mod init|download|tidy|verify|graph`, `--offline`/`--fetch`/`--frozen`/`--vendor`/`--cache-dir`/`--ca-bundle`, and compiler-only release migration (`cut.sh`, `release.yml`, `install.{sh,ps1}`, `pkg.ultra`, `ultraboot`, `verify-packaging.sh`).
- **Phase 1b — Direct HTTPS Git-Host Resolution, Private Auth (`--auth-file`), Vendoring & Cache GC (`v0.91` follow-up or `v0.92`):**
  - Direct HTTPS origin adapters (`github.com` `api.github.com` + `codeload.github.com`, `gitlab.com`, `codeberg.org`) enabling `--proxy direct`, `--direct <glob>`, and `,direct` fallback with zero `git` binary.
  - Private repo auth via explicit `--auth-file <path>` flag (flags-over-env, zero secret env tokens).
  - `ultra mod vendor [--include-std]` and `ultra mod cache-gc`.
- **Phase 2 (`v0.92+`):**
  - HTML `<meta name="ultra-import">` vanity domains, `/pkg/index` + `--sumdb`, `/pkg/releases/*` CDN mirror integration in `install.sh`/`install.ps1`, optional TLS 1.3 PSK session resumption, `ultra mod why` / `ultra mod edit`.

---

## 4. Proxy & CDN (`sites/ultra-pkg-proxy/` -> `https://ultra.leostera.dev/pkg/*`)

To give users fast global downloads of `std`, `ultralang/cf`, and third-party packages, protect against upstream repo deletion or tag force-pushes, and allow cheap MVS metadata resolution, UltraLang ships a dedicated read-through **package proxy & CDN** at **`https://ultra.leostera.dev/pkg/*`**.

### 4.1 Deployment & Architecture (Separate Cloudflare Worker + R2 + Edge Cache)

- **Separate Worker (`sites/ultra-pkg-proxy/`):** Lives in its own directory (`sites/ultra-pkg-proxy/cloudflare.config.ts`, `src/index.ts`, `deploy.sh`) mounted on Cloudflare Worker route **`ultra.leostera.dev/pkg/*`**, completely decoupled from `sites/ultra.leostera.dev/`. Isolates R2, rate-limiting, and denylist KV bindings and deploys independently of site rebuilds.
- **Deployment:** Identical Cloudflare CLI OAuth workflow (zero `CLOUDFLARE_API_TOKEN`):
  ```sh
  cd sites/ultra-pkg-proxy
  XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal
  ```
- **Three-tier storage hierarchy:**
  1. **L1 — Cloudflare Edge Cache (`caches.default`):** Sub-20ms PoP-local hits for immutable `std`, `ultralang/cf`, third-party tarballs, `.ultra.json`/`.info` metadata, and content-addressed blobs.
  2. **L2 — Cloudflare R2 (`ultra-pkg-cache` bucket):** Durable, write-once object store with zero egress fees (`std/@v/*`, `ultralang/<pkg>/@v/*`, `mod/<escaped-mod>/@v/<ver>.{info,ultra.json,tar.gz,zip}`, `blobs/sha256/<64-hex>`).
  3. **L3 — Upstream Origin:** Public Git hosts (`github.com`, `gitlab.com`, `codeberg.org`, and Phase-2 `<meta name="ultra-import">` hosts) fetched **once** on cold cache miss, normalized, hashed, and persisted write-once to R2.

### 4.2 URL Surface

Uppercase ASCII letters in `<mod>` are case-escaped as `!<lower>` (e.g., `github.com/Acme/Foo` -> `github.com/!acme/!foo`) so URLs and R2/local cache keys remain collision-free on case-insensitive filesystems (macOS APFS, Windows NTFS).

| Endpoint | Response | Mutability / TTL | Purpose |
|---|---|---|---|
| `GET /pkg/std/@v/<vMAJOR.MINOR>.tar.gz` | `application/gzip` (`std` package for compiler release) | **Immutable** (`max-age=31536000, immutable`) | Compiler-pinned `std` download (`ultra setup` / `ultra get std`) |
| `GET /pkg/std/@v/<vMAJOR.MINOR>.ultra.json` | `application/json` (`lib/ultra.json` manifest) | **Immutable** (`max-age=31536000, immutable`) | `std` package metadata & target compatibility |
| `GET /pkg/ultralang/<pkg>/@v/<ver>.{info,ultra.json,tar.gz,zip}` | First-party package (e.g. `ultralang/cf`) | **Immutable** (`max-age=31536000, immutable`) | Workers/DO `lib/cf` + future first-party packages |
| `GET /pkg/<mod>/@v/list` | `text/plain` (newline-separated sorted versions) | Mutable (`max-age=300, stale-while-revalidate=600`) | Version discovery for `ultra get <mod>@latest` |
| `GET /pkg/<mod>/@latest` | `application/json` (`{version, time, h1, tar_sha256}`) | Mutable (`max-age=300, stale-while-revalidate=600`) | Fast single-RTT `@latest` resolution |
| `GET /pkg/<mod>/@v/<ver>.info` | `application/json` (`{version, time, h1, tar_sha256, origin, commit}`) | **Immutable** (`max-age=31536000, immutable`) | Exact provenance & hashes for `ultra.lock` |
| `GET /pkg/<mod>/@v/<ver>.ultra.json` | `application/json` (module's `ultra.json`, or synthetic `{"name":"<mod>","version":"<ver>","requires":{}}`) | **Immutable** (`max-age=31536000, immutable`) | Fast MVS graph resolution without downloading full tarballs |
| `GET /pkg/<mod>/@v/<ver>.tar.gz` | `application/gzip` (canonical normalized USTAR tarball) | **Immutable** (`max-age=31536000, immutable`) | Primary archive format (native pure-Ultra `lib/encoding/zlib`) |
| `GET /pkg/<mod>/@v/<ver>.zip` | `application/zip` (identical normalized file tree) | **Immutable** (`max-age=31536000, immutable`) | Optional ZIP mirror for Windows/external tooling |
| `GET /pkg/blobs/sha256/<64-hex>` | `application/octet-stream` (exact raw artifact bytes) | **Immutable** (`max-age=31536000, immutable`) | Content-addressed fetch directly from locked or embedded `sha256` digest |
| `GET /pkg/index?since=<RFC3339>&limit=<N>` | `application/x-ndjson` (`{path, version, h1, timestamp}` lines) | Append-only (`max-age=60`) | Auditable discovery feed & future transparency log |
| `GET /pkg/releases/<vMAJOR.MINOR>/<asset>` | Compiler-only release tarball / installer / `SHA256SUMS` | **Immutable** (`max-age=31536000, immutable`) | Read-through CDN mirror of GitHub Releases for `install.sh` / `install.ps1` |

**Archive normalization on ingest:** On cache miss, the Worker fetches the upstream tarball, strips host-specific top-level prefixes (`<repo>-<tag>/`), validates `ultra.json` (applying `include`/`exclude` globs), rejects symlinks/hardlinks/device nodes/`..` paths, sorts entries lexicographically, zeroes mtime/uid/gid, re-packs a deterministic USTAR `.tar.gz` rooted at `<mod>@<ver>/`, computes `tar_sha256` + `h1:`, and writes `blobs/sha256/<tar_sha256>` + `mod/<escaped-mod>/@v/<ver>.{tar.gz,ultra.json,info}` to R2.

### 4.3 Cache Semantics, Immutability & Client Verification

- **Headers on immutable endpoints:** `Cache-Control: public, max-age=31536000, immutable`, `ETag: "sha256:<64-hex>"`, `X-Ultra-DirHash: h1:<base64>`, `X-Ultra-Sha256: <64-hex>`, `X-Content-Type-Options: nosniff`.
- **Write-once R2 immutability:** `R2Bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } })` — never overwrites cached `<mod>@<ver>`, protecting against repo deletion or tag force-pushes.
- **Origin-fetch coalescing & negative caching:** Single-flight coalescing via Durable Object / lock key; upstream `404`/`410` cached for `60s`.
- **Untrusted proxy model:** Every `ultra` client independently recomputes `sha256(tarball)` and `h1(unpacked_tree)` via pure-Ultra `lib/crypto/sha256` and verifies against embedded `ULTRA_STD_H1` (for `std`) or `ultra.lock` (for all other packages), exiting `5` on any mismatch.
- **Client routing (settled):** Default `--proxy https://ultra.leostera.dev/pkg,direct`; `--proxy direct` bypasses proxy; `--direct <glob,...>` routes private hosts straight to origin without leaking private module names to `ultra.leostera.dev`; `--proxy off` / `--offline` forbids all network I/O.

### 4.4 Abuse Prevention & Worker Resource Limits

| Threat | Guardrail at `sites/ultra-pkg-proxy/` (`ultra.leostera.dev/pkg/*`) |
|---|---|
| SSRF / internal network probing | Strict public-host validation; reject IPs, `localhost`, `.local`, `.internal`, RFC 1918/4193/6598 ranges, non-HTTPS origins, and non-443 ports before `fetch()` |
| Tar bombs / storage exhaustion | Hard caps at ingest: `<= 16 MiB` compressed tarball, `<= 64 MiB` unpacked, `<= 10,000` files, `<= 64 KiB` `ultra.json`, `<= 3` redirect hops, `15s` origin timeout |
| Cold-miss amplification / origin DoS | Per-IP Worker Rate Limiting: `600 req/min` on L1/L2 cache hits; `20 cold origin fetches/min` (`200/day`) on misses; single-flight coalescing per `<mod>@<ver>` |
| Path injection / R2 key pollution | Strict module-path & version regex validation at edge (`400 Bad Request` before touching R2/origin) |
| Malicious / DMCA takedowns | Small KV/config denylist of `<mod>` or `<mod>@<ver>` returning `410 Gone` without mutating unaffected R2 objects |

---

## 5. Cost, Risk & Verification Plan

### 5.1 Estimated Implementation Cost & Binary Impact

| Module / Component | Est. LOC | Responsibility |
|---|---:|---|
| `lib/std/json.ultra` (existing, reused) | 0 new (1,526 existing) | RFC 8259 JSON parser/writer for `ultra.json`, `ultra.lock`, proxy `.info`, host tag APIs (+25–35 KiB) |
| `lib/crypto/{rand,hkdf,x25519,chacha20_poly1305,aes_gcm,p256,rsa,x509}.ultra` | ~2,670 (Ultra) | Pure-Ultra TLS 1.3 cryptographic primitives & strict X.509 v3 verifier *(reconcile with audit `71df2e0c`)* |
| `lib/crypto/ca_roots.ultra` | ~40 KiB compressed data | Embedded Mozilla NSS server-auth root CA bundle (refreshed at release cut) |
| `lib/net/tls/client.ultra` + `lib/web/http/client.ultra` | ~970 (Ultra) | Pure-Ultra TLS 1.3 client (RFC 8446) + streaming HTTP/1.1 client |
| `lib/compiler/std_pin.ultra` | ~15 (Ultra) | Compiler-embedded `(ULTRA_STD_VERSION, ULTRA_STD_H1, ULTRA_STD_SHA256)` |
| `lib/pkg/{manifest,mvs,dirhash,fetch,hosts}.ultra` | ~1,300 (Ultra) | `ultra.json`/`ultra.lock`, MVS, `h1:` dirhash, cache, proxy client, Phase 1b GitHub/GitLab/Codeberg HTTPS adapters |
| `lib/cli/mod_cmd.ultra` + `lib/compiler/loader.ultra` delta | ~540 (Ultra) | `ultra setup`, `ultra get`, `ultra mod *`, loader resolution & `mod_root` jail |
| `lib/ultra.json` & `lib/cf/ultra.json` (+ `lib/cf/*.ultra` per spike) | ~70 (manifests) | Package manifests for `std` and `ultralang/cf` (shipped via proxy, NOT in release binary) |
| `sites/ultra-pkg-proxy/` (separate Cloudflare Worker) | ~450 (TS) | `/pkg/*` route Worker, R2 write-once cache, tarball normalizer, `h1:` hasher, SSRF/size/rate guards |
| **Total (compiler binary)** | **~5,500 new LOC Ultra** | **Est. +260–320 KiB (+5.5–6.8%, incl. pure-Ultra TLS 1.3 + `std/json` + ~40 KiB CA roots) on single `ultra` binary (~4.74 MB -> ~5.03 MB); release archives *net shrink* by ~2–4 MiB each by dropping `share/ultralang/lib/`!** |

**Runtime & token overhead:**
- **Zero-cost when unused:** Single `path_stat("ultra.json")` walk short-circuits when no remote `use` is present (`< 50 µs`, `0 B` extra RSS).
- **Program token cost:** `0` added syntax tokens; measured via `evals` suite once implemented.
- **Policy guards:** `0` external binaries, `0` `dl_open`, `0` undocumented env vars (`check-env-flags.mjs --strict-no-gaps`), `0` legacy pointers (`--deny-legacy-ptrs`), `S2 == S3` byte identity preserved.

### 5.2 Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Cryptographic / TLS implementation bug (timing leaks, DER parser edge cases, handshake state errors) | Constant-time X25519/AES/ChaCha20-Poly1305; strict fail-closed DER parser; mandatory RFC 8448 / RFC 7748 / RFC 8439 / NIST Wycheproof-style KAT vectors + interop suite against OpenSSL/BoringSSL/Go TLS 1.3 servers; adversarial fuzz/negative cert tests (expired, wrong SAN, non-CA intermediate, tampered `Finished`, TLS 1.2 downgrade attempt) |
| Embedded CA bundle staleness | Refreshed automatically on every minor release cut (`tools/release/cut.sh`); `--ca-bundle <pem>` overrides/augments at runtime without rebuilding `ultra` |
| Compromised proxy tries to serve trojanized `std` or locked pkg | `ultra` embeds `ULTRA_STD_H1` + `ULTRA_STD_SHA256` at release build time; locked pkgs verified against `ultra.lock`; any 1-bit mismatch aborts with exit `5` |
| Fresh machine offline when running `ultra` | `install.sh`/`install.ps1` run `ultra setup` by default; `ultra setup --archive <std.tar.gz>`, `--lib-dir`, and `--vendor` support fully air-gapped installs |
| Malicious tarball (`../`, symlink, tar bomb) | Both proxy ingest and pure-Ultra client unpacker reject absolute paths, `..`, symlinks, hardlinks, and enforce `<= 16 MiB` compressed / `<= 64 MiB` unpacked / `<= 10,000` files |

### 5.3 Concrete Automated Verification Plan (100% Offline in CI)

All tests run with **zero internet access** using local loopback servers and deterministic crypto test vectors:

1. **Crypto & TLS 1.3 Known-Answer Vectors (`tests/crypto/tls13_test.ultra`):**
   - **RFC 7748** X25519 test vectors (including low-order point / all-zero shared secret rejection).
   - **RFC 5869** HKDF-SHA256 & **RFC 8448** TLS 1.3 key schedule / transcript / `Finished` / record-encryption vectors (1-RTT handshake + `HelloRetryRequest`).
   - **RFC 8439** ChaCha20-Poly1305 & **NIST SP 800-38D** AES-128-GCM KATs (valid + 1-bit tag tamper rejection).
   - **X.509 / ECDSA P-256 / RSA-PSS** vectors: valid chain, expired cert, wrong hostname/wildcard mismatch (`a.b.example.com` must NOT match `*.example.com`), intermediate missing `BasicConstraints CA=true`, untrusted root, and tampered `CertificateVerify` (all negative tests must fail closed exit `5`).
2. **Local TLS 1.3 Interop & HTTPS Mock Proxy (`tests/compiler/remote_pkg_test.ultra`):**
   - Local loopback HTTPS server (`127.0.0.1:<ephemeral>`, TLS 1.3 with ephemeral test CA passed via `--ca-bundle <test-ca.pem>`) serving `/pkg/std/@v/v0.91.tar.gz`, `/pkg/ultralang/cf/@v/v0.91.{ultra.json,tar.gz}`, `/pkg/<mod>/@v/{list,<ver>.info,<ver>.ultra.json,<ver>.tar.gz}`, `/pkg/blobs/sha256/<hex>`, plus Phase 1b mock GitHub/GitLab/Codeberg tag + tarball endpoints.
   - Exercises fresh empty `--cache-dir` (`ultra run` -> exit `4`) -> `ultra setup --proxy https://127.0.0.1:<port>/pkg --ca-bundle <test-ca.pem>` -> `ultra run --offline --frozen` (exit `0`).
   - Exercises `ultra mod init` -> `ultra get ultralang/cf` -> `ultra get github.com/acme/modB` -> `ultra mod tidy` -> `ultra mod verify` -> `ultra build` (native + `--target=wasm`).
   - Negative TLS/tamper tests: bad cert (exit `5`), TLS 1.2-only server (rejected cleanly), forged `std` or remote tarball (exit `5`), symlink / `../` traversal tarball (rejected), `--direct <glob>` bypasses proxy (0 proxy hits).
3. **Worker unit/integration tests (`sites/ultra-pkg-proxy/`, Miniflare / local Worker runner):**
   - Verifies R2 write-once immutability (`onlyIf`), `Cache-Control: immutable` + `ETag` `304`, case-escaping (`!a`), SSRF IP rejection (`400`/`403`), oversized archive rejection (`413`), and rate-limit enforcement (`429`).
4. **Offline, `--frozen`, vendor & cache-gc proofs:**
   - Flip 1 byte in `<cache-dir>/src/h1/<std_hex>/std/math.ultra` -> `ultra mod verify` and `ultra build --frozen` exit `5`.
   - `ultra mod vendor --include-std` + delete `<cache-dir>` -> `ultra build --offline --frozen --vendor` exits `0`.
   - `ultra mod cache-gc` prunes unreferenced old `std` trees while preserving current pinned `std`.
5. **Measured gates before landing Phase 1a:**
   - Record before/after `ultra` binary size, release archive net size reduction, cold/warm compile ms, TLS handshake latency, peak RSS, `S2 == S3` byte identity, `ultraboot` 3-OS offline pass (static Linux ELF verified via `readelf -l`, zero `PT_INTERP`), `check-env-flags.mjs --strict-no-gaps`, Worker p50/p95 cache-hit latency, and `evals` generation-token score.

---

## 6. Resolution Log (Zero Open Questions Remaining)

All design questions are settled and adopted into the plan of record:

1. **TLS trust store (Settled):** Embed the zlib-compressed Mozilla NSS server-auth root CA bundle (~40 KiB in `ultra`, refreshed at release cut) with explicit `--ca-bundle <pem>` runtime override; zero OS trust-store FFI.
2. **Strict TLS 1.3-only (Settled):** RFC 8446 only, zero TLS 1.2 fallback — documented as a requirement for corporate/private mirrors and `--direct` hosts.
3. **Phase 1a cipher & signature scope (Settled):** Phase 1a ships both cipher suites (`TLS_AES_128_GCM_SHA256` + `TLS_CHACHA20_POLY1305_SHA256`) and both signature families (ECDSA P-256 + RSA-PSS/PKCS#1 v1.5) for full Cloudflare, GitHub, GitLab, and Codeberg interop from day one (aligned with active T1/T2 build tracks).
4. **Private repo auth & phasing (Settled):** Phase 1a/1b split is the plan of record. Phase 1a is public-only; Phase 1b adds direct HTTPS host adapters and private repo auth via explicit `--auth-file <path>` flag (flags-over-env, zero secret env vars).
5. **Prior settled items:** Flat remote imports + optional `as <alias>`; inline `@v1.2.0` for manifest-free scripts; `ultra.json` + canonical JSON `ultra.lock`; separate Cloudflare Worker `sites/ultra-pkg-proxy/` on `ultra.leostera.dev/pkg/*`; compiler-only release with strict 1:1 embedded `std` hash pin + `ultra mod cache-gc`; `install.sh`/`install.ps1` run `ultra setup` by default (`--no-std`/`-NoStd` opt-out); default `--proxy https://ultra.leostera.dev/pkg,direct`; XDG `~/.cache/ultra/pkg` on Linux + macOS; `ultralang/cf` shipped as a normal remote package; pure-Ultra TLS 1.3 + HTTP/1.1 with zero `curl`/`git`.

*(Only implementation-time details pending parallel track handoffs: `lib/cf` Wasm/workerd ABI from spike `3360706a`/`8ae103a7`, and existing crypto API reconciliation from audit `71df2e0c`.)*
