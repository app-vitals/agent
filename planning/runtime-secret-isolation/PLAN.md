# Plan: runtime-secret-isolation

Requested by Dan McAulay (Slack). The model's `claude -p` process shares a uid with the agent runtime, so a same-uid read of `/proc/<pid>/environ` exposes the runtime's secrets. `makeProcessNonDumpable()` (`prctl(PR_SET_DUMPABLE, 0)`, app-vitals/agent #414) fixes that, and it was tested to make same-uid environ reads fail with EACCES. The coding agent's entrypoint (`agent/src/index.ts` in shipwright) builds on `startAgent` from `@app-vitals/agent-runtime/boot`, and nothing on that path calls the helper, so the running agent process is still readable.

## Pass 1 — specs: none (verbal description)

### Design

- **Fix at the choke point:** call `makeProcessNonDumpable()` inside `startAgent` (agent repo), so every downstream composition root is covered and cannot forget. The helper throws on Linux if `prctl` fails, so a process never runs exposed silently.
- **No Shipwright-only one-liner (decision):** Shipwright picks the fix up through a package bump instead of carrying a temporary explicit call. Cost: the exposure persists until the release-and-bump chain completes.
- **Bump + guard in shipwright:** bump `@app-vitals/agent-runtime` to the release containing the fix and extend `index.boot-order.unit.test.ts` to assert the process is made non-dumpable at boot.
- **Dependency gate:** the bump depends on the agent task with `@deployed`, not `@released`. Of 200 recent tasks in app-vitals/agent, 172 carry `deployedAt` and only 1 carries `releasedAt`, so an `@released` gate would block indefinitely. The bump task must confirm the target version is actually published before it pins.
- **Out of scope / follow-up:** the Sentry MCP proxy is a separate session and reuses the same call at its startup. Hand the proxy its token over stdin or an inherited fd, since a process is readable between exec and the `prctl` call.

### Breaking Change Safety
Additive. Safe to deploy standalone: yes.

### Tasks

| ID | Title | Repo | Deps | Complexity / Model |
|----|-------|------|------|-----|
| runtime-secret-isolation-1.1 | fix: make the agent process non-dumpable inside startAgent | app-vitals/agent | — | 3 / sonnet |
| runtime-secret-isolation-2.1 | chore: bump agent-runtime and assert non-dumpable boot | app-vitals/shipwright | 1.1@deployed | 2 / haiku |

### Dependency Map

```
[START]
  └─ 1.1 (agent) call makeProcessNonDumpable in startAgent
        └─ 2.1 (shipwright) bump agent-runtime + boot-order assertion   [needs 1.1 deployed]
```

HITL scan: no tasks require human steps.
