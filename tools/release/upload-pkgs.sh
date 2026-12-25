#!/bin/sh
set -eu

# UltraLang Package Proxy / R2 Uploader (`tools/release/upload-pkgs.sh`)
#
# Uploads the `/pkg/` tree produced by `tools/release/build-pkgs.mjs` to the
# Cloudflare R2 bucket (`ultra-pkg-cache`) backing `https://ultra.leostera.dev/pkg/*`
# using `cf` CLI (`XDG_CONFIG_HOME="$HOME/.config"`, `--profile personal`).
#
# Gated: if `sites/ultra-pkg-proxy/` is not yet present or `--apply` is not passed,
# prints the exact upload commands and exits 0 cleanly without failing a release.
#
# Usage:
#   tools/release/upload-pkgs.sh --pkg-dir <dir-with-pkg-subdir> [--bucket ultra-pkg-cache] [--profile personal] [--dry-run | --apply]

PKG_DIR=""
BUCKET="ultra-pkg-cache"
PROFILE="personal"
MODE="dry-run"
ROOT=""

usage() {
  cat <<'EOF'
Usage: tools/release/upload-pkgs.sh --pkg-dir <dir> [options]

Options:
  --pkg-dir <dir>       Output dir from build-pkgs.mjs (must contain pkg/)
  --bucket <name>       Cloudflare R2 bucket name (default: ultra-pkg-cache)
  --profile <name>      Cloudflare CLI profile (default: personal)
  --root <repo>         Repository root (default: auto-detected)
  --dry-run             Print planned R2 uploads without mutating (default)
  --apply               Execute R2 uploads (skips cleanly if sites/ultra-pkg-proxy/ is absent)
  -h, --help            Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --pkg-dir) PKG_DIR="${2:-}"; shift 2 ;;
    --bucket) BUCKET="${2:-}"; shift 2 ;;
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --root) ROOT="${2:-}"; shift 2 ;;
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'upload-pkgs.sh error: unknown option: %s\n' "$1" >&2; exit 2 ;;
  esac
done

[ -n "$PKG_DIR" ] || { printf 'upload-pkgs.sh error: --pkg-dir is required\n' >&2; exit 2; }
PKG_TREE="${PKG_DIR%/}/pkg"
[ -d "$PKG_TREE" ] || { printf 'upload-pkgs.sh error: %s not found\n' "$PKG_TREE" >&2; exit 1; }

if [ -z "$ROOT" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"
  ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd -P)"
fi

PROXY_DIR="${ROOT}/sites/ultra-pkg-proxy"

content_type_for() {
  case "$1" in
    *.tar.gz) printf 'application/gzip' ;;
    *.ultra.json|*.info|*/@latest) printf 'application/json' ;;
    */list) printf 'text/plain; charset=utf-8' ;;
    *) printf 'application/octet-stream' ;;
  esac
}

cache_control_for() {
  case "$1" in
    */list|*/@latest) printf 'public, max-age=300, stale-while-revalidate=600' ;;
    *) printf 'public, max-age=31536000, immutable' ;;
  esac
}

TMP_LIST="$(mktemp "${TMPDIR:-/tmp}/ultra-upload-list.XXXXXX")"
trap 'rm -f "$TMP_LIST"' EXIT INT TERM

(cd "$PKG_TREE" && find . -type f | sed 's|^\./||' | LC_ALL=C sort) > "$TMP_LIST"
FILE_COUNT="$(wc -l < "$TMP_LIST" | awk '{print $1}')"
[ "$FILE_COUNT" -gt 0 ] || { printf 'upload-pkgs.sh error: no files found under %s\n' "$PKG_TREE" >&2; exit 1; }

printf 'upload-pkgs: mode=%s bucket=%s profile=%s files=%s\n' "$MODE" "$BUCKET" "$PROFILE" "$FILE_COUNT"

if [ "$MODE" = "apply" ] && [ ! -d "$PROXY_DIR" ]; then
  printf 'upload-pkgs: SKIP (sites/ultra-pkg-proxy/ not yet present; package files staged at %s for later upload)\n' "$PKG_TREE"
  MODE="dry-run"
fi

if [ "$MODE" = "apply" ] && ! command -v cf >/dev/null 2>&1; then
  printf 'upload-pkgs: SKIP (cf CLI not installed on this runner; run locally with XDG_CONFIG_HOME="$HOME/.config" cf --profile %s)\n' "$PROFILE"
  MODE="dry-run"
fi

while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  abs="${PKG_TREE}/${rel}"
  ct="$(content_type_for "$rel")"
  cc="$(cache_control_for "$rel")"
  if [ "$MODE" = "dry-run" ]; then
    printf '  [dry-run] XDG_CONFIG_HOME="$HOME/.config" cf r2 object put "%s/%s" --file "%s" --content-type "%s" --cache-control "%s" --profile "%s"\n' \
      "$BUCKET" "$rel" "$abs" "$ct" "$cc" "$PROFILE"
  else
    XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}" \
      cf r2 object put "${BUCKET}/${rel}" \
        --file "$abs" \
        --content-type "$ct" \
        --cache-control "$cc" \
        --profile "$PROFILE"
    printf '  OK   uploaded %s/%s (%s)\n' "$BUCKET" "$rel" "$ct"
  fi
done < "$TMP_LIST"
