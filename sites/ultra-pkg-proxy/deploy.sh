#!/usr/bin/env bash
# Deploy sites/ultra-pkg-proxy via Cloudflare CLI OAuth profile (never CLOUDFLARE_API_TOKEN).
#
# Usage:
#   bash sites/ultra-pkg-proxy/deploy.sh [--profile personal] [--mode production|staging] [--dry-run]

set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="personal"
MODE="production"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --mode)    MODE="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      echo "Usage: bash sites/ultra-pkg-proxy/deploy.sh [--profile personal] [--mode production|staging] [--dry-run]"
      exit 0
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  production|staging) ;;
  *) echo "error: invalid --mode '$MODE' (expected production or staging)" >&2; exit 2 ;;
esac

cd "$DIR"
node "$DIR/build.mjs" --mode "$MODE"
ARGS=(deploy --prebuilt --profile "$PROFILE" --mode "$MODE")
if [[ "$DRY_RUN" -eq 1 ]]; then
  ARGS+=(--dry-run)
fi
exec env XDG_CONFIG_HOME="$HOME/.config" cf "${ARGS[@]}"
