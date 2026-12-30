/**
 * Sends a "back online" DM to the agent owner on startup.
 *
 * Non-fatal: silently skips if owner is not configured, channel-id is missing,
 * or the Slack API throws. Extracted for testability.
 */

import { errorMessage } from "@app-vitals/agent-lib/error-message";
import type { WebClient } from "@slack/web-api";

/** Opens a DM with the owner and posts `text`. Rejects when Slack does. */
export async function sendOwnerDm(
  slack: WebClient,
  ownerUser: string,
  text: string,
): Promise<void> {
  const dm = await slack.conversations.open({ users: ownerUser });
  if (dm.channel?.id) {
    await slack.chat.postMessage({ channel: dm.channel.id, text });
  }
}

export async function sendBackOnlineDm(
  slack: WebClient,
  ownerUser: string | undefined,
): Promise<void> {
  if (!ownerUser) return;
  try {
    await sendOwnerDm(slack, ownerUser, "back online");
  } catch (err) {
    console.warn(
      "[agent] back-online DM failed (non-fatal):",
      errorMessage(err),
    );
  }
}
