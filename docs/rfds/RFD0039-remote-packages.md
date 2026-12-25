# RFD 0039: Go-Style Remote Packages by URL (`ultra.json`, `ultra get`, `ultra mod`, `/pkg/*`)

- **Status:** Draft (Awaiting Review — Design Only, No Implementation Yet)
- **Target Milestone:** `v0.91` (built on `v0.90` single-binary `ultra` per `RFD0038`)
- **Date:** 2026-12-25
- **Related:** `RFD0013` (Native CLI), `RFD0017` (Capability-Sealed Temp Artifacts), `RFD0038` (Single-Binary `ultra` CLI)

---

## 1. Decision Summary

**Goal:** Give UltraLang decentralized, Go-style remote packages addressed by URL/domain path with zero central registry, minimal program-facing syntax, strict offline-by-default builds, cryptographic integrity verification, first-class bundled library packages (including `./lib/cf` for Cloudflare Workers & Durable Objects), and full compatibility with all targets (including Wasm/WASI, MCU, and `ultraboot`).

**Recommended Design:**
1. **Import syntax:** Reuse existing bare `use` with **domain-qualified module paths** (`use github.com/acme/jsonrpc` or `use github.com/acme/jsonrpc/codec as rpc`) — **zero new core language syntax** and zero extra tokens over local `use`.
2. **Manifest (`ultra.json`) & lockfile (`ultra.lock`):** Each package (local, bundled stdlib such as `lib/cf/ultra.json`, or remote) is defined by an `ultra.json` at its root (`name`, `version`, `ultra`, `requires`, `replace`, `include`/`exclude`, `targets`, `effects`, `builtin`). Lockfile `ultra.lock` uses canonical sorted JSON (reusing in-tree pure-Ultra `lib/std/json.ultra` — zero new parser!). Single-file scripts without `ultra.json` may pin inline (`use github.com/acme/jsonrpc@v1.2.0`), resolved from cache or fetched via explicit `ultra get <file.ultra>`.
3. **First-class bundled library packages (`./lib/cf`):** Cloudflare Workers + Durable Objects runtime and bindings live in `./lib/cf/` with `lib/cf/ultra.json` (`"builtin": true`), shipped in `share/ultralang/lib/cf/` and imported as `use cf/...`.
4. **Version selection:** **Minimal Version Selection (MVS)** with Semantic Import Versioning (`v2+` suffix `/v2`, `/v3`), supporting both three-part semver (`v1.2.3`) and UltraLang two-part (`v0.90`) tags plus commit SHAs.
5. **Explicit build-time `net` capability & content-addressed cache:** `ultra build`/`run`/`test`/`check` **never** touch the network (fail closed with exit `4` if uncached). Only explicit `ultra get` / `ultra mod download` / `ultra mod tidy` fetch into an immutable, SHA-256 content-addressed cache (`--cache-dir <dir>` overrides OS default; zero new required env vars).
6. **Integrity & supply chain:** Every fetch and `--frozen` build verifies deterministic `h1:` directory hashes, rejects symlinks and path traversal, and executes **zero** install/build scripts.
7. **Package proxy & CDN (`https://ultra.leostera.dev/pkg/*`):** A Cloudflare Worker + R2 immutable read-through cache (deployed via `XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal`, identical to the site) serving content-addressed blobs, version lists, `.ultra.json`/`.info` metadata, normalized `.tar.gz`/`.zip` module archives, and optional stdlib/installer mirrors. Clients default to `--proxy https://ultra.leostera.dev/pkg,direct` (bypassable via `--proxy direct`, `--direct <glob>`, or `--offline`) and **always** verify SHA-256 + `h1:` hashes client-side.
8. **Phased transport:** Phase 1 uses pure-Ultra `http://` + `file://` + `lib/encoding/zlib` + tar + `lib/crypto/sha256`, delegating only `https://`/git transport inside explicit `ultra get`/`mod download` to OS `curl`/`git` so the single `ultra` binary remains static ELF on Linux and 100% `ultraboot`-compatible; Phase 3 adds pure-Ultra TLS 1.3.

---

## 2. Current Baseline (Grounded in `main`)

Today's module system (`lib/compiler/loader.ultra`, 1,500 LOC) already provides key primitives we can build directly on without changing the core IR or language grammar:

- **Parser (`uc_parse_use_line`):** Parses column-0 `use <spec> [as <alias>]` (unquoted, `kind=1`) and `use "<spec>" [as <alias>]` (`kind=2`). Unquoted specs already stop at whitespace/`//`, so `use github.com/acme/jsonrpc as rpc` parses today with zero lexer/IR changes.
- **Per-module isolation (`uc_load_file_ex`):** Emits structured `#@mod <id> <path>`, `#@alias <name> <mid>`, `#@import <mid>`, and `#@export <syms>` headers. `_private` declarations and `export` whitelists are already scoped per 1-based `mod_id`; qualified `alias.fn`, `x:alias.Struct`, `alias.CONST`, and `alias.eff` resolve cleanly per `mod_id`.
- **Cycle & ambiguity protection:** `uc_load_file_ex` detects cycles via DFS visited states; `uc_probe_in_root` resolves `<stem>.ultra` vs `<stem>/lib.ultra` and fails closed if both exist.
- **Flags-over-env stdlib discovery (`23df967`):** `--lib-dir` > silent back-compat `ULTRA_LIB_PATH`/`ULTRA_LIB_DIR` > workspace `./lib/` > `--default-lib-dir` > exe-relative discovery (`/proc/self/maps` on Linux, POSIX `$_`) > installed OS prefixes.
- **Pure-Ultra building blocks already in `lib/`:** `lib/std/json.ultra` (1,526 LOC RFC 8259 parser & writer, `ext:0`), `lib/net/{socket,dns,server}`, `lib/web/http/*`, `lib/encoding/{zlib,base64,hex}`, `lib/crypto/{sha256,blake3,hmac}`, `tools/ultraboot/archive.ultra` (USTAR tar+gzip).
- **Missing pure-Ultra primitive:** TLS 1.3 (`lib/crypto` has hashes/HMAC only, no X25519/AEAD/X.509 yet). This directly shapes Section 3.4's phased transport design.

---

## 3. Design Decisions & Alternatives

### 3.1 Import Syntax & Module Identity

**Rule:** A `use` specifier is classified strictly by its first path segment:

| Form | Example | Classification |
|---|---|---|
| Starts with `./`, `../`, `/` (or quoted) | `use ./wire`, `use ../shared/types` | Local relative / path import (unchanged) |
| First segment contains `.` (not starting with `.`) | `use github.com/acme/jsonrpc`, `use codeberg.org/dev/csvx/stream as csvx` | **Remote module import** |
| First segment contains no `.` | `use std/math`, `use cf/worker`, `use web/http`, `use ui` | Bundled stdlib or workspace `./lib/` package (unchanged) |

**Module path rules:**
- **Remote packages:** Lowercase ASCII hostname (`[a-z0-9.-]+` with at least one `.`) followed by `/`-separated path segments (`[a-zA-Z0-9._-]+`, no `.`, `..`, empty segments, or backslashes). Scheme (`https://`, `http://`) is **omitted** in source imports (identity is transport-independent).
- **Bundled first-party packages (`builtin: true`):** Canonical manifest name `ultralang/<pkg>` (e.g., `ultralang/std`, `ultralang/cf`, `ultralang/ui`), shipped under `share/ultralang/lib/<pkg>/` and imported with short dotless paths (`use cf/worker`, `use std/math`).
- **Semantic Import Versioning (SIV):** Major versions `v2+` append `/vN` to the module path: `use github.com/acme/jsonrpc/v2 as rpc2`.
- **Aliasing:** Uses existing `as <ident>` syntax (`rpc.encode`, `req:rpc.Request`, `rpc.ERR_PARSE`, `rpc.net_eff`). Unaliased `use github.com/acme/jsonrpc` brings exported symbols into the importing file's scope identically to local `use std/math`.

**Alternatives considered:**

| Option | Example | Program Tokens (cl100k est.) | Verdict |
|---|---|---:|---|
| **A (Recommended):** Bare domain path (versions in `ultra.json`) | `use github.com/acme/jsonrpc as rpc` | 7 | **Select:** 0 new syntax, matches `use std/math`, single source of truth for versions, fewest tokens |
| **B:** Quoted URL + inline version (Deno style) | `use "https://github.com/acme/jsonrpc@v1.2.0" as rpc` | 14 (+100%) | Reject for projects: doubles import tokens, scatters versions across every file |
| **C:** Central registry short names (Cargo/npm style) | `use acme/jsonrpc` | 5 | Reject: requires mutable central registry and collides with `./lib/<pkg>` namespace |

**Program-facing token cost:** Adding a remote dependency costs **0 extra syntax tokens** beyond the path itself (identical to `use web/http/parser as http`), and requires **0** annotations at call sites.

---

### 3.2 Package Manifest (`ultra.json`) & Lockfile (`ultra.lock`)

#### `ultra.json` Schema

Every UltraLang package — remote, local project, or bundled first-party library (`lib/cf/ultra.json`, `lib/std/ultra.json`) — is defined by an `ultra.json` file at its package root.

**User project / remote package example:**

```json
{
  "name": "github.com/acme/myapp",
  "version": "0.1.0",
  "ultra": ">=0.90",
  "requires": {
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

**Bundled first-party package example (`lib/cf/ultra.json`):**

```json
{
  "name": "ultralang/cf",
  "version": "0.90",
  "ultra": ">=0.90",
  "builtin": true,
  "requires": {},
  "include": [
    "ultra.json",
    "lib.ultra",
    "*.ultra"
  ],
  "exclude": [
    "**/*_test.ultra"
  ],
  "targets": ["wasm", "wasi"],
  "effects": ["read", "write", "alloc", "io"]
}
```

**Field specification (strictly validated; unknown top-level keys fail closed with exit `2`):**

| Field | Type | Required | Semantics |
|---|---|---|---|
| `name` | `string` | **Yes** | Canonical module path (`github.com/owner/repo[/vN]` for remote/user packages, or `ultralang/<pkg>` when `builtin: true`) |
| `version` | `string` | Optional (required for publishable/builtin pkgs) | Package version: semver (`1.2.0`) or UltraLang two-part (`0.90`) |
| `ultra` | `string` | Optional (recommended) | Minimum toolchain version (`"0.90"` or `">=0.90"`, two-part per release policy) |
| `requires` | `object<string, string>` | Optional (default `{}`) | Map of `<module-path>` -> minimum version constraint for MVS |
| `replace` | `object<string, string \| {path, version}>` | Optional (main module only) | Local directory override (`"../local-pkg"`) or fork redirect (`{"path":"github.com/fork/pkg","version":"v1.2.1"}`); ignored in transitive deps |
| `include` | `string[]` | Optional | Relative globs of files included when packing a module archive (defaults to `["ultra.json", "**/*.ultra"]`) |
| `exclude` | `string[]` | Optional | Relative globs excluded from packed archives (always excludes `.git/**`, `vendor/**`, `*.uliv`) |
| `targets` | `string[]` | Optional (default `["all"]`) | Declared target compatibility (`macos-arm64`, `linux-x86_64`, `wasm`, `wasi`, `riscv32-bare`, `all`, etc.); checked by `ultra build`/`check` |
| `effects` | `string[]` | Optional | Declared capability/effect summary for auditing, docs, and proxy indexing (enforced by compiler's existing per-function `effects(...)` checker) |
| `builtin` | `boolean` | Optional (default `false`) | Marks bundled first-party packages in `share/ultralang/lib/`; auto-discovered without lockfile/network entries |

#### Trade-Off: `ultra.json` vs Go's Line-Oriented `go.mod`

- **Why `ultra.json` wins:**
  - Zero-effort interoperability across the entire ecosystem: the Cloudflare Worker proxy (`sites/ultra-pkg-proxy/`), `ultra.leostera.dev` site, `cf` CLI tooling, editors/LSPs (JSON Schema autocomplete & validation), and CI scripts parse `ultra.json` natively via `JSON.parse`.
  - **Zero new parser to write in UltraLang:** `lib/std/json.ultra` (1,526 LOC, `ext:0`, zero C, RFC 8259 compliant) is already in-tree. Linking `std/json` into the single `ultra` binary adds **~25–35 KiB** (+0.6%) and handles both `ultra.json` and `ultra.lock` (plus proxy `.info` JSON responses) with one battle-tested parser.
- **Cost:** JSON lacks `//` comments and adds ~4–8 punctuation tokens per manifest compared to line-oriented `go.mod`. Because `ultra.json` is project metadata (not program `.ultra` source) and is mostly tool-edited by `ultra get` / `ultra mod tidy`, this has zero impact on program token budgets.

#### Lockfile (`ultra.lock`) — Canonical Sorted JSON

Using canonical sorted JSON for `ultra.lock` reuses `lib/std/json.ultra` (zero second parser format), produces deterministic 1-line-per-field git diffs, and is trivially readable by the Worker proxy and external audit tools:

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
    }
  }
}
```

- Keys in `packages` are sorted lexicographically by `<module-path>@<version>` with 2-space indentation and trailing newline.
- *(Alternative considered: space-separated line format like `go.sum`. Rejected because `ultra` already links `std/json` for `ultra.json` and proxy `.info` responses, and structured JSON cleanly holds `h1`, `sha256`, `source`, and future optional `sig`/`commit` fields without brittle whitespace parsing.)*

#### Single-File Scripts Without `ultra.json`

- **Trade-off:** Requiring `ultra.json` for a 15-line utility adds friction, while allowing inline `@ver` in multi-file projects causes version drift.
- **Recommendation (hybrid):**
  - If **no** ancestor `ultra.json` exists, a standalone `.ultra` file **may** include an exact version pin in `use`:
    ```ultra
    use github.com/acme/jsonrpc@v1.2.0 as rpc
    ```
    (`@latest` is rejected in source files — only exact tags or full/12-hex commits are allowed).
  - Running `ultra run script.ultra` still **never** fetches silently: if uncached, it exits `4` and instructs `ultra get script.ultra` (which populates the cache and optionally writes a sibling `script.ultra.lock`).
  - If an ancestor `ultra.json` **does** exist, inline `@ver` in `use` is a compile-time error (`pin versions in ultra.json, not in use directives`).

---

### 3.3 Version Selection

**Version forms:**
- **Semver tags:** `vMAJOR.MINOR.PATCH` (e.g. `v1.2.3`) with optional `-prerelease` (never auto-selected unless explicitly requested).
- **Two-part tags:** `vMAJOR.MINOR` (e.g. `v0.90`, matching UltraLang's own release policy) — normalized to `vMAJOR.MINOR.0` for ordering while preserving the original tag string for git/archive lookup.
- **Commit SHAs / pseudo-versions:** CLI accepts `@<commit-sha>` (7–40 hex); `ultra get` resolves it to `v0.0.0-<UTC-timestamp>-<12-hex-sha>` in `ultra.json` + `ultra.lock` so MVS can order commits chronologically.
- **`@latest`:** Valid **only** as CLI input to `ultra get <pkg>@latest`; immediately resolved to the highest non-prerelease tag (or default branch HEAD pseudo-version if untagged) and written concretely into `ultra.json` + `ultra.lock`.

**Selection algorithm comparison:**

| Algorithm | Implementation Complexity | Determinism | Reproducibility | Verdict |
|---|---|---|---|---|
| **MVS (Recommended)** | ~200 LOC, `O(V + E)`, zero backtracking | 100% deterministic from `ultra.json` graph alone | Builds pick oldest version satisfying all `requires`; upgrades are explicit (`ultra get`) | **Select** |
| PubGrub / SAT solver | ~2,500+ LOC, complex conflict diagnostics | Needs lockfile for stability | Can jump versions on unrelated graph edits | Reject (unnecessary complexity) |
| Floating latest | ~50 LOC | Non-deterministic | Breaks builds silently | Reject |

**Transitive dependency rules:**
- Each fetched module's `ultra.json` is parsed for its `requires` map; MVS selects `max(version)` across all `requires` edges for each `<module-path>`.
- `replace` entries in transitive modules are **ignored** (only the main module's `ultra.json` controls replacements, matching Go).
- Incompatible major versions use distinct paths (`.../pkg` vs `.../pkg/v2`), so MVS never has to reject a diamond where dep A needs `v1.4.0` and dep B needs `v2.1.0`.

---

### 3.4 Fetching, Cache Layout & Build-Time `net` Capability

#### Explicit Build-Time `net` Capability (Never Silent)

| Command | Network Allowed? | Behavior on Uncached Remote Module |
|---|---|---|
| `ultra build`, `run`, `test`, `check`, `effects`, `tidy` | **Never** (strictly offline by default) | Fail closed (exit `4`) with exact remediation: `run 'ultra mod download' or 'ultra get <pkg>@<ver>'` |
| `ultra get`, `ultra mod download`, `ultra mod tidy` | **Yes** (explicit build-time `net` capability) | Fetches missing modules, verifies `h1:` hash, updates cache (and `ultra.json`/`ultra.lock` for `get`/`tidy`). Passing `--offline` forbids network here too. |

This preserves the exact boundary enforced by `ultraboot` (offline confinement) and prevents surprise build-time network exfiltration or flaky CI builds.

#### Content-Addressed Cache Layout (Flags-Over-Env Compliant)

- **Location precedence:**
  1. Explicit `--cache-dir <dir>` CLI flag (always wins)
  2. Standard OS cache directory (no new UltraLang env var required, keeping `check-env-flags.mjs --strict-no-gaps` at **0 gaps**):
     - POSIX: `$XDG_CACHE_HOME/ultra/pkg` if `XDG_CACHE_HOME` is set, else `$HOME/.cache/ultra/pkg`
     - Windows: `%LOCALAPPDATA%\ultra\cache\pkg`
- **Directory layout:**
  ```text
  <cache-dir>/
    download/<host>/<owner>/<repo>/@v/<ver>.tar.gz   # raw verified archive
    src/h1/<64-hex-sha256>/                          # immutable unpacked module tree (chmod a-w)
    index/<host>/<owner>/<repo>/@v/<ver>.h1          # 1-line text pointer -> <64-hex-sha256>
    tmp/<pid>-<clock_ns>/                            # ephemeral staging dir (removed on exit)
  ```
- **Atomic install & deduplication:**
  1. Download archive into `tmp/<pid>-<ns>/archive.tar.gz`, verify raw `sha256` (if locked).
  2. Unpack in pure Ultra (`lib/encoding/zlib` + USTAR tar reader) into `tmp/<pid>-<ns>/unpacked/`, rejecting symlinks, device nodes, absolute paths, and `..` traversal.
  3. Compute deterministic `h1:` tree hash (pure Ultra `lib/crypto/sha256`). If `ultra.lock` has an entry for `(mod, ver)` and hashes differ -> abort (exit `5`), delete `tmp/`.
  4. Strip write bits (`0555` dirs, `0444` files) and atomically `path_rename` into `src/h1/<hex>/` (if destination already exists, identical content deduplicates cleanly and `tmp/` is discarded).
  5. Atomically write `index/<mod>/@v/<ver>.h1` via temp-file + `path_rename`.

#### Phased Fetch Transport (Keeping `ultra` Pure, Static & Zero-Blobs)

| Phase | Transport | Implementation | Linux Static ELF Preserved? |
|---|---|---|---|
| **Phase 1 (MVP)** | `file://` and `http://` (local mirrors, CI fixtures) | **100% in-process pure Ultra** (`lib/net/socket` + `lib/web/http` + `lib/encoding/zlib`) | Yes |
| **Phase 1 (MVP)** | `https://` proxy (`ultra.leostera.dev/pkg/*`) / tarballs / git tag lookup | Isolated `proc_exec` to OS `curl` / `git` **only** inside `ultra get` / `ultra mod download` (never in `build`/`run`/`test`) | Yes (`ext:0`, zero `dl_open`) |
| **Phase 2** | HTML `<meta name="ultra-import">` vanity discovery + optional `--sumdb` | Pure Ultra parser + Phase 1 transport | Yes |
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
   - **On fetch (`ultra get` / `ultra mod download`):** Always computes `h1:`. If `ultra.lock` already records `<module>@<version>` with a different `h1:`, refuses to install and exits `5` (`ERR_HASH_MISMATCH`) printing both digests.
   - **On `ultra mod verify`:** Re-computes `h1:` for every entry in `ultra.lock` present in cache or `vendor/`; any tampering or missing file exits `5`.
   - **On `ultra build|run|test --frozen`:** Re-verifies every loaded remote module against `ultra.lock` before compilation; fails closed (exit `5`) on any missing lock entry, drift between `ultra.json` and `ultra.lock`, or tampered cache/vendor file.
3. **Zero install-time code execution:** Fetched modules are passive `.ultra` source files + `ultra.json` only — no post-install hooks, no `build.rs`, no proc-macros, no native binaries executed during fetch or load.
4. **Optional checksum DB (Phase 2):** `--sumdb <url>` (append-only Merkle transparency log, Go `sum.golang.org` model) + `--no-sumdb <glob>` for private hosts. Deferred to Phase 2; Phase 1 relies on committed `ultra.lock` `h1:` hashes (TOFU + code-reviewed lockfile diffs).

---

### 3.6 Resolution Mechanics

1. **Module root discovery:** Starting from the target `.ultra` file's directory (or CWD), walk ancestors for `ultra.json`. The nearest `ultra.json` defines the **main module root**.
2. **Longest-prefix module match:** Given `use github.com/acme/jsonrpc/codec/v2` (or `use github.com/acme/jsonrpc/codec`):
   - Match the longest `<module-path>` declared in `ultra.json` (and transitive `ultra.lock` graph) that is either equal to the import path or a `/` prefix of it.
   - Let `subpath` be the remaining suffix (empty if importing the module root).
   - Resolve `mod_root`:
     1. Main module `replace` entry in `ultra.json` (if present)
     2. `./vendor/<module-path>` (when `--vendor` is passed, or `./vendor/modules.json` exists and `--no-vendor` is not passed)
     3. `<cache-dir>/src/h1/<lock-hex>` (from `ultra.lock`)
     4. Otherwise fail closed with exit `4` (missing from cache/vendor) or exit `3` (missing from `ultra.json`).
3. **Mapping `subpath` to files (exact parity with `uc_probe_in_root`):**
   - If `subpath` is empty: load `<mod_root>/lib.ultra` (fail closed if missing; a package root is always `lib.ultra`, matching `lib/<pkg>/lib.ultra`).
   - If `subpath` is non-empty (e.g. `codec`): probe `<mod_root>/codec.ultra` and `<mod_root>/codec/lib.ultra`; fail closed if both exist (ambiguity) or neither exists.
   - Multi-file packages compose via `use ./<helper>` from `lib.ultra`, matching all built-in packages in `lib/`.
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
   - **Bare package (no `.` in first segment, including `std/*`, `cf/*`, `ui/*`):** `--lib-dir` -> silent back-compat `ULTRA_LIB_PATH`/`ULTRA_LIB_DIR` -> workspace `./lib/` -> `--default-lib-dir` -> exe-relative -> installed OS prefixes -> local fallback (unchanged).

---

### 3.7 Bundled First-Party Library Packages & `./lib/cf` (Cloudflare Workers + Durable Objects)

Bundled first-party packages under `./lib/<pkg>/` (shipped in `share/ultralang/lib/<pkg>/` across all tarballs and native OS installers) are first-class `ultra.json` packages with `"builtin": true`.

**`./lib/cf` — Cloudflare Workers & Durable Objects runtime + bindings library:**
- **Location:** `./lib/cf/` in the repo, installed into `share/ultralang/lib/cf/` alongside `std/`, `web/`, `ui/`, etc.
- **Manifest:** `./lib/cf/ultra.json` (`"name": "ultralang/cf"`, `"builtin": true`, `"targets": ["wasm", "wasi"]`, `"requires": {}`).
- **Import surface:** Zero-manifest, zero-network imports via `use cf` (umbrella) or submodules `use cf/worker`, `use cf/env`, `use cf/do`, `use cf/kv`, `use cf/r2`, `use cf/d1`, `use cf/queues`, `use cf/http`.
- **Expected module contents:**
  - `lib/cf/ultra.json` — package manifest declaring `wasm`/`wasi` target compatibility and `builtin: true`.
  - `lib/cf/lib.ultra` — umbrella re-export for `use cf`.
  - `lib/cf/worker.ultra` — Worker entrypoint contract (`fetch(req, env, ctx) -> Response`, plus optional `scheduled` / `queue` handlers).
  - `lib/cf/env.ultra` — typed `env` bindings accessor (lookup named KV, R2, D1, Durable Object namespace, Queue, and secret bindings).
  - `lib/cf/do.ultra` — Durable Object base/shim (`fetch` dispatch, transactional `storage` get/put/delete/list, `alarm`, and WebSocket hibernation hooks).
  - `lib/cf/kv.ultra`, `lib/cf/r2.ultra`, `lib/cf/d1.ultra`, `lib/cf/queues.ultra` — ergonomic pure-Ultra wrappers over host binding calls.
  - `lib/cf/http.ultra` — `Request` / `Response` / header / status helpers bridging `lib/web/http`.
- **Target validation:** Because `lib/cf/ultra.json` declares `"targets": ["wasm", "wasi"]`, `ultra build --target=cortex-m0-bare` importing `use cf/worker` fails cleanly at load time with an explicit target-compatibility error rather than emitting broken host imports.
- **Spike placeholder (to be filled in before implementation):** *The exact Wasm export/import ABI, linear-memory handle/buffer passing convention, async suspension/Promise bridge, and `workerd` JS shim contract for `lib/cf` will be finalized from the Workers + Durable Objects spike (`3360706a` / `8ae103a7`) results.*

---

### 3.8 Targets, Sandboxing & `ultraboot`

- **All targets supported identically:** Because remote modules are resolved into `.ultra` compilation units inside `lib/compiler/loader.ultra` before IR generation, every fetched package automatically compiles to all targets compatible with its `ultra.json` `targets` list: `macos-arm64`, `macos-x86_64`, `macos-universal`, `linux-arm64`, `linux-x86_64`, `linux-riscv64`, `windows-x86_64`, `windows-arm64`, `wasm`, `wasi`, GPU (`metal`/`ptx`/`wgsl`), MCU (`riscv32-bare`/`cortex-m4-bare`/`cortex-m0-bare`), and `emit-c`.
- **Wasm / WASI (including Cloudflare Workers):** Zero runtime package loader — modules (remote + `lib/cf`) compile AOT into the single `.wasm` image.
- **Offline CI & `ultraboot`:**
  - The compiler & stdlib repo itself (`examples/ultra`, `lib/**`, `tools/ultraboot/**`) has **zero** remote dependencies, so `ultraboot` stays 100% self-contained under `--network none` / Landlock / Seatbelt.
  - Downstream projects in air-gapped CI choose either:
    - **Vendored:** `ultra mod vendor` (committed `./vendor/`) + `ultra build --offline --frozen --vendor`
    - **Pre-cached:** `ultra mod download --cache-dir <dir>` in a fetch step, then `ultra build --offline --frozen --cache-dir <dir>` in a network-denied build step.
- **`ultra pull` capsules (`UPUL`):** Embedded merged source includes `#@mod` headers for resolved remote modules, so `ultra pull <binary>` still recovers a complete self-contained buildable source snapshot.

---

### 3.9 Single-Binary `ultra` CLI Surface (v0.90+ / RFD0038)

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
  --frozen              Verify ultra.json == ultra.lock and h1: hashes before compiling
  --vendor              Resolve remote modules exclusively from ./vendor/
  --cache-dir <dir>     Override default OS module cache directory
  --lib-dir <dir>       Override stdlib/local library search root (unchanged precedence)
```

**Deterministic exit codes:**

| Code | Meaning |
|---:|---|
| `0` | Success |
| `1` | Compilation, verification, or runtime error |
| `2` | CLI usage error or malformed `ultra.json` / `ultra.lock` |
| `3` | Module resolution error (undeclared remote import, cycle, ambiguity, incompatible target, path-escape attempt) |
| `4` | Offline / uncached dependency (prints exact `ultra get` / `ultra mod download` command) |
| `5` | Integrity failure (`h1:` hash mismatch, tampered cache/vendor, or `--frozen` lockfile drift) |

---

### 3.10 Non-Goals & Phasing

**Non-goals (explicitly excluded):**
- No central hosted package registry or user account/token database.
- No install-time or build-time lifecycle scripts (`preinstall`, `postinstall`, `build.rs`).
- No dynamic runtime package loading (`import()` over HTTP at runtime).
- No C/C++/Rust native package manager integration (use existing `extern` / FFI for OS libraries).
- No new user-facing `ULTRA_*` environment knobs without CLI flag equivalents (`check-env-flags.mjs --strict-no-gaps` stays at 0 gaps).

**Phased rollout:**
- **Phase 1 (MVP — `v0.91`):** `ultra.json` + `ultra.lock` (via `lib/std/json.ultra`), `lib/cf/ultra.json` + bundled stdlib manifests, domain-qualified `use`, MVS, `h1:` dirhash, content-addressed cache, `ultra get` + `ultra mod init|download|tidy|verify|vendor|graph`, `--offline`/`--frozen`/`--vendor`/`--cache-dir`/`--proxy`/`--direct`, pure-Ultra `file://` + `http://` + OS `curl`/`git` for `https://`, single-file `@ver` support, and the Cloudflare Worker proxy/cache at `https://ultra.leostera.dev/pkg/*` (R2 + edge Cache API).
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
  1. **L1 — Cloudflare Edge Cache (`caches.default`):** Sub-20ms PoP-local hits for immutable tarballs, `.ultra.json`/`.info` metadata, and content-addressed blobs.
  2. **L2 — Cloudflare R2 (`ultra-pkg-cache` bucket):** Durable, write-once object store with zero egress fees. Stores normalized archives (`mod/<escaped-mod>/@v/<ver>.{info,ultra.json,tar.gz,zip}`) and raw content-addressed blobs (`blobs/sha256/<64-hex>`).
  3. **L3 — Upstream VCS Origin:** Public Git hosts (`github.com`, `gitlab.com`, `codeberg.org`, and Phase-2 `<meta name="ultra-import">` hosts) fetched **once** on cold cache miss, normalized, hashed, and persisted write-once to R2.

### 4.2 URL Surface

Uppercase ASCII letters in `<mod>` are case-escaped as `!<lower>` (e.g., `github.com/Acme/Foo` -> `github.com/!acme/!foo`) so URLs and R2/local cache keys remain collision-free on case-insensitive filesystems (macOS APFS, Windows NTFS).

| Endpoint | Response | Mutability / TTL | Purpose |
|---|---|---|---|
| `GET /pkg/<mod>/@v/list` | `text/plain` (newline-separated sorted versions) | Mutable (`max-age=300, stale-while-revalidate=600`) | Version discovery for `ultra get <mod>@latest` |
| `GET /pkg/<mod>/@latest` | `application/json` (`{version, time, h1, tar_sha256}`) | Mutable (`max-age=300, stale-while-revalidate=600`) | Fast single-RTT `@latest` resolution |
| `GET /pkg/<mod>/@v/<ver>.info` | `application/json` (`{version, time, h1, tar_sha256, origin, commit}`) | **Immutable** (`max-age=31536000, immutable`) | Exact provenance & hashes for `ultra.lock` |
| `GET /pkg/<mod>/@v/<ver>.ultra.json` | `application/json` (module's `ultra.json`, or synthetic `{"name":"<mod>","version":"<ver>","requires":{}}`) | **Immutable** (`max-age=31536000, immutable`) | Fast MVS graph resolution without downloading full tarballs |
| `GET /pkg/<mod>/@v/<ver>.tar.gz` | `application/gzip` (canonical normalized USTAR tarball) | **Immutable** (`max-age=31536000, immutable`) | Primary archive format (native pure-Ultra `lib/encoding/zlib`) |
| `GET /pkg/<mod>/@v/<ver>.zip` | `application/zip` (identical normalized file tree) | **Immutable** (`max-age=31536000, immutable`) | Optional ZIP mirror for Windows/external tooling |
| `GET /pkg/blobs/sha256/<64-hex>` | `application/octet-stream` (exact raw artifact bytes) | **Immutable** (`max-age=31536000, immutable`) | Content-addressed fetch directly from locked `sha256` digest |
| `GET /pkg/index?since=<RFC3339>&limit=<N>` | `application/x-ndjson` (`{path, version, h1, timestamp}` lines) | Append-only (`max-age=60`) | Auditable discovery feed & future transparency log |
| `GET /pkg/std/@v/<vMAJOR.MINOR>.tar.gz` | `application/gzip` (`lib/**` snapshot including `lib/cf` for release) | **Immutable** (`max-age=31536000, immutable`) | Versioned stdlib mirror (optional offline/IDE/Wasm playground use) |
| `GET /pkg/releases/<vMAJOR.MINOR>/<asset>` | Release tarball / installer / `SHA256SUMS` | **Immutable** (`max-age=31536000, immutable`) | Read-through CDN mirror of GitHub Releases for `install.sh` / `install.ps1` |

**Archive normalization on ingest:** When the Worker fetches an upstream tarball from GitHub/GitLab/Codeberg on cache miss, it strips the host-specific top-level prefix (`<repo>-<tag>/`), validates `ultra.json` (applying `include`/`exclude` globs if present), rejects symlinks/hardlinks/device nodes/`..` paths, sorts entries lexicographically, zeroes mtime/uid/gid, re-packs a deterministic USTAR `.tar.gz` rooted at `<mod>@<ver>/`, computes both `tar_sha256` and `h1:`, and writes `blobs/sha256/<tar_sha256>` + `mod/<escaped-mod>/@v/<ver>.{tar.gz,ultra.json,info}` to R2.

### 4.3 Cache Semantics, Cache Keys & Immutability

- **Cache keys:** Canonical normalized URL with query parameters stripped (except `since`/`limit` on `/pkg/index`). `HEAD` shares keys with `GET`.
- **Headers on immutable endpoints (`.info`, `.ultra.json`, `.tar.gz`, `.zip`, `/pkg/blobs/sha256/*`, `/pkg/std/*`, `/pkg/releases/*`):**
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
     a. **Metadata/MVS phase:** `GET /pkg/github.com/x/y/@v/v1.2.0.ultra.json` (cheap JSON manifest parsed via `lib/std/json.ultra`) to build the transitive MVS graph.
     b. **Artifact phase:**
        - If `ultra.lock` already pins `sha256`, fetch `GET /pkg/blobs/sha256/<hex>` (direct content-addressed L1/L2 hit) or `GET /pkg/github.com/x/y/@v/v1.2.0.tar.gz`.
        - If proxy returns `404` or `410` and `,direct` is configured in `--proxy`, fall back to direct VCS. Never silently fall back on `5xx` or hash mismatch.
     c. **Client verification phase:** Client hashes raw archive bytes (`sha256`), unpacks in pure Ultra, recomputes `h1:` locally, compares against `ultra.lock` (if locked) and proxy's `X-Ultra-DirHash` header (fail closed exit `5` on any discrepancy), then atomically commits to `<cache-dir>/src/h1/<hex>/`.

### 4.5 Integrity (Untrusted Proxy Model)

The proxy is treated as a **performance and availability cache, not a root of trust**:

- The Worker verifies and normalizes archives at ingest and attaches `ETag: "sha256:<hex>"`, `X-Ultra-Sha256`, and `X-Ultra-DirHash: h1:...`.
- Every `ultra` client **independently recomputes** both `sha256(tarball)` and `h1(unpacked_tree)` using pure-Ultra `lib/crypto/sha256` and rejects any mismatch against `ultra.lock` (exit `5`).
- A compromised proxy or CDN node **cannot** tamper with any locked dependency or silently substitute code. (Phase 2's optional `--sumdb` transparency log extends this guarantee to first-time `ultra get` fetches as well.)

### 4.6 Abuse Prevention & Worker Resource Limits

| Threat | Guardrail at `ultra.leostera.dev/pkg/*` |
|---|---|
| SSRF / internal network probing | Strict public-host validation; reject IPs, `localhost`, `.local`, `.internal`, RFC 1918/4193/6598 ranges, non-HTTPS origins, and non-443 ports before `fetch()` |
| Tar bombs / storage exhaustion | Hard caps at ingest: `<= 16 MiB` compressed tarball, `<= 64 MiB` unpacked, `<= 10,000` files, `<= 64 KiB` `ultra.json`, `<= 3` redirect hops, `15s` origin timeout |
| Cold-miss amplification / origin DoS | Per-IP Worker Rate Limiting: `600 req/min` on L1/L2 cache hits; `20 cold origin fetches/min` (`200/day`) on misses; single-flight coalescing per `<mod>@<ver>` |
| Path injection / R2 key pollution | Strict module-path & version regex validation at edge (`400 Bad Request` before touching R2/origin) |
| Malicious / DMCA takedowns | Small KV/config denylist of `<mod>` or `<mod>@<ver>` returning `410 Gone` without mutating unaffected R2 objects |

### 4.7 Offline, Vendoring & Shared Stdlib / Installer Mirrors

- **Offline & vendored builds:** `ultra mod vendor` writes verified modules into `./vendor/`, and `--offline --frozen --vendor` compiles with zero proxy dependency. `ultraboot` CI never contacts `ultra.leostera.dev/pkg/*`.
- **Reusing the same proxy for stdlib & installers:**
  - `/pkg/std/@v/<vMAJOR.MINOR>.tar.gz` lets standalone tooling, Wasm playgrounds, or container builds fetch an exact immutable stdlib snapshot (including `lib/cf`) by hash (`sha256`).
  - `/pkg/releases/<vMAJOR.MINOR>/<asset>` mirrors GitHub Release tarballs, `SHA256SUMS`, and native installers into R2 + Cloudflare edge cache so `install.sh` / `install.ps1` avoid GitHub API rate limits and get fast global edge downloads while keeping identical `SHA256SUMS` verification.

---

## 5. Cost, Risk & Verification Plan

### 5.1 Estimated Implementation Cost & Binary Impact

| Module / Component | Est. LOC | Responsibility |
|---|---:|---|
| `lib/std/json.ultra` (existing, reused) | 0 new (1,526 existing) | RFC 8259 JSON parser/writer for `ultra.json`, `ultra.lock`, and proxy `.info` (+25–35 KiB linked into `ultra`) |
| `lib/pkg/manifest.ultra` | ~220 (Ultra) | `ultra.json` + `ultra.lock` schema validator, canonical serializer |
| `lib/pkg/mvs.ultra` | ~200 (Ultra) | Semver + two-part comparator, pseudo-versions, MVS solver |
| `lib/pkg/dirhash.ultra` | ~180 (Ultra) | Deterministic `h1:` SHA-256 tree hash, symlink/traversal/size guards |
| `lib/pkg/fetch.ultra` | ~480 (Ultra) | Cache layout, proxy client (`--proxy`/`--direct`), atomic unpack (`lib/encoding/zlib` + tar), `file://` + `http://` + `curl`/`git` adapter |
| `lib/cli/mod_cmd.ultra` | ~350 (Ultra) | `ultra get` and `ultra mod *` CLI routes + exit codes |
| `lib/compiler/loader.ultra` (delta) | ~120 (Ultra) | Domain-path classification, `replace`/`vendor`/cache lookup, `mod_root` jail, `targets` check |
| `lib/cf/ultra.json` (+ `lib/cf/*.ultra` per spike) | ~40 (manifest) | First-class bundled Cloudflare Workers + Durable Objects library package |
| `sites/ultra-pkg-proxy/` (Cloudflare Worker) | ~450 (TS) | `/pkg/*` Worker router, R2 write-once cache, tarball normalizer, `h1:` hasher, SSRF/size/rate guards, `cloudflare.config.ts` |
| **Total (compiler binary)** | **~1,550 new LOC Ultra** | **Est. +70–95 KiB (+1.5–2.0%, incl. `std/json`) on single `ultra` binary (~4.74 MB -> ~4.83 MB)** |

**Runtime & token overhead:**
- **Zero-cost when unused:** Single `path_stat("ultra.json")` walk short-circuits when no remote `use` is present (`< 50 µs`, `0 B` extra RSS).
- **Program token cost:** `0` added syntax tokens; measured via `evals` suite once implemented.
- **Policy guards:** `0` undocumented env vars (`check-env-flags.mjs --strict-no-gaps`), `0` legacy pointers (`--deny-legacy-ptrs`), `S2 == S3` byte identity preserved.

### 5.2 Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Malicious tarball (`../` traversal, symlink escape, tar bomb) | Both proxy ingest and pure-Ultra client unpacker reject absolute paths, `..`, symlinks, hardlinks, and enforce 16 MiB compressed / 64 MiB unpacked / 10,000-file caps |
| Silent mutation of upstream git tag (tag force-push) | R2 write-once immutability + `ultra.lock` pinning both `h1:` and `sha256`; mismatch aborts client with exit `5` |
| Proxy outage or compromise | Clients fall back to `,direct` on 404/410 (or switch to `--proxy direct` / `--vendor`); client-side `h1:` verification prevents a compromised proxy from injecting code into locked builds |
| HTTPS tool unavailability on minimal Windows/Linux hosts | Windows 10/11+, macOS, and standard Linux ship `curl`; `--vendor` and `--cache-dir` + `file://`/`http://` require zero external tools; Phase 3 adds pure-Ultra TLS 1.3 |
| Unaliased symbol collisions across third-party packages | Per-module `mod_id` isolates `_private` and `export`; caller collisions fail closed with actionable `as <alias>` diagnostic |

### 5.3 Concrete Automated Verification Plan (100% Offline in CI)

All tests run with **zero internet access** using local fixtures and a pure-Ultra loopback HTTP server (`lib/net/server` + `lib/web/http`):

1. **Unit suite (`tests/compiler/remote_pkg_test.ultra`):**
   - `ultra.json` / `ultra.lock` parse/validate/canonical-format roundtrip and fail-closed unknown-key/malformed-input rejection.
   - `lib/cf/ultra.json` builtin manifest validation and target-compatibility rejection (`--target=cortex-m0-bare` fails exit `3` when importing `use cf/worker`).
   - Semver + two-part (`v0.90` == `v0.90.0`) + pseudo-version ordering; MVS diamond & transitive upgrade tests.
   - `h1:` known-answer vectors cross-verified against Go's `dirhash.Hash1`.
   - Security negative tests: tarball with `../escape.ultra`, symlink entry, oversized header, and `use ../../escape` inside a fetched module (all must fail closed).
2. **Local proxy + direct HTTP/`file://` end-to-end integration test:**
   - Pure-Ultra HTTP mock proxy on `127.0.0.1:<ephemeral>` implements `/pkg/<mod>/@v/{list,<ver>.info,<ver>.ultra.json,<ver>.tar.gz}` and `/pkg/blobs/sha256/<hex>` for `modA v1.0.0`, `modA v1.1.0`, `modA/v2 v2.0.0`, `modB v1.0.0` (requiring `modA v1.1.0`).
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
2. **Single-file `@ver` escape hatch:** Keep inline `use github.com/acme/jsonrpc@v1.2.0` for manifest-free scripts without `ultra.json`, or require `ultra.json` unconditionally?
3. **Proxy Worker layout:** Deploy `ultra.leostera.dev/pkg/*` as a separate route Worker (`sites/ultra-pkg-proxy/` with its own `cloudflare.config.ts`) or as a `/pkg/*` handler inside `sites/ultra.leostera.dev/`? *(Separate route Worker isolates R2/rate-limit bindings and deploys independently of static site builds.)*
4. **Default `--proxy` policy:** Enable `--proxy https://ultra.leostera.dev/pkg,direct` by default in Phase 1 (with `--direct <glob>` for private repos), or make the proxy opt-in until load-tested?
5. **macOS cache path:** Standardize on `$HOME/.cache/ultra/pkg` (XDG across Linux & macOS) or macOS-native `$HOME/Library/Caches/ultra/pkg`?
6. **Phase 1 HTTPS transport:** Confirm isolated OS `curl`/`git` inside explicit `ultra get`/`ultra mod download` is acceptable for Phase 1 while keeping `ultra build`/`run`/`test`/`ultraboot` 100% static and offline, or prioritize pure-Ultra TLS 1.3 first.
