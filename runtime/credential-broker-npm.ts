/**
 * runtime/credential-broker-npm.ts
 *
 * The broker's `npm` routes: which registry a request goes to and what is
 * forwarded. A package of a listed scope goes to the private registry (the
 * route's `upstream`) with the credential; everything else goes to the public
 * registry with none.
 *
 * The decision is made on the very path that is forwarded, so what the broker
 * judged and what the registry receives cannot differ. Only two escapes are
 * understood, both in the leading package name: `%40` for the scope's `@` and
 * `%2f` between scope and name. Every other `%`, and so every double encoding
 * and encoded dot, is refused.
 */

/** Where one npm request goes. */
export interface NpmTarget {
  /** The path to append to the chosen registry. */
  path: string;
  /** True for the private registry, which alone gets the credential. */
  isPrivate: boolean;
}

/** Characters of a package name, version or tarball file, unescaped. */
const SEGMENT = /^[A-Za-z0-9._~!'()*@+-]*$/;
/** `@scope%2fname`, the `@` possibly written `%40`. */
const ENCODED_SCOPED_NAME = /^(?:@|%40)([^%@]+)%2f([^%@]+)$/i;

/** The canonical form of `rawPath`, or null when it must not be forwarded. */
function parseNpmPath(
  rawPath: string,
): { path: string; scope: string | null } | null {
  if (!rawPath.startsWith("/")) return null;
  if (rawPath === "/") return { path: rawPath, scope: null };
  const segments = rawPath.slice(1).split("/");
  let first = segments[0] ?? "";
  let scope: string | null = null;
  const encoded = ENCODED_SCOPED_NAME.exec(first);
  if (encoded) {
    const [, scopeName = "", name = ""] = encoded;
    if (!isNameSegment(scopeName) || !isNameSegment(name)) return null;
    scope = `@${scopeName}`;
    first = `${scope}%2f${name}`;
  } else {
    if (/^%40/i.test(first)) first = `@${first.slice(3)}`;
    if (!isNameSegment(first)) return null;
    if (first.startsWith("@")) scope = first;
  }
  const rest = segments.slice(1);
  const safe = rest.every(
    (seg, i) => isNameSegment(seg) || (seg === "" && i === rest.length - 1),
  );
  return safe ? { path: `/${[first, ...rest].join("/")}`, scope } : null;
}

function isNameSegment(seg: string): boolean {
  return seg !== "" && seg !== "." && seg !== ".." && SEGMENT.test(seg);
}

/**
 * The target of `rawPath` (relative to the route), or null to refuse it. A
 * scope matches only as the whole first segment, case included.
 *
 * npm rewrites a tarball URL's host but keeps its path, so for a private
 * registry that lives under a path the request repeats that path. It is
 * dropped when a listed scope follows, or a tarball (`<name>/-/<file>`), so a
 * lockfile's public tarballs resolve at the public registry.
 *
 * Some registries (GitHub Packages) serve tarballs at `/download/@scope/...`;
 * that form of a listed scope is private too.
 */
export function resolveNpmTarget(
  rawPath: string,
  scopes: readonly string[],
  privateUpstream: string,
): NpmTarget | null {
  const prefix = new URL(privateUpstream).pathname.replace(/\/+$/, "");
  if (prefix && rawPath.startsWith(`${prefix}/`)) {
    const inner = parseNpmPath(rawPath.slice(prefix.length));
    if (inner && (isListed(inner.scope, scopes) || isTarball(inner.path))) {
      return { path: inner.path, isPrivate: isListed(inner.scope, scopes) };
    }
  }
  const parsed = parseNpmPath(rawPath);
  if (!parsed) return null;
  const [, first, second] = parsed.path.split("/");
  return {
    path: parsed.path,
    isPrivate:
      isListed(parsed.scope, scopes) ||
      (first === "download" && isListed(second ?? null, scopes)),
  };
}

function isListed(scope: string | null, scopes: readonly string[]): boolean {
  return scope !== null && scopes.includes(scope);
}

/** `[@scope/]name/-/file.tgz`; a registry's own `/-/` endpoints are not. */
function isTarball(path: string): boolean {
  return /^\/(?:@[^/]+\/)?[^/@-][^/]*\/-\/.+\.tgz$/.test(path);
}

/** The only request headers an npm registry receives from the caller. */
const FORWARDED_HEADERS: readonly string[] = [
  "accept",
  "user-agent",
  "cache-control",
  "pragma",
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
];

/**
 * An allowlist, not the broker's drop list: the public registry must get
 * nothing that could carry a credential.
 */
export function npmRequestHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}
