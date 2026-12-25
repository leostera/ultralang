#!/usr/bin/env bash
set -euo pipefail

# Deploy https://ultra.leostera.dev via the Cloudflare CLI (`cf deploy`).
# Uses XDG_CONFIG_HOME (default: $HOME/.config) so `cf` resolves the OAuth profile
# at $XDG_CONFIG_HOME/cloudflare/config/<profile>.json (no CLOUDFLARE_API_TOKEN).
#
# One-time auth prerequisite on the deploying machine:
#   XDG_CONFIG_HOME="$HOME/.config" cf auth login --profile personal

SITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="${1:-personal}"

export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
export XDG_HOME="${XDG_HOME:-${XDG_CONFIG_HOME}}"

if ! command -v cf >/dev/null 2>&1; then
  printf 'deploy.sh: error: Cloudflare CLI `cf` not found in PATH\n' >&2
  exit 1
fi

PROFILE_FILE="${XDG_CONFIG_HOME}/cloudflare/config/${PROFILE}.json"
if [[ ! -f "${PROFILE_FILE}" ]]; then
  printf 'deploy.sh: error: Cloudflare CLI profile "%s" not found at %s\n' "${PROFILE}" "${PROFILE_FILE}" >&2
  printf '  Authenticate first: XDG_CONFIG_HOME="%s" cf auth login --profile %s\n' "${XDG_CONFIG_HOME}" "${PROFILE}" >&2
  exit 1
fi

cd "${SITE_DIR}"
exec cf deploy . --profile "${PROFILE}"
