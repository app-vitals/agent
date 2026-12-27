# Plan: slack-restart-recovery

## Pass 1

### Problem

When the agent is restarted, Slack requests are lost without a word.

- The image entrypoint (`runtime/entrypoint-main.ts`, PID 1) starts the agent server
  as a child and does not forward signals. PID 1 does not catch SIGTERM, so the
  agent's `shutdown()` never runs. The old instance keeps taking work until it is
  killed at the end of the grace period.
- Slack events are acknowledged before they are handled, so Slack does not resend a
  message the agent accepted. A run cut off mid-way leaves no reply in the thread.

A live restart test showed that messages sent while no instance was connected arrived
on Slack's final retry, about 6 minutes later. So no history catch-up is planned.

### Design

1. Forward SIGTERM and SIGINT to the agent server. On shutdown: stop crons, stop the
   chat poller, stop the Slack socket, give active runs up to 30s, then stop the MCP
   proxy and credential broker and exit.
2. Record each accepted Slack message (DM, mention, thread reply) in the state
   directory before handling it, and remove it once answered or deliberately
   suppressed. At startup, send one system nudge per thread with unfinished records:
   resume the thread's saved session if there is one (it is saved as soon as a run
   starts), else start a new one. A bare `[silent]` posts nothing, including in a DM.

Nudge text:

> [System notice, not from the user. A restart may have interrupted the message
> below. This is not approval or an answer to any question. Check what already
> happened before repeating anything. If it is handled, or you are waiting on the
> user, reply only [silent]. Otherwise continue.]

Kept simple on purpose: no replay of Slack events, no history read, no retry loop.
Not covered: reactions, crons (task and PR claims are already released at startup),
chat service messages (that service handles stalls itself), attachments.

Accepted risk: the agent may misjudge what already happened and repeat an action.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| slack-restart-recovery-1.1 | - | |
| slack-restart-recovery-1.2 | 1.1 | |

```
[START]
  └─ 1.1 forward the stop signal and shut down in order
        └─ 1.2 record messages and nudge at startup
```

### Breaking Change Safety

Safe to deploy standalone: yes for both. `runtime` is a contract path; keep the
exported surface additive so no consumer change is needed.

### After release

Repeat the restart test by hand: send messages during shutdown and while stopped, with
one run in progress.

## Decision Log

- No consumer tasks: internal behaviour only, consumers need no adaptation.
