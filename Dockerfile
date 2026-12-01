# One image for the app (`next start`), the worker and the one-shot migrate service.
# No `output: "standalone"`: it would leave out the worker, migrate.ts and drizzle/.
# Debian, not Alpine: Chromium (Marp) comes later.
FROM oven/bun:1.4.5 AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# All dependencies, for the build. No install scripts (the lockfile pins what runs).
FROM base AS deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

# Runtime dependencies only: no drizzle-kit, TypeScript, oxlint or Tailwind in the image.
FROM base AS prod-deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts --production

# Needs no secrets: env.ts reads variables on first use, and nothing is prerendered that
# touches the database.
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The build cache (~80 MB) is of no use at run time.
RUN bun run build && rm -rf .next/cache

FROM base AS runtime
ENV NODE_ENV=production
# ffmpeg for the audio overview (M3).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
# A fixed UID/GID: packages installed later (Chromium in M5) can't shift it under the
# existing `files` volume.
RUN groupadd --system --gid 10001 app \
  && useradd --system --uid 10001 --gid app --create-home --home-dir /home/app \
    --shell /usr/sbin/nologin app \
  && mkdir -p /data/files \
  && chown app:app /data/files
COPY --from=prod-deps /app/node_modules ./node_modules
# next start: .next, public, next.config.ts, package.json. The worker and migrate run the
# TypeScript sources with Bun: src, drizzle (the migrations), tsconfig.json (the @/ alias).
# All of it root-owned, read-only for app; only .next/cache is app's (Next writes there at
# run time: image optimization, ISR).
COPY --from=build /app/.next ./.next
RUN mkdir -p .next/cache && chown app:app .next/cache
COPY public ./public
COPY package.json next.config.ts tsconfig.json ./
COPY src ./src
COPY drizzle ./drizzle
USER app
EXPOSE 3000
CMD ["bun", "--bun", "next", "start"]
