# Plan: security-audit-phase3-slack-runtime

Phase 3 of an external security audit follow-up: tighten the Slack inbound path and the runtime's subprocess environment. Home repo `app-vitals/agent`. No product spec; scope was agreed in conversation. A separate planned session adds a Slack MCP backend behind the runtime's MCP proxy and makes the bot token runtime-only; this plan stays off those files.

## Design

Approach: twelve small tasks in the runtime and admin service (one PR each, each with tests), plus two mechanical downstream bump tasks that the contract-change rules require for one of them.

**Slack handlers (`runtime/slack.ts`)**
- The bot token is sent only to `https` URLs on an allowlisted Slack file host, with manual redirects re-checked per hop (1.1).
- Attachment file names pass through one shared sanitizing helper, also used by the chat poller (1.2). Reaction display names and reaction strings are sanitized with the same label sanitizer as sender prefixes (1.3).
- The membership gate: events with no sender id are dropped on restricted, synced agents (2.1). Before the first config sync the gate stays open, as the trial-expiry and account-pause gates do: the first sync is awaited before Slack starts and the membership ref is set in the same tick that starts Slack, so the window exists only when credentials come from the local environment and the admin is unreachable at boot; a later failed sync keeps the last synced values.
- Thread history added to a prompt includes only members' replies on restricted agents (2.2).

**Untrusted text (22.2, runtime side)**
- One wrapper in `agent-lib` (`wrapUntrusted`) with a self-describing opening tag, because workspace guidance files are written once and existing agents never receive new template lines; a guidance sentence is added to the template for new agents (3.1).
- Applied to third-party content only: earlier thread replies from other people (3.2) and agent-to-agent asks, labelled as peer requests via an optional `kind` on the chat thread type (3.3). The requester's own message, voice transcripts and chat-UI messages are not wrapped: they are the instruction and already carry a sender prefix.

**Templates**
- A `setting` template item kind (allowlisted key `restrictSlackToMembers`, boolean payload) supplies the initial value when an agent is created from a template. It is not applied by the boot-time reconcile, so syncing is manual (4.1). The templates page edits it with the same control as the agent page; the agent page shows a drift note and an "Apply template settings" button backed by an admin UI route (4.2). Both Slack restriction forms get a help tip explaining the default (4.3).

**Runtime subprocesses (`runtime/setup.ts`)**
- Every `claude plugin` subprocess runs with an env that drops runtime-only secrets and both agent API keys, keeping `PATH`, `HOME`, `GH_TOKEN_FILE` and the owner hint. The git credential helper reads only those, so GitHub access is unchanged (5.1).

**DB**: none (the template item kind is a service-validated string).

## Decision Log
- Fail-open before the first sync is kept and documented (the window is empty for managed pods); the real gap fixed is the missing-sender case.
- Wrapping is limited to content that is not the requester's own words; wrapping the instruction itself would make real requests look like data.
- Template settings are applied at creation and by an explicit manual action, never by the boot-time reconcile, so a template edit cannot silently weaken an existing agent.
- The `setting` kind is an enum value shared with the OpenAPI schema, so task 4.1 touches contract paths; the downstream bump tasks (6.x) depend on its release (`4.1@released`; verified that tasks in this repository reach `releasedAt`). Repository names for those tasks come from the release lookup and are not listed here.
- 5.1 uses a local helper instead of `buildChildEnv`, which remaps keys and logs when the tools key is absent; it imports the runtime-only list without editing it.

## Tasks

| ID | Title | Depends on | Complexity | Model |
|----|-------|------------|-----------|-------|
| 1.1 | fix: send the Slack bot token only to Slack file hosts | | 3 | sonnet |
| 1.2 | fix: sanitize attachment file names with one shared helper | | 2 | haiku |
| 1.3 | fix: sanitize reaction names in the Slack prompt | | 2 | haiku |
| 2.1 | fix: drop Slack events with no sender on restricted agents | | 2 | haiku |
| 2.2 | fix: limit Slack thread history to members on restricted agents | | 3 | sonnet |
| 3.1 | feat: add an untrusted-text wrapper to agent-lib and workspace guidance | | 3 | sonnet |
| 3.2 | feat: wrap Slack thread context as untrusted text | 3.1, 2.2 | 2 | haiku |
| 3.3 | feat: label agent-to-agent asks as peer requests | 3.1 | 2 | haiku |
| 4.1 | feat: add a setting kind to agent templates, applied at agent creation | | 3 | sonnet |
| 4.2 | feat: template setting control, manual apply button and drift note | 4.1 | 3 | sonnet |
| 4.3 | feat: explain the Slack restriction in the admin help tips | | 1 | haiku |
| 5.1 | fix: run claude plugin subprocesses with the filtered child env | | 3 | sonnet |
| 6.1, 6.2 | chore: adopt the new agent template setting kind (one per downstream consumer) | 4.1@released | 2 | haiku |

## Dependency Map

```
[START]
  ├─ 1.1  1.2  1.3  2.1  2.2  3.1  4.1  4.3  5.1   (no deps)
  ├─ 2.2 ─┐
  ├─ 3.1 ─┴─ 3.2 (thread context wrapping lands after the history filter, same code region)
  ├─ 3.1 ─── 3.3
  └─ 4.1 ─── 4.2
        └─ 4.1@released ─ 6.1, 6.2 (downstream bumps)
```

`runtime/slack.ts` is touched by 1.1, 1.3, 2.1, 2.2 and 3.2: expect rebases. No file in the separately planned Slack backend session is touched; 5.1 only reads `RUNTIME_ONLY_ENV_VARS` from `lib/child-env.ts`.

## Breaking Change Safety

- Only 4.1 touches contract paths (`admin/openapi.json`, `lib/admin-types.ts`): a new value in the template item kind enum. The 6.x bump tasks pair it per the contract rules. Everything else is additive or internal.
- 3.3 adds an optional member to an exported runtime type; 3.1 and 1.3 add exports. No renames or removals.
- 2.1, 2.2 and 3.2 change prompt content or drop events only on restricted agents; unrestricted and unsynced behavior is unchanged.
- Safe to deploy standalone: yes for every task; 3.2 lands after 2.2 and 3.1, and 6.x after 4.1 is released.

## Pass 2 — 2026-12-06 — no registered spec (consumer pairing for 4.2 and 4.3)

### Problem
The breaking-change gate blocks #548 (4.2) and #542 (4.3). 4.2 changes `admin/src`, and 4.3 adds a help-catalogue anchor, which the gate treats as a contract change because a docs consumer needs a section per anchor. Neither has a paired consumer task: the pass 1 consumer tasks (6.1, 6.2) depend only on `4.1@released`, and they are already merged or deployed, so their edges cannot be edited.

### Design
Add one consumer task per downstream repo returned by the release lookup (names come from the lookup, not this document). Each is a bump-and-adapt task on that repo's bump branch and depends on both `4.2@released` and `4.3@released`, so a single bump PR adopts both changes. The downstream repo that renders a glossary page adds the heading for the new help anchor in the same PR. The upstream tasks stay as they are; once the consumer tasks exist, 4.2 and 4.3 are unblocked and the gate passes on its next run.

### Tasks

| ID | Title | Depends on | Complexity | Model |
|----|-------|------------|-----------|-------|
| 6.3 | chore: adopt the template setting UI and Slack restriction help anchor (first downstream consumer) | 4.2@released, 4.3@released | 1 | haiku |
| 6.4 | chore: adopt the template setting UI and Slack restriction help anchor (second downstream consumer, adds the glossary heading) | 4.2@released, 4.3@released | 2 | haiku |

### Dependency Map

```
4.2@released ─┬─ 6.3
4.3@released ─┤
              └─ 6.4
```

### Breaking Change Safety
No renames or removals. 4.2 and 4.3 are additive; the consumer tasks are the migrate step. The `@released` gate is safe: tasks in this repository reach `releasedAt` (1.1 to 4.1 are released). Safe to deploy standalone: yes for 6.3 and 6.4 (bump-only, plus one docs heading).

### Decision Log
- One consumer task per repo covering both 4.2 and 4.3, rather than four tasks: one bump PR per repo avoids duplicate bump churn on the shared bump branch.
- New tasks 6.3 and 6.4 rather than editing 6.1 and 6.2: those are already merged or deployed.
- The agent repository only declares the contract change; consumer names stay out of this file and come from the release lookup.
