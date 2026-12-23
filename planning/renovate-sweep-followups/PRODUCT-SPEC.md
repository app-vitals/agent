# Renovate sweep follow-ups

Follow-ups from the 2026-12-23 sweep of open Renovate PRs across agent, shipwright and one other consumer repo.

## Problem

1. Hono v5 moved runtime adapters out of `hono` (`hono/bun` is now `@hono/bun`). `@app-vitals/agent-admin` imports `getConnInfo` from `hono/bun`, so any consumer on hono v5 fails typecheck (`TS2307`). The shipwright hono v5 bump cannot merge until the agent package is fixed and released.
2. The breaking-change gate treats every change to `runtime/Dockerfile` as an unclassified contract change that needs a linked task. Renovate digest-pin bumps cannot have one, so each needs an admin merge.

## Goals

- Agent packages work on hono v5 and a release carries it to consumers.
- Downstream consumers (shipwright and one other) adopt the release, including the playwright pin that tracks the runtime.
- Routine digest pins in `runtime/Dockerfile` pass the gate without a linked task, while real image-contract changes still need pairing.

## Non-goals

- Changing the Node version used by CI (it only runs a pinned dev tool; tests and the app run on bun).
- Production Traefik chart upgrades.
- Removing the Renovate rule that skips `effect` majors (blocked on Prisma, tracked in the rule's description).

## Success criteria

- A consumer on hono v5 typechecks against the new `@app-vitals/agent-admin`.
- A Renovate PR that only re-pins a base-image digest for an unchanged tag passes the breaking-change gate; any other `runtime/Dockerfile` change still needs a linked task.
