/**
 * admin/e2e/real/fake-registry.preload.ts
 *
 * Bun preload for the real admin process only: answers the Docker Hub token
 * and manifest requests the registry client makes with a fixed digest, so
 * owner journeys that register an image or an allowed service run without
 * network access. Every other request goes to the original fetch.
 */

import { FAKE_DIGEST } from "./constants.ts";

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  if (url.hostname === "auth.docker.io") {
    return Response.json({ token: "e2e-fake-token" });
  }
  if (
    url.hostname === "registry-1.docker.io" &&
    url.pathname.includes("/manifests/")
  ) {
    return new Response("{}", {
      status: 200,
      headers: { "docker-content-digest": FAKE_DIGEST },
    });
  }
  return realFetch(input, init);
}) as typeof fetch;
