# One image for the app (`next start`), the worker and the one-shot migrate service.
# No `output: "standalone"`: it would leave out the worker, migrate.ts and drizzle/.
# Debian, not Alpine: Debian packages Chromium (Marp) and ffmpeg.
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
# The browser's Sentry settings (compose.yml passes them in; empty: the browser reports
# nothing). Inlined into the pages' scripts, public there: the DSN's key only lets you
# send events. Build arguments, not ENV: nothing of them stays in the image's config.
ARG NEXT_PUBLIC_SENTRY_DSN=""
ARG NEXT_PUBLIC_APP_COMMIT=""
ARG NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE=""
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The build cache (~80 MB) is of no use at run time.
RUN bun run build && rm -rf .next/cache

FROM base AS runtime
ENV NODE_ENV=production
# ffmpeg for the audio overview; Chromium for the slides (marp-cli renders PNG, PDF and
# PPTX with it): Debian's headless shell, the smallest build (no GTK; about 320 MB on top
# of ffmpeg's libraries, the full browser 200 MB more), and Liberation's fonts (Arial's
# metrics) for Marp's default theme. In the app's image too, which is the worker's.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg chromium-headless-shell \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*
# Chromium's sandbox needs user namespaces, which Docker's default seccomp profile denies.
# Without it Chromium only ever renders our own Markdown (HTML off, every text escaped)
# with no network (src/lib/presentation/render.ts).
ENV CHROME_PATH=/usr/bin/chromium-headless-shell CHROME_NO_SANDBOX=1
# A fixed UID/GID: packages installed later can't shift it under the existing `files`
# volume.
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
# The example notebooks' seed (`bun run seed:examples`, run in the worker's container) and
# the documents it adds: only those are in the build context (.dockerignore).
COPY scripts/seed-examples.ts ./scripts/
COPY docs ./docs
USER app
EXPOSE 3000
CMD ["bun", "--bun", "next", "start"]
