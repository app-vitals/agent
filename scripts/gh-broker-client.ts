/**
 * scripts/gh-broker-client.ts
 *
 * The brokered path of the `gh` wrapper (scripts/bin/gh). Runs when
 * $SHIPWRIGHT_GH_BROKER_URL (the broker's `gh` route, e.g.
 * `http://127.0.0.1:3462/gh`) is set: sends argv, the cwd and the
 * $SHIPWRIGHT_GH_OWNER hint to `POST <url>/exec`, writes the framed stdout and
 * stderr to its own, and exits with gh's exit code. The caller holds no token.
 *
 * stdin is not forwarded: the command sees an empty stdin. `--body-file` and
 * `gh api --input` are refused by the broker (they read broker-host files).
 *
 * `-q/--jq` is taken off argv and applied here with the local `jq` (`-r -c`,
 * null printed as an empty line, as gh does) once gh exits 0: on the broker
 * host gh's jq could read the token from its environment. A failing gh's
 * stdout is passed through unfiltered.
 *
 * Exit codes: gh's own on a run; 126 when the broker denies the command (the
 * reason goes to stderr); 125 for any other broker or transport failure.
 */

import { splitGhJqFilter } from "../runtime/credential-broker-gh.ts";
import {
  GH_FRAME_EXIT,
  GH_FRAME_STDERR,
  GhFrameDecoder,
} from "../runtime/credential-broker-gh-frames.ts";

export const GH_DENIED_EXIT: number = 126;
export const GH_BROKER_FAILURE_EXIT: number = 125;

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

/**
 * Applies `expr` to gh's buffered JSON stdout with the local jq and writes the
 * result; returns jq's exit code (125 when jq is missing).
 */
async function applyJq(
  expr: string,
  input: Uint8Array,
  env: Record<string, string | undefined>,
): Promise<number> {
  const jq = Bun.which("jq", { PATH: env.PATH ?? "" });
  if (!jq) {
    console.error(
      "gh: --jq needs `jq` on PATH when gh runs through the credential broker",
    );
    return GH_BROKER_FAILURE_EXIT;
  }
  const proc = Bun.spawn(
    [jq, "-r", "-c", `(${expr}) | if . == null then "" else . end`],
    { stdin: input, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).bytes(),
  ]);
  await write(process.stdout, out);
  await write(process.stderr, err);
  return await proc.exited;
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
  const { argv: forwarded, jq } = splitGhJqFilter(argv);
  let res: Response;
  try {
    res = await fetch(`${url.replace(/\/+$/, "")}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        argv: forwarded,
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
  // With --jq, stdout is held back until gh's exit code is known.
  const held: Uint8Array[] = [];
  try {
    for await (const chunk of res.body) {
      for (const frame of decoder.push(chunk)) {
        if (frame.stream === GH_FRAME_EXIT) {
          code = Number.parseInt(new TextDecoder().decode(frame.payload), 10);
        } else if (jq !== null && frame.stream !== GH_FRAME_STDERR) {
          held.push(frame.payload.slice());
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
  if (jq !== null) {
    const stdout = Buffer.concat(held);
    if (code === 0) return applyJq(jq, stdout, env);
    await write(process.stdout, stdout);
  }
  return code;
}

if (import.meta.main) {
  process.exit(await runGhBrokerClient(process.argv.slice(2), process.env));
}
