/**
 * admin/src/mcp-oauth-ssrf.ts
 * SSRF guard for the outbound fetches the MCP OAuth flow makes to
 * user-supplied URLs (protected-resource probe, metadata discovery, token
 * endpoint).
 *
 * Rules: https only, no userinfo in the URL, and every address the host
 * resolves to must be public. Private, loopback, link-local (which covers the
 * 169.254.169.254 cloud-metadata address), CGNAT, multicast, reserved and
 * documentation ranges are blocked for IPv4 and IPv6, and IPv6 forms that
 * embed an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64, 6to4) are
 * judged by the embedded address. Redirects are followed manually so each hop
 * is re-checked, with a hop cap.
 *
 * Accepted gap: the check resolves the host, then fetch() resolves it again
 * (DNS rebinding window). Pinning the address would need a custom TLS
 * connector; the hop re-check and short timeout bound the exposure.
 *
 * Errors name the rule that failed, never the URL (a URL can carry a code or
 * token in its query string).
 */

import { lookup } from "node:dns/promises";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Resolves a hostname to every address it maps to (A and AAAA). */
export type DnsResolver = (hostname: string) => Promise<string[]>;

export interface SafeFetchDeps {
  fetch: typeof fetch;
  resolve: DnsResolver;
  /** Redirect hops allowed before giving up. Default 5. */
  maxRedirects?: number;
  /** Per-request timeout in ms. Default 10 000. */
  timeoutMs?: number;
}

/** Raised when a URL or redirect target fails the SSRF rules. */
export class McpOAuthSsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOAuthSsrfError";
  }
}

/** Production resolver: every address from the system resolver. */
export const systemDnsResolver: DnsResolver = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
};

// ─── Address classification ───────────────────────────────────────────────────

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Expands an IPv6 address to 8 16-bit groups; null when malformed. */
function parseIpv6(raw: string): number[] | null {
  let ip = raw;
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  if (!ip.includes(":")) return null;

  // A trailing dotted IPv4 takes the last two groups.
  let tail: number[] = [];
  const lastColon = ip.lastIndexOf(":");
  const maybeV4 = ip.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIpv4(maybeV4);
    if (!v4) return null;
    tail = [
      ((v4[0] as number) << 8) | (v4[1] as number),
      ((v4[2] as number) << 8) | (v4[3] as number),
    ];
    // Drop the IPv4 part; keep a "::" but strip a lone trailing ":".
    ip = ip.slice(0, lastColon + 1);
    if (!ip.endsWith("::")) ip = ip.slice(0, -1);
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const groups: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(Number.parseInt(g, 16));
    }
    return groups;
  };
  const head = toGroups(halves[0] as string);
  if (!head) return null;
  const total = 8 - tail.length;
  if (halves.length === 1) {
    if (head.length !== total) return null;
    return [...head, ...tail];
  }
  const rest = toGroups(halves[1] as string);
  if (!rest) return null;
  const missing = total - head.length - rest.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...rest, ...tail];
}

function ipv4Blocked([a, b, c]: number[]): boolean {
  if (a === undefined || b === undefined || c === undefined) return true;
  return (
    a === 0 || // "this network"
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT (incl. 100.100.100.200 metadata)
    (a === 169 && b === 254) || // link-local (incl. 169.254.169.254 metadata)
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

function embeddedV4(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function ipv6Blocked(g: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const firstFiveZero =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // ::ffff:a.b.c.d (IPv4-mapped): judge the embedded address.
  if (firstFiveZero && g5 === 0xffff) return ipv4Blocked(embeddedV4(g6, g7));
  // ::/96 — unspecified, loopback and deprecated IPv4-compatible.
  if (firstFiveZero && g5 === 0) return true;
  // 64:ff9b::/96 NAT64: judge the embedded address.
  if (
    g0 === 0x64 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  )
    return ipv4Blocked(embeddedV4(g6, g7));
  // 64:ff9b:1::/48 local-use NAT64 (RFC 8215): never a public destination.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  // 2002::/16 6to4: the IPv4 address is in groups 1-2.
  if (g0 === 0x2002) return ipv4Blocked(embeddedV4(g1, g2));
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (incl. fd00:ec2::254)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x2001 && g1 === 0) return true; // Teredo
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard
  return false;
}

/**
 * True when an IP address must not be fetched. An unparseable address is
 * treated as blocked (fail closed).
 */
export function isBlockedAddress(ip: string): boolean {
  const v4 = parseIpv4(ip);
  if (v4) return ipv4Blocked(v4);
  const v6 = parseIpv6(ip);
  if (v6) return ipv6Blocked(v6);
  return true;
}

// ─── URL checks ───────────────────────────────────────────────────────────────

function isLocalName(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost");
}

/**
 * Parses and checks a URL against the SSRF rules, resolving its host.
 * Returns the parsed URL; throws McpOAuthSsrfError otherwise.
 */
export async function assertSafeUrl(
  raw: string | URL,
  resolve: DnsResolver,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new McpOAuthSsrfError("URL is not valid");
  }
  if (url.protocol !== "https:") {
    throw new McpOAuthSsrfError("URL must use https");
  }
  if (url.username || url.password) {
    throw new McpOAuthSsrfError("URL must not carry credentials");
  }
  const host = url.hostname;
  if (!host) throw new McpOAuthSsrfError("URL has no host");
  if (isLocalName(host)) {
    throw new McpOAuthSsrfError("URL host is not allowed");
  }
  const literal =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (parseIpv4(literal) || parseIpv6(literal)) {
    if (isBlockedAddress(literal)) {
      throw new McpOAuthSsrfError("URL host is a blocked address");
    }
    return url;
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new McpOAuthSsrfError("URL host did not resolve");
  }
  if (addresses.length === 0) {
    throw new McpOAuthSsrfError("URL host did not resolve");
  }
  if (addresses.some((a) => isBlockedAddress(a))) {
    throw new McpOAuthSsrfError("URL host resolves to a blocked address");
  }
  return url;
}

// ─── Fetch ────────────────────────────────────────────────────────────────────

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * fetch() with the SSRF rules applied to the URL and to every redirect hop.
 * Redirects are followed manually up to `maxRedirects`; 301/302/303 turn a
 * non-GET into a bodiless GET, 307/308 keep method and body. A cross-origin
 * hop drops the Authorization header, and a cross-origin hop that would still
 * carry a body is refused. `maxRedirects: 0` refuses every redirect.
 */
export async function safeFetch(
  url: string | URL,
  init: RequestInit,
  deps: SafeFetchDeps,
): Promise<Response> {
  const maxRedirects = deps.maxRedirects ?? 5;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  let current = await assertSafeUrl(url, deps.resolve);
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);

  for (let hop = 0; ; hop++) {
    const res = await deps.fetch(current.href, {
      ...init,
      method,
      headers,
      body,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;

    if (hop >= maxRedirects) {
      throw new McpOAuthSsrfError(
        maxRedirects === 0 ? "redirects are not allowed" : "too many redirects",
      );
    }
    const location = res.headers.get("location");
    if (!location) {
      throw new McpOAuthSsrfError("redirect without a location");
    }
    let target: URL;
    try {
      target = new URL(location, current);
    } catch {
      throw new McpOAuthSsrfError("redirect location is not valid");
    }
    const next = await assertSafeUrl(target, deps.resolve);
    if (
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) &&
        method !== "GET" &&
        method !== "HEAD")
    ) {
      method = "GET";
      body = undefined;
      headers.delete("content-type");
    }
    if (next.origin !== current.origin) {
      // A 307/308 keeps the body; never re-send it to another origin (it may
      // hold credentials such as a client secret or refresh token).
      if (body != null) {
        throw new McpOAuthSsrfError(
          "refusing to forward a request body to another origin",
        );
      }
      headers.delete("authorization");
    }
    current = next;
  }
}
