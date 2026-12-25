#!/usr/bin/env bash
# UltraLang Non-S0 Pointer Guard (zero-dependency, fail-closed)
#
# Keeps all migrated non-S0 trees permanently at 0 legacy pointer calls AND
# 0 actionable `report-ptr-sig` candidates:
#   1. Runs `ultra tidy --check --only report-legacy-ptrs` across the repo and
#      FAILS on any `[legacy-ptr]` finding outside the explicit S0 allowlist
#      (owned by agent 554ad981 until the S0 closure finishes migrating).
#   2. Runs `ultra tidy --check --only report-ptr-sig` across the repo and
#      FAILS on any `[ptr-sig]` finding outside the explicit S0 allowlist
#      (plus the single documented `lib/ui/facade.ultra:__sc_p` shim and the
#      vendored S0 copy `sites/ultra.leostera.dev/examples/ultraray/zlib.ultra`).
#   3. FAILS if any `sites/**/*.html` page contains legacy pointer code snippets.
#   4. FAILS if any `sites/**/*.js` file references `bytes_ptr` outside the
#      single Wave-4 runtime-compat fallback in `sites/ultra.leostera.dev/assets/wasm.js`.
#   5. With `--strict-zero`, also fails on any remaining S0 allowlist finding
#      (ready to flip on once 554ad981 finishes the S0 closure).
#
# TODO(554ad981 / Wave 4):
#   Once the S0 closure migrates and `lib/compiler/wasm.ultra` switches the
#   Wasm runtime export from `"bytes_ptr"` to `"bytes_as_ptr"`:
#     1. Remove the `?? ex.bytes_ptr` fallback in `sites/ultra.leostera.dev/assets/wasm.js`
#     2. Remove the S0 allowlist entries below and invoke this guard with `--strict-zero`
#
# Usage:
#   bash tools/ci/check-legacy-ptrs.sh --ultra <path/to/ultra> [--root <dir>] \
#     [--summary-md <file>] [--strict-zero] [--self-test]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ULTRA_BIN=""
SUMMARY_MD=""
STRICT_ZERO=0
SELF_TEST=0

usage() {
  cat <<'EOF'
Usage: bash tools/ci/check-legacy-ptrs.sh [options]
  --ultra <path>       Path to verified `ultra` binary (default: `command -v ultra`)
  --root <dir>         Repository root to scan (default: repo containing this script)
  --summary-md <file>  Append markdown summary to <file> (e.g. $GITHUB_STEP_SUMMARY)
  --strict-zero        Fail even on S0-allowlisted paths (for Wave 4 flip)
  --self-test          Verify fail-closed behavior on synthetic fixtures before exiting
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ultra)       ULTRA_BIN="${2:-}"; shift 2 ;;
    --root)        REPO_ROOT="${2:-}"; shift 2 ;;
    --summary-md)  SUMMARY_MD="${2:-}"; shift 2 ;;
    --strict-zero) STRICT_ZERO=1; shift ;;
    --self-test)   SELF_TEST=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             echo "legacy-ptrs-guard: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$ULTRA_BIN" ]]; then
  ULTRA_BIN="$(command -v ultra 2>/dev/null || true)"
fi
if [[ -z "$ULTRA_BIN" || ! -x "$ULTRA_BIN" ]]; then
  echo "legacy-ptrs-guard FAIL: executable 'ultra' binary required (pass --ultra <path>)" >&2
  exit 1
fi
ULTRA_BIN="$(cd "$(dirname "$ULTRA_BIN")" && pwd)/$(basename "$ULTRA_BIN")"
REPO_ROOT="$(cd "$REPO_ROOT" && pwd)"

# Explicit S0-lane allowlist (554ad981). Every path outside these exact patterns
# MUST stay at 0 `report-legacy-ptrs` findings forever.
is_s0_allowlisted() {
  case "$1" in
    lib/compiler/*|\
    lib/cli/*|\
    lib/binfmt/*|\
    lib/crypto/*|\
    lib/encoding/zlib.ultra|\
    lib/fmt/lib.ultra|\
    lib/std/bytes.ultra|\
    lib/std/checker.ultra|\
    lib/std/json.ultra|\
    lib/std/live.ultra|\
    lib/std/pull.ultra|\
    lib/std/utf8.ultra|\
    tools/ultraboot/*|\
    examples/ultrac/*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

LEGACY_HTML_RE='\b(ptr_read_u8|ptr_read_u16|ptr_read_u32|ptr_read_i32|ptr_read_i64|ptr_read_f32|ptr_read_f64|ptr_write_u8|ptr_write_u16|ptr_write_u32|ptr_write_i32|ptr_write_i64|ptr_write_f32|ptr_write_f64|bytes_ptr|vec_ptr|buf_get_u8|buf_get_u16|buf_get_u32|buf_get_i32|buf_get_i64|buf_set_u8|buf_set_u16|buf_set_u32|buf_set_i32|buf_set_i64)\b'

run_check() {
  local root="$1"
  local strict="$2"
  local summary_file="$3"
  local quiet="${4:-0}"

  local scan_dirs=()
  local d
  for d in sites bench tests examples lib docs evals tools; do
    if [[ -d "$root/$d" ]]; then
      scan_dirs+=("$d")
    fi
  done
  if [[ ${#scan_dirs[@]} -eq 0 ]]; then
    echo "legacy-ptrs-guard FAIL: no scannable directories under $root" >&2
    return 1
  fi

  local tmp_out
  tmp_out="$(mktemp)"
  local tmp_sig_out
  tmp_sig_out="$(mktemp)"

  # 1. Run `ultra tidy --check --only report-legacy-ptrs` from $root so paths are repo-relative.
  local tidy_rc=0
  (
    cd "$root"
    "$ULTRA_BIN" tidy --check --only report-legacy-ptrs "${scan_dirs[@]}"
  ) >"$tmp_out" 2>&1 || tidy_rc=$?

  # Confirm tidy actually ran and produced its summary line (fail-closed on crash/error).
  if ! grep -q '^tidy: [0-9]* files scanned' "$tmp_out"; then
    echo "legacy-ptrs-guard FAIL: ultra tidy (report-legacy-ptrs) did not complete (rc=$tidy_rc):" >&2
    cat "$tmp_out" >&2
    rm -f "$tmp_out" "$tmp_sig_out"
    return 1
  fi

  # 2. Run `ultra tidy --check --only report-ptr-sig` from $root (fail-closed on crash/error).
  local sig_rc=0
  (
    cd "$root"
    "$ULTRA_BIN" tidy --check --only report-ptr-sig "${scan_dirs[@]}"
  ) >"$tmp_sig_out" 2>&1 || sig_rc=$?

  if ! grep -q '^tidy: [0-9]* files scanned' "$tmp_sig_out"; then
    echo "legacy-ptrs-guard FAIL: ultra tidy (report-ptr-sig) did not complete (rc=$sig_rc):" >&2
    cat "$tmp_sig_out" >&2
    rm -f "$tmp_out" "$tmp_sig_out"
    return 1
  fi

  local s0_count=0
  local non_s0_count=0
  local s0_sig_count=0
  local shim_sig_count=0
  local non_s0_sig_count=0
  local html_count=0
  local js_count=0
  local offenders_ultra=""
  local offenders_sig=""
  local offenders_html=""
  local offenders_js=""

  while IFS= read -r line; do
    if [[ "$line" == *": [legacy-ptr] "* ]]; then
      local rel="${line%%:*}"
      rel="${rel#./}"
      if [[ "$strict" -eq 0 ]] && is_s0_allowlisted "$rel"; then
        s0_count=$((s0_count + 1))
      else
        non_s0_count=$((non_s0_count + 1))
        if [[ "$non_s0_count" -le 40 ]]; then
          offenders_ultra="${offenders_ultra}${line}"$'\n'
        fi
      fi
    fi
  done <"$tmp_out"

  while IFS= read -r line; do
    if [[ "$line" == *": [ptr-sig] "* ]]; then
      local rel="${line%%:*}"
      rel="${rel#./}"
      if [[ "$strict" -eq 0 ]] && { is_s0_allowlisted "$rel" || [[ "$rel" == "sites/ultra.leostera.dev/examples/ultraray/zlib.ultra" ]]; }; then
        s0_sig_count=$((s0_sig_count + 1))
      elif [[ "$rel" == "lib/ui/facade.ultra" ]] && [[ "$line" == *'param `s` only used via `ptr_cast` -> consider `ptr u8` (1 cast)'* ]] && [[ "$shim_sig_count" -eq 0 ]]; then
        # Single intentional `i64 -> ptr? u8` shim `__sc_p (s: i64)` in lib/ui/facade.ultra
        shim_sig_count=$((shim_sig_count + 1))
      else
        non_s0_sig_count=$((non_s0_sig_count + 1))
        if [[ "$non_s0_sig_count" -le 40 ]]; then
          offenders_sig="${offenders_sig}${line}"$'\n'
        fi
      fi
    fi
  done <"$tmp_sig_out"

  # 3. Check sites/**/*.html for legacy pointer snippets
  if [[ -d "$root/sites" ]]; then
    local html_hits=""
    html_hits="$(cd "$root" && grep -rnE "$LEGACY_HTML_RE" sites --include='*.html' 2>/dev/null || true)"
    if [[ -n "$html_hits" ]]; then
      html_count="$(printf '%s\n' "$html_hits" | wc -l | tr -d ' ')"
      offenders_html="$(printf '%s\n' "$html_hits" | head -n 20)"
    fi

    # 4. Check sites/**/*.js for bytes_ptr outside the single Wave-4 compat fallback
    local js_hits=""
    js_hits="$(cd "$root" && grep -rn '\bbytes_ptr\b' sites --include='*.js' 2>/dev/null || true)"
    if [[ -n "$js_hits" ]]; then
      while IFS= read -r jline; do
        [[ -z "$jline" ]] && continue
        if [[ "$strict" -eq 0 ]] && [[ "$jline" == "sites/ultra.leostera.dev/assets/wasm.js:"*"ex.bytes_as_ptr ?? ex.bytes_ptr"* ]]; then
          continue
        fi
        js_count=$((js_count + 1))
        offenders_js="${offenders_js}${jline}"$'\n'
      done <<<"$js_hits"
    fi
  fi

  local scanned_line
  scanned_line="$(grep '^tidy: [0-9]* files scanned' "$tmp_out" | tail -n 1)"
  rm -f "$tmp_out" "$tmp_sig_out"

  local total_offenders=$((non_s0_count + non_s0_sig_count + html_count + js_count))

  if [[ -n "$summary_file" ]]; then
    {
      echo "### Non-S0 Pointer Guard (\`report-legacy-ptrs\` + \`report-ptr-sig\`)"
      echo ""
      echo "- Status: **$( [[ "$total_offenders" -eq 0 ]] && echo PASS || echo FAIL )**"
      echo "- Non-S0 \`.ultra\` \`report-legacy-ptrs\` findings: **${non_s0_count}** (must be 0)"
      echo "- Non-S0 \`.ultra\` \`report-ptr-sig\` findings: **${non_s0_sig_count}** (must be 0; documented \`__sc_p\` shim: ${shim_sig_count})"
      echo "- \`sites/**/*.html\` legacy snippets: **${html_count}** (must be 0)"
      echo "- Unexpected \`sites/**/*.js\` \`bytes_ptr\` refs: **${js_count}** (must be 0)"
      echo "- S0 allowlist remaining (554ad981 lane): legacy-ptr=**${s0_count}**, ptr-sig=**${s0_sig_count}**"
      echo "- Wave 4 TODO (554ad981): switch \`lib/compiler/wasm.ultra\` export \`\"bytes_ptr\"\` -> \`\"bytes_as_ptr\"\`, drop \`assets/wasm.js\` fallback, flip \`--strict-zero\`."
      echo ""
    } >>"$summary_file"
  fi

  if [[ "$total_offenders" -gt 0 ]]; then
    if [[ "$quiet" -eq 0 ]]; then
      echo "legacy-ptrs-guard FAIL: non_s0_ultra=${non_s0_count} non_s0_ptr_sig=${non_s0_sig_count} sites_html=${html_count} sites_js=${js_count} (s0_allowlisted=${s0_count}, s0_ptr_sig=${s0_sig_count})" >&2
      if [[ -n "$offenders_ultra" ]]; then
        echo "--- Non-S0 .ultra [legacy-ptr] offenders (first 40) ---" >&2
        printf '%s' "$offenders_ultra" >&2
      fi
      if [[ -n "$offenders_sig" ]]; then
        echo "--- Non-S0 .ultra [ptr-sig] offenders (first 40) ---" >&2
        printf '%s' "$offenders_sig" >&2
      fi
      if [[ -n "$offenders_html" ]]; then
        echo "--- sites/**/*.html legacy snippet offenders ---" >&2
        printf '%s\n' "$offenders_html" >&2
      fi
      if [[ -n "$offenders_js" ]]; then
        echo "--- sites/**/*.js unexpected bytes_ptr offenders ---" >&2
        printf '%s' "$offenders_js" >&2
      fi
    fi
    return 1
  fi

  if [[ "$quiet" -eq 0 ]]; then
    echo "legacy-ptrs-guard PASS: non_s0_ultra=0 non_s0_ptr_sig=0 sites_html=0 sites_js=0 (s0_legacy=${s0_count} s0_ptr_sig=${s0_sig_count} shim_ptr_sig=${shim_sig_count}; ${scanned_line})"
  fi
  return 0
}

run_self_test() {
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN

  # Case 1: Clean non-S0 + allowlisted S0 file + allowed wasm.js shim -> MUST PASS
  mkdir -p "$tmp/examples/demo" "$tmp/lib/fmt" "$tmp/sites/ultra.leostera.dev/assets"
  cat >"$tmp/examples/demo/main.ultra" <<'EOF'
fn main () -> i64 effects(pure)
  return 0
end
EOF
  cat >"$tmp/lib/fmt/lib.ultra" <<'EOF'
fn legacy_s0 (b: bytes) -> i64 effects(read)
  return bytes_ptr b
end
EOF
  cat >"$tmp/sites/ultra.leostera.dev/assets/wasm.js" <<'EOF'
export function ptr(ex, handle) {
  return (ex.bytes_as_ptr ?? ex.bytes_ptr)(handle)
}
EOF
  if ! run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: clean + S0-allowlisted fixture failed" >&2
    return 1
  fi

  # Case 2: --strict-zero on S0 file -> MUST FAIL
  if run_check "$tmp" 1 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: --strict-zero did not reject S0 legacy ptr" >&2
    return 1
  fi

  # Case 3: Non-S0 .ultra legacy ptr regression -> MUST FAIL
  cat >"$tmp/examples/demo/main.ultra" <<'EOF'
fn bad (b: bytes) -> i64 effects(read)
  return bytes_ptr b
end
EOF
  if run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: non-S0 .ultra regression was not rejected" >&2
    return 1
  fi
  cat >"$tmp/examples/demo/main.ultra" <<'EOF'
fn main () -> i64 effects(pure)
  return 0
end
EOF

  # Case 4: sites/**/*.html legacy snippet regression -> MUST FAIL
  cat >"$tmp/sites/ultra.leostera.dev/index.html" <<'EOF'
<pre>x = ptr_read_u8 p 0</pre>
EOF
  if run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: sites HTML legacy snippet was not rejected" >&2
    return 1
  fi
  rm -f "$tmp/sites/ultra.leostera.dev/index.html"

  # Case 5: sites/**/*.js unallowlisted bytes_ptr -> MUST FAIL
  cat >"$tmp/sites/ultra.leostera.dev/assets/runner.js" <<'EOF'
const p = ex.bytes_ptr(h);
EOF
  if run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: sites JS bytes_ptr regression was not rejected" >&2
    return 1
  fi
  rm -f "$tmp/sites/ultra.leostera.dev/assets/runner.js"

  # Case 6: Non-S0 .ultra report-ptr-sig regression -> MUST FAIL
  cat >"$tmp/examples/demo/main.ultra" <<'EOF'
fn bad_sig (p) -> i64 effects(read)
  return ptr_cast(u8, p)[0]
end
EOF
  if run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: non-S0 .ultra ptr-sig regression was not rejected" >&2
    return 1
  fi
  cat >"$tmp/examples/demo/main.ultra" <<'EOF'
fn main () -> i64 effects(pure)
  return 0
end
EOF

  # Case 7: Single documented lib/ui/facade.ultra:__sc_p shim passes, extra ptr-sig in facade.ultra MUST FAIL
  mkdir -p "$tmp/lib/ui"
  cat >"$tmp/lib/ui/facade.ultra" <<'EOF'
fn __sc_p (s: i64) -> ptr? u8 effects(pure)
  return ptr_cast(u8, s)
end
EOF
  if ! run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: documented lib/ui/facade.ultra:__sc_p shim failed" >&2
    return 1
  fi
  cat >>"$tmp/lib/ui/facade.ultra" <<'EOF'
fn extra_bad (p) -> i64 effects(read)
  return ptr_cast(u8, p)[0]
end
EOF
  if run_check "$tmp" 0 "" 1; then
    echo "legacy-ptrs-guard self-test FAIL: extra ptr-sig regression in lib/ui/facade.ultra was not rejected" >&2
    return 1
  fi

  echo "legacy-ptrs-guard self-test PASS (7/7 cases verified)"
  return 0
}

if [[ "$SELF_TEST" -eq 1 ]]; then
  run_self_test
  exit 0
fi

run_check "$REPO_ROOT" "$STRICT_ZERO" "$SUMMARY_MD" 0
