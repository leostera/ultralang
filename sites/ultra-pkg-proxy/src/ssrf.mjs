// SSRF protection, public-host validation, redirect cap, timeout & streaming size cap (RFD0039 §4.4).

export const MAX_REDIRECT_HOPS = 3;
export const ORIGIN_TIMEOUT_MS = 15_000;
export const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MiB

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
  ".lan",
  ".corp",
  ".intranet",
];

/**
 * Detect any IPv4 literal (standard dotted decimal, octal, hex, or 32-bit integer)
 * or IPv6 literal (bracketed or containing ':').
 */
export function isIpLiteralHost(hostname) {
  const h = hostname.toLowerCase();
  if (!h) return true;
  // Bracketed or bare IPv6
  if (h.startsWith("[") || h.endsWith("]") || h.includes(":")) return true;
  // Pure integer (e.g. 2130706433) or hex (0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(h)) return true;
  // Dotted numeric IPv4 (decimal, octal, hex octets)
  const parts = h.split(".");
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    return true;
  }
  return false;
}

/**
 * Validate an upstream origin URL before any network fetch.
 * Enforces HTTPS only, port 443 only, no userinfo, no IP literals,
 * no localhost/.local/.internal/RFC-private/metadata hostnames.
 */
export function validateOriginUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: "malformed origin URL" };
  }

  if (u.protocol !== "https:") {
    return { ok: false, status: 403, error: `blocked non-HTTPS origin scheme '${u.protocol}'` };
  }

  if (u.username || u.password) {
    return { ok: false, status: 403, error: "blocked credentials in origin URL" };
  }

  if (u.port !== "" && u.port !== "443") {
    return { ok: false, status: 403, error: `blocked non-443 origin port '${u.port}'` };
  }

  // Normalize trailing dot (e.g. localhost.)
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || !host.includes(".")) {
    return { ok: false, status: 403, error: `blocked single-label or empty host '${u.hostname}'` };
  }

  if (isIpLiteralHost(host)) {
    return { ok: false, status: 403, error: `blocked IP literal host '${u.hostname}'` };
  }

  if (BLOCKED_EXACT_HOSTS.has(host)) {
    return { ok: false, status: 403, error: `blocked internal host '${host}'` };
  }

  for (const suffix of BLOCKED_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return { ok: false, status: 403, error: `blocked private suffix host '${host}'` };
    }
  }

  // Reject non-ASCII / control chars
  if (!/^[a-z0-9.-]+$/.test(host)) {
    return { ok: false, status: 403, error: `invalid hostname characters '${host}'` };
  }

  return { ok: true, url: u.toString(), host };
}

/**
 * Read a Response body up to `maxBytes`, aborting immediately if exceeded.
 */
export async function readBodyCapped(response, maxBytes) {
  const cl = response.headers.get("content-length");
  if (cl !== null) {
    const parsed = Number(cl);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      return { ok: false, status: 413, error: `upstream body exceeds ${maxBytes} bytes (Content-Length: ${parsed})` };
    }
  }

  if (!response.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return { ok: false, status: 413, error: `upstream body exceeds ${maxBytes} bytes` };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes: out };
}

/**
 * Perform an SSRF-safe HTTPS fetch with manual redirect validation (<= 3 hops),
 * 15s timeout, and streaming byte cap.
 */
export async function safeOriginFetch(
  initialUrl,
  {
    maxRedirects = MAX_REDIRECT_HOPS,
    timeoutMs = ORIGIN_TIMEOUT_MS,
    maxBytes = MAX_COMPRESSED_BYTES,
    headers = {},
    fetchImpl = fetch,
  } = {}
) {
  let currentUrl = initialUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("origin-timeout"), timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const check = validateOriginUrl(currentUrl);
      if (!check.ok) {
        return { ok: false, status: check.status, error: check.error };
      }

      let res;
      try {
        res = await fetchImpl(check.url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": "ultra-pkg-proxy/1.0 (+https://ultra.leostera.dev/pkg)",
            ...headers,
          },
        });
      } catch (err) {
        if (controller.signal.aborted) {
          return { ok: false, status: 504, error: "upstream origin timed out" };
        }
        return { ok: false, status: 502, error: `upstream fetch failed: ${err?.message || String(err)}` };
      }

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        if (!loc) {
          return { ok: false, status: 502, error: `upstream redirect ${res.status} missing Location header` };
        }
        if (hop === maxRedirects) {
          return { ok: false, status: 502, error: `exceeded maximum redirect hops (${maxRedirects})` };
        }
        let nextUrl;
        try {
          nextUrl = new URL(loc, check.url).toString();
        } catch {
          return { ok: false, status: 502, error: "invalid redirect Location URL" };
        }
        const nextCheck = validateOriginUrl(nextUrl);
        if (!nextCheck.ok) {
          return { ok: false, status: 403, error: `blocked redirect target: ${nextCheck.error}` };
        }
        currentUrl = nextCheck.url;
        continue;
      }

      if (res.status === 404 || res.status === 410) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        return { ok: false, status: res.status, negativeCacheable: true, error: `upstream returned ${res.status}` };
      }

      if (res.status < 200 || res.status >= 300) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        return { ok: false, status: 502, error: `upstream returned HTTP ${res.status}` };
      }

      const body = await readBodyCapped(res, maxBytes);
      if (!body.ok) return body;

      return {
        ok: true,
        status: res.status,
        url: check.url,
        bytes: body.bytes,
        contentType: res.headers.get("content-type") || "application/octet-stream",
      };
    }

    return { ok: false, status: 502, error: `exceeded maximum redirect hops (${maxRedirects})` };
  } finally {
    clearTimeout(timer);
  }
}
