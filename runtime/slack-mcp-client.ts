/**
 * Minimal Slack Web API client with an injected fetch. Maps `ok:false`
 * responses to clear errors and never lets the token appear in an error.
 */

export type SlackFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface SlackClientOptions {
  token: string;
  fetch?: SlackFetch;
  baseUrl?: string;
}

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SlackApiError";
  }
}

const HINTS: Record<string, string> = {
  channel_not_found:
    "channel not found (check the id and that the bot can see it)",
  not_in_channel: "the bot is not a member of that channel; invite it first",
  is_archived: "the channel is archived",
  invalid_auth: "the Slack token is invalid",
  not_authed: "no Slack token was accepted",
  token_revoked: "the Slack token was revoked",
  account_inactive: "the Slack token belongs to an inactive account",
  missing_scope: "the Slack app is missing a required scope",
  ratelimited: "Slack rate limit hit; retry later",
  users_not_found: "no such user",
  user_not_found: "no such user",
  thread_not_found: "thread not found",
  message_not_found: "message not found",
  already_reacted: "the bot already added that reaction",
  no_reaction: "the bot has not added that reaction",
  msg_too_long: "message text is too long for Slack",
  restricted_action: "workspace policy forbids this action",
  cannot_dm_bot: "cannot open a DM with a bot user",
};

export interface SlackClient {
  call<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  /** POSTs raw bytes to a Slack-issued upload URL (no auth header). */
  uploadBytes(url: string, body: string): Promise<void>;
}

export function createSlackClient(opts: SlackClientOptions): SlackClient {
  const doFetch: SlackFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const baseUrl = opts.baseUrl ?? "https://slack.com/api";
  const scrub = (s: string) =>
    opts.token ? s.split(opts.token).join("[REDACTED]") : s;

  return {
    async call(method, params = {}) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        form.set(k, typeof v === "string" ? v : JSON.stringify(v));
      }
      let res: Response;
      try {
        res = await doFetch(`${baseUrl}/${method}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${opts.token}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        });
      } catch (e) {
        throw new SlackApiError(
          method,
          "network_error",
          scrub(`Slack ${method} request failed: ${(e as Error).message}`),
        );
      }
      if (res.status === 429) {
        const retry = res.headers.get("retry-after");
        throw new SlackApiError(
          method,
          "ratelimited",
          `Slack ${method} rate limited${retry ? `; retry after ${retry}s` : ""}`,
        );
      }
      if (!res.ok) {
        throw new SlackApiError(
          method,
          `http_${res.status}`,
          `Slack ${method} failed: HTTP ${res.status}`,
        );
      }
      let data: Record<string, unknown>;
      try {
        data = (await res.json()) as Record<string, unknown>;
      } catch {
        throw new SlackApiError(
          method,
          "bad_response",
          `Slack ${method} returned a non-JSON response`,
        );
      }
      if (data.ok !== true) {
        const code =
          typeof data.error === "string" ? data.error : "unknown_error";
        const needed =
          code === "missing_scope" && typeof data.needed === "string"
            ? ` (needed: ${data.needed})`
            : "";
        throw new SlackApiError(
          method,
          code,
          scrub(
            `Slack ${method} failed: ${code}: ${HINTS[code] ?? "unexpected error"}${needed}`,
          ),
        );
      }
      return data as never;
    },
    async uploadBytes(url, body) {
      let res: Response;
      try {
        res = await doFetch(url, { method: "POST", body });
      } catch (e) {
        throw new SlackApiError(
          "upload",
          "network_error",
          scrub(`Slack file upload failed: ${(e as Error).message}`),
        );
      }
      if (!res.ok) {
        throw new SlackApiError(
          "upload",
          `http_${res.status}`,
          `Slack file upload failed: HTTP ${res.status}`,
        );
      }
    },
  };
}
