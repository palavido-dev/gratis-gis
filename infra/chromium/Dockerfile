# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Chromium for server-side print, reports and map books.
#
# Debian's own chromium package (BSD-style licence, security updates
# from the Debian security archive) plus gateway.mjs, a small program
# that takes the place of the third-party wrapper this service used
# before. Node's standard modules only; there is nothing to npm-install.
#
# Same Node base as portal-api, so one base to scan and bump.
FROM node:24.22.3-bookworm-slim

# Fonts: Latin, CJK, Thai, Arabic and emoji coverage, so a printed
# label in any script draws a glyph instead of a box. tini reaps the
# helper processes Chromium leaves behind.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium \
      tini \
      ca-certificates \
      fontconfig \
      fonts-liberation \
      fonts-dejavu-core \
      fonts-freefont-ttf \
      fonts-noto-core \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      fonts-ipafont-gothic \
      fonts-wqy-zenhei \
      fonts-thai-tlwg \
      fonts-kacst \
 && fc-cache -f \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

ARG GG_VERSION=dev
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="gratis-gis chromium" \
      org.opencontainers.image.version="${GG_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}"

COPY infra/chromium/gateway.mjs /opt/gateway/gateway.mjs

ENV CHROME_BIN=/usr/bin/chromium \
    PORT=3000 \
    CONCURRENT=3 \
    TIMEOUT=21600000

# The node user (uid 1000). No capabilities are needed.
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --retries=18 --start-period=30s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/gateway/gateway.mjs"]
