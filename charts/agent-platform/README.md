# agent-platform

Library chart holding the Helm templates shared by agent platform deployments.
It renders nothing on its own; consumers add it as a dependency (see [docs/library-chart.md](../../docs/library-chart.md) for the consumer contract):

```yaml
dependencies:
  - name: agent-platform
    version: 0.6.0
    repository: https://app-vitals.github.io/agent
```

## Versioning

`version` in `Chart.yaml` is tied to the platform release. Bump it to the
release's `X.Y.Z` when a release changes the shared templates; merging the bump
to `main` publishes it via `.github/workflows/chart-release.yml`, which then sends a
`chart-release` dispatch (carrying the chart version) to `app-vitals/shipwright`
so it can bump its library dependency.

## Helpers

Named templates, all under the `agent-platform.` namespace. They read the
consuming chart's `.Values`, `.Release` and `.Chart`, so the values keys and
release-derived names are whatever the consumer defines.

- Core: `fullname`, `name`, `chart`, `labels`, `selectorLabels`, `podLabels`,
  `serviceAccountName`, `imageRef`
- Admin: `admin.fullname`, `admin.selectorLabels`, `admin.labels`,
  `admin.serviceAccountName`, `admin.secretName`
- Agent: `agent.fullname`, `agent.labels`, `agent.serviceAccountName`
- Whisper: `whisper.fullname`, `whisper.selectorLabels`, `whisper.labels`,
  `whisper.serviceUrl`
- Voice: `voice.secretName`
- Chat: `chat.fullname`, `chat.selectorLabels`, `chat.labels`,
  `chat.serviceAccountName`, `chat.secretName`, `chat.adminTokenSecretName`,
  `chat.adminTokenSecretKey`, `chat.databaseName`, `chat.useBundledDatabase`
- Database: `postgresql.fullname`, `postgresql.password`, `postgresql.dsn`,
  `cloudSqlProxy.container`
- Database: `postgresql.initdbConfigMapName` (legacy `<release>-metrics-initdb`)
- Ingress: `bundled.nginx`, `bundled.traefik`, `bundledIngressClass`,
  `ingress.className`, `ingress.controller`, `ingress.tlsEnabled`,
  `ingress.tlsSecretName`
- cert-manager: `certManager.issuerName`, `certManager.issuerKind`,
  `certManager.createIssuer`, `certManager.viaHook`,
  `certManager.subchartFullname`, `certManager.issuerManifest`,
  `certManager.certificateManifest`
- Extension entries: `component.fullname`, `component.labels`,
  `component.selectorLabels` (see [Extension lists](#extension-lists))
- Support: `publicHost`, `publicScheme`, `admin.appBaseUrl`,
  `agent.claudePolicy.configMapName`, `agent.claudePolicy.json`,
  `validate`, `validate.claudePolicy`, `validate.anthropicFederation`,
  `validate.templateSeed`

## Console origin check

`admin.consoleOriginCheck` (`off` or `enforce`; empty uses the service default, `enforce`) sets
`SHIPWRIGHT_ADMIN_CONSOLE_ORIGIN_CHECK`: the same-origin check on the console's cookie-authenticated
POST/PUT/PATCH/DELETE routes. A leftover `log` is enforced, with a startup warning. Set
`admin.appBaseUrl` when the public origin differs from the request host (`enforce` is the default; `off` opts out).

## Manifests

Whole-object templates the consumer includes from a one-line stub file
(e.g. `templates/admin-deployment.yaml` containing
`{{ include "agent-platform.admin.deployment" . }}`), so every rendered name,
label and annotation is unchanged:

- Admin: `admin.deployment`, `admin.service`, `admin.secret`,
  `admin.serviceaccount`, `admin.pdb`
- Agent provisioning: `agent.serviceaccount`, `agent.provisioningRbac`,
  `agent.claudePolicyConfigMap`

### Per-specialty agent images

`agent.provisioning.images` is an optional map keyed by specialty whose values are
`{repository, tag}`. When non-empty, `agent-platform.admin.deployment` renders it as
the JSON env var `SHIPWRIGHT_AGENT_IMAGES` on the admin Deployment; a `default` key
overrides `agent.provisioning.image` for specialties without their own entry. Empty
(the default) renders no env var and every agent runs `agent.provisioning.image`.

```yaml
agent:
  provisioning:
    images:
      default: {repository: ghcr.io/app-vitals/agent, tag: v1}
      coding: {repository: ghcr.io/app-vitals/agent-coding, tag: v2}
```

They read the consumer's `.Values` (`admin`, `auth`, `agent`, `postgresql`,
`externalDatabase`, `cloudSqlProxy`, `chat`, `networking`, `selfServe`, ...), so
the consumer's values file must define those keys.

### Template seed

`admin.templateSeed` declares default marketplaces and plugins for every agent.
When it has a `marketplaces` or `plugins` key (an explicit `[]` still counts, so
operators can clear the seed), `agent-platform.admin.deployment` renders it as the
JSON string env var `SHIPWRIGHT_TEMPLATE_SEED` on the admin container, which the
admin applies on boot. Unset (or without either key) renders no env var.
Rendering fails, naming the entry, when a marketplace lacks a `name` or `source`
or a `plugins` entry is not a string.

```yaml
admin:
  templateSeed:
    marketplaces:
      - {name: example-plugins, source: example-org/plugins, ref: v1.2.0}
    plugins:
      - some-plugin@example-plugins
```

## Workload templates

Each of these renders one complete manifest (or nothing when its own guard is
off). A consumer calls it from a one-line file under its own `templates/`, e.g.
`{{ include "agent-platform.chat.deployment" . }}` in `chat-deployment.yaml`:

- Chat (`chat.enabled`): `chat.deployment`, `chat.service`, `chat.secret`,
  `chat.serviceaccount`, `chat.pdb`
- Whisper (`agent.voice.enabled`, provider `whisper`): `whisper.deployment`,
  `whisper.service`. The pod runs non-root with `HOME=/cache` on an `emptyDir`
  and a readiness probe on `GET /health`, so an `agent.voice.whisper.image`
  override must serve `/health` (the default is
  `ghcr.io/app-vitals/mirror/onerahmet/openai-whisper-asr-webservice:v2.0.1`).
- Voice (`agent.voice.enabled`): `voice.secret`

They read the consumer's `chat.*`, `agent.voice.*`, `cloudSqlProxy.*`,
`postgresql.*`, `global.*` and `imagePullPolicy` values, and render the same
names as the shipwright chart they were ported from.

## Chat settings

- `chat.retention.archiveAfterDays` / `chat.retention.purgeAfterDays` (whole
  days, default `0` = off): render `CHAT_THREAD_ARCHIVE_AFTER_DAYS` /
  `CHAT_THREAD_PURGE_AFTER_DAYS` on the chat container only when greater than 0,
  before `chat.extraEnv`.
- `admin.chatKey.existingSecret` / `admin.chatKey.key` (default
  `SHIPWRIGHT_ADMIN_API_KEYS`): when the Secret name is set, the admin container
  gets `SHIPWRIGHT_ADMIN_API_KEYS` through a `secretKeyRef`. The Secret value is
  the `name:token:scope` tuple list; the chart never takes a literal value.
  This env var is the admin's only env key registry, so the Secret must hold
  the whole registry (every scope, e.g. `*` and per-agent keys), not only chat
  keys. Setting it together with an `admin.extraEnv` entry named
  `SHIPWRIGHT_ADMIN_API_KEYS` fails the render.
- Unknown keys under `chat.retention` and `admin.chatKey` fail the render (this
  library chart has no `values.schema.json`, so the check is in
  `templates/_validation.tpl`).
- Poll concurrency (`SHIPWRIGHT_CHAT_MAX_CONCURRENT_REPLIES`, default 3) is an
  agent-pod setting. The admin provisioner does not pass chart env through to
  agent pods, so set it as a per-agent env var in the admin console or API; the
  chart has no value for it.

## Networking, database and NOTES templates

Same one-line-stub pattern; each renders nothing when its own guard is off:

- Gateway API (`networking.type=gateway`): `gateway`, `httproute`*,
  `healthcheckpolicy`* (`networking.gateway.healthCheckPolicy.enabled`)
- Ingress (`networking.type=ingress`): `ingress`*, `ingressHttpRedirect`,
  `ingressTraefikMiddleware`* (traefik only)
- cert-manager: `certificate`, `certManagerIssuer`, `certManagerBootstrapJob`,
  `certManagerBootstrapRbac`
- Policy: `tenantNetworkPolicy`* (`selfServe.networkPolicy.enabled`),
  `servicesNetworkPolicies` (`networkPolicy.services.enabled`: ingress-only policy per
  enabled admin/chat/whisper; `networkPolicy.services.extraIngress` peers on every policy;
  `networkPolicy.services.exposureNamespace` overrides the ingress/gateway namespace) and
  the reusable `serviceNetworkPolicy` (args `context`, `component`, `ports`, `fromAdmin`,
  `fromAgents`, `fromExposure`) for consumer services,
  `securityGroupPolicy` (`awsSecurityGroupPolicy.enabled`)
- Bundled PostgreSQL: `postgresql.initdbConfigMap`*, `postgresql.dbBootstrapJob`
- `notes`* — the whole NOTES.txt body; also runs `agent-platform.validate`

They read the consumer's `networking.*`, `tls.*`, `selfServe.*`,
`awsSecurityGroupPolicy.*`, `networkPolicy.services.*`, `postgresql.*`, `dbBootstrap.*`, `cert-manager`,
`ingress-nginx`, `traefik`, `admin.*`, `chat.*`, `auth.*` and `agent.*` values.

## Extension lists

The templates marked * above interleave platform services (admin, chat) with
whatever services the consumer adds. The library owns the mechanism; the
consumer passes its own entries as a dict argument (not via `.Values`, because
entries depend on the consumer's own conditions such as `metrics.enabled`):

```yaml
# templates/httproute.yaml (same shape for every * template)
{{ include "agent-platform.httproute" (dict "context" . "extensions" (include "shipwright.platformExtensions" . | fromYaml)) }}
```

where the consumer's named template renders YAML with any of these keys (all
optional; called with the bare root context, `{{ include "agent-platform.httproute" . }}`,
a template renders the platform-only set):

```yaml
routes:              # HTTPRoute per entry + Ingress path, ahead of the admin "/" catch-all
  - component: task-store   # Service/route name "<fullname>-<component>", component label
    name: ""                # optional explicit name
    pathPrefix: /task-store
    port: 3000              # Service port for the HTTPRoute backendRef (Ingress uses port name "http")
    stripPrefix: true       # strip the prefix: URLRewrite / nginx rewrite-target / traefik StripPrefix
healthChecks:        # GKE HealthCheckPolicy per entry, after admin's
  - component: metrics
    requestPath: /health    # default
networkPolicyEgress: # tenant NetworkPolicy egress peer (same namespace), between admin and chat
  - component: task-store
databases:           # bundled-PostgreSQL CREATE DATABASE script, before chat's 02-create-chat-db.sql
  - file: 00-create-metrics-db.sql
    name: shipwright_metrics
notes:
  productName: Shipwright Harness   # banner: "Thank you for installing <chart> (<productName>)"
  servicePorts:                     # "Configured service ports" lines, between admin and chat
    - name: metrics
      port: 3460
  sections:                         # free-text blocks, between admin and chat access
    - "Metrics dashboard access:\n  ..."
```

`tests/fixtures/consumer/templates/_platform_extensions.tpl` is Shipwright's
list (metrics and task-store); with it the fixture renders the same objects as
the shipwright chart.

## Tests

A library chart cannot render itself, so the helpers are tested through a
minimal consumer chart in `tests/fixtures/consumer` (a stub per manifest plus a
shipwright-shaped `values.yaml`; the workload, networking, cert-manager, database,
validation and `extensions_*` suites run against it, the last driving the
extension lists through test-only `fixture.*` values), using the
[helm-unittest](https://github.com/helm-unittest/helm-unittest) plugin:

```bash
helm plugin install https://github.com/helm-unittest/helm-unittest
helm dependency build charts/agent-platform/tests/fixtures/consumer
helm unittest charts/agent-platform/tests/fixtures/consumer
```

CI runs the same steps in `.github/workflows/chart-release.yml`.
