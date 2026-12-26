#!/usr/bin/env bash
# UltraLang Fast Examples Build Guard (tools/ci/check-examples-build.sh)
#
# Parallel, fail-closed compile guard that builds EVERY directory under
# `examples/*` with `ultrac build --native` (host target) plus explicit
# non-host build modes for bare-metal `mcu_*` boards and `gpu_kernels`.
# Zero silent skips: every `examples/<dir>` must build a non-empty artifact
# or fail closed with a clear diagnostic.
#
# Usage:
#   bash tools/ci/check-examples-build.sh --ultrac <path/to/ultrac> [options]
#
# Options:
#   --ultrac <path>      Path to `ultrac` binary (default: `command -v ultrac`)
#   --lib-dir <dir>      Library directory (default: lib)
#   --root <dir>         Repository root (default: repo containing this script)
#   --jobs <N>           Parallel build jobs (default: host CPU count, max 16)
#   --verify-opt         Pass `--verify-opt` to native builds
#   --summary-md <file>  Append compact markdown summary to <file>
#   --self-test          Verify fail-closed behavior on synthetic fixtures

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ULTRAC_BIN=""
LIB_DIR="lib"
JOBS=""
VERIFY_OPT=0
SUMMARY_MD=""
SELF_TEST=0

usage() {
  cat <<'EOF'
Usage: bash tools/ci/check-examples-build.sh [options]
  --ultrac <path>      Path to `ultrac` binary (default: `command -v ultrac`)
  --lib-dir <dir>      Library directory (default: lib)
  --root <dir>         Repository root to scan (default: repo containing this script)
  --jobs <N>           Parallel worker count (default: CPU count, capped at 16)
  --verify-opt         Pass `--verify-opt` to native app builds
  --summary-md <file>  Append markdown summary to <file> (e.g. $GITHUB_STEP_SUMMARY)
  --self-test          Verify fail-closed behavior on synthetic fixtures
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ultrac) ULTRAC_BIN="$2"; shift 2 ;;
    --lib-dir) LIB_DIR="$2"; shift 2 ;;
    --root) REPO_ROOT="$2"; shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    --verify-opt) VERIFY_OPT=1; shift ;;
    --summary-md) SUMMARY_MD="$2"; shift 2 ;;
    --self-test) SELF_TEST=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option '$1'" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$ULTRAC_BIN" ]]; then
  ULTRAC_BIN="$(command -v ultrac || true)"
fi
if [[ -z "$ULTRAC_BIN" || ! -x "$ULTRAC_BIN" ]]; then
  echo "error: executable --ultrac binary not found (got '$ULTRAC_BIN')" >&2
  exit 2
fi
ULTRAC_BIN="$(cd "$(dirname "$ULTRAC_BIN")" && pwd)/$(basename "$ULTRAC_BIN")"

if [[ -z "$JOBS" ]]; then
  if command -v nproc >/dev/null 2>&1; then
    JOBS="$(nproc)"
  elif command -v sysctl >/dev/null 2>&1; then
    JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 8)"
  else
    JOBS=8
  fi
  if [[ "$JOBS" -gt 16 ]]; then JOBS=16; fi
  if [[ "$JOBS" -lt 1 ]]; then JOBS=1; fi
fi

# Explicit, fail-closed board mapping for bare-metal MCU examples.
# Any new `examples/mcu_*` directory MUST declare `--board <b...> --format <f...>`
# in its `main.ultra` header or be registered here; never silently skipped.
mcu_spec_for() {
  local name="$1"
  local main_file="$2"
  local board=""
  local fmt=""
  local hdr
  hdr="$(head -n 20 "$main_file" 2>/dev/null || true)"
  if [[ "$hdr" =~ --board[[:space:]]+([a-zA-Z0-9_-]+) ]]; then
    board="${BASH_REMATCH[1]}"
  fi
  if [[ "$hdr" =~ --format[[:space:]]+([a-zA-Z0-9_-]+) ]]; then
    fmt="${BASH_REMATCH[1]}"
  fi
  if [[ -n "$board" ]]; then
    echo "${board}:${fmt:-elf}"
    return 0
  fi
  case "$name" in
    mcu_cortex_m4)   echo "mps2-an385:elf" ;;
    mcu_esp32c3)     echo "esp32c3:elf" ;;
    mcu_riscv32_isr) echo "virt:elf" ;;
    mcu_rp2040)      echo "rp2040:uf2" ;;
    *)               return 1 ;;
  esac
}

# Build a single `examples/<name>` directory and write a result record to `$res_dir/<name>.res`.
build_one_example() {
  local root="$1"
  local lib_path="$2"
  local name="$3"
  local res_dir="$4"
  local out_dir="$5"
  local dir="$root/examples/$name"
  local log="$res_dir/${name}.log"
  local status_file="$res_dir/${name}.status"
  local rc=0

  if [[ "$name" == "gpu_kernels" ]]; then
    local k_cnt=0
    local -a kpids=()
    local -a kouts=()
    local kf
    for kf in "$dir"/*.ultra; do
      [[ -f "$kf" ]] || continue
      k_cnt=$((k_cnt + 1))
      local kbase
      kbase="$(basename "$kf" .ultra)"
      local kout="$out_dir/${name}_${kbase}.metal"
      kouts+=("$kout")
      "$ULTRAC_BIN" build --target msl --lib-dir "$lib_path" "$kf" -o "$kout" >"$res_dir/${name}_${kbase}.log" 2>&1 &
      kpids+=("$!")
    done
    local idx=0
    for idx in "${!kpids[@]}"; do
      if ! wait "${kpids[$idx]}" || [[ ! -s "${kouts[$idx]}" ]]; then
        rc=1
      fi
    done
    cat "$res_dir/${name}_"*.log >"$log" 2>/dev/null || true
    if [[ "$k_cnt" -eq 0 ]]; then
      rc=1
      echo "gpu_kernels: no .ultra kernel files found (fail-closed)" >>"$log"
    fi
    echo "$rc" >"$status_file"
    return 0
  fi

  local main_file="$dir/main.ultra"
  if [[ ! -f "$main_file" ]]; then
    echo "$name: missing main.ultra (not in explicit non-main allowlist; fail-closed)" >"$log"
    echo "1" >"$status_file"
    return 0
  fi

  if [[ "$name" == mcu_* ]]; then
    local spec=""
    if ! spec="$(mcu_spec_for "$name" "$main_file")"; then
      echo "$name: missing --board spec in header or explicit MCU map (fail-closed)" >"$log"
      echo "1" >"$status_file"
      return 0
    fi
    local board="${spec%%:*}"
    local fmt="${spec##*:}"
    local out_img="$out_dir/${name}.${fmt}"
    # The bare-metal emitter also accepts declarations the model checker rejects.
    # Exercise both paths so every firmware example works with `ultra check`.
    if ! "$ULTRAC_BIN" check "$main_file" --lib-dir "$lib_path" >"$log" 2>&1 ||
       ! "$ULTRAC_BIN" build --native --board "$board" --format "$fmt" --lib-dir "$lib_path" "$main_file" -o "$out_img" >>"$log" 2>&1 ||
       [[ ! -s "$out_img" ]]; then
      rc=1
    fi
    echo "$rc" >"$status_file"
    return 0
  fi

  # Match check-examples.mjs flat-package detection: pass directory when sibling
  # .ultra modules exist and main.ultra has no relative `use ./`.
  local target="$main_file"
  if ! grep -Eq '^[[:space:]]*use[[:space:]]+\./' "$main_file"; then
    local f
    for f in "$dir"/*.ultra; do
      [[ -f "$f" ]] || continue
      local bn
      bn="$(basename "$f")"
      case "$bn" in
        main.ultra|gallery.ultra|web.ultra|tests.ultra) continue ;;
        *) target="$dir"; break ;;
      esac
    done
  fi

  local out_bin="$out_dir/${name}.bin"
  local -a cmd=("$ULTRAC_BIN" build --native --lib-dir "$lib_path")
  if [[ "$VERIFY_OPT" -ne 0 ]]; then
    cmd+=(--verify-opt)
  fi
  cmd+=("$target" -o "$out_bin")
  if ! "${cmd[@]}" >"$log" 2>&1 || [[ ! -s "$out_bin" ]]; then
    rc=1
  fi
  echo "$rc" >"$status_file"
  return 0
}

run_guard_on_root() {
  local root="$1"
  local lib_path="$2"
  local ex_root="$root/examples"
  if [[ ! -d "$ex_root" ]]; then
    echo "examples-build-guard FAIL: missing examples directory '$ex_root'" >&2
    return 1
  fi

  local -a names=()
  local d
  for d in "$ex_root"/*/; do
    [[ -d "$d" ]] || continue
    names+=("$(basename "$d")")
  done

  local total="${#names[@]}"
  if [[ "$total" -eq 0 ]]; then
    echo "examples-build-guard FAIL: 0 example directories found under '$ex_root'" >&2
    return 1
  fi

  local work_dir
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/ultra-ex-build.XXXXXX")"
  local res_dir="$work_dir/res"
  local out_dir="$work_dir/out"
  mkdir -p "$res_dir" "$out_dir"

  local t0_ms
  t0_ms="$(perl -MTime::HiRes=time -e 'printf "%.0f\n", time()*1000' 2>/dev/null || echo $(( $(date +%s) * 1000 )))"

  # Schedule slowest multi-module / modelcheck-heavy targets first so they overlap
  # with fast examples in the dynamic `xargs -P` worker pool (eliminating tail stragglers).
  local -a ordered=()
  local name
  for name in "${names[@]}"; do
    case "$name" in
      rate_limiter|http_server|ui_gallery|ui_smoke|ultrahttp_actors|ashfall|ui_counter|desktop_app|ultramodel|ultraproxy|ui_studio|ultra|ultrac|gpu_kernels)
        ordered+=("$name") ;;
    esac
  done
  for name in "${names[@]}"; do
    case "$name" in
      rate_limiter|http_server|ui_gallery|ui_smoke|ultrahttp_actors|ashfall|ui_counter|desktop_app|ultramodel|ultraproxy|ui_studio|ultra|ultrac|gpu_kernels) ;;
      *) ordered+=("$name") ;;
    esac
  done

  # Dynamic bash 3.2+ semaphore via FIFO pipe (zero re-exec overhead, no FIFO head-of-line blocking)
  local sem_fifo="$work_dir/sem.fifo"
  mkfifo "$sem_fifo"
  exec 9<>"$sem_fifo"
  rm -f "$sem_fifo"
  local tok=0
  while [[ "$tok" -lt "$JOBS" ]]; do
    echo "1" >&9
    tok=$((tok + 1))
  done

  for name in "${ordered[@]}"; do
    read -r _ <&9
    (
      build_one_example "$root" "$lib_path" "$name" "$res_dir" "$out_dir"
      echo "1" >&9
    ) &
  done
  wait
  exec 9>&-
  exec 9<&-

  local t1_ms
  t1_ms="$(perl -MTime::HiRes=time -e 'printf "%.0f\n", time()*1000' 2>/dev/null || echo $(( $(date +%s) * 1000 )))"
  local elapsed_ms=$((t1_ms - t0_ms))
  local elapsed_s
  elapsed_s="$(awk -v ms="$elapsed_ms" 'BEGIN { printf "%.2fs", ms / 1000.0 }')"

  local passed=0
  local failed=0
  local -a fail_names=()
  for name in "${names[@]}"; do
    local st="1"
    if [[ -f "$res_dir/${name}.status" ]]; then
      st="$(cat "$res_dir/${name}.status")"
    fi
    if [[ "$st" == "0" ]]; then
      passed=$((passed + 1))
    else
      failed=$((failed + 1))
      fail_names+=("$name")
    fi
  done

  if [[ "$failed" -gt 0 ]]; then
    echo "examples-build-guard FAIL: ${passed}/${total} built, ${failed} failed (${elapsed_s}, jobs=${JOBS})" >&2
    for name in "${fail_names[@]}"; do
      echo "  FAIL examples/${name}:" >&2
      sed 's/^/    /' "$res_dir/${name}.log" >&2 | head -n 20
    done
    if [[ -n "$SUMMARY_MD" ]]; then
      {
        echo "### Examples Build Guard: FAIL (${passed}/${total}, ${elapsed_s})"
        for name in "${fail_names[@]}"; do
          echo "- \`examples/${name}\` failed"
        done
      } >>"$SUMMARY_MD"
    fi
    rm -rf "$work_dir"
    return 1
  fi

  local vopt_tag=""
  if [[ "$VERIFY_OPT" -ne 0 ]]; then
    vopt_tag=", verify-opt"
  fi
  echo "examples-build-guard PASS: ${passed}/${total} built (${elapsed_s}, jobs=${JOBS}${vopt_tag})"
  if [[ -n "$SUMMARY_MD" ]]; then
    echo "- **Examples build guard**: PASS (${passed}/${total} built in ${elapsed_s}, jobs=${JOBS})" >>"$SUMMARY_MD"
  fi
  rm -rf "$work_dir"
  return 0
}

run_self_test() {
  local st_dir
  st_dir="$(mktemp -d "${TMPDIR:-/tmp}/ultra-ex-build-st.XXXXXX")"
  local lib_abs
  lib_abs="$(cd "$REPO_ROOT" && cd "$LIB_DIR" && pwd)"

  # Case 1: valid synthetic example passes
  mkdir -p "$st_dir/pass/examples/ok_app"
  cat >"$st_dir/pass/examples/ok_app/main.ultra" <<'EOF'
fn main () -> i64 effects(pure)
  return 0
end
EOF
  if ! run_guard_on_root "$st_dir/pass" "$lib_abs" >/dev/null 2>&1; then
    echo "check-examples-build self-test FAIL: valid fixture failed" >&2
    rm -rf "$st_dir"
    exit 1
  fi

  # Case 2: compile error fails closed
  mkdir -p "$st_dir/bad_compile/examples/broken_app"
  cat >"$st_dir/bad_compile/examples/broken_app/main.ultra" <<'EOF'
fn main () -> i64 effects(pure)
  return undefined_symbol_xyz
end
EOF
  if run_guard_on_root "$st_dir/bad_compile" "$lib_abs" >/dev/null 2>&1; then
    echo "check-examples-build self-test FAIL: broken example unexpectedly passed" >&2
    rm -rf "$st_dir"
    exit 1
  fi

  # Case 3: directory missing main.ultra fails closed (no silent skip)
  mkdir -p "$st_dir/empty_ex/examples/no_main_app"
  if run_guard_on_root "$st_dir/empty_ex" "$lib_abs" >/dev/null 2>&1; then
    echo "check-examples-build self-test FAIL: missing main.ultra was silently skipped" >&2
    rm -rf "$st_dir"
    exit 1
  fi

  # Case 4: unknown mcu_* without --board header fails closed
  mkdir -p "$st_dir/bad_mcu/examples/mcu_unknown_board"
  cat >"$st_dir/bad_mcu/examples/mcu_unknown_board/main.ultra" <<'EOF'
fn main () -> i64 effects(pure)
  return 0
end
EOF
  if run_guard_on_root "$st_dir/bad_mcu" "$lib_abs" >/dev/null 2>&1; then
    echo "check-examples-build self-test FAIL: unknown mcu_* without board spec was not rejected" >&2
    rm -rf "$st_dir"
    exit 1
  fi

  # Case 5: a valid board build alone must not mask invalid model syntax.
  mkdir -p "$st_dir/bad_reg/examples/mcu_timer"
  cat >"$st_dir/bad_reg/examples/mcu_timer/main.ultra" <<'EOF'
// --board mps2-an385
reg ticks 0
fn main () effects(state)
  return reg_get ticks
EOF
  if run_guard_on_root "$st_dir/bad_reg" "$lib_abs" >/dev/null 2>&1; then
    echo "check-examples-build self-test FAIL: invalid register unexpectedly passed" >&2
    rm -rf "$st_dir"
    exit 1
  fi

  rm -rf "$st_dir"
  echo "check-examples-build self-test PASS (5/5 cases verified)"
}

if [[ "$SELF_TEST" -ne 0 ]]; then
  run_self_test
  exit 0
fi

LIB_ABS="$LIB_DIR"
if [[ "$LIB_ABS" != /* ]]; then
  LIB_ABS="$REPO_ROOT/$LIB_DIR"
fi

run_guard_on_root "$REPO_ROOT" "$LIB_ABS"
