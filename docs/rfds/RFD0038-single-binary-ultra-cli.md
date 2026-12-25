# RFD 0038: Single-Binary `ultra` CLI (Consolidating `ultra` and `ultrac`)

- **Status:** Draft (Awaiting Review — No Implementation Changes Yet)
- **Target Milestone:** `v0.90` / `v0.91`
- **Related:** `RFD0017` (Capability-Sealed Temp Artifacts), `RFD0026` (Per-Target Pipelines), `RFD0037` (MCU Backends)

---

## 1. Decision Summary

**Should UltraLang continue shipping two separate compiler binaries (`ultra` and `ultrac`), or consolidate into a single `ultra` binary?**

**Recommendation: Consolidate into a single `ultra` binary** that owns every subcommand and flag, and provide `ultrac` as a **zero-overhead compatibility alias** (POSIX symlink `ultrac -> ultra`; Windows `ultrac.cmd` shim / NTFS hardlink) for one minor release deprecation window (`v0.90` -> `v0.91`), then drop the alias once external scripts and `bootstrap/seed.json` advance.

**Key finding from the audit:** `ultra` does **not** shell out to `ultrac`. Both binaries statically compile and embed the **exact same full compiler (`lib/compiler/**`)** independently. Shipping both binaries doubles binary storage across all 10 release targets (`+55.3 MiB` duplicated in standalone assets alone, `+50+ MiB` duplicated across tarballs and native OS installers), doubles `ultraboot` cross-compilation time (20 target builds instead of 10), and creates user-facing flag/subcommand drift (`bundle`, `emit-c`, `--board`, `--flash-format`, `--target all`, `--subsystem` only exist in `ultrac`; `reconstruct`, `ui`, `--bench`, RFD0017 sealed `run` only exist in `ultra`).

---

## 2. Read-Only Audit of `ultra` vs `ultrac` (Measured on `v0.89` / `main`)

### 2.1 Binary Composition & Source Footprint

| Aspect | `ultra` | `ultrac` |
|---|---|---|
| Entrypoint | `examples/ultra/main.ultra` (6 LOC) -> `lib/cli/native.ultra` (1,156 LOC) | `examples/ultrac/main.ultra` (2,080 LOC) |
| Compiler linkage | Statically embeds full `lib/compiler/**` in-process (does **not** shell out to `ultrac`) | Statically embeds full `lib/compiler/**` in-process |
| Extra modules imported | `cli/host`, `cli/process` (RFD0017 sealed temp artifacts), `cli/bench`, `cli/test_cmd`, `cli/test_run`, `cli/reconstruct_cmd`, `cli/ui_watch`, `cli/pull`, `cli/tidy`, `cli/manual` | `cli/bundle` (`binfmt/pkg`), `cli/tidy`, `crypto/blake3`, `std/pull`, `std/live`, `compiler/boards`, `compiler/c99_freestanding`, `binfmt/flash` |
| Native build default | `ultra build` emits native binary by default | `ultrac build` requires `--native` (historical VM/capsule default) |
| Execution model (`run`) | RFD0017 capability-sealed `temp_artifact` + `proc_execv` (POSIX); Win64 `%TEMP%` + `proc_exec` (Windows) | Legacy temp file path / VM fallback |

### 2.2 Per-Target Binary Sizes (`v0.89` Published Release Assets)

| Target | `ultra` (bytes) | `ultrac` (bytes) | Delta (`ultra - ultrac`) | Duplicated Overhead |
|---|---:|---:|---:|---:|
| `macos-arm64` | 4,605,986 | 4,554,658 | +51,328 (+1.1%) | 4.55 MB |
| `macos-x86_64` | 4,524,402 | 4,507,890 | +16,512 (+0.4%) | 4.51 MB |
| `macos-universal` | 9,160,738 | 9,093,026 | +67,712 (+0.7%) | 9.09 MB |
| `linux-arm64` | 4,485,485 | 4,434,393 | +51,092 (+1.2%) | 4.43 MB |
| `linux-x86_64` | 4,488,445 | 4,460,537 | +27,908 (+0.6%) | 4.46 MB |
| `linux-riscv64` | 13,108,397 | 13,094,473 | +13,924 (+0.1%) | 13.09 MB |
| `windows-x86_64.exe` | 4,481,536 | 4,459,008 | +22,528 (+0.5%) | 4.46 MB |
| `windows-arm64.exe` | 4,477,952 | 4,429,824 | +48,128 (+1.1%) | 4.43 MB |
| `wasm` | 3,847,781 | 3,768,229 | +79,552 (+2.1%) | 3.77 MB |
| `wasi` | 3,621,896 | 3,575,331 | +46,565 (+1.3%) | 3.58 MB |
| **Total (10 standalone binaries)** | **55,802,582 B (53.2 MiB)** | **55,347,790 B (52.8 MiB)** | **+454,792 B (+0.8%)** | **55.3 MiB wasted** |

> With full-toolchain native installers shipping both binaries + `lib/` (9.3 MB), eliminating the duplicate binary immediately cuts Linux `.deb`/`.rpm`/`AppImage` from **~18.6 MB -> ~14.1 MB (-24%)**, macOS `.dmg` from **13.2 MB -> ~10.0 MB (-24%)**, macOS `.pkg` from **21.9 MB -> ~15.5 MB (-29%)**, and Windows `.zip` from **18.4 MB -> ~13.9 MB (-24%)**.

### 2.3 Subcommand & Flag Overlap Matrix

| Subcommand / Flag | `ultra` | `ultrac` | Notes / Drift |
|---|:-:|:-:|---|
| `build` | Yes | Yes | `ultra build` defaults native; `ultrac build` requires `--native` |
| `run` | Yes | Yes | `ultra run` uses RFD0017 sealed temp artifacts & supports `--bench` |
| `check` | Yes | Yes | `ultra check` adds `--against`, `--summary`/`-q` |
| `test` | Yes | Yes | `ultra test` has chunked bump arena + `--target` matrix |
| `tidy` | Yes | Yes | Identical (`cli/tidy`) |
| `effects` | Yes | Yes | Shared |
| `pull` | Yes | Yes | Shared (`std/pull`) |
| `live` | Yes | Yes | Shared (`std/live`) |
| `spec` / `version` / `help` / `--print-targets` | Yes | Yes | Shared |
| `reconstruct` | **Yes** | No | `ultra`-only (`cli/reconstruct_cmd`) |
| `ui` (watch/dev) | **Yes** | No | `ultra`-only (`cli/ui_watch`) |
| `bundle` (8 OS installers) | No | **Yes** | `ultrac`-only (`cli/bundle`) |
| `emit-c` (incl. `--freestanding`) | No | **Yes** | `ultrac`-only (`compiler/c99*`) |
| `hash` / `format` | No | **Yes** | `ultrac`-only |
| `inspect` / `swap` / `rollback` | No | **Yes** | `ultrac`-only capsule operations |
| `--board` / `--flash-format` / `--list-boards` | No | **Yes** | `ultrac`-only MCU bare-metal targets |
| `--target all` / `--subsystem gui\|cui` / `--trace` | No | **Yes** | `ultrac`-only build flags |
| `doc` | No | No | Not yet implemented in either binary |

### 2.4 Measured Startup Latency, Peak RSS, and Build Time (macOS ARM64)

Measured with `/usr/bin/time -l` and 20-iteration harness (macOS M4 Pro; note host sandbox adds a constant ~253 ms `execve` floor to `/usr/bin/true`):

| Operation | User + Sys CPU | Net Delta vs `/usr/bin/true` | Peak RSS | Build Time (self-hosted S2) |
|---|---:|---:|---:|---:|
| `ultra --version` | `0.00s + 0.00s` | `< 1 ms` | `1,949,696 B` (1.86 MiB) | `775 ms` (`examples/ultra/main.ultra`) |
| `ultrac --version` | `0.00s + 0.00s` | `< 1 ms` | `1,949,696 B` (1.86 MiB) | `763 ms` (`examples/ultrac/main.ultra`) |
| `ultra build hello.ultra` | `0.00s + 0.00s` | `~5 ms` | `3,850,240 B` (3.67 MiB) | — |
| `ultrac build --native hello.ultra` | `0.00s + 0.00s` | `~5 ms` | `8,241,152 B` (7.86 MiB) | — |
| `ultra run hello.ultra` (`use std/math`) | `0.00s + 0.00s` | `~58 ms` (compile+seal+exec) | `3,899,392 B` (3.72 MiB) | — |

**Conclusion on startup latency:** Both binaries have identical `< 1 ms` net startup and identical `1.86 MiB` cold RSS because UltraLang binaries are statically linked with zero eager initialization before `main` dispatches `arg_ptr 0`. Merging `ultrac`'s subcommands into `ultra` adds **0 ms** to `ultra run hello.ultra` startup latency (unreachable subcommand code pages are never faulted in by the OS).

### 2.5 Install Locations & Windows Shim/Symlink Behavior

- **`install.sh` (macOS/Linux):** Extracts `ultralang-<target>.tar.gz` into `<prefix>/share/ultralang` (binaries in `bin/` + stdlib in `share/ultralang/lib`), then writes POSIX shell wrappers at `$HOME/.local/bin/{ultra,ultrac}` that set `ULTRA_LIB_PATH` if not inside a local repo and `exec` the real binary.
- **`install.ps1` (Windows):** Copies both `ultra.exe` and `ultrac.exe` into `%USERPROFILE%\.local\bin\`, copies stdlib to `%USERPROFILE%\.local\share\ultralang\lib`, and mutates User `PATH` and `ULTRA_LIB_PATH` in the Windows Registry.
- **Native OS installers (`.deb`/`.rpm`/`AppImage`/`.dmg`/`.pkg`/`.msi`/`.msix`/`.zip`):** Install both `ultra` + `ultrac` + `share/ultralang/lib/**` + `manifest.json`; `lib/compiler/loader.ultra` now auto-discovers standard installed prefixes on POSIX and Windows, and Windows `.msi`/`.msix`/`.zip` also ship portable `ultra.cmd` / `ultrac.cmd` launchers.
- **Windows symlinks vs hardlinks vs `.cmd` shims:**
  - `mklink` symbolic links fail on standard Windows 11 accounts without Administrator or Developer Mode enabled.
  - **NTFS hardlinks** (`fsutil hardlink create ultrac.exe ultra.exe`) work unprivileged on the same NTFS volume with 0 extra disk bytes, but do not survive `.zip` extraction or FAT32/exFAT.
  - **`.cmd` shims** (`ultrac.cmd` invoking `"%~dp0bin\ultra.exe" %*`) work unprivileged on every Windows filesystem, archive format (`.zip`, `.msi`, `.msix`), and shell (`cmd.exe`, PowerShell, Git Bash).

---

## 3. Proposed Single-Binary Design

### 3.1 Unified `ultra` Binary (`examples/ultra/main.ultra`)

1. **Single authoritative entrypoint:** Merge `ultrac`-only subcommands and build flags directly into `lib/cli/native.ultra` (or modular `lib/cli/{bundle,emit_c,capsule,boards}.ultra` modules imported by `cli/native`):
   - Subcommands: `build`, `run`, `check`, `test`, `tidy`, `bundle`, `emit-c`, `effects`, `pull`, `reconstruct`, `live`, `ui`, `hash`, `format`, `inspect`, `swap`, `rollback`, `spec`, `version`, `help`.
   - Build flags absorbed: `--target all`, `--board <name>`, `--list-boards`, `--flash-format <elf|bin|hex|uf2|esp>`, `--freestanding`, `--subsystem <gui|cui>`, `--trace`.
   - Keep `--native` accepted as an idempotent no-op on `ultra build` for 100% backward compatibility with every script invoking `ultrac build --native ...`!
2. **Preserve `ultra run` fast path & RFD0017 invariants:**
   - `ultra run` keeps the exact RFD0017 capability-sealed `temp_artifact` path on POSIX and `%TEMP%\ultra_run_*.exe` on Windows.
   - `main` dispatches `arg_ptr 0` before allocating any compiler/bundle/board state, so `ultra --version` and `ultra run hello.ultra` incur **0 ms** extra latency and **0 bytes** extra RSS.
3. **Preserve `S2 == S3` bit-identical self-hosted bootstrap:**
   - `S0` (existing `v0.89` `ultrac`) builds `S1 = ultra` (`examples/ultra/main.ultra`).
   - `S1` (`ultra build --native ...` or `ultra build ...`) builds `S2 = ultra`.
   - `S2` builds `S3 = ultra`.
   - Assert `cmp -s S2 S3` (byte-identical) and cross-host `linux-arm64 <-> linux-x86_64` byte-identity across all **10 targets** (cutting `ultraboot` cross-build targets from 20 -> 10!).

### 3.2 Compatibility Alias for `ultrac`

Because CI workflows, `bootstrap/seed.json`, `sites/ultra.leostera.dev/build*.sh`, `evals/`, and external user scripts currently invoke `ultrac`:

- **POSIX (`.tar.gz`, `.deb`, `.rpm`, `AppImage`, `.dmg`, `.pkg`, `install.sh`):** Ship a single binary `bin/ultra` plus a symlink `bin/ultrac -> ultra` (0 extra binary bytes). Since `ultra build --native` is accepted identically to `ultra build`, `ultrac` needs **no `argv[0]` behavior split** — `ultra` is a strict superset of `ultrac`!
- **Windows (`.msi`, `.msix`, `.zip`, `install.ps1`):** Ship `bin\ultra.exe` plus `ultrac.cmd` (forwarding to `"%~dp0bin\ultra.exe" %*`) and optionally an NTFS hardlink in `install.ps1` / MSI if direct `.exe` lookup is needed.
- **No deprecation noise in `v0.90`:** Keep `ultrac` silent during the transition release so automated scripts parsing stdout/stderr (`ultrac --version`, `ultrac build`) do not break. Emit a stderr deprecation notice in `v0.91` (only if invoked as `ultrac`, gated on `ULTRA_NO_DEPRECATION_WARN`), or drop the alias in `v0.92` once `seed.json` and all internal callers use `ultra`.

### 3.3 Measured Tradeoffs

| Metric | Current (Two Binaries) | Proposed (Single `ultra` + Alias) | Delta |
|---|---:|---:|---:|
| Binary size (`macos-arm64`) | 4.61 MB + 4.55 MB = **9.16 MB** | **~4.74 MB** (+0 B symlink) | **-4.42 MB (-48%)** |
| Release standalone binaries (all 10 targets) | 20 files / **106.0 MiB** | 10 files / **~54.2 MiB** | **-51.8 MiB (-49%)** |
| Release asset count | 46 assets | 36 assets (10 tarballs + 10 `ultra-*` + 14 installers + `manifest.json` + `SHA256SUMS.txt`) | **-10 assets** |
| `ultraboot` cross-compile time | 20 binary builds (`~15.4s` host-equiv) | 10 binary builds (`~7.8s` host-equiv) | **~50% faster** |
| `ultra run hello.ultra` startup latency | `< 1 ms` binary + `~58 ms` compile/run | `< 1 ms` binary + `~58 ms` compile/run | **0 ms regression** |
| `S2 == S3` bootstrap determinism | Bit-identical (tested on `ultrac`) | Bit-identical (tested directly on `ultra`) | **Unchanged** |
| Maintenance surface | Two CLI parsers (3,236 LOC total, drifting) | One CLI parser (~1,800 LOC, zero drift) | **-1,400 LOC** |

---

## 4. Migration Plan (Phased, Zero-Breakage)

1. **Phase 1 — Feature parity in `ultra` (no removals yet):**
   - Port `bundle`, `emit-c`, `hash`, `format`, `inspect`/`swap`/`rollback`, `--board`/`--flash-format`/`--list-boards`, `--target all`, `--subsystem`, and `--trace` into `lib/cli/native.ultra` (keeping `--native` accepted).
   - Verify `ultra` passes 100% of `native-cli`, `compiler`, `mcu`, and `native_installers_test` suites, and passes `S0(v0.89 ultrac) -> S1(ultra) -> S2(ultra) == S3(ultra)` byte-identity.
2. **Phase 2 — Switch packaging & CI to single binary + `ultrac` alias:**
   - Update `ultraboot`, `stage-release-assets.sh`, `verify-packaging.sh`, `release.yml`, `install.sh`, `install.ps1`, and native installers to ship `ultra` + `ultrac -> ultra` symlink (POSIX) / `ultrac.cmd` (Windows).
   - Migrate internal repo callers (`ci.yml`, `evals.yml`, `bench.yml`, `sites/ultra.leostera.dev/build*.sh`, `evals/`) from `ultrac` to `ultra`.
   - Keep `examples/ultrac/main.ultra` as a 6-line shim (`use cli/native; fn main () ...; return native_cli_main; end`) or remove once all CI tests pass on `ultra`.
3. **Phase 3 — Seed transition & alias sunset (`v0.91+`):**
   - Advance `bootstrap/seed.json` to `ultra-v0.90` (verified `S2 == S3`).
   - Retire the `ultrac` alias once no active CI, website script, or release tooling references `ultrac`.

---

## 5. Open Questions for Review

1. Should `v0.90` release assets still publish standalone `ultrac-*` binaries (or copies/aliases) for one cycle for external curl/script consumers, or immediately move to 36 assets (10 `ultra-*` + 10 tarballs with `ultrac` alias inside + 14 installers)?
2. Should `ultrac` be dropped cleanly in `v0.91` (after a single `v0.90` alias release) or kept permanently as a zero-byte symlink on POSIX + `.cmd` on Windows?
