# Environments patrol

Open items, highest priority first.

- **No tracing or metrics** — no OpenTelemetry, Prometheus or StatsD client is a dependency (`.github/tools/squawk/package.json`, `runtime/package.json`, `admin/package.json`)
- **No staged or canary deploy** — no workflow or manifest stages a rollout or runs a canary (`.github/workflows/ci.yml`, `.github/workflows/dependency-scan.yml`, `.github/workflows/image-scan.yml`)

