FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 poppler-utils fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node package.json package-lock.json server.mjs store.mjs profile.mjs community.mjs sign-in-limit.mjs view.mjs cover-design.mjs chapter-design.mjs chapter-differences.mjs manuscript-import.mjs design-variants.mjs site.css site.js app.webmanifest app-icon-180.png app-icon-192.png app-icon-512.png newsreader-16pt-regular.woff2 Newsreader-OFL.txt ./
COPY --chown=node:node document-sources ./document-sources
RUN npm ci --omit=dev --ignore-scripts
RUN install -d -m 0700 -o node -g node /data
ARG RAILWAY_GIT_COMMIT_SHA
ARG BOOKSITE_SOURCE_SHA=${RAILWAY_GIT_COMMIT_SHA}
RUN printf '%s' "$BOOKSITE_SOURCE_SHA" | grep -Eq '^[a-f0-9]{40}$' \
    && { test -z "$RAILWAY_GIT_COMMIT_SHA" || test "$BOOKSITE_SOURCE_SHA" = "$RAILWAY_GIT_COMMIT_SHA"; } \
    && printf '%s\n' "$BOOKSITE_SOURCE_SHA" > .booksite-image-revision \
    && chmod 0444 .booksite-image-revision
LABEL org.opencontainers.image.revision=$BOOKSITE_SOURCE_SHA
LABEL org.opencontainers.image.source=https://github.com/fengie/heaven_booksite
ENV BOOKSITE_HOST=0.0.0.0 BOOKSITE_DATA_DIR=/data PORT=4173
EXPOSE 4173
USER node
CMD ["node", "server.mjs"]
