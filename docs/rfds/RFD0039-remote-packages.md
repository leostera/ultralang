# RFD 0039: Go-Style Remote Packages by URL (`ultra get` / `ultra mod`)

- **Status:** Draft (Awaiting Review — Design Only, No Implementation Yet)
- **Target Milestone:** `v0.91` (built on `v0.90` single-binary `ultra` per `RFD0038`)
- **Date:** 2026-12-25
- **Related:** `RFD0013` (Native CLI), `RFD0017` (Capability-Sealed Temp Artifacts), `RFD0038` (Single-Binary `ultra` CLI)

---

## 1. Decision Summary

**Goal:** Give UltraLang decentralized, Go-style remote packages addressed by URL/domain path with zero central registry, minimal program-facing syntax, strict offline-by-default builds, cryptographic integrity verification, and full compatibility with all targets (including Wasm/WASI, MCU, and `ultraboot`).

**Recommended Design:**
1. **Import syntax:** Reuse existing bare `use` with **domain-qualified module paths** (`use github.com/acme/jsonrpc` or `use github.com/acme/jsonrpc/codec as rpc`) — **zero new core language syntax** and zero extra tokens over local `use`.
2. **Manifest & lockfile:** Minimal line-oriented `ultra.mod` (`module`, `ultra`, `require`, `replace`) + deterministic `ultra.lock` (`h1:` SHA-256 directory hash + provenance). Single-file scripts without `ultra.mod` may pin inline (`use github.com/acme/jsonrpc@v1.2.0`), resolved from cache or fetched via explicit `ultra get <file.ultra>`.
3. **Version selection:** **Minimal Version Selection (MVS)** with Semantic Import Versioning (`v2+` suffix `/v2`, `/v3`), supporting both three-part semver (`v1.2.3`) and UltraLang two-part (`v0.90`) tags plus commit SHAs.
4. **Explicit build-time `net` capability & content-addressed cache:** `ultra build`/`run`/`test`/`check` **never** touch the network (fail closed with exit `4` if uncached). Only explicit `ultra get` / `ultra mod download` / `ultra mod tidy` fetch into an immutable, SHA-256 content-addressed cache (`--cache-dir <dir>` overrides OS default; zero new required env vars).
5. **Integrity & supply chain:** Every fetch and `--frozen` build verifies deterministic `h1:` directory hashes, rejects symlinks and path traversal, and executes **zero** install/build scripts.
6. **Package proxy & CDN (`https://ultra.leostera.dev/pkg/*`):** A Cloudflare Worker + R2 immutable read-through cache (deployed via `XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal`, identical to the site) serving content-addressed blobs, version lists, `.mod`/`.info` metadata, normalized `.tar.gz`/`.zip` module archives, and optional stdlib/installer mirrors. Clients default to `--proxy https://ultra.leostera.dev/pkg,direct` (bypassable via `--proxy direct`, `--direct <glob>`, or `--offline`) and **always** verify SHA-256 + `h1:` hashes client-side.
7. **Phased transport:** Phase 1 uses pure-Ultra `http://` + `file://` + `lib/encoding/zlib` + tar + `lib/crypto/sha256`, delegating only `https://`/git transport inside explicit `ultra get`/`mod download` to OS `curl`/`git` so the single `ultra` binary remains static ELF on Linux and 100% `ultraboot`-compatible; Phase 3 adds pure-Ultra TLS 1.3.

---

## 2. Current Baseline (Grounded in `main`)

Today's module system (`lib/compiler/loader.ultra`, 1,500 LOC) already provides key primitives we can build directly on without changing the core IR or language grammar:

- **Parser (`uc_parse_use_line`):** Parses column-0 `use <spec> [as <alias>]` (unquoted, `kind=1`) and `use "<spec>" [as <alias>]` (`kind=2`). Unquoted specs already stop at whitespace/`//`, so `use github.com/acme/jsonrpc as rpc` parses today with zero lexer/IR changes.
- **Per-module isolation (`uc_load_file_ex`):** Emits structured `#@mod <id> <path>`, `#@alias <name> <mid>`, `#@import <mid>`, and `#@export <syms>` headers. `_private` declarations and `export` whitelists are already scoped per 1-based `mod_id`; qualified `alias.fn`, `x:alias.Struct`, `alias.CONST`, and `alias.eff` resolve cleanly per `mod_id`.
- **Cycle & ambiguity protection:** `uc_load_file_ex` detects cycles via DFS visited states; `uc_probe_in_root` resolves `<stem>.ultra` vs `<stem>/lib.ultra` and fails closed if both exist.
- **Flags-over-env stdlib discovery (`23df967`):** `--lib-dir` > silent back-compat `ULTRA_LIB_PATH`/`ULTRA_LIB_DIR` > workspace `./lib/` > `--default-lib-dir` > exe-relative discovery (`/proc/self/maps` on Linux, POSIX `$_`) > installed OS prefixes.
- **Pure-Ultra building blocks already in `lib/`:** `lib/net/{socket,dns,server}`, `lib/web/http/*`, `lib/encoding/{zlib,base64,hex}`, `lib/crypto/{sha256,blake3,hmac}`, `tools/ultraboot/archive.ultra` (USTAR tar+gzip).
- **Missing pure-Ultra primitive:** TLS 1.3 (`lib/crypto` has hashes/HMAC only, no X25519/AEAD/X.509 yet). This directly shapes Section 5's phased transport design.

---

## 3. Design Decisions & Alternatives

### 3.1 Import Syntax & Module Identity

**Rule:** A `use` specifier is classified strictly by its first path segment:

| Form | Example | Classification |
|---|---|---|
| Starts with `./`, `../`, `/` (or quoted) | `use ./wire`, `use ../shared/types` | Local relative / path import (unchanged) |
| First segment contains `.` (not starting with `.`) | `use github.com/acme/jsonrpc`, `use codeberg.org/dev/csvx/stream as csvx` | **Remote module import** |
| First segment contains no `.` | `use std/math`, `use web/http`, `use ui` | Stdlib or workspace `./lib/` package (unchanged) |

**Module path rules:**
- Lowercase ASCII hostname (`[a-z0-9.-]+` with at least one `.`) followed by `/`-separated path segments (`[a-zA-Z0-9._-]+`, no `.`, `..`, empty segments, or backslashes).
- Scheme (`https://`, `http://`) is **omitted** in source imports (module identity is transport-independent; transport is resolved during fetch).
- Major versions `v2+` append `/vN` to the module path (Semantic Import Versioning): `use github.com/acme/jsonrpc/v2 as rpc2`.
- Aliasing uses existing `as <ident>` syntax (`rpc.encode`, `req:rpc.Request`, `rpc.ERR_PARSE`, `rpc.net_eff`). Unaliased `use github.com/acme/jsonrpc` brings exported symbols into the importing file's scope identically to local `use std/math`.

**Alternatives considered:**

| Option | Example | Program Tokens (cl100k est.) | Verdict |
|---|---|---:|---|
| **A (Recommended):** Bare domain path (versions in `ultra.mod`) | `use github.com/acme/jsonrpc as rpc` | 7 | **Select:** 0 new syntax, matches `use std/math`, single source of truth for versions, fewest tokens |
| **B:** Quoted URL + inline version (Deno style) | `use "https://github.com/acme/jsonrpc@v1.2.0" as rpc` | 14 (+100%) | Reject for projects: doubles import tokens, scatters versions across every file |
| **C:** Central registry short names (Cargo/npm style) | `use acme/jsonrpc` | 5 | Reject: requires mutable central registry and collides with `./lib/<pkg>` namespace |

**Program-facing token cost:** Adding a remote dependency costs **0 extra syntax tokens** beyond the path itself (identical to `use web/http/parser as http`), and requires **0** annotations at call sites.

---

### 3.2 Manifest (`ultra.mod`) & Lockfile (`ultra.lock`)

#### `ultra.mod` (minimal line-oriented manifest)

No TOML, YAML, or JSON parser required — uses UltraLang's own line-oriented syntax with `//` comments:

```ultra
// ultra.mod
module github.com/acme/myapp
ultra 0.90

require github.com/acme/jsonrpc v1.2.0
require codeberg.org/dev/csvx v0.4.1
require git.example.org/team/codec v0.0.0-20261220143000-a1b2c3d4e5f6

replace github.com/acme/jsonrpc => ../local-jsonrpc
```

Grammar (4 directives total):
- `module <module-path>` (required, exactly once): declares the current project's canonical module path.
- `ultra <MAJOR.MINOR>` (optional, recommended): minimum toolchain version (two-part per UltraLang release policy; warns/errors if running older `ultra`).
- `require <module-path> <version>` (0..N): direct dependency version constraint (minimum required version under MVS).
- `replace <module-path> => <local-rel-or-abs-dir | target-module-path target-version>` (0..N, honored in main module only): local checkout override or fork substitution.

#### `ultra.lock` (tool-managed, sorted, deterministic)

```text
# ultra.lock v1
codeberg.org/dev/csvx v0.4.1 h1:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU= https://codeberg.org/dev/csvx/archive/v0.4.1.tar.gz sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
github.com/acme/jsonrpc v1.2.0 h1:n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg= https://github.com/acme/jsonrpc/archive/refs/tags/v1.2.0.tar.gz sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

Columns per line (lexicographically sorted by `<module-path>`, then `<version>`):
1. `<module-path>` — canonical remote module path
2. `<version>` — exact resolved version tag or pseudo-version
3. `h1:<base64>` — deterministic SHA-256 hash of the unpacked module directory tree (Section 3.5)
4. `<source-url>` — canonical archive URL or `git:<url>#<40-hex-commit>` provenance
5. `sha256:<64-hex>` — raw downloaded archive digest (or `commit:<40-hex>` for git fetch)

#### Single-File Scripts Without `ultra.mod`

- **Trade-off:** Requiring `ultra.mod` for a 15-line utility adds friction, while allowing inline `@ver` in multi-file projects causes version drift.
- **Recommendation (hybrid):**
  - If **no** ancestor `ultra.mod` exists, a standalone `.ultra` file **may** include an exact version pin in `use`:
    ```ultra
    use github.com/acme/jsonrpc@v1.2.0 as rpc
    ```
    (`@latest` is rejected in source files — only exact tags or full/12-hex commits are allowed).
  - Running `ultra run script.ultra` still **never** fetches silently: if uncached, it exits `4` and instructs `ultra get script.ultra` (which populates the cache and optionally writes a sibling `script.ultra.lock`).
  - If an ancestor `ultra.mod` **does** exist, inline `@ver` in `use` is a compile-time error (`pin versions in ultra.mod, not in use directives`).

---

### 3.3 Version Selection

**Version forms:**
- **Semver tags:** `vMAJOR.MINOR.PATCH` (e.g. `v1.2.3`) with optional `-prerelease` (never auto-selected unless explicitly requested).
- **Two-part tags:** `vMAJOR.MINOR` (e.g. `v0.90`, matching UltraLang's own release policy) — normalized to `vMAJOR.MINOR.0` for ordering while preserving the original tag string for git/archive lookup.
- **Commit SHAs / pseudo-versions:** CLI accepts `@<commit-sha>` (7–40 hex); `ultra get` resolves it to `v0.0.0-<UTC-timestamp>-<12-hex-sha>` in `ultra.mod` + `ultra.lock` so MVS can order commits chronologically.
- **`@latest`:** Valid **only** as CLI input to `ultra get <pkg>@latest`; immediately resolved to the highest non-prerelease tag (or default branch HEAD pseudo-version if untagged) and written concretely into `ultra.mod` + `ultra.lock`.

**Selection algorithm comparison:**

| Algorithm | Implementation Complexity | Determinism | Reproducibility | Verdict |
|---|---|---|---|---|
| **MVS (Recommended)** | ~200 LOC, `O(V + E)`, zero backtracking | 100% deterministic from `ultra.mod` graph alone | Builds pick oldest version satisfying all `require`s; upgrades are explicit (`ultra get`) | **Select** |
| PubGrub / SAT solver | ~2,500+ LOC, complex conflict diagnostics | Needs lockfile for stability | Can jump versions on unrelated graph edits | Reject (unnecessary complexity) |
| Floating latest | ~50 LOC | Non-deterministic | Breaks builds silently | Reject |

**Transitive dependency rules:**
- Each fetched module's `ultra.mod` is parsed for its `require` lines; MVS selects `max(version)` across all `require` edges for each `<module-path>`.
- `replace` directives in transitive modules are **ignored** (only the main module controls replacements, matching Go).
- Incompatible major versions use distinct paths (`.../pkg` vs `.../pkg/v2`), so MVS never has to reject a diamond where dep A needs `v1.4.0` and dep B needs `v2.1.0`.

---

### 3.4 Fetching, Cache Layout & Build-Time `net` Capability

#### Explicit Build-Time `net` Capability (Never Silent)

| Command | Network Allowed? | Behavior on Uncached Remote Module |
|---|---|---|
| `ultra build`, `run`, `test`, `check`, `effects`, `tidy` | **Never** (strictly offline by default) | Fail closed (exit `4`) with exact remediation: `run 'ultra mod download' or 'ultra get <pkg>@<ver>'` |
| `ultra get`, `ultra mod download`, `ultra mod tidy` | **Yes** (explicit build-time `net` capability) | Fetches missing modules, verifies `h1:` hash, updates cache (and `ultra.mod`/`ultra.lock` for `get`/`tidy`). Passing `--offline` forbids network here too. |

This preserves the exact boundary enforced by `ultraboot` (offline confinement) and prevents surprise build-time network exfiltration or flaky CI builds.

#### Content-Addressed Cache Layout (Flags-Over-Env Compliant)

- **Location precedence:**
  1. Explicit `--cache-dir <dir>` CLI flag (always wins)
  2. Standard OS cache directory (no new UltraLang env var required, keeping `check-env-flags.mjs --strict-no-gaps` at **0 gaps**):
     - POSIX: `$XDG_CACHE_HOME/ultra/mod` if `XDG_CACHE_HOME` is set, else `$HOME/.cache/ultra/mod`
     - Windows: `%LOCALAPPDATA%\ultra\cache\mod`
- **Directory layout:**
  ```text
  <cache-dir>/
    download/<host>/<owner>/<repo>/@v/<ver>.tar.gz   # raw verified archive
    src/h1/<64-hex-sha256>/                          # immutable unpacked module tree (chmod a-w)
    index/<host>/<owner>/<repo>/@v/<ver>.h1          # 1-line text pointer -> <64-hex-sha256>
    tmp/<pid>-<clock_ns>/                            # ephemeral staging dir (removed on exit)
  ```
- **Atomic install & deduplication:**
  1. Download archive into `tmp/<pid>-<ns>/archive.tar.gz`, verify raw `sha256:` (if locked).
  2. Unpack in pure Ultra (`lib/encoding/zlib` + USTAR tar reader) into `tmp/<pid>-<ns>/unpacked/`, rejecting symlinks, device nodes, absolute paths, and `..` traversal.
  3. Compute deterministic `h1:` tree hash (pure Ultra `lib/crypto/sha256`). If `ultra.lock` has an entry for `(mod, ver)` and hashes differ -> abort (exit `5`), delete `tmp/`.
  4. Strip write bits (`0555` dirs, `0444` files) and atomically `path_rename` into `src/h1/<hex>/` (if destination already exists, identical content deduplicates cleanly and `tmp/` is discarded).
  5. Atomically write `index/<mod>/@v/<ver>.h1` via temp-file + `path_rename`.

#### Phased Fetch Transport (Keeping `ultra` Pure, Static & Zero-Blobs)

| Phase | Transport | Implementation | Linux Static ELF Preserved? |
|---|---|---|---|
| **Phase 1 (MVP)** | `file://` and `http://` (local mirrors, CI fixtures) | **100% in-process pure Ultra** (`lib/net/socket` + `lib/web/http` + `lib/encoding/zlib`) | Yes |
| **Phase 1 (MVP)** | `https://` tarballs (GitHub/GitLab/Codeberg/proxy) & git commit/tag lookup | Isolated `proc_exec` to OS `curl` / `git` **only** inside `ultra get` / `ultra mod download` (never in `build`/`run`/`test`) | Yes (`ext:0`, zero `dl_open`) |
| **Phase 2** | Module proxy (`--proxy <url>`, Go `GOPROXY`-compatible endpoints `/@v/list`, `/@v/<ver>.mod`, `/@v/<ver>.tar.gz`) + HTML `<meta name="ultra-import">` vanity discovery | Pure Ultra parser + Phase 1 transport | Yes |
| **Phase 3 (Future)** | `https://` direct | Pure-Ultra TLS 1.3 (`lib/crypto/tls`) — removes `curl` dependency for HTTPS | Yes |

*Why not link OpenSSL / `dl_open` in Phase 1?* Calling `dl_open` (`bid 250..255`) switches Linux ELF output from zero-dependency static ELF to dynamic `PT_INTERP` + `libc.so.6`, which would break `ultraboot`'s static Linux boundary. Keeping HTTPS fetch isolated behind explicit `ultra get` / `ultra mod download` preserves static Linux binaries today while leaving a clean path to pure-Ultra TLS 1.3 in Phase 3.

---

### 3.5 Integrity & Supply Chain

1. **`h1:` directory hash algorithm** (compatible with Go's `dirhash.Hash1`):
   - Recursively collect all regular files inside the unpacked module root (excluding `.git/`).
   - Reject any symlink, hardlink outside tree, FIFO, socket, or device node (fail closed).
   - Reject archives exceeding safety limits: `> 64 MiB` unpacked or `> 10,000` files (prevent zip/tar bombs).
   - Normalize paths to POSIX `/`, sort lexicographically by raw UTF-8 bytes.
   - For each file, compute `file_hex = sha256_hex(file_bytes)` and append `"{file_hex}  {rel_path}\n"` to a manifest buffer.
   - Output `h1:` + `base64_encode(sha256_raw(manifest_buffer))`.
2. **Verification points:**
   - **On fetch (`ultra get` / `ultra mod download`):** Always computes `h1:`. If `ultra.lock` already records `(module, version)` with a different `h1:`, refuses to install and exits `5` (`ERR_HASH_MISMATCH`) printing both digests.
   - **On `ultra mod verify`:** Re-computes `h1:` for every entry in `ultra.lock` present in cache or `vendor/`; any tampering or missing file exits `5`.
   - **On `ultra build|run|test --frozen`:** Re-verifies every loaded remote module against `ultra.lock` before compilation; fails closed (exit `5`) on any missing lock entry, drift between `ultra.mod` and `ultra.lock`, or tampered cache/vendor file.
3. **Zero install-time code execution:** Fetched modules are passive `.ultra` source files only — no post-install hooks, no `build.rs`, no proc-macros, no native binaries executed during fetch or load.
4. **Optional checksum DB (Phase 2):** `--sumdb <url>` (append-only Merkle transparency log, Go `sum.golang.org` model) + `--no-sumdb <glob>` for private hosts. Deferred to Phase 2; Phase 1 relies on committed `ultra.lock` `h1:` hashes (TOFU + code-reviewed lockfile diffs).

---

### 3.6 Resolution Mechanics

1. **Module root discovery:** Starting from the target `.ultra` file's directory (or CWD), walk ancestors for `ultra.mod`. The nearest `ultra.mod` defines the **main module root**.
2. **Longest-prefix module match:** Given `use github.com/acme/jsonrpc/codec/v2` (or `use github.com/acme/jsonrpc/codec`):
   - Match the longest `<module-path>` declared in `ultra.mod` (and transitive `ultra.lock` graph) that is either equal to the import path or a `/` prefix of it.
   - Let `subpath` be the remaining suffix (empty if importing the module root).
   - Resolve `mod_root`:
     1. Main module `replace` directive (if present)
     2. `./vendor/<module-path>` (when `--vendor` is passed, or `./vendor/modules.txt` exists and `--no-vendor` is not passed)
     3. `<cache-dir>/src/h1/<lock-hex>` (from `ultra.lock`)
     4. Otherwise fail closed with exit `4` (missing from cache/vendor) or exit `3` (missing from `ultra.mod`).
3. **Mapping `subpath` to files (exact parity with `uc_probe_in_root`):**
   - If `subpath` is empty: load `<mod_root>/lib.ultra` (fail closed if missing; a remote package root is always `lib.ultra`, matching `lib/<pkg>/lib.ultra`).
   - If `subpath` is non-empty (e.g. `codec`): probe `<mod_root>/codec.ultra` and `<mod_root>/codec/lib.ultra`; fail closed if both exist (ambiguity) or neither exists.
   - Multi-file packages compose via `use ./<helper>` from `lib.ultra`, matching all 12 built-in packages in `lib/`.
4. **Relative imports inside fetched modules:**
   - `use ./wire` inside `<mod_root>/codec.ultra` resolves against `<mod_root>/` and is **jailed** inside `mod_root`: canonicalized resolved path MUST remain a strict subpath of `mod_root` (any `use ../../escape` fails closed with exit `3`).
5. **Cycles & diamond dedup:**
   - Diamond imports resolve to the exact same canonical path under `<cache-dir>/src/h1/<hex>/...`, so `uc_load_file_ex`'s existing `visited_paths` map deduplicates them automatically to one `mod_id`.
   - Cross-module cycles hit the existing DFS gray-node cycle error.
6. **Symbol isolation & version collisions:**
   - Every file gets its own `mod_id` (`#@mod <id>`). `_private` symbols never leak; `export` whitelists restrict public APIs.
   - Importing two modules with conflicting unaliased exports into the same file fails at compile time with an actionable hint (`conflicting symbol 'parse' from github.com/a/x and github.com/b/y; add 'as <alias>'`).
   - Distinct major versions (`github.com/acme/rpc` vs `github.com/acme/rpc/v2`) have distinct cache roots and `mod_id`s and coexist cleanly when aliased.
7. **Complete resolution precedence (strict flags-over-env):**
   - **Relative (`./`, `../`, `/`):** importing file's directory (jailed to `mod_root` if inside a fetched module).
   - **Remote (first segment contains `.`):** `replace` -> `vendor/` -> `ultra.lock` cache -> fail closed (`3`/`4`). Never falls through to `--lib-dir`, `./lib/`, or silent network fetch.
   - **Bare package (no `.` in first segment):** `--lib-dir` -> silent back-compat `ULTRA_LIB_PATH`/`ULTRA_LIB_DIR` -> workspace `./lib/` -> `--default-lib-dir` -> exe-relative -> installed OS prefixes -> local fallback (unchanged).

---

### 3.7 Targets, Sandboxing & `ultraboot`

- **All targets supported identically:** Because remote modules are resolved into `.ultra` compilation units inside `lib/compiler/loader.ultra` before IR generation, every fetched package automatically compiles to all targets: `macos-arm64`, `macos-x86_64`, `macos-universal`, `linux-arm64`, `linux-x86_64`, `linux-riscv64`, `windows-x86_64`, `windows-arm64`, `wasm`, `wasi`, GPU (`metal`/`ptx`/`wgsl`), MCU (`riscv32-bare`/`cortex-m4-bare`/`cortex-m0-bare`), and `emit-c`.
- **Wasm / WASI:** Zero runtime dependency — modules compile AOT into the single `.wasm` image.
- **Offline CI & `ultraboot`:**
  - The compiler & stdlib repo itself (`examples/ultra`, `lib/**`, `tools/ultraboot/**`) has **zero** remote dependencies, so `ultraboot` stays 100% self-contained under `--network none` / Landlock / Seatbelt.
  - Downstream projects in air-gapped CI choose either:
    - **Vendored:** `ultra mod vendor` (committed `./vendor/`) + `ultra build --offline --frozen --vendor`
    - **Pre-cached:** `ultra mod download --cache-dir <dir>` in a fetch step, then `ultra build --offline --frozen --cache-dir <dir>` in a network-denied build step.
- **`ultra pull` capsules (`UPUL`):** Embedded merged source includes `#@mod` headers for resolved remote modules, so `ultra pull <binary>` still recovers a complete self-contained buildable source snapshot.

---

### 3.8 Single-Binary `ultra` CLI Surface (v0.90+ / RFD0038)

All commands live in the single `ultra` binary (no `ultrac` split; all options are explicit flags per flags-over-env):

```text
ultra mod init <module-path>
ultra get <module-path>[@<ver|sha|latest>] [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--offline]
ultra get <script.ultra> [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>]
ultra mod tidy [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--offline]
ultra mod download [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--frozen]
ultra mod verify [--cache-dir <dir>] [--vendor]
ultra mod vendor [--cache-dir <dir>]
ultra mod graph

# Flags added to ultra build | run | test | check | effects | tidy:
  --offline             Forbid all network I/O (default for build/run/test/check)
  --frozen              Verify ultra.mod == ultra.lock and h1: hashes before compiling
  --vendor              Resolve remote modules exclusively from ./vendor/
  --cache-dir <dir>     Override default OS module cache directory
  --lib-dir <dir>       Override stdlib/local library search root (unchanged precedence)
```

**Deterministic exit codes:**

| Code | Meaning |
|---:|---|
| `0` | Success |
| `1` | Compilation, verification, or runtime error |
| `2` | CLI usage error or malformed `ultra.mod` / `ultra.lock` |
| `3` | Module resolution error (undeclared remote import, cycle, ambiguity, path-escape attempt) |
| `4` | Offline / uncached dependency (prints exact `ultra get` / `ultra mod download` command) |
| `5` | Integrity failure (`h1:` hash mismatch, tampered cache/vendor, or `--frozen` lockfile drift) |

---

### 3.9 Non-Goals & Phasing

**Non-goals (explicitly excluded):**
- No central hosted package registry or user account/token database.
- No install-time or build-time lifecycle scripts (`preinstall`, `postinstall`, `build.rs`).
- No dynamic runtime package loading (`import()` over HTTP at runtime).
- No C/C++/Rust native package manager integration (use existing `extern` / FFI for OS libraries).
- No new user-facing `ULTRA_*` environment knobs without CLI flag equivalents (`check-env-flags.mjs --strict-no-gaps` stays at 0 gaps).

**Phased rollout:**
- **Phase 1 (MVP — `v0.91`):** `ultra.mod`, `ultra.lock`, domain-qualified `use`, MVS, `h1:` dirhash, content-addressed cache, `ultra get` + `ultra mod init|download|tidy|verify|vendor|graph`, `--offline`/`--frozen`/`--vendor`/`--cache-dir`/`--proxy`/`--direct`, pure-Ultra `file://` + `http://` + OS `curl`/`git` for `https://`, single-file `@ver` support, and the Cloudflare Worker proxy/cache at `https://ultra.leostera.dev/pkg/*` (R2 + edge Cache API).
- **Phase 2 (`v0.92`):** HTML `<meta name="ultra-import">` vanity domains, `/pkg/index` feed + optional checksum transparency log (`--sumdb`), `/pkg/std/@v/*` and `/pkg/releases/*` CDN mirror integration in `install.sh`/`install.ps1`, `ultra mod why` / `ultra mod edit`.
- **Phase 3 (`v0.93+`):** Pure-Ultra TLS 1.3 client (`lib/crypto/tls`) to drop the `curl` subprocess for `https://` tarballs and proxy fetches.

---

## 4. Proxy & CDN (`https://ultra.leostera.dev/pkg/*`)

To give users fast global downloads, protection against upstream repo deletion or tag force-pushes, and cheap MVS metadata resolution without cloning entire git histories, UltraLang ships a read-through **package proxy & CDN** at **`https://ultra.leostera.dev/pkg/*`**.

### 4.1 Deployment & Architecture (Cloudflare Worker + R2 + Edge Cache)

- **Hosting & deployment:** Runs as a Cloudflare Worker mounted on route `ultra.leostera.dev/pkg/*` (either as a dedicated Worker `sites/ultra-pkg-proxy/` on the existing `ultra.leostera.dev` zone or as a `/pkg/*` handler inside `sites/ultra.leostera.dev/`), deployed identically to the site via the Cloudflare CLI OAuth profile (zero `CLOUDFLARE_API_TOKEN`):
  ```sh
  XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal
  ```
- **Three-tier storage hierarchy:**
  1. **L1 — Cloudflare Edge Cache (`caches.default`):** Sub-20ms PoP-local hits for immutable tarballs, `.mod`/`.info` metadata, and content-addressed blobs.
  2. **L2 — Cloudflare R2 (`ultra-pkg-cache` bucket):** Durable, write-once object store with zero egress fees. Stores normalized archives (`mod/<escaped-mod>/@v/<ver>.{info,mod,tar.gz,zip}`) and raw content-addressed blobs (`blobs/sha256/<64-hex>`).
  3. **L3 — Upstream VCS Origin:** Public Git hosts (`github.com`, `gitlab.com`, `codeberg.org`, and Phase-2 `<meta name="ultra-import">` hosts) fetched **once** on cold cache miss, normalized, hashed, and persisted write-once to R2.

### 4.2 URL Surface

Uppercase ASCII letters in `<mod>` are case-escaped as `!<lower>` (e.g., `github.com/Acme/Foo` -> `github.com/!acme/!foo`) so URLs and R2/local cache keys remain collision-free on case-insensitive filesystems (macOS APFS, Windows NTFS).

| Endpoint | Response | Mutability / TTL | Purpose |
|---|---|---|---|
| `GET /pkg/<mod>/@v/list` | `text/plain` (newline-separated sorted versions) | Mutable (`max-age=300, stale-while-revalidate=600`) | Version discovery for `ultra get <mod>@latest` |
| `GET /pkg/<mod>/@latest` | `application/json` (`{version, time, h1, tar_sha256}`) | Mutable (`max-age=300, stale-while-revalidate=600`) | Fast single-RTT `@latest` resolution |
| `GET /pkg/<mod>/@v/<ver>.info` | `application/json` (`{version, time, h1, tar_sha256, origin, commit}`) | **Immutable** (`max-age=31536000, immutable`) | Exact provenance & hashes for `ultra.lock` |
| `GET /pkg/<mod>/@v/<ver>.mod` | `text/plain` (module's `ultra.mod`, or synthetic `module <mod>\n`) | **Immutable** (`max-age=31536000, immutable`) | Fast MVS graph resolution without downloading full tarballs |
| `GET /pkg/<mod>/@v/<ver>.tar.gz` | `application/gzip` (canonical normalized USTAR tarball) | **Immutable** (`max-age=31536000, immutable`) | Primary archive format (native pure-Ultra `lib/encoding/zlib`) |
| `GET /pkg/<mod>/@v/<ver>.zip` | `application/zip` (identical normalized file tree) | **Immutable** (`max-age=31536000, immutable`) | Optional ZIP mirror for Windows/external tooling |
| `GET /pkg/blobs/sha256/<64-hex>` | `application/octet-stream` (exact raw artifact bytes) | **Immutable** (`max-age=31536000, immutable`) | Content-addressed fetch directly from locked `sha256:` digest |
| `GET /pkg/index?since=<RFC3339>&limit=<N>` | `application/x-ndjson` (`{path, version, h1, timestamp}` lines) | Append-only (`max-age=60`) | Auditable discovery feed & future transparency log |
| `GET /pkg/std/@v/<vMAJOR.MINOR>.tar.gz` | `application/gzip` (`lib/**` snapshot for UltraLang release) | **Immutable** (`max-age=31536000, immutable`) | Versioned stdlib mirror (optional offline/IDE/Wasm playground use) |
| `GET /pkg/releases/<vMAJOR.MINOR>/<asset>` | Release tarball / installer / `SHA256SUMS` | **Immutable** (`max-age=31536000, immutable`) | Read-through CDN mirror of GitHub Releases for `install.sh` / `install.ps1` |

**Archive normalization on ingest:** When the Worker fetches an upstream tarball from GitHub/GitLab/Codeberg on cache miss, it strips the host-specific top-level prefix (`<repo>-<tag>/`), rejects symlinks/hardlinks/device nodes/`..` paths, sorts entries lexicographically, zeroes mtime/uid/gid, re-packs a deterministic USTAR `.tar.gz` rooted at `<mod>@<ver>/`, computes both `tar_sha256` and `h1:`, and writes `blobs/sha256/<tar_sha256>` + `mod/<escaped-mod>/@v/<ver>.{tar.gz,mod,info}` to R2.

### 4.3 Cache Semantics, Cache Keys & Immutability

- **Cache keys:** Canonical normalized URL with query parameters stripped (except `since`/`limit` on `/pkg/index`). `HEAD` shares keys with `GET`.
- **Headers on immutable endpoints (`.info`, `.mod`, `.tar.gz`, `.zip`, `/pkg/blobs/sha256/*`, `/pkg/std/*`, `/pkg/releases/*`):**
  - `Cache-Control: public, max-age=31536000, immutable`
  - `ETag: "sha256:<64-hex>"` (honors `If-None-Match` -> `304 Not Modified`)
  - `X-Ultra-DirHash: h1:<base64>` and `X-Ultra-Sha256: <64-hex>` (on archive endpoints)
  - `X-Content-Type-Options: nosniff`
- **Write-once R2 immutability:** Objects are committed with `R2Bucket.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } })`. Once `<mod>@<ver>` is cached, the Worker **never** overwrites it — downstream builds keep working even if upstream deletes the repository or force-pushes a tag.
- **Origin-fetch coalescing:** Concurrent cold misses for the same `<mod>@<ver>` coalesce via a short-lived Durable Object / lock key so 100 parallel CI jobs trigger only **1** upstream fetch.
- **Negative caching:** Upstream `404` / `410` responses cache for `60s` (`Cache-Control: public, max-age=60`) so typos cannot amplify upstream traffic while newly published tags appear within one minute.

### 4.4 Client Resolution: Proxy vs Direct VCS

Clients select proxy behavior exclusively via CLI flags (flags-over-env; no new required `ULTRA_*` env knob):

- **Default:** `--proxy https://ultra.leostera.dev/pkg,direct` (comma-separated fallback list).
- **`--proxy direct`:** Skip the proxy and fetch directly from origin VCS.
- **`--proxy off`** (or **`--offline`**): Forbid all network access (local cache / `vendor/` only).
- **`--direct <glob[,...]>`:** Comma-separated module-path globs that bypass the proxy completely (e.g. `--direct github.com/mycorp/*,git.internal/*` for private repositories; never sends private module names to `ultra.leostera.dev`).

**Resolution flow for `use github.com/x/y` (or single-file `use github.com/x/y@v1.2.0`):**

1. **During `ultra build | run | test | check`:** Neither proxy nor origin VCS is contacted. Resolution reads strictly from `replace` -> `vendor/` -> verified local `<cache-dir>/src/h1/<hex>` (exit `4` if uncached).
2. **During explicit `ultra get github.com/x/y@v1.2.0` or `ultra mod download`:**
   - If `github.com/x/y` matches `--direct` or `--proxy direct`: fetch directly from origin VCS, unpack, compute `h1:`, install into `<cache-dir>`.
   - Otherwise, query proxy first:
     a. **Metadata/MVS phase:** `GET /pkg/github.com/x/y/@v/v1.2.0.mod` (cheap, few hundred bytes) to build the transitive MVS graph.
     b. **Artifact phase:**
        - If `ultra.lock` already pins `sha256:<hex>`, fetch `GET /pkg/blobs/sha256/<hex>` (direct content-addressed L1/L2 hit) or `GET /pkg/github.com/x/y/@v/v1.2.0.tar.gz`.
        - If proxy returns `404` or `410` and `,direct` is configured in `--proxy`, fall back to direct VCS. Never silently fall back on `5xx` or hash mismatch.
     c. **Client verification phase:** Client hashes raw archive bytes (`sha256:`), unpacks in pure Ultra, recomputes `h1:` locally, compares against `ultra.lock` (if locked) and proxy's `X-Ultra-DirHash` header (fail closed exit `5` on any discrepancy), then atomically commits to `<cache-dir>/src/h1/<hex>/`.

### 4.5 Integrity (Untrusted Proxy Model)

The proxy is treated as a **performance and availability cache, not a root of trust**:

- The Worker verifies and normalizes archives at ingest and attaches `ETag: "sha256:<hex>"`, `X-Ultra-Sha256`, and `X-Ultra-DirHash: h1:...`.
- Every `ultra` client **independently recomputes** both `sha256(tarball)` and `h1(unpacked_tree)` using pure-Ultra `lib/crypto/sha256` and rejects any mismatch against `ultra.lock` (exit `5`).
- A compromised proxy or CDN node **cannot** tamper with any locked dependency or silently substitute code. (Phase 2's optional `--sumdb` transparency log extends this guarantee to first-time `ultra get` fetches as well.)

### 4.6 Abuse Prevention & Worker Resource Limits

| Threat | Guardrail at `ultra.leostera.dev/pkg/*` |
|---|---|
| SSRF / internal network probing | Strict public-host validation; reject IPs, `localhost`, `.local`, `.internal`, RFC 1918/4193/6598 ranges, non-HTTPS origins, and non-443 ports before `fetch()` |
| Tar bombs / storage exhaustion | Hard caps at ingest: `<= 16 MiB` compressed tarball, `<= 64 MiB` unpacked, `<= 10,000` files, `<= 64 KiB` `ultra.mod`, `<= 3` redirect hops, `15s` origin timeout |
| Cold-miss amplification / origin DoS | Per-IP Worker Rate Limiting: `600 req/min` on L1/L2 cache hits; `20 cold origin fetches/min` (`200/day`) on misses; single-flight coalescing per `<mod>@<ver>` |
| Path injection / R2 key pollution | Strict module-path & version regex validation at edge (`400 Bad Request` before touching R2/origin) |
| Malicious / DMCA takedowns | Small KV/config denylist of `<mod>` or `<mod>@<ver>` returning `410 Gone` without mutating unaffected R2 objects |

### 4.7 Offline, Vendoring & Shared Stdlib / Installer Mirrors

- **Offline & vendored builds:** `ultra mod vendor` writes verified modules into `./vendor/`, and `--offline --frozen --vendor` compiles with zero proxy dependency. `ultraboot` CI never contacts `ultra.leostera.dev/pkg/*`.
- **Reusing the same proxy for stdlib & installers:**
  - `/pkg/std/@v/<vMAJOR.MINOR>.tar.gz` lets standalone tooling, Wasm playgrounds, or container builds fetch an exact immutable stdlib snapshot by hash (`sha256:`).
  - `/pkg/releases/<vMAJOR.MINOR>/<asset>` mirrors GitHub Release tarballs, `SHA256SUMS`, and native installers into R2 + Cloudflare edge cache so `install.sh` / `install.ps1` avoid GitHub API rate limits and get fast global edge downloads while keeping identical `SHA256SUMS` verification.

---

## 5. Cost, Risk & Verification Plan

### 5.1 Estimated Implementation Cost & Binary Impact

| Module / Component | Est. LOC | Responsibility |
|---|---:|---|
| `lib/pkg/modfile.ultra` | ~250 (Ultra) | `ultra.mod` + `ultra.lock` parser, validator, canonical writer |
| `lib/pkg/mvs.ultra` | ~200 (Ultra) | Semver + two-part comparator, pseudo-versions, MVS solver |
| `lib/pkg/dirhash.ultra` | ~180 (Ultra) | Deterministic `h1:` SHA-256 tree hash, symlink/traversal/size guards |
| `lib/pkg/fetch.ultra` | ~480 (Ultra) | Cache layout, proxy client (`--proxy`/`--direct`), atomic unpack (`lib/encoding/zlib` + tar), `file://` + `http://` + `curl`/`git` adapter |
| `lib/cli/mod_cmd.ultra` | ~350 (Ultra) | `ultra get` and `ultra mod *` CLI routes + exit codes |
| `lib/compiler/loader.ultra` (delta) | ~120 (Ultra) | Domain-path classification, `replace`/`vendor`/cache lookup, `mod_root` jail |
| `sites/ultra-pkg-proxy/` (Cloudflare Worker) | ~450 (TS) | `/pkg/*` Worker router, R2 write-once cache, tarball normalizer, `h1:` hasher, SSRF/size/rate guards, `cloudflare.config.ts` |
| **Total (compiler binary)** | **~1,580 LOC Ultra** | **Est. +45–65 KiB (+1.0–1.4%) on single `ultra` binary (~4.74 MB -> ~4.80 MB)** |

**Runtime & token overhead:**
- **Zero-cost when unused:** Single `path_stat("ultra.mod")` walk short-circuits when no remote `use` is present (`< 50 µs`, `0 B` extra RSS).
- **Program token cost:** `0` added syntax tokens; measured via `evals` suite once implemented.
- **Policy guards:** `0` undocumented env vars (`check-env-flags.mjs --strict-no-gaps`), `0` legacy pointers (`--deny-legacy-ptrs`), `S2 == S3` byte identity preserved.

### 5.2 Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Malicious tarball (`../` traversal, symlink escape, tar bomb) | Both proxy ingest and pure-Ultra client unpacker reject absolute paths, `..`, symlinks, hardlinks, and enforce 16 MiB compressed / 64 MiB unpacked / 10,000-file caps |
| Silent mutation of upstream git tag (tag force-push) | R2 write-once immutability + `ultra.lock` pinning both `h1:` and `sha256:`; mismatch aborts client with exit `5` |
| Proxy outage or compromise | Clients fall back to `,direct` on 404/410 (or switch to `--proxy direct` / `--vendor`); client-side `h1:` verification prevents a compromised proxy from injecting code into locked builds |
| HTTPS tool unavailability on minimal Windows/Linux hosts | Windows 10/11+, macOS, and standard Linux ship `curl`; `--vendor` and `--cache-dir` + `file://`/`http://` require zero external tools; Phase 3 adds pure-Ultra TLS 1.3 |
| Unaliased symbol collisions across third-party packages | Per-module `mod_id` isolates `_private` and `export`; caller collisions fail closed with actionable `as <alias>` diagnostic |

### 5.3 Concrete Automated Verification Plan (100% Offline in CI)

All tests run with **zero internet access** using local fixtures and a pure-Ultra loopback HTTP server (`lib/net/server` + `lib/web/http`):

1. **Unit suite (`tests/compiler/remote_pkg_test.ultra`):**
   - `ultra.mod` / `ultra.lock` parse/format roundtrip and fail-closed malformed-input rejection.
   - Semver + two-part (`v0.90` == `v0.90.0`) + pseudo-version ordering; MVS diamond & transitive upgrade tests.
   - `h1:` known-answer vectors cross-verified against Go's `dirhash.Hash1`.
   - Security negative tests: tarball with `../escape.ultra`, symlink entry, oversized header, and `use ../../escape` inside a fetched module (all must fail closed).
2. **Local proxy + direct HTTP/`file://` end-to-end integration test:**
   - Pure-Ultra HTTP mock proxy on `127.0.0.1:<ephemeral>` implements `/pkg/<mod>/@v/{list,<ver>.info,<ver>.mod,<ver>.tar.gz}` and `/pkg/blobs/sha256/<hex>` for `modA v1.0.0`, `modA v1.1.0`, `modA/v2 v2.0.0`, `modB v1.0.0` (requiring `modA v1.1.0`).
   - Exercises `ultra mod init` -> `ultra get --proxy http://127.0.0.1:<port>/pkg,direct` -> `ultra mod tidy` -> `ultra mod verify` -> `ultra build` (native + `--target=wasm`) -> executes built binary and asserts exact output.
   - Verifies `--direct <glob>` skips the mock proxy (0 proxy hits logged) and proxy tamper injection (corrupted tarball bytes with forged `X-Ultra-DirHash`) fails client-side with exit `5`.
3. **Worker unit/integration tests (Miniflare / local Worker runner):**
   - Verifies R2 write-once immutability (`onlyIf`), `Cache-Control: immutable` + `ETag` `304`, case-escaping (`!a`), SSRF IP rejection (`400`/`403`), oversized archive rejection (`413`), and rate-limit enforcement (`429`).
4. **Offline, `--frozen`, tamper, and vendor proofs:**
   - Flip 1 byte in `<cache-dir>/src/h1/<hex>/lib.ultra` -> `ultra mod verify` and `ultra build --frozen` exit `5`.
   - Empty `<cache-dir>` -> `ultra build --offline` exits `4` with remediation hint.
   - `ultra mod vendor` + delete `<cache-dir>` -> `ultra build --offline --frozen --vendor` exits `0` and produces identical output.
5. **Measured gates before landing Phase 1:**
   - Record before/after `ultra` binary size, cold vs warm compile ms, peak RSS, `S2 == S3` byte identity, `ultraboot` 3-OS offline pass, `check-env-flags.mjs --strict-no-gaps`, Worker p50/p95 cache-hit latency, and `evals` generation-token score on a remote-package task.

---

## 6. Open Questions for Review

1. **Unaliased vs mandatory alias for remote imports:** Should `use github.com/acme/jsonrpc` import exported symbols flat (matching `use std/math`), auto-alias to the last path segment (`jsonrpc.encode`, matching Go), or keep flat-by-default with optional `as <alias>`? *(Current recommendation: flat-by-default + optional `as <alias>` for consistency with local `use std/math`, or auto-alias if Go parity is preferred.)*
2. **Single-file `@ver` escape hatch:** Keep inline `use github.com/acme/jsonrpc@v1.2.0` for manifest-free scripts, or require `ultra.mod` unconditionally?
3. **Proxy Worker layout:** Deploy `ultra.leostera.dev/pkg/*` as a separate route Worker (`sites/ultra-pkg-proxy/` with its own `cloudflare.config.ts`) or as a `/pkg/*` handler inside `sites/ultra.leostera.dev/`? *(Separate route Worker isolates R2/rate-limit bindings and deploys independently of static site builds.)*
4. **Default `--proxy` policy:** Enable `--proxy https://ultra.leostera.dev/pkg,direct` by default in Phase 1 (with `--direct <glob>` for private repos), or make the proxy opt-in until stress-tested?
5. **macOS cache path:** Standardize on `$HOME/.cache/ultra/mod` (XDG across Linux & macOS) or macOS-native `$HOME/Library/Caches/ultra/mod`?
6. **Phase 1 HTTPS transport:** Confirm isolated OS `curl`/`git` inside explicit `ultra get`/`ultra mod download` is acceptable for Phase 1 while keeping `ultra build`/`run`/`test`/`ultraboot` 100% static and offline, or prioritize pure-Ultra TLS 1.3 first.
