# Admin service image (ghcr.io/app-vitals/agent-admin)
#
# Build from the repository root:  docker build -f admin/Dockerfile .

FROM ghcr.io/app-vitals/mirror/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS deps

WORKDIR /app

COPY package.json bunfig.toml bun.lock* ./
COPY admin/package.json ./admin/
COPY admin/prisma ./admin/prisma/
COPY admin/prisma.config.ts ./admin/
COPY runtime/package.json ./runtime/
COPY lib/package.json ./lib/
COPY patches/ ./patches/

# --production: devDependencies (semantic-release's nested npm, typescript's native
# tsc) never reach the shipped node_modules.
# typescript is only an optional peer of prisma / @prisma/client, but bun still
# links it (and its native tsc binary) into the store because the lockfile
# carries it; nothing at runtime loads it, so drop it.
RUN if [ -f bun.lock ]; then bun install --frozen-lockfile --production; else bun install --production; fi \
    && rm -rf node_modules/.bun/typescript@* node_modules/.bun/@typescript+* \
              node_modules/.bun/node_modules/typescript node_modules/.bun/node_modules/@typescript

FROM ghcr.io/app-vitals/mirror/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS production

# Upgrade apt/libapt-pkg7.0 past the base image's 3.0.3 (Trivy HIGH CVE-2026-109518, fixed in 3.0.4).
RUN apt-get update \
    && apt-get install -y --only-upgrade apt libapt-pkg7.0 \
    && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/admin/node_modules ./admin/node_modules
COPY --from=deps /app/lib/node_modules ./lib/node_modules

# .dockerignore keeps node_modules, .git and build output out of the context.
COPY . .

# The generated Prisma client is not committed. prisma is a root runtime
# dependency, so run the lockfile-pinned CLI from node_modules (no bunx download).
RUN cd admin && ../node_modules/.bin/prisma generate --schema=prisma/schema

# The account move tool (docs/account-move.md) runs inside this image; loading
# its --help fails the build if the script or anything it imports is missing.
RUN bun admin/src/move-accounts.ts --help > /dev/null

# The secret crypto report and re-encrypt tool (docs/agent-key-files.md) runs
# inside this image; loading its --help fails the build if the script or
# anything it imports is missing.
RUN bun admin/src/secret-crypto-report.ts --help > /dev/null

# The one-shot GitHub PAT migration (docs/encryption-at-rest.md) runs inside
# this image; loading its --help fails the build if the script or anything it
# imports is missing.
RUN bun admin/src/migrate-github-pat-runtime-credential.ts --help > /dev/null

EXPOSE 3000

USER 1000

ENTRYPOINT ["bun", "run", "admin/src/main.ts"]
