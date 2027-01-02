# Plan: security-audit-phase2-token-scope

Phase 2 of an external security audit follow-up: stop secrets and admin-capable tokens reaching callers that should not hold them. Home repo `app-vitals/agent` (admin service); two tasks land in `app-vitals/shipwright` (task store and plugin). No product spec; scope was agreed in conversation.

## Design

Approach: four small, independent tasks; the two `agent` tasks share one PR because the first alone is bypassed by the second. No OpenAPI, schema or exported-type change: OpenAPI wording stays as is (a description edit would touch a contract path) and the new behavior is documented in the markdown docs. New exports are additive.

**Business logic / API (admin service)**
- `GET /agents/:id/config` returns the decrypted env bundle and GitHub App credentials to every caller that passes auth, blanking them only for tools tokens. Platform keys pass every GET, and a member or owner session passes for agents they belong to (the member-use rule allows every GET). One predicate decides who sees env and credentials: an admin (the `*` key or an admin session), the agent's own runtime-kind token, or an env key scoped to that agent id (the key forms the docs say the runtime may use). Everyone else gets `env: {}` and no credentials; the rest of the bundle is unchanged. A warning (caller kind, agent id, no values) is logged when env is withheld from a non-tools caller.
- Token minting: an admin, or any caller on a self-hosted agent, keeps today's behavior (any kind, runtime default). Any other caller gets a 403 for an explicit runtime kind and a tools token when kind is omitted, through the API and the console form. This closes the bypass where an owner mints a runtime token and reads the bundle.

**Task store (shipwright)**
- The task-store skill text tells managed agents to mint tokens with the admin token; they hold only a scoped token and the token routes answer 403 to it. The text is reworded as an operator and local/HITL recipe.
- Seed rotation: the seed boot step revokes other `seed` rows and re-enables the current one, so a rotated-out admin token stops working and rotating back cannot lock the operator out.

**Views/UX, DB**: none.

## Decision Log
- `/config` withholds by blanking (env `{}` and no credentials) rather than a 403, so callers that read the other fields keep working (matches tools-token behavior today).
- Owners get a tools token when kind is omitted and a 403 for an explicit runtime kind (visible failure rather than silent coercion); self-hosted agents keep owner-minted runtime tokens because they often manage env outside the admin config.
- Checked callers of `/config`: the runtime (runtime token or an env key scoped to the agent), and skills and scripts using the tools token (already blanked). No admin UI, task-store or metrics caller reads it. Callers outside these repositories could not be checked; a withheld-env warning log makes a silent empty traceable.
- Seed rotation re-enables the current seed row so rotating back never locks the operator out; no token cache exists in the task store, so revocation is immediate.

## Tasks

| ID | Repo | Title | Depends on | Complexity | Model |
|----|------|-------|------------|-----------|-------|
| 1.1 | agent | fix: withhold config env and GitHub App credentials from all but admins and the agent's own runtime token | | 3 | sonnet |
| 1.2 | agent | fix: let only admins and self-hosted agents mint runtime tokens | | 3 | sonnet |
| 2.1 | shipwright | docs: state that managed agents cannot mint task-store tokens | | 1 | haiku |
| 2.2 | shipwright | fix: revoke stale seed admin tokens when the seed token rotates | | 3 | sonnet |

1.1 and 1.2 share one branch and one pull request.

## Dependency Map

```
[START]
  ├─ 1.1  (bundle with 1.2: one branch, one PR)
  ├─ 1.2
  ├─ 2.1
  └─ 2.2
```

## Breaking Change Safety

- No contract path changes (OpenAPI, Prisma schema, `lib/admin-types.ts`), so the pairing gate does not apply.
- 1.1 changes what `/config` returns to non-admin, non-runtime callers (env and credentials become empty); no consumer in these repositories reads them that way. 1.2 changes the default token kind for non-admin callers on non-self-hosted agents (runtime to tools) and adds a 403 for an explicit runtime request.
- 2.2 changes boot behavior of the task store only when the seed variable is set and differs from earlier boots.
- Safe to deploy standalone: yes for every task; 1.1 and 1.2 should merge together.

## Pass 2 — 2027-01-02 — specs none

### Design

`ChatTokenService.seed` (`chat/src/token-service.ts`) upserts the current `CHAT_SEED_ADMIN_TOKEN`
and never revokes an earlier seed row, so a replaced value stays valid as an admin token. Copy the
task store's seed behaviour into the chat service: in one transaction, upsert the current value
with `revokedAt` cleared and revoke every other unrevoked row labelled `seed`.

### Task

| Task | Title | Repo | Hours | Complexity | Model | HITL |
|---|---|---|---|---|---|---|
| 3.1 | fix: revoke the old chat seed token when it is replaced | app-vitals/agent | 2 | 3 | sonnet | |

### Dependency Map

3.1 has no dependencies and blocks nothing.

### Breaking Change Safety

Behaviour change: an earlier seed value stops working at the first start with this fix. Anything
holding a copy of the seed token needs the current value. Safe to deploy standalone: yes, once
every holder has the current value. Agent tokens minted by the service are not labelled `seed`
unless a caller chose that label.
