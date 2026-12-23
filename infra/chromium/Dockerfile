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

# Bumped by the publish workflow once a week. A cached build would
# otherwise keep the Chromium of the first build for ever, and the
# security updates Debian ships for it would never arrive.
ARG APT_REFRESH=0

# Fonts: the families the previous image shipped (Latin, Roboto, Open
# Sans, Calibri-metric Carlito, CJK, Thai, Arabic, the Indic
# scripts, emoji), so a printed label in any script draws a glyph
# instead of a box and an existing template lays out the same. tini reaps the
# helper processes Chromium leaves behind.
RUN echo "package refresh: ${APT_REFRESH}" \
 && apt-get update \
 && apt-get upgrade -y --no-install-recommends \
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
      fonts-roboto \
      fonts-open-sans \
      fonts-crosextra-carlito \
      fonts-indic \
      fonts-smc \
      fonts-lohit-beng-assamese \
      fonts-lohit-beng-bengali \
      fonts-lohit-deva \
      fonts-lohit-gujr \
      fonts-lohit-guru \
      fonts-lohit-knda \
      fonts-lohit-mlym \
      fonts-lohit-orya \
      fonts-lohit-taml \
      fonts-lohit-taml-classical \
      fonts-lohit-telu \
      fonts-unifont \
      fonts-sil-annapurna \
      fonts-gargi \
      fonts-telu \
      fonts-teluguvijayam \
      fonts-navilu \
      fonts-nakula \
      fonts-sahadeva \
      fonts-samyak \
      fonts-samyak-deva \
      fonts-samyak-gujr \
      fonts-samyak-mlym \
      fonts-samyak-taml \
      fonts-gfs-neohellenic \
      fonts-pagul \
      fonts-sarai \
      fonts-lklug-sinhala \
      fonts-yrsa-rasa \
 && fc-cache -f \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# The gateway needs only node. The npm, npx and corepack that come with the
# Node image are never run here and carry their own dependencies, which the
# image scan counts.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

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
