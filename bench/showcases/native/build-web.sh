#!/usr/bin/env bash
# Rebuild the browser shaders, or pass --check to verify the checked-in files.
# Set ULTRAC and SLANGC to the verified tools. RUN_NATIVE optionally wraps
# the two native shader exporters. TMPDIR must be writable by that wrapper.
set -euo pipefail

if [[ $# -gt 1 || ( $# -eq 1 && $1 != --check ) ]]; then
  echo "Usage: $0 [--check]" >&2
  exit 2
fi

native=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$native/../../.." && pwd)
export ULTRA_LIB_PATH="$root/lib"
assets="$root/sites/ultra.leostera.dev/assets/arena"
ULTRAC=${ULTRAC:-ultrac}
SLANGC=${SLANGC:-slangc}
version=$("$SLANGC" -version 2>&1) || { echo "$version" >&2; exit 1; }
if [[ $version != 2026.24.2 ]]; then
  echo "Expected slangc 2026.24.2 for reproducible WGSL, found $version" >&2
  exit 1
fi

stage=$(mktemp -d "${TMPDIR:-/tmp}/ultra-shaders.XXXXXX")
trap 'rm -rf "$stage"' EXIT

export_shaders() {
  local game=$1 slug=$2
  "$ULTRAC" build --native --deny-legacy-ptrs --lib-dir "$ULTRA_LIB_PATH" \
    "$native/$game/web_shader.ultra" -o "$stage/$game"
  local exporter=("$stage/$game")
  if [[ -n ${RUN_NATIVE:-} ]]; then exporter=("$RUN_NATIVE" "${exporter[@]}"); fi
  "${exporter[@]}" "$stage/$slug.slang" "$stage/$game-display.wgsl" "$stage/$slug.metal"
  "$SLANGC" -target wgsl "$stage/$slug.slang" -o "$stage/$slug.raw.wgsl"
  # Drop the extra empty line emitted after the final entry point.
  sed '${/^$/d;}' "$stage/$slug.raw.wgsl" > "$stage/$slug.wgsl"
}

# Translate both scenes before publishing either. Ultra emits the shared
# display shader directly as WGSL, so both exports must agree byte for byte.
export_shaders fps ultravesper
export_shaders rpg ashfall
cmp "$stage/fps-display.wgsl" "$stage/rpg-display.wgsl"
mv "$stage/fps-display.wgsl" "$stage/display.wgsl"

if [[ $# -eq 0 ]]; then mkdir -p "$assets"; fi
status=0
for shader in ultravesper.wgsl ashfall.wgsl display.wgsl; do
  if cmp -s "$stage/$shader" "$assets/$shader"; then
    echo "Verified $shader"
  elif [[ ${1:-} == --check ]]; then
    echo "Missing or outdated shader: $assets/$shader" >&2
    status=1
  else
    cp "$stage/$shader" "$assets/$shader"
    echo "Updated $shader"
  fi
done
exit "$status"
