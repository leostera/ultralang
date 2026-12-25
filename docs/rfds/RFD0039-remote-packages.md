# RFD 0039: Go-Style Remote Packages by URL (`ultra.json`, `ultra get`, `ultra mod`, `/pkg/*`, Compiler-Only Releases)

- **Status:** Draft (Awaiting Review — Design Only, No Implementation Yet)
- **Target Milestone:** `v0.91` (built on `v0.90` single-binary `ultra` per `RFD0038`)
- **Date:** 2026-12-25
- **Related:** `RFD0013` (Native CLI), `RFD0017` (Capability-Sealed Temp Artifacts), `RFD0038` (Single-Binary `ultra` CLI)

---

## 1. Decision Summary

**Goal:** Give UltraLang decentralized, Go-style remote packages addressed by URL/domain path with zero central mutable registry, a **compiler-only single-binary release** (`ultra` alone — no bundled `lib/` or `share/ultralang/lib/`), on-demand content-addressed caching of `std` and first-party packages (including `ultralang/cf` for Cloudflare Workers & Durable Objects), a dedicated Cloudflare Worker proxy/CDN at `https://ultra.leostera.dev/pkg/*`, strict offline-by-default builds, and full compatibility across all targets (native, Wasm/WASI, GPU, MCU, and `ultraboot`).

**Recommended Design:**
1. **Import syntax:** Reuse existing bare `use` with **domain-qualified module paths** (`use github.com/acme/jsonrpc` or `use github.com/acme/jsonrpc/codec as rpc`) — **zero new core language syntax** and zero extra tokens over local `use`.
2. **Manifest (`ultra.json`) & lockfile (`ultra.lock`):** Every package (local project, first-party `std` / `ultralang/cf`, or third-party remote) is defined by an `ultra.json` at its root (`name`, `version`, `ultra`, `requires`, `replace`, `include`/`exclude`, `targets`, `effects`). Lockfile `ultra.lock` uses canonical sorted JSON (reusing in-tree pure-Ultra `lib/std/json.ultra` — zero new parser!). Single-file scripts without `ultra.json` may pin inline (`use github.com/acme/jsonrpc@v1.2.0`), resolved from cache or fetched via explicit `ultra get <file.ultra>`.
3. **Compiler-only release + pinned `std` package:** Releases ship **only the single `ultra` binary** (no bundled `share/ultralang/lib/` tree). `std` is published as a first-class immutable package at `/pkg/std/@v/<vMAJOR.MINOR>.tar.gz` (+ `.ultra.json`), and the `ultra` binary embeds its own release's `(ULTRA_STD_VERSION, ULTRA_STD_H1, ULTRA_STD_SHA256)` hash pin — so even on a brand-new machine with no `ultra.lock`, a compromised proxy cannot tamper with `std` (mismatch = exit `5`). Inside the UltraLang repo, workspace `./lib/` continues to work directly with zero network.
4. **Cloudflare library as a normal package (`./lib/cf` -> `ultralang/cf`):** The Workers + Durable Objects library (`./lib/cf/**`, including the small `workerd` JS glue/shim) is packaged and fetched via the proxy/cache (`ultralang/cf` at `/pkg/ultralang/cf/@v/<ver>.tar.gz`) just like any other package. **Nothing Cloudflare-specific ships inside the `ultra` binary or release archives.**
5. **Version selection:** **Minimal Version Selection (MVS)** with Semantic Import Versioning (`v2+` suffix `/v2`, `/v3`), supporting both three-part semver (`v1.2.3`) and UltraLang two-part (`v0.90`) tags plus commit SHAs.
6. **Explicit build-time `net` capability & bootstrap:** `ultra build`/`run`/`test`/`check` **never** touch the network by default (fail closed exit `4` with exact remediation command if `std` or any remote package is uncached). Fetching happens only via explicit `ultra setup`, `ultra get`, `ultra mod download`, `ultra mod tidy`, or opt-in `--fetch` into an immutable SHA-256 content-addressed cache (`--cache-dir <dir>` beats OS default; zero new required env vars).
7. **Separate Proxy & CDN Worker (`sites/ultra-pkg-proxy/` -> `https://ultra.leostera.dev/pkg/*`):** A dedicated Cloudflare Worker + R2 write-once cache (routed on `ultra.leostera.dev/pkg/*`, deployed separately from the site via `XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal`). Clients default to `--proxy https://ultra.leostera.dev/pkg,direct` (bypassable via `--proxy direct`, `--direct <glob>`, or `--offline`) and **always** verify SHA-256 + `h1:` hashes client-side.
8. **Phased transport:** Phase 1 uses pure-Ultra `http://` + `file://` + `lib/encoding/zlib` + tar + `lib/crypto/sha256`, delegating only `https://`/git transport inside explicit `setup`/`get`/`mod download` to OS `curl`/`git` so the single `ultra` binary remains static ELF on Linux and 100% `ultraboot`-compatible; Phase 3 adds pure-Ultra TLS 1.3.

---

## 2. Current Baseline (Grounded in `main`)

Today's module system (`lib/compiler/loader.ultra`, 1,500 LOC) already provides key primitives we can build directly on without changing the core IR or language grammar:

- **Parser (`uc_parse_use_line`):** Parses column-0 `use <spec> [as <alias>]` (unquoted, `kind=1`) and `use "<spec>" [as <alias>]` (`kind=2`). Unquoted specs already stop at whitespace/`//`, so `use github.com/acme/jsonrpc as rpc` parses today with zero lexer/IR changes.
- **Per-module isolation (`uc_load_file_ex`):** Emits structured `#@mod <id> <path>`, `#@alias <name> <mid>`, `#@import <mid>`, and `#@export <syms>` headers. `_private` declarations and `export` whitelists are already scoped per 1-based `mod_id`; qualified `alias.fn`, `x:alias.Struct`, `alias.CONST`, and `alias.eff` resolve cleanly per `mod_id`.
- **Cycle & ambiguity protection:** `uc_load_file_ex` detects cycles via DFS visited states; `uc_probe_in_root` resolves `<stem>.ultra` vs `<stem>/lib.ultra` and fails closed if both exist.
- **Current stdlib discovery (`23df967`):** `--lib-dir` > silent back-compat `ULTRA_LIB_PATH`/`ULTRA_LIB_DIR` > workspace `./lib/` > `--default-lib-dir` > exe-relative discovery > installed `share/ultralang/lib` prefixes. Section 3.7 defines the exact transition from bundled `share/ultralang/lib` to cached `std`.
- **Pure-Ultra building blocks already in `lib/`:** `lib/std/json.ultra` (1,526 LOC RFC 8259 parser & writer, `ext:0`), `lib/net/{socket,dns,server}`, `lib/web/http/*`, `lib/encoding/{zlib,base64,hex}`, `lib/crypto/{sha256,blake3,hmac}`, `tools/ultraboot/archive.ultra` (USTAR tar+gzip).
- **Missing pure-Ultra primitive:** TLS 1.3 (`lib/crypto` has hashes/HMAC only, no X25519/AEAD/X.509 yet). This directly shapes Section 3.4's phased transport design.

---

## 3. Design Decisions & Alternatives

### 3.1 Import Syntax & Module Identity

**Rule:** A `use` specifier is classified strictly by its first path segment:

| Form | Example | Classification |
|---|---|---|
| Starts with `./`, `../`, `/` (or quoted) | `use ./wire`, `use ../shared/types` | Local relative / path import (unchanged) |
| First segment contains `.` (not starting with `.`) | `use github.com/acme/jsonrpc`, `use codeberg.org/dev/csvx/stream as csvx` | **Remote third-party module import** |
| First segment is `ultralang` | `use ultralang/cf/worker`, `use ultralang/cf/do` | **First-party remote package** (reserved namespace, fetched from `/pkg/ultralang/<pkg>/...`) |
| Other dotless first segment | `use std/math`, `use web/http`, `use ui`, `use cf/worker` | **Workspace `./lib/` or cached `std` package** (and `cf/...` shorthand if `ultralang/cf` is required or `./lib/cf` exists in workspace) |

**Module path rules:**
- **Third-party remote packages:** Lowercase ASCII hostname (`[a-z0-9.-]+` with at least one `.`) followed by `/`-separated path segments (`[a-zA-Z0-9._-]+`, no `.`, `..`, empty segments, or backslashes). Scheme (`https://`, `http://`) is **omitted** in source imports (identity is transport-independent).
- **First-party UltraLang packages:** Reserved namespace `std` (at `/pkg/std/@v/<vMAJOR.MINOR>.*`, pinned by compiler) and `ultralang/<pkg>` (e.g. `ultralang/cf` at `/pkg/ultralang/cf/@v/<ver>.*`, explicitly required in `ultra.json`).
- **Semantic Import Versioning (SIV):** Major versions `v2+` append `/vN` to the module path: `use github.com/acme/jsonrpc/v2 as rpc2`.
- **Aliasing:** Uses existing `as <ident>` syntax (`rpc.encode`, `req:rpc.Request`, `rpc.ERR_PARSE`, `rpc.net_eff`). Unaliased imports bring exported symbols into the importing file's scope identically to local `use std/math`.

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
| `replace` | `object<string, string \| {path, version}>` | Optional (main module only) | Local directory override (`"../local-pkg"`) or fork redirect (`{"path":"github.com/fork/pkg","version":"v1.2.1"}`); ignored in transitive deps |
| `include` | `string[]` | Optional | Relative globs of files packed into module archives (defaults to `["ultra.json", "**/*.ultra"]`; allows non-`.ultra` runtime glue such as `glue/worker_shim.mjs` in `ultralang/cf`) |
| `exclude` | `string[]` | Optional | Relative globs excluded from packed archives (always excludes `.git/**`, `vendor/**`, `*.uliv`) |
| `targets` | `string[]` | Optional (default `["all"]`) | Declared target compatibility (`macos-arm64`, `linux-x86_64`, `wasm`, `wasi`, `riscv32-bare`, `all`, etc.); checked by `ultra build`/`check` |
| `effects` | `string[]` | Optional | Declared capability/effect summary for auditing, docs, and proxy indexing (enforced by compiler's existing per-function `effects(...)` checker) |
| `stdlib` | `boolean` | Optional (default `false`) | Marks the compiler-pinned `std` package tree (only valid for `"name": "std"`) |

#### Trade-Off: `ultra.json` vs Go's Line-Oriented `go.mod`

- **Why `ultra.json` wins:**
  - Zero-effort interoperability across the entire ecosystem: the Cloudflare Worker proxy (`sites/ultra-pkg-proxy/`), `ultra.leostera.dev` site, `cf` CLI tooling, editors/LSPs (JSON Schema autocomplete & validation), and CI scripts parse `ultra.json` natively via `JSON.parse`.
  - **Zero new parser to write in UltraLang:** `lib/std/json.ultra` (1,526 LOC, `ext:0`, zero C, RFC 8259 compliant) is already in-tree. Linking `std/json` into the single `ultra` binary adds **~25–35 KiB** (+0.6%) and handles `ultra.json`, `ultra.lock`, and proxy `.info` JSON responses with one battle-tested parser.
- **Cost:** JSON lacks `//` comments and adds ~4–8 punctuation tokens per manifest compared to line-oriented `go.mod`. Because `ultra.json` is project metadata (not program `.ultra` source) and is mostly tool-edited by `ultra get` / `ultra mod tidy`, this has zero impact on program token budgets.

#### Lockfile (`ultra.lock`) — Canonical Sorted JSON

Using canonical sorted JSON for `ultra.lock` reuses `lib/std/json.ultra` (zero second parser), produces deterministic git diffs, and is trivially readable by the Worker proxy and external audit tools:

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
- `std` does **not** need an entry in every project's `ultra.lock` because the `ultra` binary itself pins `(ULTRA_STD_VERSION, ULTRA_STD_H1, ULTRA_STD_SHA256)`; however, `ultra mod vendor` may optionally include `./vendor/std/` for completely self-contained air-gapped repos.

#### Single-File Scripts Without `ultra.json`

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
- **Two-part tags:** `vMAJOR.MINOR` (e.g. `v0.91`, matching UltraLang's own release policy) — normalized to `vMAJOR.MINOR.0` for ordering while preserving the original tag string for git/archive lookup.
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

| Command | Network Allowed? | Behavior on Uncached `std` or Remote Module |
|---|---|---|
| `ultra build`, `run`, `test`, `check`, `effects`, `tidy` | **Never** (strictly offline by default) | Fail closed (exit `4`) with exact remediation: `run 'ultra setup'` (for `std`) or `run 'ultra mod download' / 'ultra get <pkg>@<ver>'` |
| `ultra build\|run\|test --fetch` (optional opt-in) | **Yes** (unless `--offline` or `--frozen` is set) | Explicitly allows one-shot fetch of missing pinned `std` or locked modules before compiling |
| `ultra setup`, `ultra get`, `ultra mod download`, `ultra mod tidy` | **Yes** (explicit build-time `net` capability) | Fetches missing packages, verifies `h1:` hash (embedded pin for `std`, `ultra.lock` for others), updates cache. Passing `--offline` forbids network here too. |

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
    download/std/@v/<vMAJOR.MINOR>.tar.gz             # raw verified std archive
    download/<host>/<owner>/<repo>/@v/<ver>.tar.gz    # raw verified remote archive
    src/h1/<64-hex-sha256>/                           # immutable unpacked tree (chmod a-w), shared by std & remote pkgs!
    index/std/@v/<vMAJOR.MINOR>.h1                    # 1-line text pointer -> <64-hex-sha256>
    index/<mod>/@v/<ver>.h1                           # 1-line text pointer -> <64-hex-sha256>
    tmp/<pid>-<clock_ns>/                             # ephemeral staging dir (removed on exit)
  ```
- **Atomic install & deduplication:**
  1. Download archive into `tmp/<pid>-<ns>/archive.tar.gz`, verify raw `sha256` (embedded `ULTRA_STD_SHA256` for `std`, or locked `sha256` from `ultra.lock`).
  2. Unpack in pure Ultra (`lib/encoding/zlib` + USTAR tar reader) into `tmp/<pid>-<ns>/unpacked/`, rejecting symlinks, device nodes, absolute paths, and `..` traversal.
  3. Compute deterministic `h1:` tree hash (pure Ultra `lib/crypto/sha256`). Compare against embedded `ULTRA_STD_H1` (for `std`) or `ultra.lock` (if locked); on mismatch -> abort (exit `5`), delete `tmp/`.
  4. Strip write bits (`0555` dirs, `0444` files) and atomically `path_rename` into `src/h1/<hex>/` (if destination already exists, identical content deduplicates cleanly and `tmp/` is discarded).
  5. Atomically write `index/<mod>/@v/<ver>.h1` via temp-file + `path_rename`.

#### Phased Fetch Transport (Keeping `ultra` Pure, Static & Zero-Blobs)

| Phase | Transport | Implementation | Linux Static ELF Preserved? |
|---|---|---|---|
| **Phase 1 (MVP)** | `file://` and `http://` (local mirrors, CI fixtures) | **100% in-process pure Ultra** (`lib/net/socket` + `lib/web/http` + `lib/encoding/zlib`) | Yes |
| **Phase 1 (MVP)** | `https://` proxy (`ultra.leostera.dev/pkg/*`) / tarballs / git tag lookup | Isolated `proc_exec` to OS `curl` / `git` **only** inside `ultra setup` / `get` / `mod download` (never in `build`/`run`/`test`) | Yes (`ext:0`, zero `dl_open`) |
| **Phase 2** | HTML `<meta name="ultra-import">` vanity discovery + optional `--sumdb` | Pure Ultra parser + Phase 1 transport | Yes |
| **Phase 3 (Future)** | `https://` direct | Pure-Ultra TLS 1.3 (`lib/crypto/tls`) — removes `curl` dependency for HTTPS | Yes |

*Why not link OpenSSL / `dl_open` in Phase 1?* Calling `dl_open` (`bid 250..255`) switches Linux ELF output from zero-dependency static ELF to dynamic `PT_INTERP` + `libc.so.6`, which would break `ultraboot`'s static Linux boundary. Keeping HTTPS fetch isolated behind explicit fetch commands preserves static Linux binaries today while leaving a clean path to pure-Ultra TLS 1.3 in Phase 3.

---

### 3.5 Integrity & Supply Chain

1. **`h1:` directory hash algorithm** (compatible with Go's `dirhash.Hash1`):
   - Recursively collect all regular files inside the unpacked module root (excluding `.git/`).
   - Reject any symlink, hardlink outside tree, FIFO, socket, or device node (fail closed).
   - Reject archives exceeding safety limits: `> 64 MiB` unpacked or `> 10,000` files (prevent zip/tar bombs).
   - Normalize paths to POSIX `/`, sort lexicographically by raw UTF-8 bytes.
   - For each file, compute `file_hex = sha256_hex(file_bytes)` and append `"{file_hex}  {rel_path}\n"` to a manifest buffer.
   - Output `h1:` + `base64_encode(sha256_raw(manifest_buffer))`.
2. **Compiler-embedded `std` hash pin (zero trust in proxy for `std`):**
   - At release build time (`tools/release/cut.sh` / `.github/workflows/release.yml`), the release pipeline builds the canonical `std-<vMAJOR.MINOR>.tar.gz` archive from repo `lib/` (per `lib/ultra.json`), computes its exact `h1:` and `tar_sha256`, and stamps `lib/compiler/std_pin.ultra`:
     ```ultra
     const ULTRA_STD_VERSION = "v0.91"
     const ULTRA_STD_H1      = "h1:<base64-sha256>"
     const ULTRA_STD_SHA256  = "<64-hex-sha256>"
     ```
   - In unreleased dev checkouts (where `ULTRA_STD_H1 == ""`), the compiler resolves workspace `./lib/` directly; in every released `ultra` binary, `ULTRA_STD_H1` is non-empty and **mandatory**.
   - On `ultra setup` / `ultra get std` and on `--frozen` builds: `ultra` verifies the unpacked `std` tree against `ULTRA_STD_H1` and exits `5` on any 1-bit mismatch. A compromised proxy or MITM **cannot** swap `std`.
3. **Verification points for third-party & `ultralang/cf` packages:**
   - **On fetch (`ultra get` / `ultra mod download`):** Always computes `h1:`. If `ultra.lock` already records `<module>@<version>` with a different `h1:`, refuses to install and exits `5` (`ERR_HASH_MISMATCH`) printing both digests.
   - **On `ultra mod verify`:** Re-computes `h1:` for `std` (against embedded `ULTRA_STD_H1`) and every entry in `ultra.lock` present in cache or `vendor/`; any tampering or missing file exits `5`.
   - **On `ultra build|run|test --frozen`:** Re-verifies `std` and every loaded remote module before compilation; fails closed (exit `5`) on any missing lock entry, drift between `ultra.json` and `ultra.lock`, or tampered cache/vendor file.
4. **Zero install-time code execution:** Fetched modules are passive source/data files + `ultra.json` only — no post-install hooks, no `build.rs`, no proc-macros, no native binaries executed during fetch or load.
5. **Optional checksum DB (Phase 2):** `--sumdb <url>` (append-only Merkle transparency log, Go `sum.golang.org` model) + `--no-sumdb <glob>` for private hosts.

---

### 3.6 Resolution Mechanics

1. **Module root discovery:** Starting from the target `.ultra` file's directory (or CWD), walk ancestors for `ultra.json`. The nearest `ultra.json` defines the **main module root**.
2. **Longest-prefix module match (for remote & `ultralang/*` imports):**
   - Match the longest `<module-path>` declared in `ultra.json` (and transitive `ultra.lock` graph) that is either equal to the import path or a `/` prefix of it.
   - Let `subpath` be the remaining suffix (empty if importing the module root).
   - Resolve `mod_root`:
     1. Main module `replace` entry in `ultra.json` (if present)
     2. `./vendor/<module-path>` (when `--vendor` is passed, or `./vendor/modules.json` exists and `--no-vendor` is not passed)
     3. `<cache-dir>/src/h1/<lock-hex>` (from `ultra.lock`)
     4. Otherwise fail closed with exit `4` (missing from cache/vendor) or exit `3` (missing from `ultra.json`).
3. **Mapping `subpath` to files (exact parity with `uc_probe_in_root`):**
   - If `subpath` is empty: load `<mod_root>/lib.ultra` (fail closed if missing; a package root is always `lib.ultra`).
   - If `subpath` is non-empty (e.g. `codec`): probe `<mod_root>/codec.ultra` and `<mod_root>/codec/lib.ultra`; fail closed if both exist (ambiguity) or neither exists.
   - Multi-file packages compose via `use ./<helper>` from `lib.ultra`.
4. **Relative imports inside fetched modules:**
   - `use ./wire` inside `<mod_root>/codec.ultra` resolves against `<mod_root>/` and is **jailed** inside `mod_root`: canonicalized resolved path MUST remain a strict subpath of `mod_root` (any `use ../../escape` fails closed with exit `3`).
5. **Cycles, diamond dedup & symbol isolation:**
   - Diamond imports resolve to the exact same canonical path under `<cache-dir>/src/h1/<hex>/...`, so `uc_load_file_ex`'s existing `visited_paths` map deduplicates them automatically to one `mod_id`.
   - Cross-module cycles hit the existing DFS gray-node cycle error.
   - Every file gets its own `mod_id` (`#@mod <id>`). `_private` symbols never leak; `export` whitelists restrict public APIs. Unaliased symbol collisions in the same caller fail closed with `add 'as <alias>'`.
   - Distinct major versions (`github.com/acme/rpc` vs `github.com/acme/rpc/v2`) have distinct cache roots and `mod_id`s and coexist cleanly when aliased.
6. **Complete resolution precedence (strict flags-over-env):**
   - **Relative (`./`, `../`, `/`):** importing file's directory (jailed to `mod_root` if inside a fetched module).
   - **Remote (`first_seg` contains `.`, or `ultralang/*`):** `replace` -> `vendor/` -> `ultra.lock` cache -> fail closed (`3`/`4`). Never falls through to `--lib-dir`, `./lib/`, or silent network fetch.
   - **Bare `std` / workspace packages (dotless `first_seg`, e.g. `std/math`, `web/http`, `ui`):**
     1. Explicit `--lib-dir <dir>` (flags always win — used by `ultraboot`, repo tests, and custom overrides)
     2. Silent back-compat `ULTRA_LIB_PATH` / `ULTRA_LIB_DIR`
     3. Workspace ancestor `./lib/` (keeps in-repo development zero-ceremony and 100% offline!)
     4. Vendored `./vendor/std/` (when `--vendor` or `./vendor/std/` is present)
     5. **Content-addressed cached `std`** at `<cache-dir>/src/h1/<ULTRA_STD_H1>` (verified by compiler's embedded `ULTRA_STD_H1` pin!)
     6. Local `<basedir>/<spec>` fallback
     7. Fail closed with **exit `4`** if `ULTRA_STD_H1` is not present in `<cache-dir>` (printing `missing cached std@v0.91; run 'ultra setup' or pass --lib-dir <dir>`).

---

### 3.7 Compiler-Only Releases, `std` Bootstrap & Migration Touchpoints

#### What Ships in a Release (`v0.91+`)

| Artifact | Before (`v0.89`/`v0.90`) | After (`v0.91`, Compiler-Only Release) |
|---|---|---|
| Release tarball (`ultralang-<target>.tar.gz`) | `bin/ultra` (+ `ultrac`) + `share/ultralang/lib/**` (~2–4 MiB extra) + `manifest.json` | **Single `ultra` binary** (plus `ultrac` symlink/shim during RFD0038 window) + `manifest.json` |
| Native OS installers (`.deb`, `.rpm`, `.AppImage`, `.dmg`, `.pkg`, `.msi`, `.msix`, `.zip`) | Full `bin/` + `share/ultralang/lib/` + `--default-lib-dir` wrappers | **Compiler binary only** (`ultra` + desktop/metadata; zero `share/ultralang/lib/`, zero `--default-lib-dir` wrapper scripts!) |
| Standard library (`std`) | Duplicated inside every one of the 10 tarballs + 8 installer formats | Published **once** per release to `https://ultra.leostera.dev/pkg/std/@v/<vMAJOR.MINOR>.tar.gz` (and attached once as `ultralang-std-<vMAJOR.MINOR>.tar.gz` on GitHub Releases for air-gapped mirrors), hash-pinned inside `ultra` |
| Cloudflare Workers/DO (`ultralang/cf`) | Not shipped | Published **once** per release to `https://ultra.leostera.dev/pkg/ultralang/cf/@v/<vMAJOR.MINOR>.tar.gz`; zero CF code in `ultra` binary or release archive |

#### Fresh-Machine Bootstrap Flow

1. **Via `install.sh` / `install.ps1` (recommended default):**
   - Downloads and verifies the single `ultra` binary into `$INSTALL_DIR/ultra` (no wrapper script, no `$SHARE_DIR/lib` copy!).
   - Immediately runs `ultra setup` (which fetches `/pkg/std/@v/<vMAJOR.MINOR>.tar.gz`, verifies embedded `ULTRA_STD_H1`, and unpacks into `<cache-dir>/src/h1/<hex>`).
   - Passing `--no-std` / `-NoStd` or `--offline` skips the `ultra setup` step for air-gapped installs.
2. **Via native OS installers (`.deb`, `.rpm`, `.pkg`, `.dmg`, `.msi`, `.msix`, `.AppImage`, `.zip`):**
   - Native package installers **never** make network calls inside `postinst` / MSI custom actions (respecting OS packaging policy & offline installs).
   - They install `ultra` cleanly; on first run of any `std`-importing program without a cached `std`, `ultra` exits `4` with:
     ```text
     ultra: std@v0.91 is not cached (expected h1:<hash>)
     hint: run `ultra setup` (or `ultra get std`) to download std, or pass `--lib-dir <dir>` / `--vendor`
     ```
3. **Air-gapped / pre-seeded / vendored machines:**
   - Pre-seed `<cache-dir>` (or unpack `ultralang-std-<vMAJOR.MINOR>.tar.gz` via `ultra setup --archive <path>`), then every `ultra build|run|test --offline --frozen` succeeds with zero network.
   - Or pass `--lib-dir <dir>` (exact existing behavior) or `--vendor` (`./vendor/std/`).
4. **In-repo development (`github.com/leostera/ultralang`):**
   - Workspace `./lib/` sits at priority #3 (ahead of cached `std`), so compiling and testing inside the UltraLang repo uses local `./lib/` automatically with zero network and zero cache setup!

#### Concrete Repo Touchpoint Audit (Files Changed for Compiler-Only Releases)

| File / Surface | Current Behavior (`main`) | Updated Behavior (Compiler-Only Release) |
|---|---|---|
| `lib/compiler/std_pin.ultra` *(new)* | N/A | Holds `ULTRA_STD_VERSION`, `ULTRA_STD_H1`, `ULTRA_STD_SHA256` (empty in dev; stamped at release build) |
| `lib/compiler/loader.ultra` | Probes `--default-lib-dir` & installed `share/ultralang/lib` prefixes | Keeps `--lib-dir` + workspace `./lib/`; replaces installed `share/ultralang/lib` primary path with `<cache-dir>/src/h1/<ULTRA_STD_H1>` verified lookup |
| `sites/ultra.leostera.dev/install.sh` & `install.ps1` | Copies `share/ultralang/lib/`, creates `--default-lib-dir` wrapper scripts | Installs `ultra` binary directly into `$INSTALL_DIR` (zero wrappers!), runs `ultra setup` unless `--no-std`/`--offline`, adds `--no-std` / `-NoStd` + `--std-archive` |
| `lib/binfmt/pkg.ultra` | `--prefix` packages `bin/` + `share/ultralang/lib/` + `.cmd`/`AppRun` `--default-lib-dir` wrappers | Simplifies toolchain packaging to `ultra` binary + metadata (no `share/ultralang/lib/`, no `--default-lib-dir` shims) |
| `tools/release/cut.sh` | Cuts version bumps & triggers `release.yml` | Also builds canonical `std` & `ultralang/cf` tarballs, publishes them to `https://ultra.leostera.dev/pkg/`, and stamps `lib/compiler/std_pin.ultra` |
| `.github/workflows/release.yml` | Stages `share/ultralang/lib/` into tarballs & all 8 installers; runs clean-env `ultra run` | Publishes `ultralang-std-<ver>.tar.gz` + `ultralang-cf-<ver>.tar.gz`; runs post-install smoke via `ultra setup --archive <std.tar.gz>` (or local mock proxy) + `ultra run --offline --frozen` |
| `tools/ultraboot/release.ultra`, `installed.ultra`, `finish.ultra` | Stages `share/ultralang/lib` into bootstrap release tarball & tests installed phase | Stages compiler-only tarball + sibling `std` archive; installed-phase proof runs `ultra setup --archive <std.tar.gz> --cache-dir <tmp>` then verifies `ultra` offline under confinement |
| `tools/ultraboot/ci/verify-packaging.sh` | Asserts `share/ultralang/lib/std/lib.ultra` inside every target tarball; tests `install.sh` | Asserts tarballs contain compiler-only payload (`bin/ultra`, zero `share/ultralang/lib/`), tests `install.sh --archive ... --std-archive ...` clean-env `ultra run --offline` |
| `tests/compiler/lib_loader_path_test.ultra` & `native_installers_test.ultra` | Tests `share/ultralang/lib` discovery & full-prefix installer entries | Updates assertions to verify cached `std` (`h1:` verified), exit `4` on missing `std`, exit `5` on tampered `std`, and compiler-only installer payloads |

---

### 3.8 Cloudflare Library as a Remote Package (`./lib/cf` -> `ultralang/cf`)

The Cloudflare Workers & Durable Objects runtime + bindings library is a **normal first-party package**, NOT baked into the `ultra` compiler or release archives:

- **Repo home:** `./lib/cf/` (developed & tested in-tree via workspace `./lib/` with zero network).
- **Published package:** `ultralang/cf`, served at `https://ultra.leostera.dev/pkg/ultralang/cf/@v/<vMAJOR.MINOR>.tar.gz` (+ `.ultra.json`, `.info`), installed into user projects via `ultra get ultralang/cf` (`"requires": { "ultralang/cf": "v0.91" }`).
- **Expected package layout (`lib/cf/ultra.json`):**
  - `lib/cf/ultra.json` — `"name": "ultralang/cf"`, `"targets": ["wasm", "wasi"]`, `"include"` lists both `.ultra` modules and the small `workerd` JS glue/shim (`glue/worker_shim.mjs`).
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

- **All targets supported identically:** Because `std`, `ultralang/cf`, and third-party remote modules are resolved into `.ultra` compilation units inside `lib/compiler/loader.ultra` before IR generation, every fetched package automatically compiles to all targets compatible with its `ultra.json` `targets` list: `macos-arm64`, `macos-x86_64`, `macos-universal`, `linux-arm64`, `linux-x86_64`, `linux-riscv64`, `windows-x86_64`, `windows-arm64`, `wasm`, `wasi`, GPU (`metal`/`ptx`/`wgsl`), MCU (`riscv32-bare`/`cortex-m4-bare`/`cortex-m0-bare`), and `emit-c`.
- **Wasm / WASI (including Cloudflare Workers):** Zero runtime package loader — modules (`std` + `ultralang/cf` + third-party) compile AOT into the single `.wasm` image.
- **Offline CI & `ultraboot`:**
  - The compiler & stdlib repo itself (`examples/ultra`, `lib/**`, `tools/ultraboot/**`) uses workspace `./lib/` (`--lib-dir lib`) with **zero** remote dependencies, so `ultraboot` stays 100% self-contained under `--network none` / Landlock / Seatbelt.
  - Downstream projects in air-gapped CI choose either:
    - **Vendored:** `ultra mod vendor` (committed `./vendor/`, optionally including `./vendor/std/`) + `ultra build --offline --frozen --vendor`
    - **Pre-cached:** `ultra setup --cache-dir <dir>` + `ultra mod download --cache-dir <dir>` in a fetch step, then `ultra build --offline --frozen --cache-dir <dir>` in a network-denied build step.
- **`ultra pull` capsules (`UPUL`):** Embedded merged source includes `#@mod` headers for resolved remote modules, so `ultra pull <binary>` still recovers a complete self-contained buildable source snapshot.

---

### 3.10 Single-Binary `ultra` CLI Surface (v0.90+ / RFD0038)

All commands live in the single `ultra` binary (no `ultrac` split; all options are explicit flags per flags-over-env):

```text
ultra setup [--cache-dir <dir>] [--proxy <url|off>] [--archive <std.tar.gz>]
ultra mod init <module-path>
ultra get <module-path>[@<ver|sha|latest>] [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--offline]
ultra get <script.ultra> [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>]
ultra mod tidy [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--offline]
ultra mod download [--cache-dir <dir>] [--proxy <url|direct|off>] [--direct <glob,...>] [--frozen]
ultra mod verify [--cache-dir <dir>] [--vendor]
ultra mod vendor [--cache-dir <dir>] [--include-std]
ultra mod graph

# Flags added to ultra build | run | test | check | effects | tidy:
  --offline             Forbid all network I/O (default for build/run/test/check)
  --fetch               Explicit one-shot opt-in to fetch missing pinned std / locked deps (rejected with --offline/--frozen)
  --frozen              Verify ultra.json == ultra.lock, embedded std h1:, and cached hashes before compiling
  --vendor              Resolve remote modules (and vendor/std if present) exclusively from ./vendor/
  --cache-dir <dir>     Override default OS module cache directory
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
| `5` | Integrity failure (embedded `std` `h1:` mismatch, `ultra.lock` `h1:` mismatch, tampered cache/vendor, or `--frozen` drift) |

---

### 3.11 Non-Goals & Phasing

**Non-goals (explicitly excluded):**
- No central mutable package registry or user account/token database.
- No bundled `share/ultralang/lib/` or Cloudflare runtime glue inside the `ultra` release binary or OS installers.
- No install-time or build-time lifecycle scripts (`preinstall`, `postinstall`, `build.rs`).
- No dynamic runtime package loading (`import()` over HTTP at runtime).
- No C/C++/Rust native package manager integration (use existing `extern` / FFI for OS libraries).
- No new user-facing `ULTRA_*` environment knobs without CLI flag equivalents (`check-env-flags.mjs --strict-no-gaps` stays at 0 gaps).

**Phased rollout:**
- **Phase 1 (MVP — `v0.91`):**
  - Separate Cloudflare Worker proxy at `sites/ultra-pkg-proxy/` routed on `ultra.leostera.dev/pkg/*` (R2 + edge Cache API, deployed via `cf deploy . --profile personal`).
  - `ultra.json` + `ultra.lock` (via `lib/std/json.ultra`), compiler-pinned `std` (`lib/compiler/std_pin.ultra`), `ultralang/cf` (`lib/cf/ultra.json`), domain-qualified `use`, MVS, `h1:` dirhash, content-addressed cache.
  - `ultra setup`, `ultra get`, `ultra mod init|download|tidy|verify|vendor|graph`, `--offline`/`--fetch`/`--frozen`/`--vendor`/`--cache-dir`/`--proxy`/`--direct`.
  - Compiler-only releases across `tools/release/cut.sh`, `release.yml`, `install.sh`, `install.ps1`, `lib/binfmt/pkg.ultra`, `ultraboot`, and `verify-packaging.sh`.
  - Pure-Ultra `file://` + `http://` + OS `curl`/`git` for `https://`, single-file `@ver` support.
- **Phase 2 (`v0.92`):** HTML `<meta name="ultra-import">` vanity domains, `/pkg/index` feed + optional checksum transparency log (`--sumdb`), `/pkg/releases/*` CDN mirror integration in `install.sh`/`install.ps1`, `ultra mod why` / `ultra mod edit`.
- **Phase 3 (`v0.93+`):** Pure-Ultra TLS 1.3 client (`lib/crypto/tls`) to drop the `curl` subprocess for `https://` tarballs and proxy fetches.

---

## 4. Proxy & CDN (`sites/ultra-pkg-proxy/` -> `https://ultra.leostera.dev/pkg/*`)

To give users fast global downloads of `std`, `ultralang/cf`, and third-party packages, protect against upstream repo deletion or tag force-pushes, and allow cheap MVS metadata resolution without cloning entire git histories, UltraLang ships a dedicated read-through **package proxy & CDN** at **`https://ultra.leostera.dev/pkg/*`**.

### 4.1 Deployment & Architecture (Separate Cloudflare Worker + R2 + Edge Cache)

- **Separate Worker (`sites/ultra-pkg-proxy/`):** Lives in its own directory (`sites/ultra-pkg-proxy/cloudflare.config.ts`, `src/index.ts`, `deploy.sh`) mounted on Cloudflare Worker route **`ultra.leostera.dev/pkg/*`**, completely decoupled from the static site Worker (`sites/ultra.leostera.dev/`). This isolates R2, rate-limiting, and denylist KV bindings and lets proxy deploys ship independently of site rebuilds.
- **Deployment:** Identical Cloudflare CLI OAuth workflow as the site (zero `CLOUDFLARE_API_TOKEN`):
  ```sh
  cd sites/ultra-pkg-proxy
  XDG_CONFIG_HOME="$HOME/.config" cf deploy . --profile personal
  ```
- **Three-tier storage hierarchy:**
  1. **L1 — Cloudflare Edge Cache (`caches.default`):** Sub-20ms PoP-local hits for immutable `std`, `ultralang/cf`, third-party tarballs, `.ultra.json`/`.info` metadata, and content-addressed blobs.
  2. **L2 — Cloudflare R2 (`ultra-pkg-cache` bucket):** Durable, write-once object store with zero egress fees. Stores published first-party packages (`std/@v/*`, `ultralang/<pkg>/@v/*`), normalized third-party archives (`mod/<escaped-mod>/@v/<ver>.{info,ultra.json,tar.gz,zip}`), raw content-addressed blobs (`blobs/sha256/<64-hex>`), and optional release installer mirrors.
  3. **L3 — Upstream VCS Origin:** Public Git hosts (`github.com`, `gitlab.com`, `codeberg.org`, and Phase-2 `<meta name="ultra-import">` hosts) fetched **once** on cold cache miss, normalized, hashed, and persisted write-once to R2.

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

**Archive normalization on ingest:** When the Worker fetches an upstream tarball from GitHub/GitLab/Codeberg on cache miss, it strips the host-specific top-level prefix (`<repo>-<tag>/`), validates `ultra.json` (applying `include`/`exclude` globs if present), rejects symlinks/hardlinks/device nodes/`..` paths, sorts entries lexicographically, zeroes mtime/uid/gid, re-packs a deterministic USTAR `.tar.gz` rooted at `<mod>@<ver>/`, computes both `tar_sha256` and `h1:`, and writes `blobs/sha256/<tar_sha256>` + `mod/<escaped-mod>/@v/<ver>.{tar.gz,ultra.json,info}` to R2.

### 4.3 Cache Semantics, Cache Keys & Immutability

- **Cache keys:** Canonical normalized URL with query parameters stripped (except `since`/`limit` on `/pkg/index`). `HEAD` shares keys with `GET`.
- **Headers on immutable endpoints (`.info`, `.ultra.json`, `.tar.gz`, `.zip`, `/pkg/blobs/sha256/*`, `/pkg/std/*`, `/pkg/ultralang/*`, `/pkg/releases/*`):**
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
- **`--proxy direct`:** Skip the proxy and fetch directly from origin VCS (for `std`/`ultralang/*`, falls back to GitHub Release tag archive).
- **`--proxy off`** (or **`--offline`**): Forbid all network access (local cache / `vendor/` / `--lib-dir` only).
- **`--direct <glob[,...]>`:** Comma-separated module-path globs that bypass the proxy completely (e.g. `--direct github.com/mycorp/*,git.internal/*` for private repositories; never sends private module names to `ultra.leostera.dev`).

**Resolution flow:**

1. **During `ultra build | run | test | check` (without `--fetch`):** Neither proxy nor origin VCS is contacted. Resolution reads strictly from `--lib-dir` / workspace `./lib/` / `replace` / `vendor/` / verified local `<cache-dir>/src/h1/<hex>` (exit `4` if uncached).
2. **During explicit `ultra setup`, `ultra get`, or `ultra mod download`:**
   - For `std`: fetches `/pkg/blobs/sha256/<ULTRA_STD_SHA256>` or `/pkg/std/@v/<ULTRA_STD_VERSION>.tar.gz`, verifies raw `ULTRA_STD_SHA256`, unpacks in pure Ultra, recomputes `h1:` and asserts exact match with embedded `ULTRA_STD_H1` (exit `5` on mismatch).
   - For `ultralang/*` and third-party modules:
     - If module matches `--direct` or `--proxy direct`: fetch directly from origin VCS, unpack, compute `h1:`, install into `<cache-dir>`.
     - Otherwise, query proxy first:
       a. **Metadata/MVS phase:** `GET /pkg/<mod>/@v/<ver>.ultra.json` (parsed via `lib/std/json.ultra`) to build the transitive MVS graph.
       b. **Artifact phase:** Fetch `/pkg/blobs/sha256/<locked-sha256>` (if locked) or `/pkg/<mod>/@v/<ver>.tar.gz`. Fall back to `,direct` only on `404`/`410` (never on `5xx` or hash mismatch).
       c. **Client verification phase:** Hash raw archive (`sha256`), unpack in pure Ultra, recompute `h1:` locally, compare against `ultra.lock` (if locked) and proxy's `X-Ultra-DirHash` header (exit `5` on any discrepancy), then atomically commit to `<cache-dir>/src/h1/<hex>/`.

### 4.5 Integrity (Untrusted Proxy Model)

The proxy is treated as a **performance and availability cache, not a root of trust**:

- The Worker verifies and normalizes archives at ingest and attaches `ETag: "sha256:<hex>"`, `X-Ultra-Sha256`, and `X-Ultra-DirHash: h1:...`.
- Every `ultra` client **independently recomputes** both `sha256(tarball)` and `h1(unpacked_tree)` using pure-Ultra `lib/crypto/sha256` and compares against its embedded `ULTRA_STD_H1` (for `std`) or `ultra.lock` (for all other packages), exiting `5` on any mismatch.
- A compromised proxy or CDN node **cannot** tamper with `std` or any locked dependency. (Phase 2's optional `--sumdb` transparency log extends this guarantee to first-time third-party `ultra get` fetches.)

### 4.6 Abuse Prevention & Worker Resource Limits

| Threat | Guardrail at `sites/ultra-pkg-proxy/` (`ultra.leostera.dev/pkg/*`) |
|---|---|
| SSRF / internal network probing | Strict public-host validation; reject IPs, `localhost`, `.local`, `.internal`, RFC 1918/4193/6598 ranges, non-HTTPS origins, and non-443 ports before `fetch()` |
| Tar bombs / storage exhaustion | Hard caps at ingest: `<= 16 MiB` compressed tarball, `<= 64 MiB` unpacked, `<= 10,000` files, `<= 64 KiB` `ultra.json`, `<= 3` redirect hops, `15s` origin timeout |
| Cold-miss amplification / origin DoS | Per-IP Worker Rate Limiting: `600 req/min` on L1/L2 cache hits; `20 cold origin fetches/min` (`200/day`) on misses; single-flight coalescing per `<mod>@<ver>` |
| Path injection / R2 key pollution | Strict module-path & version regex validation at edge (`400 Bad Request` before touching R2/origin) |
| Malicious / DMCA takedowns | Small KV/config denylist of `<mod>` or `<mod>@<ver>` returning `410 Gone` without mutating unaffected R2 objects |

### 4.7 Offline, Vendoring & Shared Installer Mirrors

- **Offline & vendored builds:** `ultra mod vendor [--include-std]` freezes verified dependencies (and optionally `std`) into `./vendor/`, and `--offline --frozen --vendor` compiles with zero proxy dependency. `ultraboot` CI uses `--lib-dir lib` (and `--archive` for installed-phase smoke) and never contacts `ultra.leostera.dev/pkg/*`.
- **Shared CDN mirror for releases:** `/pkg/releases/<vMAJOR.MINOR>/<asset>` mirrors GitHub Release compiler-only tarballs, `SHA256SUMS`, and native installers into R2 + Cloudflare edge cache so `install.sh` / `install.ps1` avoid GitHub API rate limits and get fast global edge downloads while keeping identical `SHA256SUMS` verification.

---

## 5. Cost, Risk & Verification Plan

### 5.1 Estimated Implementation Cost & Binary Impact

| Module / Component | Est. LOC | Responsibility |
|---|---:|---|
| `lib/std/json.ultra` (existing, reused) | 0 new (1,526 existing) | RFC 8259 JSON parser/writer for `ultra.json`, `ultra.lock`, and proxy `.info` (+25–35 KiB linked into `ultra`) |
| `lib/compiler/std_pin.ultra` | ~15 (Ultra) | Compiler-embedded `(ULTRA_STD_VERSION, ULTRA_STD_H1, ULTRA_STD_SHA256)` constants |
| `lib/pkg/manifest.ultra` | ~220 (Ultra) | `ultra.json` + `ultra.lock` schema validator, canonical serializer |
| `lib/pkg/mvs.ultra` | ~200 (Ultra) | Semver + two-part comparator, pseudo-versions, MVS solver |
| `lib/pkg/dirhash.ultra` | ~180 (Ultra) | Deterministic `h1:` SHA-256 tree hash, symlink/traversal/size guards |
| `lib/pkg/fetch.ultra` | ~500 (Ultra) | Cache layout, `std` bootstrap/pin check, proxy client (`--proxy`/`--direct`), atomic unpack (`lib/encoding/zlib` + tar), `file://` + `http://` + `curl`/`git` adapter |
| `lib/cli/mod_cmd.ultra` | ~380 (Ultra) | `ultra setup`, `ultra get`, `ultra mod *` CLI routes + exit codes |
| `lib/compiler/loader.ultra` (delta) | ~140 (Ultra) | Domain-path + `ultralang/*` + cached `std` lookup, `replace`/`vendor`, `mod_root` jail, `targets` check |
| `lib/ultra.json` & `lib/cf/ultra.json` (+ `lib/cf/*.ultra` per spike) | ~70 (manifests) | Package manifests for `std` and `ultralang/cf` (shipped via proxy, NOT in release binary) |
| `sites/ultra-pkg-proxy/` (separate Cloudflare Worker) | ~450 (TS) | `/pkg/*` route Worker, R2 write-once cache, tarball normalizer, `h1:` hasher, SSRF/size/rate guards, `cloudflare.config.ts` |
| **Total (compiler binary)** | **~1,635 new LOC Ultra** | **Est. +70–95 KiB (+1.5–2.0%, incl. `std/json`) on single `ultra` binary; release archives *shrink* by ~2–4 MiB each by dropping bundled `share/ultralang/lib/`!** |

**Runtime & token overhead:**
- **Zero-cost when unused:** Single `path_stat("ultra.json")` walk short-circuits when no remote `use` is present (`< 50 µs`, `0 B` extra RSS).
- **Program token cost:** `0` added syntax tokens; measured via `evals` suite once implemented.
- **Policy guards:** `0` undocumented env vars (`check-env-flags.mjs --strict-no-gaps`), `0` legacy pointers (`--deny-legacy-ptrs`), `S2 == S3` byte identity preserved.

### 5.2 Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Fresh machine offline when running `ultra` for the first time | `install.sh`/`install.ps1` run `ultra setup` by default; `ultra setup --archive <std.tar.gz>` and `--lib-dir` / `--vendor` support fully air-gapped installs; missing `std` exits `4` with exact remediation command |
| Compromised proxy tries to serve trojanized `std` | `ultra` embeds `ULTRA_STD_H1` and `ULTRA_STD_SHA256` at release build time; any 1-bit tamper aborts with exit `5` |
| Malicious tarball (`../` traversal, symlink escape, tar bomb) | Both proxy ingest and pure-Ultra client unpacker reject absolute paths, `..`, symlinks, hardlinks, and enforce 16 MiB compressed / 64 MiB unpacked / 10,000-file caps |
| Silent mutation of upstream git tag (tag force-push) | R2 write-once immutability + `ultra.lock` pinning both `h1:` and `sha256`; mismatch aborts client with exit `5` |
| Proxy outage | Clients fall back to `,direct` on 404/410 (or switch to `--proxy direct` / `--vendor`); `ultralang-std-<ver>.tar.gz` is also attached to GitHub Releases |
| HTTPS tool unavailability on minimal Windows/Linux hosts | Windows 10/11+, macOS, and standard Linux ship `curl`; `--vendor`, `--archive`, and `--cache-dir` + `file://`/`http://` require zero external tools; Phase 3 adds pure-Ultra TLS 1.3 |

### 5.3 Concrete Automated Verification Plan (100% Offline in CI)

All tests run with **zero internet access** using local fixtures and a pure-Ultra loopback HTTP server (`lib/net/server` + `lib/web/http`):

1. **Unit suite (`tests/compiler/remote_pkg_test.ultra`):**
   - `ultra.json` / `ultra.lock` parse/validate/canonical-format roundtrip and fail-closed unknown-key/malformed-input rejection.
   - `lib/ultra.json` (`std`) and `lib/cf/ultra.json` (`ultralang/cf`) validation, plus target-compatibility rejection (`--target=cortex-m0-bare` fails exit `3` when importing `use cf/worker`).
   - Semver + two-part (`v0.91` == `v0.91.0`) + pseudo-version ordering; MVS diamond & transitive upgrade tests.
   - `h1:` known-answer vectors cross-verified against Go's `dirhash.Hash1`.
   - Security negative tests: tarball with `../escape.ultra`, symlink entry, oversized header, and `use ../../escape` inside a fetched module (all must fail closed).
2. **Compiler-only `std` bootstrap + local mock proxy end-to-end integration test:**
   - Pure-Ultra HTTP mock proxy on `127.0.0.1:<ephemeral>` serves `/pkg/std/@v/v0.91.tar.gz`, `/pkg/ultralang/cf/@v/v0.91.{ultra.json,tar.gz}`, `/pkg/<mod>/@v/{list,<ver>.info,<ver>.ultra.json,<ver>.tar.gz}`, and `/pkg/blobs/sha256/<hex>`.
   - Fresh empty `--cache-dir`: `ultra run hello.ultra` exits `4`; `ultra setup --proxy http://127.0.0.1:<port>/pkg` populates & verifies `std`; `ultra run --offline --frozen hello.ultra` exits `0`.
   - Exercises `ultra mod init` -> `ultra get ultralang/cf` -> `ultra get github.com/acme/modB` -> `ultra mod tidy` -> `ultra mod verify` -> `ultra build` (native + `--target=wasm`).
   - Verifies `--direct <glob>` skips the mock proxy (0 proxy hits logged) and proxy tamper injection (forged `std` or remote tarball) fails client-side with exit `5`.
3. **Worker unit/integration tests (`sites/ultra-pkg-proxy/`, Miniflare / local Worker runner):**
   - Verifies R2 write-once immutability (`onlyIf`), `Cache-Control: immutable` + `ETag` `304`, case-escaping (`!a`), SSRF IP rejection (`400`/`403`), oversized archive rejection (`413`), and rate-limit enforcement (`429`).
4. **Offline, `--frozen`, tamper, and vendor proofs:**
   - Flip 1 byte in `<cache-dir>/src/h1/<std_hex>/std/math.ultra` -> `ultra mod verify` and `ultra build --frozen` exit `5`.
   - `ultra mod vendor --include-std` + delete `<cache-dir>` -> `ultra build --offline --frozen --vendor` exits `0` with identical output.
5. **Measured gates before landing Phase 1:**
   - Record before/after `ultra` binary size, release tarball/installer size reduction (from dropping `share/ultralang/lib/`), cold vs warm compile ms, peak RSS, `S2 == S3` byte identity, `ultraboot` 3-OS offline pass, `check-env-flags.mjs --strict-no-gaps`, Worker p50/p95 cache-hit latency, and `evals` generation-token score on a remote-package task.

---

## 6. Open Questions for Review

1. **Unaliased vs mandatory alias for remote imports:** Should `use github.com/acme/jsonrpc` import exported symbols flat (matching `use std/math`), auto-alias to the last path segment (`jsonrpc.encode`, matching Go), or keep flat-by-default with optional `as <alias>`? *(Current recommendation: flat-by-default + optional `as <alias>` for consistency with local `use std/math`, or auto-alias if Go parity is preferred.)*
2. **Single-file `@ver` escape hatch:** Keep inline `use github.com/acme/jsonrpc@v1.2.0` for manifest-free scripts without `ultra.json`, or require `ultra.json` unconditionally?
3. **Installer default `std` fetch:** Should `install.sh` / `install.ps1` run `ultra setup` by default during install (with `--no-std` / `-NoStd` to opt out), or leave `std` fetch strictly to an explicit post-install `ultra setup`? *(Current recommendation: run `ultra setup` by default in `install.sh`/`install.ps1` so `ultra run hello.ultra` works immediately out of the box; OS package installers `.deb`/`.rpm`/`.pkg`/`.msi` stay offline and prompt `ultra setup`.)*
4. **`std` version drift on compiler upgrade:** When a user upgrades `ultra` from `v0.91` to `v0.92`, the new binary pins `ULTRA_STD_VERSION = "v0.92"` (different `h1:`). Should `install.sh`/`install.ps1` fetch `std@v0.92` during upgrade (leaving old `src/h1/<v0.91>` cached for older toolchains, prunable via `ultra mod cache-gc`), and should `ultra build` strictly require `std@v0.92` unless `--lib-dir` is passed? *(Current recommendation: strict 1-to-1 pin per compiler `vMAJOR.MINOR` so stdlib intrinsics/types never drift across compiler versions.)*
5. **Default `--proxy` policy:** Enable `--proxy https://ultra.leostera.dev/pkg,direct` by default in Phase 1 (with `--direct <glob>` for private repos), or make the proxy opt-in until load-tested?
6. **macOS cache path:** Standardize on `$HOME/.cache/ultra/pkg` (XDG across Linux & macOS) or macOS-native `$HOME/Library/Caches/ultra/pkg`?
7. **Phase 1 HTTPS transport:** Confirm isolated OS `curl`/`git` inside explicit `ultra setup`/`get`/`mod download` is acceptable for Phase 1 while keeping `ultra build`/`run`/`test`/`ultraboot` 100% static and offline, or prioritize pure-Ultra TLS 1.3 first.
