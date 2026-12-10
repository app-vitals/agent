# Plan: security-audit-phase9c-oidc-hardening

Phase 9c of an external security audit: OIDC hardening for the admin console's Okta and Google logins. Home repo: `app-vitals/agent`. No chart or Helm changes. Pass 1 planned no second repo; Pass 2 adds two downstream consumer tasks (`app-vitals/shipwright`, `app-vitals/specialists`) in the Tasks table below.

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
- **Contract.** `admin/src` is a contract path. The client interfaces gain optional members only (`codeVerifier` on the exchange, `codeChallenge` and `nonce` on the authorization URL), which the exported-surface classifier treats as additive; no OpenAPI, schema or generated-type change. Pass 1 concluded "no downstream pairing"; superseded by Pass 2, because the exported-surface classifier flags 1.2 and the gate requires pairing. Each task runs the breaking-change check locally.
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
| 2.1 | chore: adopt the OIDC PKCE release in `app-vitals/shipwright` (Pass 2) | 1.2@released |
| 2.2 | chore: adopt the OIDC PKCE release in `app-vitals/specialists` (Pass 2) | 1.2@released |

```
[START]
  ├─ 1.1 ─┐
  └─ 1.2 ─┴─ 1.3 ─ 1.4
         └─(released)─┬─ 2.1
                      └─ 2.2
```

Breaking change safety: stricter login only, plus optional interface members. Pass 1 said 1.2 is safe standalone; Pass 2 corrects that: the gate flags 1.2 until 2.1 and 2.2 exist in the store (it is still compatible, additive-only). Safe to deploy standalone: yes for 1.1 and 1.4; 1.2 once 2.1 and 2.2 are created; 1.3 is the behavior change and depends on both.

HITL scan: no task requires human steps; no new secrets or variables.

Not carried: moving identity to ID token claims; refresh-token or session changes (session revocation stays tracked separately).

## Pass 2 — 2026-12-10 — downstream consumer pairing for 1.2

The breaking-change gate flagged task 1.2 (the PKCE and nonce change) even though its interface additions are optional: `GoogleAuthClient.exchangeCode` (also `HttpGoogleAuthClient` and the `./boot` export) now takes a named params interface instead of an inline literal, and the classifier reports that as a parameter type change. The pass-1 note "no downstream pairing" was wrong for that reason. The decision is to keep the gate as is and pair the change with the downstream consumer tasks the contract lookup returns, rather than patch the classifier.

### Design

- The lookup (`GET $DOWNSTREAM_CONSUMERS_URL/api/consumers?upstream=app-vitals/agent`, the call `scripts/check-breaking-change.ts` makes) returns two downstream consumers, checked on 2026-12-10.
- **2.1, `app-vitals/shipwright`:** bump `@app-vitals/agent-admin` (`admin/package.json`, pinned 2.6.0), plus `@app-vitals/agent-lib` and `@app-vitals/agent-runtime` (`agent/package.json`, also 2.6.0) to the release containing 1.2. Check that nothing relies on the old inline `exchangeCode` parameter shape: the only call site found is `admin/src/coding/admin-ui-account-scope.smoke.test.ts` (`makeGoogleClient` returns a `GoogleAuthClient` with an `exchangeCode` stub); also grep `admin/src` for `GoogleAuthClient` and `exchangeCode`. The lookup's branch hint is `chore/platform-release`.
- **2.2, `app-vitals/specialists`:** it consumes the platform image, not the npm packages: `image/Dockerfile` has `ARG BASE_TAG` (currently 2.9.1) and `FROM ${BASE_REGISTRY}/agent:${BASE_TAG}`. Bump `BASE_TAG` to the release containing 1.2 (the lookup's branch hint is `chore/agent-base-tag`, the `update-base-tag.yml` flow). No `exchangeCode` or `GoogleAuthClient` references were found in that repo, so no code change is expected.
- The change is additive, so the expected result is a bump with no code change in both.
- Each task depends on 1.2 with an `@released` gate. This is reachable from 1.2's own release path: 1.2 merges to `main` with a `feat:` title, and the automated release workflow (`release.yml`, semantic-release) publishes a version containing it, after which 1.2 can reach `released`. The consumers' tasks start only then.
- **When 2.1 and 2.2 are created:** at the end of this planning pass, before 1.2's PR merges, so the breaking-change gate (which needs a task depending on `1.2@released` per listed consumer) sees them in the store. They are not started until 1.2 is released.
- Task 1.3 (callback validation) is the behavior change. It stays dependent on 1.1 and 1.2 only; the consumer tasks do not gate it.

### Tasks

2.1 and 2.2 are in the main Tasks table above.

```
[START]
  └─ 1.2 ─(released)─┬─ 2.1
                     └─ 2.2
```

Breaking change safety: the classifier flags the exchange method's parameter type; structurally the change only adds one optional field, so existing callers and implementers compile unchanged. Safe to deploy standalone: yes for 2.1 and 2.2.

HITL scan: no task requires human steps.

Decision log:
- Gate handling: defaulted to pairing consumer tasks (owner decision), not patching the classifier.
- Edge gate: `@released` kept; reachable via 1.2's own release path (semantic-release on merge), not via any other task.
