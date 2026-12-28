# Security Policy

## Supported versions

Only the latest release receives security fixes.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report vulnerabilities through GitHub private security advisories:

1. Go to [https://github.com/app-vitals/agent/security/advisories/new](https://github.com/app-vitals/agent/security/advisories/new)
2. Describe the vulnerability, the steps to reproduce it and its potential impact.
3. A maintainer will acknowledge the report within 7 days and work with you on a fix and coordinated disclosure.

## Credentials and MCP servers

MCP servers should be registered in the admin app and used through the MCP proxy, so their credentials never reach Claude. See the [MCP proxy guide](docs/mcp-proxy.md) for the isolation model, its known startup window and migration steps.

## Security model

### Trust boundaries

- Anything the model reads (Slack threads, web pages, repository content) can steer it. Its process runs in the same container and as the same user as the runtime.
- The application adds no sandbox around its shell. The default tools include unscoped `Bash` and web access, and the [Codex runtime](docs/agent-runtime-codex.md#security-model) runs with its sandbox off.
- What limits it is scoped tokens, the container, no admin credentials in its process, branch protection and whatever egress controls the deployment adds.
- Slack history and peer-agent asks that the runtime injects are marked untrusted. This is a hint to the model, not an enforced control.
- Anyone who can reach the bot in Slack can prompt the agent unless "Restrict Slack to members" is turned on. That check fails open until the first config sync.
- Platform admins and the deployment's operators are trusted. Account owners and agent members are trusted only with their own agents, including running code in them. Crossing that line is a vulnerability.

### Authentication

- The admin API takes a scoped operator key, a per-agent token (stored hashed) or a session cookie. See [the admin API guide](docs/agent-api.md#authentication).
- The model gets a `tools` token, never the runtime's own, limited by a [default-deny route table](docs/admin-service.md#tools-kind-token-policy).
- Console sign-in uses [Google or Okta](docs/admin-service.md#admin-login-hardening-google-and-okta) with PKCE, a nonce and ID token validation. Cross-origin cookie writes to the console are refused unless an operator turns that check off.
- The chat service requires a bearer token (stored hashed) on everything but its health check. Agent tokens are scoped to their own agent's threads.
- The runtime's credential broker and MCP proxy listen on loopback only and do not authenticate callers: any process in the container can use them.

### Secrets

- Secrets the admin service stores are [encrypted at rest](docs/encryption-at-rest.md). In production it refuses to start without a key unless plaintext is explicitly allowed.
- While the [credential broker](docs/credential-broker.md) serves them, the model's process holds placeholders for the task-store, admin, chat and GitHub tokens. This does not fail closed: if the broker is not serving, real values can remain.
- MCP server credentials stay with the [MCP proxy](docs/mcp-proxy.md#isolation-model). The Slack bot and app tokens and voice-provider keys are stripped from the model's environment.
- The model provider credential and operator-defined environment variables do reach the model's process.
- Blocking same-user reads of the runtime, broker and MCP processes is Linux-only, and stdio MCP backends have a short exposed window at startup.

### Egress

- The application does not allow-list or block the model's outbound network traffic.
- The Helm chart has optional NetworkPolicies, off by default and enforced only if the cluster network supports them. The one for tenant agent pods (open signup only) restricts egress to DNS, platform services and public addresses. The ones for platform services restrict ingress only.
- Remote MCP backends must use HTTPS on their registered host, and redirects are refused.

## Not vulnerabilities

These are documented design decisions. Each covers only what it says; anything beyond it is in scope. Scanner findings that a maintainer judges false positive or accepted risk are recorded in `.shipwright/suppressions.yml`, which is created when the first one is accepted.

- The model making a call its route's policy allows with a brokered credential it cannot read. The platform-generated `http` routes and the `gh` route apply no method or path rules of their own; [limits live upstream](docs/credential-broker.md#route-kinds), and for `gh` they are the token's own permissions. A missing upstream limit is in scope, as is getting past a `git` route's repo scope or read-only marketplace scope, a custom route's method and path rules, or the broker's org selection.
- The broker's `git` route allowing force-push and ref deletion on repositories the agent may push to. Branch protection owns the default branch.
- The model's process reading the model provider credential of the runtime it runs on (Claude or Codex), or operator-defined environment variables (the [child environment filter](lib/child-env.ts) is a denylist on purpose).
- The default unscoped `Bash`, `WebSearch`, `WebFetch` and `Monitor` [tool rules](docs/admin-console-glossary.md#tools-pattern), Codex running unsandboxed, and no application-level [egress allow-list](docs/credential-broker.md#isolation-model-and-its-limits).
- The exec-to-lockdown window in which a [stdio MCP backend](docs/mcp-proxy.md#isolation-model) is readable by same-user processes.
- The broker token being unprotected from same-user processes on non-Linux hosts.
- A `tools` token managing its own agent's cron jobs within the [documented limits](docs/admin-service.md#tools-kind-token-policy). Using that access to persist injected instructions is in scope.
- A `chat`-scoped key acting as any person it names on the [chat API](docs/agent-api.md#chat-api). It is a trusted-service credential.
