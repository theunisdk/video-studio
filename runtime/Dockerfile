FROM node:24.23.0-bookworm-slim

ARG VIDEO_STUDIO_COMMIT
RUN echo "$VIDEO_STUDIO_COMMIT" | grep -Eqx '[0-9a-f]{40}' || { echo "VIDEO_STUDIO_COMMIT must be a 40-hex commit" >&2; exit 1; }

# Remotion launches Chrome through setpriv whenever it is on PATH, and Lambda refuses setpriv's PR_SET_KEEPCAPS.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fonts-noto-color-emoji fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /usr/local/libexec \
  && dpkg-divert --local --rename --divert /usr/local/libexec/setpriv --add /usr/bin/setpriv

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright KOKORO_CACHE_DIR=/opt/kokoro VIDEO_STUDIO_COMMIT=$VIDEO_STUDIO_COMMIT
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /opt/video-studio
COPY . .

# One layer, so the chmod at the end copies nothing into a second one.
RUN corepack enable pnpm \
  && pnpm install --frozen-lockfile \
  && pnpm --dir runtime install --frozen-lockfile --prod \
  && npx playwright install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* \
  && npx remotion browser ensure \
  && node --import tsx runtime/src/prefetch-kokoro.ts \
  && node --import tsx runtime/src/guide.ts /opt/video-studio/guide.md \
  && chmod -R a+rX /opt

ENTRYPOINT ["node", "--import", "tsx", "runtime/src/handler.ts"]
