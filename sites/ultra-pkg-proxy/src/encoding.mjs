// Path case-escaping (!a <-> A), module/version validation, and semver sorting (RFD0039 §3.1, §4.2).

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SEG_UNESCAPED_RE = /^[a-zA-Z0-9._-]+$/;
const VERSION_TWO_PART_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION_SEMVER_RE =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RELEASE_ASSET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/**
 * Case-escape an unescaped module path for URL / R2 / filesystem keys:
 * uppercase ASCII A-Z becomes '!' + lowercase (e.g. "github.com/Acme/Foo" -> "github.com/!acme/!foo").
 */
export function escapeModulePath(mod) {
  let out = "";
  for (let i = 0; i < mod.length; i++) {
    const ch = mod.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {
      out += "!" + String.fromCharCode(ch + 32);
    } else if (ch === 33) {
      throw new Error("Invalid module path: unexpected '!' in unescaped path");
    } else {
      out += mod[i];
    }
  }
  return out;
}

/**
 * Unescape a case-escaped module path from a request URL.
 * Fail-closed: rejects any raw uppercase ASCII letter, trailing '!', or '!' not followed by a-z.
 */
export function unescapeModulePath(escaped) {
  let out = "";
  for (let i = 0; i < escaped.length; i++) {
    const ch = escaped.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {
      return { ok: false, error: "unescaped uppercase letter in module path (use !<lower>)" };
    }
    if (ch === 33) {
      if (i + 1 >= escaped.length) {
        return { ok: false, error: "dangling '!' escape in module path" };
      }
      const next = escaped.charCodeAt(i + 1);
      if (next < 97 || next > 122) {
        return { ok: false, error: "invalid '!' escape (must precede lowercase a-z)" };
      }
      out += String.fromCharCode(next - 32);
      i++;
    } else {
      out += escaped[i];
    }
  }
  return { ok: true, value: out };
}

/**
 * Validate an escaped module path from the URL and classify it:
 *   - kind: "std" | "first-party" | "third-party"
 *   - escaped: normalized escaped form (for R2 keys)
 *   - unescaped: canonical module identity (e.g. "github.com/Acme/Foo", "ultralang/cf", "std")
 */
export function parseEscapedModule(escaped) {
  if (!escaped || escaped.length > 256 || escaped.includes("\\") || escaped.includes("\0")) {
    return { ok: false, error: "invalid module path length or characters" };
  }
  if (escaped.startsWith("/") || escaped.endsWith("/") || escaped.includes("//")) {
    return { ok: false, error: "invalid slashes in module path" };
  }

  const unesc = unescapeModulePath(escaped);
  if (!unesc.ok) return unesc;
  const mod = unesc.value;

  if (mod === "std") {
    return { ok: true, kind: "std", escaped: "std", unescaped: "std", host: "std", segments: ["std"] };
  }

  const segs = mod.split("/");
  for (const s of segs) {
    if (!s || s === "." || s === ".." || !SEG_UNESCAPED_RE.test(s)) {
      return { ok: false, error: `invalid module path segment '${s}'` };
    }
  }

  // First-party namespace: ultralang/<pkg>
  if (segs[0] === "ultralang") {
    if (segs.length !== 2) {
      return { ok: false, error: "first-party module must be ultralang/<pkg>" };
    }
    if (/[A-Z]/.test(segs[1])) {
      return { ok: false, error: "first-party package name must be lowercase" };
    }
    return {
      ok: true,
      kind: "first-party",
      escaped,
      unescaped: mod,
      host: "ultralang",
      pkg: segs[1],
      segments: segs,
    };
  }

  // Third-party module: <host>/<owner>/<repo>[/...]
  const host = segs[0];
  if (!host.includes(".") || segs.length < 3) {
    return { ok: false, error: "third-party module must be <host>/<owner>/<repo>" };
  }
  // Hostname must be strictly lowercase ASCII labels (no uppercase even via ! escape)
  if (/[A-Z]/.test(host)) {
    return { ok: false, error: "module host must be lowercase ASCII" };
  }
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => !HOST_LABEL_RE.test(l))) {
    return { ok: false, error: `invalid module host '${host}'` };
  }

  return {
    ok: true,
    kind: "third-party",
    escaped,
    unescaped: mod,
    host,
    owner: segs[1],
    repo: segs[2],
    subpath: segs.slice(3).join("/"),
    segments: segs,
  };
}

export function isValidTwoPartVersion(v) {
  return VERSION_TWO_PART_RE.test(v);
}

export function isValidPackageVersion(v) {
  if (!v || v.length > 96) return false;
  return VERSION_TWO_PART_RE.test(v) || VERSION_SEMVER_RE.test(v);
}

export function isValidSha256Hex(h) {
  return SHA256_HEX_RE.test(h);
}

export function isValidReleaseAsset(name) {
  if (!name || name.includes("..") || name.includes("/") || name.includes("\\")) return false;
  return RELEASE_ASSET_RE.test(name);
}

export function parseVersionTuple(v) {
  let m = VERSION_TWO_PART_RE.exec(v);
  if (m) {
    return { major: Number(m[1]), minor: Number(m[2]), patch: 0, pre: "" };
  }
  m = VERSION_SEMVER_RE.exec(v);
  if (m) {
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" };
  }
  return null;
}

export function compareVersions(a, b) {
  const pa = parseVersionTuple(a);
  const pb = parseVersionTuple(b);
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  // Release > pre-release
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre < pb.pre ? -1 : 1;
}

/**
 * Check if a version is a pseudo-version: vX.Y.Z-YYYYMMDDHHMMSS-<12+ hex>
 * Returns the commit hex prefix or null.
 */
export function extractPseudoCommit(v) {
  const m = /-(\d{14})-([0-9a-f]{12,40})$/.exec(v);
  return m ? m[2] : null;
}
