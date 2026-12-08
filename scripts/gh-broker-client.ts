/**
 * scripts/gh-broker-client.ts
 *
 * The brokered path of the `gh` wrapper (scripts/bin/gh). Runs when
 * $SHIPWRIGHT_GH_BROKER_URL (the broker's `gh` route, e.g.
 * `http://127.0.0.1:3462/gh`) is set: sends argv, the cwd and the
 * $SHIPWRIGHT_GH_OWNER hint to `POST <url>/exec`, writes the framed stdout and
 * stderr to its own, and exits with gh's exit code. The caller holds no token.
 *
 * stdin is not forwarded: the command sees an empty stdin, so
 * `--body-file -` and `gh api --input -` do not work through the broker.
 *
 * Exit codes: gh's own on a run; 126 when the broker denies the command (the
 * reason goes to stderr); 125 for any other broker or transport failure.
 */

import {
  GH_FRAME_EXIT,
  GH_FRAME_STDERR,
  GhFrameDecoder,
} from "../runtime/credential-broker-gh-frames.ts";

export const GH_DENIED_EXIT = 126;
export const GH_BROKER_FAILURE_EXIT = 125;

function write(stream: NodeJS.WriteStream, data: Uint8Array): Promise<void> {
  return new Promise((done) => {
    stream.write(data, () => done());
  });
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
  } catch {
    // Not JSON.
  }
  return `broker returned HTTP ${res.status}`;
}

export async function runGhBrokerClient(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  const url = env.SHIPWRIGHT_GH_BROKER_URL;
  if (!url) {
    console.error("gh: SHIPWRIGHT_GH_BROKER_URL is not set");
    return GH_BROKER_FAILURE_EXIT;
  }
  let res: Response;
  try {
    res = await fetch(`${url.replace(/\/+$/, "")}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        argv,
        cwd: process.cwd(),
        ...(env.SHIPWRIGHT_GH_OWNER ? { owner: env.SHIPWRIGHT_GH_OWNER } : {}),
      }),
    });
  } catch {
    console.error("gh: the credential broker is not reachable");
    return GH_BROKER_FAILURE_EXIT;
  }
  if (res.status !== 200 || !res.body) {
    const message = await errorMessage(res);
    console.error(message.startsWith("gh") ? message : `gh: ${message}`);
    return res.status === 403 ? GH_DENIED_EXIT : GH_BROKER_FAILURE_EXIT;
  }
  const decoder = new GhFrameDecoder();
  let code: number | null = null;
  try {
    for await (const chunk of res.body) {
      for (const frame of decoder.push(chunk)) {
        if (frame.stream === GH_FRAME_EXIT) {
          code = Number.parseInt(new TextDecoder().decode(frame.payload), 10);
        } else {
          await write(
            frame.stream === GH_FRAME_STDERR ? process.stderr : process.stdout,
            frame.payload,
          );
        }
      }
    }
  } catch {
    console.error("gh: the broker response was interrupted");
    return GH_BROKER_FAILURE_EXIT;
  }
  if (code === null || Number.isNaN(code) || !decoder.idle) {
    console.error("gh: the broker response ended without an exit code");
    return GH_BROKER_FAILURE_EXIT;
  }
  return code;
}

if (import.meta.main) {
  process.exit(await runGhBrokerClient(process.argv.slice(2), process.env));
}
