#!/usr/bin/env bash
set -euo pipefail

# Deploy https://ultra.leostera.dev via Wrangler OAuth profile (no CLOUDFLARE_API_TOKEN secret).
# Uses XDG_CONFIG_HOME (default: $HOME/.config) so Wrangler reads
# $XDG_CONFIG_HOME/.wrangler/config/<profile>.toml.
#
# Prerequisites on the deploying machine:
#   1. Ensure no empty legacy $HOME/.wrangler directory shadows $XDG_CONFIG_HOME/.wrangler.
#   2. Authenticate once: XDG_CONFIG_HOME="$HOME/.config" wrangler login --profile personal

SITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="${1:-personal}"

export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
export XDG_HOME="${XDG_HOME:-${XDG_CONFIG_HOME}}"

PROFILE_FILE="${XDG_CONFIG_HOME}/.wrangler/config/${PROFILE}.toml"
if [[ -d "${HOME}/.wrangler" && ! -f "${HOME}/.wrangler/config/${PROFILE}.toml" && -f "${PROFILE_FILE}" ]]; then
  printf 'deploy.sh: warning: legacy %s/.wrangler exists without config/%s.toml and shadows %s in Wrangler.\n' \
    "${HOME}" "${PROFILE}" "${PROFILE_FILE}" >&2
  printf '  Fix: remove/move legacy ~/.wrangler (or symlink ~/.wrangler/config -> %s/.wrangler/config)\n' \
    "${XDG_CONFIG_HOME}" >&2
fi

if [[ ! -f "${PROFILE_FILE}" && ! -f "${HOME}/.wrangler/config/${PROFILE}.toml" ]]; then
  printf 'deploy.sh: error: Wrangler auth profile "%s" not found at %s\n' "${PROFILE}" "${PROFILE_FILE}" >&2
  printf '  Authenticate first: XDG_CONFIG_HOME="%s" wrangler login --profile %s\n' "${XDG_CONFIG_HOME}" "${PROFILE}" >&2
  exit 1
fi

cd "${SITE_DIR}"
exec npx --yes wrangler deploy --profile "${PROFILE}" --config wrangler.jsonc
