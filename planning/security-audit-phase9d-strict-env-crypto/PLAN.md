# Plan: security-audit-phase9d-strict-env-crypto

Phase 9d of an external security audit: stop the admin service from silently returning ciphertext (or any non-decrypting value) as a secret when decryption fails. Home repo: `app-vitals/agent`. No chart or Helm changes, no second repo.

## Approach

- Inventory every store that uses the shared lenient token crypto, classify each stored value, and ship a read-only report plus a re-encrypt tool the operator runs first.
- Then switch the shared instance to strict decrypt by default, with an explicit opt-out for operators who have not migrated.
- Encryption (writes) is unchanged. With no key configured nothing changes (development; production already refuses to start without a key or an explicit plaintext opt-in, shipped earlier in this audit).

## Investigation findings

- **Lenient behavior today.** `makeTokenCrypto()` returns a decrypt that catches every error and returns the stored value unchanged. That is intended for legacy plaintext rows written before a key existed, but it also hides a wrong or lost key: the ciphertext string is handed to the caller as if it were the secret, and an earlier incident came from a fresh install generating a different key. `makeStrictTokenCrypto()` already exists and is used for newer stores (enterprise apps, stored Slack config token, the MCP OAuth connect flow).
- **Format.** Ciphertext is `iv:ciphertext:authTag`, hex, colon-separated (12-byte IV, 16-byte tag). A value is ciphertext-shaped when it has three hex parts with a 24-character IV and a 32-character tag; a plaintext secret matching that is not a realistic case, so shape classification is reliable.
- **Stores using the shared lenient instance** (one instance in the admin composition root): agent env values; template env item payload values; GitHub App private keys and client secrets per agent; MCP server credential objects; credential-route literal values; MCP OAuth client secrets and tokens held by the OAuth store the resolver uses. Stores already strict (enterprise apps, Slack config token, the connect flow's own instance) are out of scope. Two legacy per-agent columns (a Slack bot token and an Anthropic key on the agent row) are described as encrypted at the service layer; the inventory task confirms whether they still have readers and, if so, includes them.
- **Operator tooling precedent.** The account move tool is a CLI in the admin image whose `--help` is run at build time so a missing import fails the build. The report tool follows that pattern, so it needs no new API, OpenAPI or schema change.
- **Contract.** `admin/src` is a contract path. The new modules and factory are additive exports, so the exported-surface classifier should pass without downstream pairing; each task runs the breaking-change check locally and records the result. The behavior change reaches consumers when they take the platform release; the docs task adds the upgrade note so no operator is surprised.
- **Live-data requirement.** Whether any production row is plaintext or undecryptable can only be known from the production database, which the development agent cannot reach. That is a human step (task 2.1), and the strict default (task 3.1) depends on it.

## Decisions

1. **Scope (owner):** all stores that share the lenient instance, not only agent env.
2. **Order:** report and re-encrypt tool first, a human production run second, strict default third.
3. **Opt-out:** `SHIPWRIGHT_ALLOW_LEGACY_PLAINTEXT_SECRETS=true` restores passthrough for plaintext-shaped values only, with a once-per-process warning; a ciphertext-shaped value that fails to decrypt is always an error, opt-out or not.
4. **Failure behavior under strict:** a store read that cannot decrypt fails that request (the agent's config bundle returns a 500 with an actionable log line naming the store and agent, never a value).

## Tasks

| Task | Title | Depends on |
|---|---|---|
| 1.1 | feat: secret store inventory, classifier and drift test | none |
| 1.2 | feat: secret crypto report and re-encrypt CLI | 1.1 |
| 2.1 | chore: run the secret crypto report in production (HITL) | 1.2@deployed |
| 3.1 | feat: strict secret decrypt by default | 2.1 |
| 3.2 | docs: encryption at rest and migration | 3.1 |

```
[START]
  └─ 1.1 ─ 1.2 ─ 2.1 (HITL, needs 1.2 deployed) ─ 3.1 ─ 3.2
```

Breaking change safety: 1.1 and 1.2 are additive. 3.1 changes behavior for operators with plaintext or undecryptable rows; it is gated behind the human run (2.1) and has an opt-out. Safe to deploy standalone: yes for 1.1, 1.2, 3.2; 3.1 only after 2.1.

HITL scan: task 2.1 needs production database access and a backup, so it is a human task. No other task needs human steps.

Not carried: key rotation tooling (a rotation would be a separate project); stores that are already strict; any API or UI for the report (a CLI is enough for a one-time migration).
