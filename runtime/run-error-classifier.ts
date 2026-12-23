/**
 * Runtime-aware Slack wording for failed runs. Claude runs keep the default
 * wording in `formatRunErrorForSlack` (this classifier returns `undefined`);
 * Codex runs get OpenAI-appropriate text that never names Anthropic or Claude.
 */
import { RunError } from "./agent-run/types.ts";
import { resolveRuntime } from "./dispatching-runner.ts";
import type { RunErrorClassifier } from "./slack.ts";

const OPENAI_STATUS_URL = "https://status.openai.com";

/** Wording for a failed Codex run. Non-run errors fall through to the default. */
export const classifyCodexRunError: RunErrorClassifier = (err) => {
  if (!(err instanceof RunError)) return undefined;
  const status = err.apiErrorStatus;
  if (status === 429) {
    return {
      lead: ":warning: Rate-limited by OpenAI — try again in a moment.",
      known: true,
    };
  }
  if (status === 529 || status === 503) {
    return {
      lead: `:warning: OpenAI's API is overloaded. This is usually transient — try again in ~30s. Status: ${OPENAI_STATUS_URL}`,
      known: true,
    };
  }
  if (status === 500 || status === 502 || status === 504) {
    return {
      lead: `:warning: OpenAI API hiccup (${status}). This is server-side and usually transient — please retry. Status: ${OPENAI_STATUS_URL}`,
      known: true,
    };
  }
  if (status === 401 || status === 403) {
    return {
      lead: `:warning: Auth failure with OpenAI (${status}). The agent's CODEX_API_KEY may need to be refreshed.`,
      known: true,
    };
  }
  return {
    lead: `:warning: The agent runtime returned an error${status ? ` (${status})` : ""}.`,
    known: false,
  };
};

/**
 * Picks the classifier from the live runtime setting on each error, so a
 * config sync that switches runtimes takes effect without a restart.
 */
export function createRunErrorClassifier(
  getEnv: () => Record<string, string | undefined> = () => process.env,
): RunErrorClassifier {
  return (err) =>
    resolveRuntime(getEnv()) === "codex"
      ? classifyCodexRunError(err)
      : undefined;
}
