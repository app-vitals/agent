/** Hand-built transcripts for non-fatal and fatal Codex error events. */
export const THREAD_ID = "019a0000-0000-7000-8000-000000000004";

export const warningItem: string = JSON.stringify({
  type: "item.completed",
  item: {
    id: "item_w",
    type: "error",
    severity: "warning",
    message: "Model metadata not found, using fallback",
  },
});

/** Error item with no severity field: still a non-fatal notice. */
export const plainErrorItem: string = JSON.stringify({
  type: "item.completed",
  item: { id: "item_e", type: "error", message: "Command failed hard" },
});

export const turnFailedTransient: string = JSON.stringify({
  type: "turn.failed",
  error: { message: "stream disconnected before completion: connection reset" },
});

export const turnFailedOverloaded: string = JSON.stringify({
  type: "turn.failed",
  error: { message: "unexpected status 503 Service Unavailable" },
});

export const topLevelPermanent: string = JSON.stringify({
  type: "error",
  message: "unexpected status 401 Unauthorized: invalid api key",
});

export const topLevelForbidden: string = JSON.stringify({
  type: "error",
  message: "unexpected status 403 Forbidden: model not allowed",
});

/** Stream that stops mid-turn: no result, no turn.completed. */
export const truncated: string[] = [
  JSON.stringify({ type: "thread.started", thread_id: THREAD_ID }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.started",
    item: { id: "item_0", type: "command_execution" },
  }),
];
