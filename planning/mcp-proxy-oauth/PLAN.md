# Plan: mcp-proxy-oauth

Requested by Dan McAulay (Slack). Follow-up to session `mcp-proxy`: let an agent owner add an OAuth-protected MCP server the way you add a connector in Claude (paste the URL, click Connect, sign in), with the OAuth flow and token storage in the admin app and every call still going through the MCP proxy. No per-provider integrations.

## Pass 1 — specs: none (verbal description)

### Design

- **Data:** add `authType` (none | header | oauth, column default `none`) to `AgentMcpServer`, with a migration backfill that sets `header` where `credentialKeys` is non-empty (today the only signal of header auth). A per-server OAuth connection record holds the issuer, client ID, an optional encrypted client secret, encrypted access and refresh tokens, expiry, scopes and status. A short-lived request table holds in-flight sign-ins (state, PKCE verifier, expected issuer, expiry). Encryption reuses the existing `TokenCrypto`.
- **Flow (MCP authorization spec):** the admin probe sends an unauthenticated request and reads the 401 `WWW-Authenticate` and protected-resource metadata (RFC 9728), then the authorization-server metadata (RFC 8414 or OIDC discovery). Authorization-code with PKCE, the RFC 8707 `resource` parameter, and `iss` validation on the callback (RFC 9207).
- **Client registration (decision):** all three mechanisms behind one strategy interface, built in this order: manual client ID and secret (data fields, no per-provider code; the operator registers the callback URL in the provider console), then Client ID Metadata Documents (admin hosts the client document at a public HTTPS URL), then Dynamic Client Registration as the deprecated fallback. Selection order: manual if set, then CIMD if the server advertises it, then DCR.
- **Runtime path:** the refresh token never leaves admin. `listResolved()` refreshes an expiring token under a lock and returns a fresh `Authorization: Bearer` header, which the proxy's existing header injection already supports. On a 401 the proxy re-resolves once, then reports "reconnect needed" without leaking anything.
- **Identity:** connections stay per agent. Whoever completes the provider sign-in decides who the agent acts as: the owner as themselves, or a bot or service account made for the agent. Connecting reuses the owner-or-admin access rule and the `authorizedBy` and `identityLabel` fields from `mcp-proxy-1.3`.
- **Security:** every outbound admin request to a discovered or user-supplied URL (probe, discovery, token exchange, background refresh, DCR registration, CIMD) is an SSRF risk, because the endpoints come from attacker-influenced metadata (a poisoned `token_endpoint` would be hit on every refresh). All of them go through one guarded fetch helper, built in task 1.1: https only; private, loopback, link-local and cloud-metadata addresses blocked; the resolved IP pinned per connection (DNS-rebinding protection); redirects re-checked; response size and time capped. `state` is single-use with an expiry, the redirect URI must match exactly, and tokens and client secrets never appear in logs or errors.
- **Out of scope:** servers with non-standard auth (for example a key in the query string, which the spec forbids). The Sentry-specific work and the error-patrol migration off the env token stay separate follow-ups.

### Breaking Change Safety
Additive: a new column with a default (`authType` defaults to `none`; migration backfills `header` where `credentialKeys` is non-empty), two new tables, new routes. Safe to deploy standalone: yes.

### Tasks

| ID | Title | Deps | Complexity / Model |
|----|-------|------|-----|
| mcp-proxy-oauth-1.1 | feat(admin): OAuth data model (incl. `authType` backfill), token store, guarded fetch helper and flow core | — | 5 / opus |
| mcp-proxy-oauth-1.2 | feat(admin): connect routes | 1.1 | 4 / sonnet |
| mcp-proxy-oauth-1.3 | feat(admin): Connect UI | 1.2, 2.1 | 4 / sonnet |
| mcp-proxy-oauth-2.1 | feat(admin): fresh-token resolution | 1.1 | 4 / sonnet |
| mcp-proxy-oauth-2.2 | feat(runtime): proxy re-resolve on 401 | 2.1 | 3 / sonnet |
| mcp-proxy-oauth-3.1 | feat(admin): CIMD registration | 1.1 | 3 / sonnet |
| mcp-proxy-oauth-3.2 | feat(admin): DCR registration | 3.1 | 3 / sonnet |
| mcp-proxy-oauth-4.1 | docs: connectors guide | 1.3, 2.2, 3.2 | 1 / haiku |

### Dependency Map

```
[START] 1.1 core ─┬─ 1.2 routes ─┐
                  ├─ 2.1 fresh tokens ─┬─ 1.3 UI (needs 1.2 + 2.1)
                  │                    └─ 2.2 proxy 401
                  └─ 3.1 CIMD ─ 3.2 DCR
1.3 + 2.2 + 3.2 ─ 4.1 docs
```

HITL scan: no tasks require human steps.
