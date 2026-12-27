/**
 * admin/src/github-app-checks.fixtures.ts
 * A recorded GitHub client for the GitHub App check tests: answers the four
 * endpoints the check reads and records every request. No test using it
 * touches the network.
 */

import { generateKeyPairSync } from "node:crypto";

export interface RecordedInstallation {
  id: number;
  account: string;
  accountType?: "Organization" | "User";
  suspended?: boolean;
  /** Full names ("owner/name") the installation reaches. */
  repositories: string[];
}

export interface RecordedGithubOptions {
  permissions?: Record<string, string>;
  installations?: RecordedInstallation[];
  /** Non-200 status for GET /app. */
  appStatus?: number;
  /** Non-200 status for GET /app/installations. */
  installationsStatus?: number;
  /** Installation ids whose repository listing fails with a 502. */
  failingRepositoryListings?: number[];
  /** Every request fails as if GitHub could not be reached. */
  outage?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

export interface RecordedGithub {
  fetchFn: typeof fetch;
  requests: RecordedRequest[];
}

export const FULL_APP_PERMISSIONS: Record<string, string> = {
  metadata: "read",
  contents: "write",
  pull_requests: "write",
  actions: "read",
};

/** A throwaway RSA key, generated per run so none is committed. */
export function generateAppPrivateKey(): string {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
}

export function recordedInstallationToken(installationId: number): string {
  return `recorded-installation-token-${installationId}`;
}

export function recordedGithub(
  opts: RecordedGithubOptions = {},
): RecordedGithub {
  const installations = opts.installations ?? [];
  const requests: RecordedRequest[] = [];
  const failure = (status: number) =>
    Response.json({ message: "recorded failure" }, { status });

  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const authorization = new Headers(init?.headers).get("Authorization");
    requests.push({
      method,
      path: url.pathname,
      authorization,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (opts.outage) throw new TypeError("recorded outage");

    if (method === "GET" && url.pathname === "/app") {
      if (opts.appStatus) return failure(opts.appStatus);
      return Response.json({
        permissions: opts.permissions ?? FULL_APP_PERMISSIONS,
      });
    }
    if (method === "GET" && url.pathname === "/app/installations") {
      if (opts.installationsStatus) return failure(opts.installationsStatus);
      return Response.json(
        installations.map((i) => ({
          id: i.id,
          account: {
            login: i.account,
            type: i.accountType ?? "Organization",
          },
          suspended_at: i.suspended ? "2026-01-01T00:00:00Z" : null,
        })),
      );
    }
    const mint = url.pathname.match(
      /^\/app\/installations\/(\d+)\/access_tokens$/,
    );
    if (method === "POST" && mint) {
      return Response.json(
        {
          token: recordedInstallationToken(Number(mint[1])),
          expires_at: "2099-01-01T00:00:00Z",
        },
        { status: 201 },
      );
    }
    if (method === "GET" && url.pathname === "/installation/repositories") {
      const inst = installations.find(
        (i) => authorization === `Bearer ${recordedInstallationToken(i.id)}`,
      );
      if (!inst) return failure(401);
      if (opts.failingRepositoryListings?.includes(inst.id))
        return failure(502);
      return Response.json({
        total_count: inst.repositories.length,
        repositories: inst.repositories.map((fullName, n) => ({
          id: n + 1,
          name: fullName.split("/")[1],
          full_name: fullName,
        })),
      });
    }
    return failure(404);
  }) as unknown as typeof fetch;

  return { fetchFn, requests };
}
