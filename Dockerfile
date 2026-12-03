FROM node:22-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json server.mjs store.mjs view.mjs cover-design.mjs design-variants.mjs site.css site.js ./
RUN install -d -m 0700 -o node -g node /data
ARG BOOKSITE_SOURCE_SHA
RUN printf '%s' "$BOOKSITE_SOURCE_SHA" | grep -Eq '^[a-f0-9]{40}$'
LABEL org.opencontainers.image.revision=$BOOKSITE_SOURCE_SHA
ENV BOOKSITE_SOURCE_SHA=$BOOKSITE_SOURCE_SHA
ENV BOOKSITE_HOST=0.0.0.0 BOOKSITE_DATA_DIR=/data PORT=4173
EXPOSE 4173
USER node
CMD ["node", "server.mjs"]
