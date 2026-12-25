// Upstream origin adapters for GitHub, GitLab, Codeberg, first-party std / ultralang/*, and releases (RFD0039 §4.1-4.2).

import { compareVersions, extractPseudoCommit, isValidPackageVersion, isValidTwoPartVersion } from "./encoding.mjs";
import { safeOriginFetch } from "./ssrf.mjs";

const FIRST_PARTY_OWNER = "leostera";
const FIRST_PARTY_REPO = "ultralang";

const dec = new TextDecoder();

/**
 * Resolve the upstream archive URL for a validated module descriptor + version.
 */
export function resolveArchiveOrigin(mod, version) {
  if (mod.kind === "std") {
    if (!isValidTwoPartVersion(version)) {
      return { ok: false, status: 400, error: "std version must be two-part vMAJOR.MINOR (e.g. v0.91)" };
    }
    return {
      ok: true,
      url: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases/download/${version}/ultralang-std-${version}.tar.gz`,
      origin: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}`,
      commit: "",
    };
  }

  if (mod.kind === "first-party") {
    return {
      ok: true,
      url: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases/download/${version}/ultralang-${mod.pkg}-${version}.tar.gz`,
      origin: `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}`,
      commit: "",
    };
  }

  // Third-party Git hosts
  const pseudoCommit = extractPseudoCommit(version);
  const host = mod.host;
  const owner = mod.owner;
  const repo = mod.repo;

  if (host === "github.com") {
    const url = pseudoCommit
      ? `https://github.com/${owner}/${repo}/archive/${pseudoCommit}.tar.gz`
      : `https://github.com/${owner}/${repo}/archive/refs/tags/${version}.tar.gz`;
    return { ok: true, url, origin: `https://github.com/${owner}/${repo}`, commit: pseudoCommit || "" };
  }

  if (host === "gitlab.com") {
    const ref = pseudoCommit || version;
    const url = `https://gitlab.com/${owner}/${repo}/-/archive/${ref}/${repo}-${ref}.tar.gz`;
    return { ok: true, url, origin: `https://gitlab.com/${owner}/${repo}`, commit: pseudoCommit || "" };
  }

  if (host === "codeberg.org") {
    const ref = pseudoCommit || version;
    const url = `https://codeberg.org/${owner}/${repo}/archive/${ref}.tar.gz`;
    return { ok: true, url, origin: `https://codeberg.org/${owner}/${repo}`, commit: pseudoCommit || "" };
  }

  // Generic HTTPS host (Phase 2 vanity/self-hosted Git archive convention; still SSRF-checked!)
  const ref = pseudoCommit || version;
  return {
    ok: true,
    url: `https://${host}/${owner}/${repo}/archive/${ref}.tar.gz`,
    origin: `https://${host}/${owner}/${repo}`,
    commit: pseudoCommit || "",
  };
}

/**
 * Fetch available version tags from upstream host for `/@v/list` and `/@latest`.
 */
export async function fetchOriginVersionList(mod, { fetchImpl = fetch } = {}) {
  let apiUrl;
  let parser;

  if (mod.kind === "std" || mod.kind === "first-party") {
    apiUrl = `https://api.github.com/repos/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases?per_page=100`;
    parser = (data) =>
      Array.isArray(data)
        ? data
            .filter((r) => !r.draft && typeof r.tag_name === "string")
            .map((r) => r.tag_name)
            .filter((v) => (mod.kind === "std" ? isValidTwoPartVersion(v) : isValidPackageVersion(v)))
        : [];
  } else if (mod.host === "github.com") {
    apiUrl = `https://api.github.com/repos/${mod.owner}/${mod.repo}/tags?per_page=100`;
    parser = (data) =>
      Array.isArray(data)
        ? data.map((t) => t?.name).filter((v) => typeof v === "string" && isValidPackageVersion(v))
        : [];
  } else if (mod.host === "gitlab.com") {
    const proj = encodeURIComponent(`${mod.owner}/${mod.repo}`);
    apiUrl = `https://gitlab.com/api/v4/projects/${proj}/repository/tags?per_page=100`;
    parser = (data) =>
      Array.isArray(data)
        ? data.map((t) => t?.name).filter((v) => typeof v === "string" && isValidPackageVersion(v))
        : [];
  } else if (mod.host === "codeberg.org") {
    apiUrl = `https://codeberg.org/api/v1/repos/${mod.owner}/${mod.repo}/tags?limit=100`;
    parser = (data) =>
      Array.isArray(data)
        ? data.map((t) => t?.name).filter((v) => typeof v === "string" && isValidPackageVersion(v))
        : [];
  } else {
    // Generic host tag list endpoint (SSRF-checked by safeOriginFetch)
    apiUrl = `https://${mod.host}/${mod.owner}/${mod.repo}/@v/list`;
    parser = (text) =>
      String(text)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((v) => isValidPackageVersion(v));
  }

  const res = await safeOriginFetch(apiUrl, {
    maxBytes: 2 * 1024 * 1024,
    headers: { Accept: "application/json, text/plain" },
    fetchImpl,
  });
  if (!res.ok) return res;

  let versions;
  try {
    const text = dec.decode(res.bytes);
    if (mod.kind === "third-party" && mod.host !== "github.com" && mod.host !== "gitlab.com" && mod.host !== "codeberg.org") {
      versions = parser(text);
    } else {
      versions = parser(JSON.parse(text));
    }
  } catch (err) {
    return { ok: false, status: 502, error: `invalid upstream version list: ${err?.message || String(err)}` };
  }

  const unique = Array.from(new Set(versions)).sort(compareVersions);
  return { ok: true, versions: unique };
}

/**
 * Resolve upstream GitHub Release asset URL for `/pkg/releases/<vMAJOR.MINOR>/<asset>`.
 */
export function resolveReleaseAssetUrl(version, asset) {
  return `https://github.com/${FIRST_PARTY_OWNER}/${FIRST_PARTY_REPO}/releases/download/${version}/${asset}`;
}
