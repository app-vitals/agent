# Agent runtime — container image (ghcr.io/app-vitals/agent)
#
# Build from the repository root:  docker build -f runtime/Dockerfile .
#
# Environment variables:
#   AGENT_HOME              — persistent storage root (default: /data/agent-home)
#                             Mount a PVC here so tool caches, workspace files,
#                             and the ~/.claude symlink target all survive restarts.
#   SHIPWRIGHT_HEALTH_PORT  — K8s liveness probe port (default: 3459)
#
# PVC mount point:
#   /data/agent-home — mount a PersistentVolumeClaim (or any durable volume) here.
#                    The agent symlinks ~/.claude → $AGENT_HOME/dot-claude so
#                    Claude Code settings and memory persist across pod restarts.
#                    The container runs as uid 1000, so the pod must set
#                    `securityContext.fsGroup: 1000` for the mounted volume to be
#                    writable.
#
# Required env vars at runtime:
#   SHIPWRIGHT_AGENT_ID            — the agent's ID in the Shipwright platform
#   SHIPWRIGHT_API_URL             — base URL of the Shipwright API
#   SHIPWRIGHT_AGENT_API_KEY       — bearer token for the config endpoint
#   ANTHROPIC_API_KEY              — Anthropic API key (or CLAUDE_CODE_OAUTH_TOKEN)

# ─── Node.js binary source ─────────────────────────────────────────────────
# Copied into the base stage below instead of piping deb.nodesource.com's
# setup script through bash — that endpoint intermittently 403s in CI,
# blocking every build. node:26-trixie-slim matches oven/bun:1.5.0-slim's Debian
# release (trixie) so the copied binary is glibc-compatible.
FROM ghcr.io/app-vitals/mirror/library/node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node-source

# ─── Base: system tooling installed as root ───────────────────────────────────

FROM ghcr.io/app-vitals/mirror/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base

# Install system dependencies:
#   - git          — required by Claude Code and mise
#   - curl         — used by the mise installer and gh keyring setup
#   - ca-certificates — TLS trust for API calls
#   - unzip        — needed by some mise-managed tools
#   - wget / zip / ripgrep / yq — everyday CLI tools (yq is Debian's jq wrapper)
#   - procps / file / bc / xxd — process, file-type, calculator and hex tools
#   - python3 + pip + venv — system Python (uv is added below)
#   - postgresql-client / redis-tools — psql and redis-cli clients only; the
#     Postgres and Redis servers are per-agent services
#   Go, Rust, Java, Ruby, PHP, other Node/Python versions, terraform, helm,
#   ffmpeg and document tools belong in account images (docs/extending-the-agent-image.md).
#   - jq           — bash JSON parsing in the time-tracking Claude Code hooks
#   - build-essential / libssl-dev / pkg-config — native + Rust toolchain so the
#     agent can build client code at runtime (e.g. Rust projects + OpenSSL crates).
#     (Piper TTS for voice-out is bundled in the runtime stage below; ffmpeg /
#     python-edge-tts stay omitted — Piper emits WAV natively.)
#   - Chromium/chromium-headless-shell OS deps for Playwright (PW-1.1/PW-1.2 —
#     agent/src/runtime/browser.ts, follow-up task) — installed here as root so the
#     runtime stage's `playwright install chromium-headless-shell` (run as USER
#     1000, no --with-deps) has everything the binary needs to actually launch.
#     This exact package list is Playwright 1.61.1's real dependency set —
#     verified by running `playwright install-deps --dry-run chromium-headless-shell`
#     against an installed 1.61.1, not assumed from docs or an older version's
#     source. That dry run confirms chromium-headless-shell needs the identical
#     package set as full `chromium` on this OS.
#     oven/bun:1.5.0-slim is Debian trixie (13) — see node-source stage comment above
#     — hence the t64-suffixed package names (Debian's 64-bit time_t transition).
# Upgrade apt/libapt-pkg7.0 past the base image's 3.0.3 (Trivy HIGH CVE-2026-109518, fixed in 3.0.4).
RUN apt-get update \
    && apt-get install -y --only-upgrade apt libapt-pkg7.0 \
    && apt-get install -y --no-install-recommends \
    git \
    curl \
    ca-certificates \
    unzip \
    jq \
    wget \
    zip \
    ripgrep \
    yq \
    procps \
    file \
    bc \
    xxd \
    python3 \
    python3-pip \
    python3-venv \
    postgresql-client \
    redis-tools \
    build-essential \
    libssl-dev \
    pkg-config \
    fonts-freefont-ttf \
    fonts-ipafont-gothic \
    fonts-liberation \
    fonts-noto-color-emoji \
    fonts-tlwg-loma-otf \
    fonts-unifont \
    fonts-wqy-zenhei \
    libasound2t64 \
    libatk-bridge2.0-0t64 \
    libatk1.0-0t64 \
    libatspi2.0-0t64 \
    libcairo2 \
    libcups2t64 \
    libdbus-1-3 \
    libdrm2 \
    libfontconfig1 \
    libfreetype6 \
    libgbm1 \
    libglib2.0-0t64 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    xfonts-scalable \
    xvfb \
    && rm -rf /var/lib/apt/lists/*

# Install gh CLI via official GitHub apt keyring
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# Install gitleaks (secret scanner) from a pinned release, sha256-verified per
# architecture. Same version and amd64 checksum as the CI secret-scan step
# (.github/workflows/ci.yml); keep them in step. Installed as root into
# /usr/local/bin so the non-root runtime user can run it.
# renovate: datasource=github-releases depName=gitleaks/gitleaks
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256_AMD64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_SHA256_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
RUN case "$(dpkg --print-architecture)" in \
      amd64) GL_ARCH=x64; GL_SHA256="${GITLEAKS_SHA256_AMD64}" ;; \
      arm64) GL_ARCH=arm64; GL_SHA256="${GITLEAKS_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture for gitleaks: $(dpkg --print-architecture) (supported: amd64, arm64)" >&2; exit 1 ;; \
    esac \
    && archive="gitleaks_${GITLEAKS_VERSION}_linux_${GL_ARCH}.tar.gz" \
    && curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o "/tmp/${archive}" \
      "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${archive}" \
    && echo "${GL_SHA256}  /tmp/${archive}" | sha256sum -c - \
    && tar -xzf "/tmp/${archive}" -C /usr/local/bin gitleaks \
    && rm "/tmp/${archive}" \
    && gitleaks version

# Install betterleaks (secret scanner, successor to gitleaks) from a pinned
# release, sha256-verified per architecture. Same install pattern as gitleaks.
# gitleaks stays until every caller has moved to betterleaks. A version bump
# must update both checksums.
# renovate: datasource=github-releases depName=betterleaks/betterleaks
ARG BETTERLEAKS_VERSION=2.0.3
ARG BETTERLEAKS_SHA256_AMD64=08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac
ARG BETTERLEAKS_SHA256_ARM64=8790663ed57553f56aa8b750773c745fc900a5bf88055a224317fea37f096927
RUN case "$(dpkg --print-architecture)" in \
      amd64) BL_ARCH=x64; BL_SHA256="${BETTERLEAKS_SHA256_AMD64}" ;; \
      arm64) BL_ARCH=arm64; BL_SHA256="${BETTERLEAKS_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture for betterleaks: $(dpkg --print-architecture) (supported: amd64, arm64)" >&2; exit 1 ;; \
    esac \
    && archive="betterleaks_${BETTERLEAKS_VERSION}_linux_${BL_ARCH}.tar.gz" \
    && curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o "/tmp/${archive}" \
      "https://github.com/betterleaks/betterleaks/releases/download/v${BETTERLEAKS_VERSION}/${archive}" \
    && echo "${BL_SHA256}  /tmp/${archive}" | sha256sum -c - \
    && tar -xzf "/tmp/${archive}" -C /usr/local/bin betterleaks \
    && rm "/tmp/${archive}" \
    && betterleaks version

# Install the mise binary to a world-executable location (NOT /root, so the
# non-root runtime user can invoke it). Downloaded to a file first (rather than
# piped straight into sh) so curl's own exit code gates the step — dash (this
# base image's /bin/sh) has no pipefail, so `curl ... | sh` on a transient
# curl failure (e.g. a mid-download connection reset) sends sh 0 bytes on
# stdin, which sh happily runs as a no-op and exits 0, silently shipping an
# image with no /usr/local/bin/mise. The trailing `test -x` is a second,
# independent gate against the installer itself running but not landing the
# binary at this exact path.
RUN curl -fsSL -o /tmp/mise-install.sh https://mise.run \
    && MISE_INSTALL_PATH=/usr/local/bin/mise sh /tmp/mise-install.sh \
    && rm /tmp/mise-install.sh \
    && test -x /usr/local/bin/mise

# Install Node.js + Claude Code CLI system-wide (as root) on /usr/bin.
# claude is a plain binary on PATH (/usr/bin/claude) backed by system node — it is
# NOT a mise shim, so its resolution never depends on the active mise/workspace
# context (which is what broke the previous mise-reshim approach: "claude is not a
# valid shim"). mise stays an optional tool for repos that pin versions and for
# one-off tools; the platform no longer uses it to assemble the runtime at boot.
# Node itself is copied from the node-source stage above rather than fetched via
# deb.nodesource.com (see that stage's comment).
COPY --from=node-source /usr/local/bin/node /usr/local/bin/node
COPY --from=node-source /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
# The npm copied from node-source bundles vulnerable undici/brace-expansion, so
# upgrade it in place before installing anything with it. npm 12 blocks install
# scripts by default, so Claude Code's postinstall (native binary) is allowed explicitly.
# renovate: datasource=npm depName=npm
ARG NPM_VERSION=12.2.2
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.358
# renovate: datasource=npm depName=@openai/codex
ARG CODEX_VERSION=0.180.0
# The trailing check fails the build if the installed CLI doesn't report exactly
# the pinned version (e.g. a registry/tag mismatch), so a drifted image can't ship.
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && npm install -g npm@${NPM_VERSION} \
    && test "$(npm --version)" = "${NPM_VERSION}" \
    && npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
    && INSTALLED="$(claude --version)" \
    && echo "claude --version: ${INSTALLED}" \
    && case "${INSTALLED}" in \
         "${CLAUDE_CODE_VERSION} "*) ;; \
         *) echo "claude --version reported '${INSTALLED}', expected ${CLAUDE_CODE_VERSION}" >&2; exit 1 ;; \
       esac \
    && npm install -g --allow-scripts=@openai/codex @openai/codex@${CODEX_VERSION} \
    && CODEX_INSTALLED="$(codex --version)" \
    && echo "codex --version: ${CODEX_INSTALLED}" \
    && case "${CODEX_INSTALLED}" in \
         *"${CODEX_VERSION}"*) ;; \
         *) echo "codex --version reported '${CODEX_INSTALLED}', expected ${CODEX_VERSION}" >&2; exit 1 ;; \
       esac

# pnpm and yarn (classic) system-wide, pinned. Their stores and caches are
# pinned to the persistent volume at startup (runtime/tool-cache-env.ts).
# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=10.18.0
# renovate: datasource=npm depName=yarn
ARG YARN_VERSION=1.22.22
RUN npm install -g pnpm@${PNPM_VERSION} yarn@${YARN_VERSION} \
    && test "$(pnpm --version)" = "${PNPM_VERSION}" \
    && test "$(yarn --version)" = "${YARN_VERSION}"

# uv (Python package/tool manager), copied from the official image like node above.
COPY --from=ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f /uv /uvx /usr/local/bin/

# Anthropic's container guidance for reproducible builds: pin the version above
# and disable the in-container auto-updater. Self-update can't work here anyway
# (root-owned npm global dir, uid 1000 runtime, ephemeral pods). Set in the base
# stage so it carries into runtime; runtime/claude.ts builds the child env
# from process.env, so spawned claude processes inherit it.
ENV DISABLE_AUTOUPDATER=1

# ─── Production dependencies ──────────────────────────────────────────────────
# Production-only install: the runtime stage copies node_modules from here, so
# devDependencies (semantic-release → handlebars, the TypeScript native `tsc`
# binary, a nested npm, biome) never ship in the image. Same manifests as the
# build stage; admin/prisma is needed because admin's postinstall runs
# `prisma generate`.

FROM base AS prod-deps

WORKDIR /app

COPY package.json bunfig.toml bun.lock* ./
COPY runtime/package.json ./runtime/
COPY admin/package.json ./admin/
COPY admin/prisma ./admin/prisma/
COPY admin/prisma.config.ts ./admin/
COPY lib/package.json ./lib/
COPY patches/ ./patches/

# typescript is only an optional peer of prisma / @prisma/client, but bun still
# links it (and its native tsc binary) into the store because the lockfile
# carries it; nothing at runtime loads it, so drop it.
#
# The admin package's database stack (prisma, @prisma/*, pglite, effect; ~250MB)
# is installed only because runtime depends on the admin package, and the
# runtime imports from it are all `import type` (erased at build). Nothing in
# the runtime loads it, so drop it; the build stage's module-resolution guard
# still runs against the full install.
RUN if [ -f bun.lock ]; then bun install --frozen-lockfile --production; else bun install --production; fi \
    && rm -rf node_modules/.bun/typescript@* node_modules/.bun/@typescript+* \
              node_modules/.bun/node_modules/typescript node_modules/.bun/node_modules/@typescript \
    && rm -rf node_modules/.bun/@prisma+* node_modules/.bun/prisma@* \
              node_modules/.bun/@electric-sql+* node_modules/.bun/effect@* \
              node_modules/@prisma node_modules/prisma node_modules/.bin/prisma \
              node_modules/.bun/node_modules/@prisma node_modules/.bun/node_modules/prisma \
              node_modules/.bun/node_modules/effect node_modules/.bun/node_modules/@electric-sql \
              admin/node_modules/@prisma

# ─── Build stage ──────────────────────────────────────────────────────────────

FROM base AS build

WORKDIR /app

# Workspace manifests first (layer caching for deps). admin/prisma is needed
# because admin's postinstall runs `prisma generate`. bun.lock is copied when
# the repository has one.
COPY package.json bunfig.toml bun.lock* ./
COPY runtime/package.json ./runtime/
COPY admin/package.json ./admin/
COPY admin/prisma ./admin/prisma/
COPY admin/prisma.config.ts ./admin/
COPY lib/package.json ./lib/
COPY patches/ ./patches/

RUN if [ -f bun.lock ]; then bun install --frozen-lockfile; else bun install; fi

# Workspace sources. @app-vitals/agent-lib / -runtime / -admin are workspace
# symlinks; only their package.json files were copied above, so the sources
# must exist for the symlinks to resolve.
COPY runtime/ ./runtime/
COPY admin/ ./admin/
COPY lib/ ./lib/
# Agent-type definitions (setup.ts reads each type's templates/ from them).
COPY agent-types/ ./agent-types/
# Composition root spawned by runtime/entrypoint.ts (../index.ts).
COPY index.ts ./index.ts
COPY scripts/ ./scripts/
# Baked marketplace (repo-root .claude-plugin/ + .agents/ manifests + plugins/<name>/).
COPY .claude-plugin/ ./.claude-plugin/
COPY .agents/ ./.agents/
COPY plugins/ ./plugins/

# Module-resolution guard: bundle every runtime source file as its own entry
# point so an unresolvable import fails the build itself, rather than only
# surfacing as a runtime crash after the image ships. A plain `docker build`
# succeeding is not proof the image runs; this bundles the whole runtime tree,
# not just entrypoint-main.ts's reachable graph.
# playwright/playwright-core are externalized: bun's bundler eagerly resolves
# playwright-core's internal optional chromium-bidi requires, which aren't
# actually installed or used by our CDP-based launch path.
RUN find runtime -name "*.ts" | xargs bun build --target=bun --external playwright --external playwright-core --outdir=/tmp/module-check

# ─── Runtime stage (non-root) ─────────────────────────────────────────────────

FROM base AS runtime

WORKDIR /app

ENV NODE_ENV=production

# AGENT_HOME: mount a persistent volume here.
ENV AGENT_HOME=/data/agent-home

# Create the persistent-volume mount point and hand it to uid 1000 so the agent
# can write when no volume is mounted. A mounted PVC needs `fsGroup: 1000`.
RUN mkdir -p /data/agent-home && chown 1000:1000 /data/agent-home

USER 1000
ENV HOME=/home/bun

# mise workspace tool shims first on PATH; /app/scripts/bin holds the git
# wrapper (signed push through the credential broker, github.com remote URLs).
ENV PATH="/home/bun/.local/share/mise/shims:/app/scripts/bin:${PATH}"

COPY --from=prod-deps --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=build --chown=1000:1000 /app/runtime ./runtime
COPY --from=build --chown=1000:1000 /app/admin ./admin
COPY --from=build --chown=1000:1000 /app/lib ./lib
COPY --from=build --chown=1000:1000 /app/agent-types ./agent-types
COPY --from=build --chown=1000:1000 /app/index.ts ./index.ts
COPY --from=build --chown=1000:1000 /app/scripts ./scripts
COPY --from=build --chown=1000:1000 /app/package.json ./package.json
# Baked marketplace: installPlugins() (runtime/setup.ts) registers every
# /opt/shipwright/marketplaces/<name>/ that has the active runtime's manifest:
# .claude-plugin/marketplace.json (Claude) or .agents/plugins/marketplace.json
# (Codex). Both are baked; plugins/ carries each plugin's .claude-plugin and
# .codex-plugin manifests.
COPY --from=build --chown=1000:1000 /app/.claude-plugin /opt/shipwright/marketplaces/app-vitals-agent/.claude-plugin/
COPY --from=build --chown=1000:1000 /app/.agents /opt/shipwright/marketplaces/app-vitals-agent/.agents/
COPY --from=build --chown=1000:1000 /app/plugins /opt/shipwright/marketplaces/app-vitals-agent/plugins/

RUN chmod +x /app/scripts/bin/git

# ─── Playwright chromium-headless-shell (runtime/browser.ts) ──────────────────
# Installed as the already-active USER 1000 under /home/bun, so nothing lands
# root-owned. No --with-deps: the OS-level deps were installed as root in the
# base stage.
ENV PLAYWRIGHT_BROWSERS_PATH=/home/bun/.cache/ms-playwright
RUN bunx playwright install chromium-headless-shell

# ─── Piper offline TTS (voice-out) ────────────────────────────────────────────
# runtime/piper-voice.ts hardcodes the model dir to /app/agent/voices/, so the
# model MUST live at that exact path. The release archive is chosen from the
# build architecture (amd64 -> x86_64, arm64 -> aarch64); any other fails the build.
USER root
ARG PIPER_VERSION=2023.11.14-2
RUN case "$(dpkg --print-architecture)" in \
      amd64) PIPER_ARCH=x86_64 ;; \
      arm64) PIPER_ARCH=aarch64 ;; \
      *) echo "Unsupported architecture for Piper: $(dpkg --print-architecture) (supported: amd64, arm64)" >&2; exit 1 ;; \
    esac \
    && curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o /tmp/piper.tar.gz \
      "https://github.com/rhasspy/piper/releases/download/${PIPER_VERSION}/piper_linux_${PIPER_ARCH}.tar.gz" \
    && tar -xzf /tmp/piper.tar.gz -C /opt \
    && rm /tmp/piper.tar.gz \
    && mkdir -p /app/agent/voices \
    && curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o /app/agent/voices/en_US-hfc_female-medium.onnx \
      "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/hfc_female/medium/en_US-hfc_female-medium.onnx" \
    && curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 -o /app/agent/voices/en_US-hfc_female-medium.onnx.json \
      "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/hfc_female/medium/en_US-hfc_female-medium.onnx.json" \
    && chown -R 1000:1000 /app/agent/voices
ENV PATH="/opt/piper:${PATH}"
USER 1000

VOLUME ["/data/agent-home"]

# Health probe port
EXPOSE 3459

# Base-image contract (downstream images build FROM this one):
#   - marketplaces COPYed to /opt/shipwright/marketplaces/<name>/ are registered
#     at boot by installPlugins() (runtime/setup.ts)
#   - the entrypoint path below is stable
ENTRYPOINT ["bun", "run", "/app/runtime/entrypoint-main.ts"]
