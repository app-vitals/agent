/**
 * scripts/signed-push-client.ts
 *
 * Client for the credential broker's signed-push endpoint
 * (runtime/credential-broker-signed-push.ts). The git wrapper runs it for an
 * intercepted push when a broker is configured: it forwards the request, prints
 * the broker's stdout/stderr and exits with its code, so the child needs no
 * token. Exit code 64 means "the broker holds no App token": the wrapper then
 * pushes as usual.
 *
 * Usage: SHIPWRIGHT_SIGNED_PUSH_BROKER_URL=http://127.0.0.1:<port> \
 *        bun scripts/signed-push-client.ts [git push args...]
 */

export const BROKER_FALLBACK_EXIT: number = 64;
const PATH = "/_signed-push";

export interface BrokerPushOptions {
  url: string;
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
}

export interface BrokerPushResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Forwards one push to the broker; transport failures become exit 1. */
export async function brokerPush(
  opts: BrokerPushOptions,
): Promise<BrokerPushResult> {
  const max = Number(opts.env.SHIPWRIGHT_SIGNED_COMMITS_MAX_BYTES);
  const body = {
    cwd: opts.cwd,
    args: opts.argv,
    owner: opts.env.SHIPWRIGHT_GH_OWNER || null,
    ...(Number.isInteger(max) && max > 0 ? { maxBytes: max } : {}),
  };
  const fail = (why: string): BrokerPushResult => ({
    exitCode: 1,
    stdout: "",
    stderr: `signed-push: ${why}\n`,
  });
  let response: Response;
  try {
    response = await opts.fetch(`${opts.url.replace(/\/+$/, "")}${PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return fail("the credential broker is not reachable");
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return fail(`the credential broker returned HTTP ${response.status}`);
  }
  const d = data as Record<string, unknown>;
  if (
    !response.ok ||
    typeof d?.exitCode !== "number" ||
    typeof d.stdout !== "string" ||
    typeof d.stderr !== "string"
  ) {
    const why = typeof d?.error === "string" ? `: ${d.error}` : "";
    return fail(
      `the credential broker refused the push (HTTP ${response.status}${why})`,
    );
  }
  if (d.fallback === true) {
    return { exitCode: BROKER_FALLBACK_EXIT, stdout: "", stderr: "" };
  }
  return { exitCode: d.exitCode, stdout: d.stdout, stderr: d.stderr };
}

if (import.meta.main) {
  const url = process.env.SHIPWRIGHT_SIGNED_PUSH_BROKER_URL;
  if (!url) {
    console.error("signed-push: SHIPWRIGHT_SIGNED_PUSH_BROKER_URL is not set");
    process.exit(1);
  }
  const result = await brokerPush({
    url,
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
    fetch,
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
