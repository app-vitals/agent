# Environments patrol

Open items, highest priority first.

- **No structured logging** — no structured logging library found in the dependencies or source (options: pino / structlog / slog for the repo's language) (`lib/package.json`, `admin/package.json`, `package.json`)
- **No tracing or metrics** — no OpenTelemetry, Prometheus or StatsD client is a dependency (`lib/package.json`, `admin/package.json`, `package.json`)
- **No staged or canary deploy** — no workflow or manifest stages a rollout or runs a canary (`.github/workflows/release.yml`, `.github/workflows/image-scan.yml`, `.github/workflows/consumer-smoke.yml`)

