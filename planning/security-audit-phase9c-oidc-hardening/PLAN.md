# Plan: security-audit-phase9c-oidc-hardening

Phase 9c of an external security audit: OIDC hardening for the admin console's Okta and Google logins. Home repo: `app-vitals/agent`. No chart or Helm changes, no second repo.

## Approach

- Add PKCE (S256) and an OIDC nonce to both login flows.
- Validate the ID token (signature, issuer, audience, expiry, nonce) and require the `/userinfo` subject to equal the token's subject.
- Everything else about login (email and verified-email handling, account sign-in rules, return-to handling) is unchanged; the change is purely stricter.

## Investigation findings

- **Current flow.** `beginOAuthFlow` mints one random value used as `state` and stores `{nonce, returnTo}` in an `oauth_state` cookie (httpOnly, `Secure` per the earlier phase, `SameSite=Lax`, 10 minutes, path `/admin/auth`). `validateOAuthState` compares it with the `state` query parameter on the callback and clears the cookie. That value is the login-CSRF defence and keeps working; it is not an OIDC nonce.
- **Clients.** `HttpGoogleAuthClient` and `HttpOktaAuthClient` exchange the code for tokens and read the profile from `/userinfo` with the access token. Both already receive and discard `id_token`. Neither sends a code challenge or a nonce, and the ID token is never inspected, so identity rests entirely on the userinfo response.
- **Login start.** Google builds its authorization URL inline in the route; Okta builds it in the client (`getAuthorizationUrl`). Both need the two new parameters.
- **Validation library.** Hono (already a dependency, 4.13) ships `verifyWithJwks` for asymmetric algorithms, enforcing `kid` and an algorithm allowlist, and `verify` options for issuer, audience, expiry and not-before. No new dependency. It does not check the OIDC `nonce`, so that is compared separately. Its JWKS fetch has no cache, so keys are fetched through a small cache and passed in.
- **Keys and issuers.** Okta: issuer is the configured issuer URL; the key set URL comes from the issuer's discovery document (same host the admin already calls for tokens and userinfo). Google: issuer `https://accounts.google.com` (the token may also carry `accounts.google.com`), key set at the same host the admin already uses for userinfo; pinned in code so no new egress target is needed.
- **Audience and algorithm.** Audience must equal the configured client id; only RS256 is allowed (both providers sign with it), so `none` and HMAC downgrades are rejected.
- **Contract.** `admin/src` is a contract path. The client interfaces gain optional members only (`codeVerifier` on the exchange, `codeChallenge` and `nonce` on the authorization URL), which the exported-surface classifier treats as additive; no OpenAPI, schema or generated-type change, so no downstream pairing. Each task runs the breaking-change check locally.
- **Deploy behavior.** A login in flight during the deploy carries a cookie without the verifier and nonce and fails with `invalid_state`; the user retries once. Documented.

## Decisions

1. **Identity source (owner):** keep `/userinfo` for the profile and add the ID token checks plus the subject match around it, rather than moving identity to the ID token claims.
2. **Failure policy:** any failed check, or a missing ID token, fails the login closed with `auth_failed`; the reason is logged without the token.
3. **Scope:** both providers in one change set; no new environment variables.

## Tasks

| Task | Title | Depends on |
|---|---|---|
| 1.1 | feat: OIDC ID token validation | none |
| 1.2 | feat: PKCE and nonce at login start and code exchange | none |
| 1.3 | feat: validate the ID token on the login callbacks | 1.1, 1.2 |
| 1.4 | docs: OIDC login hardening | 1.3 |

```
[START]
  ├─ 1.1 ─┐
  └─ 1.2 ─┴─ 1.3 ─ 1.4
```

Breaking change safety: stricter login only, plus optional interface members. Safe to deploy standalone: yes for 1.1, 1.2 and 1.4; 1.3 is the behavior change and depends on both.

HITL scan: no task requires human steps; no new secrets or variables.

Not carried: moving identity to ID token claims; refresh-token or session changes (session revocation stays tracked separately).
