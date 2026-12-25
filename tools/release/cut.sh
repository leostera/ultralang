#!/usr/bin/env bash
set -euo pipefail

# UltraLang One-Command Release Cut Runbook (`tools/release/cut.sh`)
# Default mode is --dry-run (read-only; zero git/network/site mutations).
# Pass --apply to execute the full release cut end-to-end (fail-closed at every step).

TAG="v0.89"
MODE="dry-run"
APPLY_METADATA=0
DRY_RUN_SHA=""
REPO="leostera/ultralang"
NOTES_TEXT=""
NOTES_FILE=""
METRICS_OVERRIDE=""
ANCHOR_OVERRIDE=""
ULTRAC_BIN="${ULTRAC_BIN:-$(command -v ultrac 2>/dev/null || true)}"
ULTRA_BIN="${ULTRA_BIN:-$(command -v ultra 2>/dev/null || true)}"

usage() {
  cat <<'EOF'
UltraLang One-Command Release Cut Runbook (tools/release/cut.sh)

Orchestrates an entire major.minor release cut (e.g. v0.89) in 8 fail-closed steps:
  1. Preflight      Clean tree on origin/main, check-source.sh, tag unused, 6/6 CI/Evals/Bench
                    green for HEAD, `ultra tidy --check`, `surfaces.ts --check` vs v0.83.0.
  2. Metrics        Collect candidate metrics + live v0.83.0 worktree anchor on same host;
                    write `evals/release-metrics/<tag>.json` + dual-baseline delta tables.
  3. Surfaces       Run `surfaces.ts --apply` + `--check` (metrics.json, README, installers,
                    manual, ultrac, spec.txt, ultraboot manifest, stage script).
  4. Site build     Run `sites/ultra.leostera.dev/build.sh`, assert zero stale numbers,
                    commit + ff-push release prep to origin/main if updated, wait for 6/6 CI.
  5. Release        Build `std` (+ `ultralang/cf`) packages & print `h1:`/`sha256:` pins,
                    dispatch `release.yml` with inline notes, wait for all jobs green, verify
                    compiler-only release assets (32 base + 14 native OS installers + std/cf mirrors)
                    + SHA256SUMS.txt, tag `<tag>` + push tag, publish GitHub release (`--latest`),
                    and upload `/pkg/*` to R2 (gated on `sites/ultra-pkg-proxy/`).
  6. Site deploy    Deploy via `cf deploy . --profile personal` (sites/ultra.leostera.dev/deploy.sh),
                    verify live `https://ultra.leostera.dev/metrics.json` version & Edition 13 score.
  7. GH metadata    Print `gh repo edit` description/homepage preview (only applied with
                    `--apply-metadata`).
  8. Summary        Print final verification summary (SHA, tag, assets, live site, mode).

Usage:
  tools/release/cut.sh [options]

Options:
  --tag <vMAJOR.MINOR>    Two-part release version tag (default: v0.89; patch tags rejected)
  --dry-run               Read-only preview + preflight checks (DEFAULT; zero mutations)
  --apply                 Execute full release cut (mutates git, GitHub, Cloudflare)
  --apply-metadata        With --apply, also run `gh repo edit` (default: print only)
  --notes <string>        Inline release notes body (required for --apply unless --notes-file)
  --notes-file <path>     Read inline release notes from temp file outside repo
  --metrics <path>        Pre-collected release-metrics.json (optional for preflight/cut)
  --anchor-metrics <path> Pre-collected v0.83.0 anchor JSON (default: evals/release-metrics/v0.83.0.json)
  --sha <40-hex>          With --dry-run only, preview a green ancestor SHA of origin/main
  --ultrac <bin>          Path to verified ultrac binary (or set ULTRAC_BIN)
  --ultra <bin>           Path to verified ultra binary (or set ULTRA_BIN)
  --repo <owner/name>     GitHub repository (default: leostera/ultralang)
  -h, --help              Show this help and exit

Release Notes Style (durable):
  - Write for humans in a narrative voice (short prose, what changed for the user,
    why it matters, concrete examples & numbers; no commit SHAs or CI run IDs).
  - Prefer CLI flags over environment variables in docs and examples
    (e.g. `curl -fsSL https://ultra.leostera.dev/install.sh | sh -s -- --version v0.89`).

Examples:
  # Read-only dry-run against current main (zero network/git mutations)
  tools/release/cut.sh --tag v0.89

  # Full cut when un-frozen
  tools/release/cut.sh --apply --tag v0.89 --ultrac /path/to/S3 --ultra /path/to/ultra \
    --notes-file /tmp/v089-notes.txt
EOF
}

fail() {
  printf 'cut.sh ERROR: %s\n' "$*" >&2
  exit 1
}

step() {
  printf '\n==> [%s/8] %s\n' "$1" "$2"
}

show_cmd() {
  printf '  [dry-run cmd] %s\n' "$*"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag) TAG="${2:-}"; shift 2 ;;
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    --apply-metadata) APPLY_METADATA=1; shift ;;
    --notes) NOTES_TEXT="${2:-}"; shift 2 ;;
    --notes-file) NOTES_FILE="${2:-}"; shift 2 ;;
    --metrics) METRICS_OVERRIDE="${2:-}"; shift 2 ;;
    --anchor-metrics) ANCHOR_OVERRIDE="${2:-}"; shift 2 ;;
    --sha) DRY_RUN_SHA="${2:-}"; shift 2 ;;
    --ultrac) ULTRAC_BIN="${2:-}"; shift 2 ;;
    --ultra) ULTRA_BIN="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument: $1 (run with --help)" ;;
  esac
done

# Strict two-part release versioning policy (2026-12-24): major.minor ONLY, never patch.
if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+$ ]]; then
  fail "invalid --tag '$TAG': release versions must be two-part vMAJOR.MINOR (e.g. v0.89; patch tags forbidden)"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$ROOT"

if [[ -n "$NOTES_FILE" ]]; then
  [[ -f "$NOTES_FILE" ]] || fail "--notes-file not found: $NOTES_FILE"
  NOTES_TEXT="$(cat "$NOTES_FILE")"
fi
if [[ "$MODE" == "apply" && -z "$(printf '%s' "$NOTES_TEXT" | tr -d '[:space:]')" ]]; then
  fail "--apply requires non-empty --notes or --notes-file (release notes are inline, never repo files)"
fi
if [[ -z "$(printf '%s' "$NOTES_TEXT" | tr -d '[:space:]')" ]]; then
  NOTES_TEXT="## UltraLang ${TAG} (dry-run preview)"
fi

ANCHOR_COMMITTED="$ROOT/evals/release-metrics/v0.83.0.json"
[[ -f "$ANCHOR_COMMITTED" ]] || fail "missing anchor baseline: $ANCHOR_COMMITTED"
ANCHOR_PATH="${ANCHOR_OVERRIDE:-$ANCHOR_COMMITTED}"
[[ -f "$ANCHOR_PATH" ]] || fail "missing --anchor-metrics file: $ANCHOR_PATH"

REQUIRED_CHECKS=(
  "Pure Ultra (macos-arm64)"
  "Pure Ultra (linux-x86_64)"
  "Pure Ultra (linux-arm64)"
  "Token Regression Gate (o200k_base)"
  "Canonical Agent Token Tasks (native)"
  "Language-Index Edition 13 (linux-x86_64)"
)

verify_ci_green() {
  local sha="$1"
  local raw
  raw="$(gh api "repos/${REPO}/commits/${sha}/check-runs?per_page=100")" || fail "gh api check-runs failed for $sha"
  local missing=0
  for name in "${REQUIRED_CHECKS[@]}"; do
    local st
    st="$(printf '%s' "$raw" | jq -r --arg n "$name" '[.check_runs[] | select(.name == $n)] | sort_by(.id) | last | "\(.status // "missing"):\(.conclusion // "missing")"')"
    if [[ "$st" != "completed:success" ]]; then
      printf '  FAIL check %s = %s (sha=%s)\n' "$name" "$st" "${sha:0:7}" >&2
      missing=1
    else
      printf '  OK   check %s = completed:success\n' "$name"
    fi
  done
  [[ "$missing" -eq 0 ]] || fail "required CI/Evals/Benchmark checks are not all green for $sha"
}

verify_no_stale_html() {
  local site="$ROOT/sites/ultra.leostera.dev"
  for bad in "23.43 ms" "97,292 req/s" "435+" "UltraGrep</dt>" "29.20 ms" "764,121" "378.42 ms"; do
    if grep -q "$bad" "$site/index.html" "$site/benchmark/index.html" "$site/assets/measure.js"; then
      fail "stale string '$bad' found in generated site"
    fi
  done
  if grep -q "c84c86e" "$site/index.html" "$site/assets/measure.js"; then
    fail "stale commit 'c84c86e' found in index.html or measure.js"
  fi
  cmp -s "$site/benchmark/index.html" "$site/benchmarks/index.html" || fail "benchmark/index.html != benchmarks/index.html"
  grep -q "/metrics.json" "$site/index.html" || fail "index.html missing /metrics.json reference"
  grep -q "/metrics.json" "$site/benchmark/index.html" || fail "benchmark/index.html missing /metrics.json reference"
}

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/ultra-cut-${TAG}.XXXXXX")"
trap 'rm -rf "$WORK_TMP"' EXIT

printf 'UltraLang cut runbook: mode=%s tag=%s repo=%s\n' "$MODE" "$TAG" "$REPO"

# ==============================================================================
# Step 1: Preflight
# ==============================================================================
step 1 "Preflight (clean tree on origin/main, 6/6 CI/Evals/Bench green, tidy, surfaces --check)"

if [[ -n "$(git status --porcelain)" ]]; then
  fail "working tree is dirty; commit or stash changes before cutting $TAG"
fi
printf '  OK   working tree clean\n'

if [[ -n "$DRY_RUN_SHA" ]]; then
  if [[ "$MODE" != "dry-run" ]]; then
    fail "--sha is only allowed with --dry-run (--apply always cuts exact HEAD == origin/main)"
  fi
  if [[ ! "$DRY_RUN_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    fail "invalid --sha '$DRY_RUN_SHA' (expected 40-char lowercase hex commit SHA)"
  fi
fi

git fetch origin main --tags >/dev/null 2>&1 || fail "git fetch origin main --tags failed"
HEAD_SHA="$(git rev-parse HEAD)"
ORIGIN_MAIN_SHA="$(git rev-parse origin/main)"
if [[ -n "$DRY_RUN_SHA" ]]; then
  git merge-base --is-ancestor "$DRY_RUN_SHA" origin/main || fail "--sha $DRY_RUN_SHA is not an ancestor of origin/main"
  HEAD_SHA="$DRY_RUN_SHA"
  printf '  OK   dry-run --sha %s is an ancestor of origin/main (%s)\n' "${HEAD_SHA:0:7}" "${ORIGIN_MAIN_SHA:0:7}"
elif [[ "$HEAD_SHA" != "$ORIGIN_MAIN_SHA" ]]; then
  fail "HEAD ($HEAD_SHA) != origin/main ($ORIGIN_MAIN_SHA); fast-forward to origin/main first"
else
  printf '  OK   HEAD == origin/main (%s)\n' "${HEAD_SHA:0:7}"
fi

if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  fail "tag ${TAG} already exists locally (immutable release history)"
fi
if [[ -n "$(git ls-remote --tags origin "refs/tags/${TAG}")" ]]; then
  fail "tag ${TAG} already exists on origin (immutable release history)"
fi
printf '  OK   tag %s does not exist locally or on origin\n' "$TAG"

sh "$ROOT/tools/ultraboot/ci/check-source.sh"

verify_ci_green "$HEAD_SHA"

if [[ -n "$ULTRA_BIN" && -x "$ULTRA_BIN" ]]; then
  printf '  RUN  %s tidy --check lib examples tests\n' "$ULTRA_BIN"
  "$ULTRA_BIN" tidy --check lib examples tests || fail "ultra tidy --check reported formatting/tidy drift"
  printf '  OK   ultra tidy --check passed\n'
elif [[ "$MODE" == "apply" ]]; then
  fail "--apply requires --ultra <bin> (or ULTRA_BIN) to run 'ultra tidy --check'"
else
  show_cmd "ultra tidy --check lib examples tests   # (provide --ultra <bin> to run during dry-run)"
fi

if [[ -n "$METRICS_OVERRIDE" ]]; then
  [[ -f "$METRICS_OVERRIDE" ]] || fail "--metrics not found: $METRICS_OVERRIDE"
  bun "$ROOT/tools/release/surfaces.ts" --check --version "$TAG" --metrics "$METRICS_OVERRIDE" --anchor "$ANCHOR_PATH"
elif [[ -f "$ROOT/sites/ultra.leostera.dev/metrics.json" ]]; then
  printf '  NOTE checking surfaces.ts --check requires a ReleaseMetrics JSON (--metrics); site metrics.json present (%s)\n' \
    "$(jq -r '"\(.version) @ \(.short_commit) score=\(.bench_index.score)"' "$ROOT/sites/ultra.leostera.dev/metrics.json")"
  show_cmd "bun tools/release/surfaces.ts --check --version $TAG --metrics <release-metrics.json> --anchor $ANCHOR_PATH"
else
  show_cmd "bun tools/release/surfaces.ts --check --version $TAG --metrics <release-metrics.json> --anchor $ANCHOR_PATH"
fi

# ==============================================================================
# Step 2: Collect candidate metrics + v0.83.0 anchor
# ==============================================================================
step 2 "Collect candidate metrics + live v0.83.0 anchor -> evals/release-metrics/${TAG}.json"

BASELINE_OUT="$ROOT/evals/release-metrics/${TAG}.json"
LIVE_ANCHOR_JSON="$WORK_TMP/release-metrics-v0.83.0.json"
DELTA_TABLES_MD="$WORK_TMP/metrics-tables.md"

if [[ "$MODE" == "dry-run" ]]; then
  show_cmd "bun tools/release/metrics.ts collect --ultrac <S3-ultrac> --ultra <S3-ultra> --tag $TAG --git-commit $HEAD_SHA --out evals/release-metrics/${TAG}.json"
  show_cmd "bun tools/release/metrics.ts collect-anchor --tag v0.83.0 --verify-deterministic evals/release-metrics/v0.83.0.json --out \$TMP/release-metrics-v0.83.0.json"
  show_cmd "bun tools/release/metrics.ts diff --current evals/release-metrics/${TAG}.json --anchor \$TMP/release-metrics-v0.83.0.json --baselines-dir evals/release-metrics --current-label $TAG --out \$TMP/metrics-tables.md"
else
  if [[ -n "$METRICS_OVERRIDE" ]]; then
    cp "$METRICS_OVERRIDE" "$BASELINE_OUT"
  else
    [[ -n "$ULTRAC_BIN" && -x "$ULTRAC_BIN" ]] || fail "--apply requires --ultrac <bin> (or --metrics <json>)"
    [[ -n "$ULTRA_BIN" && -x "$ULTRA_BIN" ]] || fail "--apply requires --ultra <bin> (or --metrics <json>)"
    bun "$ROOT/tools/release/metrics.ts" collect \
      --ultrac "$ULTRAC_BIN" \
      --ultra "$ULTRA_BIN" \
      --tag "$TAG" \
      --git-commit "$HEAD_SHA" \
      --ci \
      --out "$BASELINE_OUT"
  fi
  if [[ -n "$ANCHOR_OVERRIDE" ]]; then
    cp "$ANCHOR_OVERRIDE" "$LIVE_ANCHOR_JSON"
  else
    bun "$ROOT/tools/release/metrics.ts" collect-anchor \
      --tag v0.83.0 \
      --verify-deterministic "$ANCHOR_COMMITTED" \
      --out "$LIVE_ANCHOR_JSON"
  fi
  bun "$ROOT/tools/release/metrics.ts" diff \
    --current "$BASELINE_OUT" \
    --anchor "$LIVE_ANCHOR_JSON" \
    --baselines-dir "$ROOT/evals/release-metrics" \
    --current-label "$TAG" \
    --out "$DELTA_TABLES_MD"
fi

# ==============================================================================
# Step 3: Surfaces --apply + --check
# ==============================================================================
step 3 "Render & verify all surfaces (surfaces.ts --apply + --check)"

if [[ "$MODE" == "dry-run" ]]; then
  if [[ -n "$METRICS_OVERRIDE" ]]; then
    bun "$ROOT/tools/release/surfaces.ts" --dry-run --version "$TAG" --metrics "$METRICS_OVERRIDE" --anchor "$ANCHOR_PATH"
  else
    show_cmd "bun tools/release/surfaces.ts --apply --version $TAG --metrics evals/release-metrics/${TAG}.json --anchor \$TMP/release-metrics-v0.83.0.json"
    show_cmd "bun tools/release/surfaces.ts --check --version $TAG --metrics evals/release-metrics/${TAG}.json --anchor \$TMP/release-metrics-v0.83.0.json"
  fi
else
  bun "$ROOT/tools/release/surfaces.ts" --apply --version "$TAG" --metrics "$BASELINE_OUT" --anchor "$LIVE_ANCHOR_JSON"
  bun "$ROOT/tools/release/surfaces.ts" --check --version "$TAG" --metrics "$BASELINE_OUT" --anchor "$LIVE_ANCHOR_JSON"
fi

# ==============================================================================
# Step 4: Build site & verify zero stale numbers
# ==============================================================================
step 4 "Build site (sites/ultra.leostera.dev/build.sh), verify zero stale numbers, commit & push prep"

RELEASE_SHA="$HEAD_SHA"
if [[ "$MODE" == "dry-run" ]]; then
  show_cmd "ULTRAC_BIN=<S3-ultrac> bash sites/ultra.leostera.dev/build.sh"
  verify_no_stale_html
  printf '  OK   current checked-in site HTML has zero stale headline numbers\n'
  show_cmd "git add evals/release-metrics/${TAG}.json README.md sites/ultra.leostera.dev/metrics.json sites/ultra.leostera.dev/{index.html,benchmark/index.html,benchmarks/index.html,install.sh,install.ps1} lib/cli/manual.ultra examples/ultrac/main.ultra tests/native_cli/fixtures/spec.txt tools/ultraboot/release.ultra tools/ultraboot/ci/stage-release-assets.sh && git commit -m \"chore(release): prepare ${TAG} baseline metrics and surfaces\" && git push origin HEAD:main"
else
  [[ -n "$ULTRAC_BIN" && -x "$ULTRAC_BIN" ]] || fail "--apply requires --ultrac <bin> to build site"
  ULTRAC_BIN="$ULTRAC_BIN" bash "$ROOT/sites/ultra.leostera.dev/build.sh"
  verify_no_stale_html
  if [[ -n "$(git status --porcelain)" ]]; then
    git add \
      "evals/release-metrics/${TAG}.json" \
      README.md \
      sites/ultra.leostera.dev/metrics.json \
      sites/ultra.leostera.dev/index.html \
      sites/ultra.leostera.dev/benchmark/index.html \
      sites/ultra.leostera.dev/benchmarks/index.html \
      sites/ultra.leostera.dev/install.sh \
      sites/ultra.leostera.dev/install.ps1 \
      lib/cli/manual.ultra \
      examples/ultrac/main.ultra \
      tests/native_cli/fixtures/spec.txt \
      tools/ultraboot/release.ultra \
      tools/ultraboot/ci/stage-release-assets.sh
    git commit -m "chore(release): prepare ${TAG} baseline metrics and surfaces"
    sh "$ROOT/tools/ultraboot/ci/check-source.sh"
    git push origin HEAD:main
    RELEASE_SHA="$(git rev-parse HEAD)"
    printf '  WAIT waiting for 6/6 green CI/Evals/Benchmark on %s...\n' "${RELEASE_SHA:0:7}"
    for _ in $(seq 1 30); do
      sleep 25
      if verify_ci_green "$RELEASE_SHA" 2>/dev/null; then break; fi
    done
    verify_ci_green "$RELEASE_SHA"
  fi
fi

# ==============================================================================
# Step 5: Build std/cf packages, tag, dispatch release.yml, verify & publish
# ==============================================================================
step 5 "Build std/cf packages, tag ${TAG}, dispatch release.yml (compiler-only + mirrors), publish & verify"

PKGS_DIR="$WORK_TMP/pkgs"
node "$ROOT/tools/release/build-pkgs.mjs" \
  --version "$TAG" \
  --commit "$RELEASE_SHA" \
  --out "$PKGS_DIR"

if [[ "$MODE" == "dry-run" ]]; then
  sh "$ROOT/tools/release/upload-pkgs.sh" --pkg-dir "$PKGS_DIR" --root "$ROOT" --profile personal --dry-run
  show_cmd "gh workflow run release.yml --repo $REPO -f candidate_sha=$RELEASE_SHA -f release_tag=$TAG -f dry_run=true -f \"release_notes=<inline notes>\""
  show_cmd "gh run watch <run_id> --repo $REPO --exit-status"
  show_cmd "gh run download <run_id> --repo $REPO -n release-assets-${RELEASE_SHA} -D \$TMP/assets && gh run download <run_id> --repo $REPO -n release-notes-${RELEASE_SHA} -D \$TMP/notes"
  show_cmd "(cd \$TMP/assets && shasum -a 256 -c SHA256SUMS.txt)  # assert compiler-only assets (32 base + 14 native installers + std/cf mirrors), manifest release_version==$TAG"
  show_cmd "git tag -a $TAG $RELEASE_SHA -m \"UltraLang $TAG\" && git push origin refs/tags/$TAG"
  show_cmd "gh release create $TAG \$TMP/assets/* --repo $REPO --title \"UltraLang $TAG\" --notes-file \$TMP/notes/release-notes.md --latest"
  show_cmd "sh tools/release/upload-pkgs.sh --pkg-dir \$TMP/pkgs --profile personal --apply  # gated on sites/ultra-pkg-proxy/"
  show_cmd "Verify: gh release view $TAG reports exact staged asset count & isLatest=true; v0.88.2 isLatest=false"
else
  gh workflow run release.yml --repo "$REPO" \
    -f candidate_sha="$RELEASE_SHA" \
    -f release_tag="$TAG" \
    -f dry_run=true \
    -f "release_notes=$NOTES_TEXT"
  sleep 10
  RUN_ID="$(gh run list --repo "$REPO" --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
  [[ -n "$RUN_ID" ]] || fail "could not locate dispatched release.yml run"
  printf '  WAIT release.yml run %s...\n' "$RUN_ID"
  gh run watch "$RUN_ID" --repo "$REPO" --exit-status || fail "release.yml run $RUN_ID failed"

  ASSETS_DIR="$WORK_TMP/assets"
  NOTES_DL_DIR="$WORK_TMP/notes"
  mkdir -p "$ASSETS_DIR" "$NOTES_DL_DIR"
  gh run download "$RUN_ID" --repo "$REPO" -n "release-assets-${RELEASE_SHA}" -D "$ASSETS_DIR"
  gh run download "$RUN_ID" --repo "$REPO" -n "release-notes-${RELEASE_SHA}" -D "$NOTES_DL_DIR"

  ASSET_COUNT="$(find "$ASSETS_DIR" -maxdepth 1 -type f | wc -l | tr -d ' ')"
  SUM_LINES="$(wc -l < "$ASSETS_DIR/SHA256SUMS.txt" | tr -d ' ')"
  EXPECTED_ASSETS=$((SUM_LINES + 1))
  [[ "$ASSET_COUNT" -ge 48 && "$ASSET_COUNT" -eq "$EXPECTED_ASSETS" ]] || fail "expected >=48 staged release assets matching SHA256SUMS.txt ($EXPECTED_ASSETS), found $ASSET_COUNT"
  (cd "$ASSETS_DIR" && (command -v sha256sum >/dev/null && sha256sum -c SHA256SUMS.txt || shasum -a 256 -c SHA256SUMS.txt))
  MAN_VER="$(jq -r '.release_version // ""' "$ASSETS_DIR/manifest.json")"
  [[ "$MAN_VER" == "$TAG" ]] || fail "manifest.json release_version='$MAN_VER' != expected '$TAG'"

  git tag -a "$TAG" "$RELEASE_SHA" -m "UltraLang $TAG"
  git push origin "refs/tags/$TAG"
  gh release create "$TAG" "$ASSETS_DIR"/* \
    --repo "$REPO" \
    --title "UltraLang $TAG" \
    --notes-file "$NOTES_DL_DIR/release-notes.md" \
    --latest

  sh "$ROOT/tools/release/upload-pkgs.sh" --pkg-dir "$PKGS_DIR" --root "$ROOT" --profile personal --apply

  PUB_COUNT="$(gh release view "$TAG" --repo "$REPO" --json assets --jq '.assets | length')"
  [[ "$PUB_COUNT" -eq "$ASSET_COUNT" ]] || fail "published release $TAG has $PUB_COUNT assets (expected $ASSET_COUNT)"
  NEW_LATEST="$(gh release view "$TAG" --repo "$REPO" --json isLatest --jq '.isLatest')"
  [[ "$NEW_LATEST" == "true" ]] || fail "published release $TAG isLatest=$NEW_LATEST (expected true)"
  OLD_LATEST="$(gh release view v0.88.2 --repo "$REPO" --json isLatest --jq '.isLatest')"
  [[ "$OLD_LATEST" == "false" ]] || fail "v0.88.2 is still marked Latest!"
  printf '  OK   published %s (%s compiler-only assets + std/cf mirrors, isLatest=true, v0.88.2 isLatest=false)\n' "$TAG" "$PUB_COUNT"
fi

# ==============================================================================
# Step 6: Deploy site & verify live /metrics.json
# ==============================================================================
step 6 "Deploy site (cf deploy --profile personal) & verify live https://ultra.leostera.dev/metrics.json"

if [[ "$MODE" == "dry-run" ]]; then
  show_cmd "XDG_CONFIG_HOME=\"\$HOME/.config\" bash sites/ultra.leostera.dev/deploy.sh personal"
  show_cmd "curl -fsSL https://ultra.leostera.dev/metrics.json | jq -e '.version == \"$TAG\"'"
else
  XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}" bash "$ROOT/sites/ultra.leostera.dev/deploy.sh" personal
  LIVE_JSON="$(curl -fsSL "https://ultra.leostera.dev/metrics.json")"
  LIVE_VER="$(printf '%s' "$LIVE_JSON" | jq -r '.version // ""')"
  LIVE_SCORE="$(printf '%s' "$LIVE_JSON" | jq -r '.bench_index.score // ""')"
  EXP_SCORE="$(jq -r '.bench_index.score' "$BASELINE_OUT")"
  [[ "$LIVE_VER" == "$TAG" ]] || fail "live /metrics.json version='$LIVE_VER' != '$TAG'"
  [[ "$LIVE_SCORE" == "$EXP_SCORE" ]] || fail "live /metrics.json score='$LIVE_SCORE' != '$EXP_SCORE'"
  printf '  OK   live https://ultra.leostera.dev/metrics.json version=%s score=%s\n' "$LIVE_VER" "$LIVE_SCORE"
fi

# ==============================================================================
# Step 7: GitHub repo metadata preview / optional apply
# ==============================================================================
step 7 "GitHub repository metadata (description / homepage)"

META_DESC="Agent-native, live-modifiable, model-checkable language for CPU/GPU/MCU"
META_HOME="https://ultra.leostera.dev"
META_CMD="gh repo edit ${REPO} --homepage \"${META_HOME}\" --description \"${META_DESC}\""
if [[ "$MODE" == "apply" && "$APPLY_METADATA" -eq 1 ]]; then
  gh repo edit "$REPO" --homepage "$META_HOME" --description "$META_DESC"
  printf '  OK   applied GitHub repo metadata\n'
else
  printf '  [preview only — pass --apply --apply-metadata to run]\n'
  printf '  %s\n' "$META_CMD"
fi

# ==============================================================================
# Step 8: Final verification summary
# ==============================================================================
step 8 "Final verification summary"

printf '  mode:             %s\n' "$MODE"
printf '  tag:              %s\n' "$TAG"
printf '  release_sha:      %s\n' "$RELEASE_SHA"
printf '  anchor_baseline:  %s\n' "$ANCHOR_PATH"
printf '  site_url:         https://ultra.leostera.dev\n'
printf '  release_url:      https://github.com/%s/releases/tag/%s\n' "$REPO" "$TAG"
printf '  metadata_applied: %s\n' "$([[ "$MODE" == "apply" && "$APPLY_METADATA" -eq 1 ]] && echo true || echo false)"
if [[ "$MODE" == "dry-run" ]]; then
  printf '  status:           DRY-RUN PASS (zero git/GitHub/Cloudflare mutations performed)\n'
else
  printf '  status:           RELEASE %s PUBLISHED & VERIFIED (compiler-only assets + std/cf mirrors + live site)\n' "$TAG"
fi
