/**
 * admin/src/allowed-service-reference.ts
 * Parses a pasted image reference ("postgres:16", "ghcr.io/org/app:1.2")
 * into registry host, repository and tag for the allowlist add form (AENV-2.4).
 * Pure: no registry call. A reference without a tag, or one pinned by digest,
 * is rejected because the allowlist records a tag and resolves its digest.
 */

export interface ParsedImageReference {
  host: string;
  repository: string;
  tag: string;
}

export type ParseImageReferenceResult =
  | { ok: true; reference: ParsedImageReference }
  | { ok: false; error: string };

const DEFAULT_HOST = "docker.io";
const DOCKER_HUB_ALIASES: readonly string[] = [
  "docker.io",
  "index.docker.io",
  "registry-1.docker.io",
];

/** The first segment is a registry host when it looks like one. */
function isHostSegment(segment: string): boolean {
  return (
    segment.includes(".") || segment.includes(":") || segment === "localhost"
  );
}

export function parseImageReference(raw: string): ParseImageReferenceResult {
  const text = raw.trim().replace(/^docker:\/\//, "");
  if (text === "") return { ok: false, error: "Enter an image reference." };
  if (/\s/.test(text)) {
    return { ok: false, error: "An image reference has no spaces." };
  }
  if (text.includes("@")) {
    return {
      ok: false,
      error:
        "Give the image as repository:tag. The digest is resolved for you, not entered.",
    };
  }
  const slash = text.indexOf("/");
  const first = slash === -1 ? "" : text.slice(0, slash);
  const hasHost = first !== "" && isHostSegment(first);
  const rest = hasHost ? text.slice(slash + 1) : text;
  const colon = rest.lastIndexOf(":");
  if (colon === -1 || colon === rest.length - 1) {
    return {
      ok: false,
      error: `"${text}" has no tag. Give it as repository:tag (for example postgres:16).`,
    };
  }
  const repository = rest.slice(0, colon);
  const tag = rest.slice(colon + 1);
  if (repository === "" || repository.startsWith("/") || tag.includes("/")) {
    return { ok: false, error: `"${text}" is not a valid image reference.` };
  }
  const rawHost = hasHost ? first : DEFAULT_HOST;
  const host = DOCKER_HUB_ALIASES.includes(rawHost) ? DEFAULT_HOST : rawHost;
  return { ok: true, reference: { host, repository, tag } };
}

/** The reference as one string, host omitted for Docker Hub. */
export function formatImageReference(r: ParsedImageReference): string {
  const base =
    r.host === DEFAULT_HOST ? r.repository : `${r.host}/${r.repository}`;
  return `${base}:${r.tag}`;
}
