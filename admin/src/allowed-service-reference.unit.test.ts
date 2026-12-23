/**
 * admin/src/allowed-service-reference.unit.test.ts
 * Pasted image reference parsing for the allowlist add form (AENV-2.4).
 */

import { describe, expect, it } from "bun:test";
import {
  formatImageReference,
  parseImageReference,
} from "./allowed-service-reference.ts";

describe("parseImageReference", () => {
  it("defaults a bare reference to docker.io", () => {
    expect(parseImageReference("postgres:16")).toEqual({
      ok: true,
      reference: { host: "docker.io", repository: "postgres", tag: "16" },
    });
  });

  it("reads an explicit host and a nested repository", () => {
    expect(parseImageReference("  ghcr.io/example/app/api:1.2  ")).toEqual({
      ok: true,
      reference: {
        host: "ghcr.io",
        repository: "example/app/api",
        tag: "1.2",
      },
    });
  });

  it("treats a first segment without a dot as a Docker Hub namespace", () => {
    expect(parseImageReference("example/app:2")).toEqual({
      ok: true,
      reference: { host: "docker.io", repository: "example/app", tag: "2" },
    });
  });

  it("handles a host with a port and localhost", () => {
    const a = parseImageReference("registry.example.com:5000/app:1");
    expect(a.ok && a.reference.host).toBe("registry.example.com:5000");
    const b = parseImageReference("localhost/app:1");
    expect(b.ok && b.reference.host).toBe("localhost");
  });

  it("normalizes Docker Hub host aliases and a docker:// prefix", () => {
    const r = parseImageReference("docker://index.docker.io/redis:7");
    expect(r).toEqual({
      ok: true,
      reference: { host: "docker.io", repository: "redis", tag: "7" },
    });
  });

  it("rejects empty, tagless, digest-pinned and spaced references", () => {
    for (const bad of ["", "   ", "postgres", "postgres:", "a b:1"]) {
      expect(parseImageReference(bad).ok).toBe(false);
    }
    const pinned = parseImageReference("postgres@sha256:abc");
    expect(pinned.ok).toBe(false);
    if (!pinned.ok) expect(pinned.error).toContain("repository:tag");
  });

  it("formats a reference, omitting the Docker Hub host", () => {
    expect(
      formatImageReference({
        host: "docker.io",
        repository: "redis",
        tag: "7",
      }),
    ).toBe("redis:7");
    expect(
      formatImageReference({ host: "ghcr.io", repository: "o/a", tag: "1" }),
    ).toBe("ghcr.io/o/a:1");
  });
});
