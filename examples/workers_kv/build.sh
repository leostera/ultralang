#!/usr/bin/env bash
set -euo pipefail

# Build examples/workers_kv purely from CLI flags (zero hand-written config or JS)
# via `ultra bundle --format cf-worker`.
#
# Usage:
#   bash examples/workers_kv/build.sh --ultra <path-to-ultra> [--lib-dir <dir>] [--wasm-ptr-i32]

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DIR/../.." && pwd)"
ULTRA_PATH="ultra"
LIB_DIR="$REPO_ROOT/lib"
EXTRA_FLAGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ultra) ULTRA_PATH="$2"; shift 2 ;;
    --lib-dir) LIB_DIR="$2"; shift 2 ;;
    --wasm-ptr-i32) EXTRA_FLAGS+=(--wasm-ptr-i32); shift ;;
    -h|--help)
      printf 'Usage: %s [--ultra <path>] [--lib-dir <dir>] [--wasm-ptr-i32]\n' "$0"
      exit 0
      ;;
    *)
      printf 'build.sh: unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

rm -rf "$DIR/.cloudflare/output"
exec "$ULTRA_PATH" bundle --format cf-worker "$DIR/main.ultra" \
  --account 0f436d2aabf1f872be90b8dd9d5715e6 \
  --route 'ultra.leostera.dev/_spike/workers-kv/*' \
  --zone leostera.dev \
  --name ultra-workers-kv \
  --kv CACHE=local-cache \
  --d1 DB=local-db \
  --r2 BUCKET=local-bucket \
  --queue JOBS=local-jobs \
  --lib-dir "$LIB_DIR" \
  --verify-opt \
  ${EXTRA_FLAGS[@]+"${EXTRA_FLAGS[@]}"} \
  -o "$DIR/.cloudflare/output"
