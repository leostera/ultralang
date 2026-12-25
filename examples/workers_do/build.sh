#!/usr/bin/env bash
set -euo pipefail

# Build examples/workers_do into a Cloudflare Build Output Specification v1 bundle
# using 100% UltraLang (`lib/cf` + `ultrac --target wasm`).
#
# Usage:
#   bash examples/workers_do/build.sh --ultrac <path-to-ultrac> [--lib-dir <dir>]

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DIR/../.." && pwd)"
ULTRAC_PATH="ultrac"
LIB_DIR="$REPO_ROOT/lib"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ultrac) ULTRAC_PATH="$2"; shift 2 ;;
    --lib-dir) LIB_DIR="$2"; shift 2 ;;
    -h|--help)
      printf 'Usage: %s [--ultrac <path>] [--lib-dir <dir>]\n' "$0"
      exit 0
      ;;
    *)
      printf 'build.sh: unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

cd "$DIR"
rm -rf .cloudflare/output
mkdir -p .cloudflare/output/v1/workers/default/bundle

TMP_GEN="$(mktemp "${TMPDIR:-/tmp}/ultra_gen_worker.XXXXXX")"
trap 'rm -f "$TMP_GEN"' EXIT

echo "==> [1/3] Compiling examples/workers_do/main.ultra -> worker.wasm (bare wasm, zero WASI)"
"$ULTRAC_PATH" build --native --target wasm --deny-legacy-ptrs "$DIR/main.ultra" --lib-dir "$LIB_DIR" \
  -o "$DIR/.cloudflare/output/v1/workers/default/bundle/worker.wasm"

echo "==> [2/3] Compiling & running bundle/gen_worker.ultra (lib/cf/bundle) -> Build Output v1"
"$ULTRAC_PATH" build --native --deny-legacy-ptrs "$DIR/bundle/gen_worker.ultra" --lib-dir "$LIB_DIR" -o "$TMP_GEN"
"$TMP_GEN"

echo "==> [3/3] Inspecting emitted Wasm module & generated shim"
WASM="$DIR/.cloudflare/output/v1/workers/default/bundle/worker.wasm"
SHIM="$DIR/.cloudflare/output/v1/workers/default/bundle/index.mjs"
printf '  worker.wasm: %s bytes\n' "$(wc -c < "$WASM" | tr -d ' ')"
printf '  index.mjs:   %s bytes (%s lines)\n' "$(wc -c < "$SHIM" | tr -d ' ')" "$(wc -l < "$SHIM" | tr -d ' ')"
node -e '
const fs = require("fs");
const m = new WebAssembly.Module(fs.readFileSync(process.argv[1]));
const imps = WebAssembly.Module.imports(m);
console.log("  wasm imports:", JSON.stringify(imps));
console.log("  wasm exports:", WebAssembly.Module.exports(m).map(e => `${e.name}:${e.kind}`).join(", "));
if (imps.length !== 0) process.exit(1);
' "$WASM"
