# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Travel time engine (#857) for the VPS and NAS stacks: Valhalla plus
# infra/routing/supervisor.sh baked in (a pasted NAS compose file has no
# checkout to mount from). The VPS stack pulls this same image for a
# release, or builds it with GG_BUILD_ON_BOX=1 (#1372).
#
# The base is Valhalla 3.9.3 by digest, the build measured in
# plan/routing-engine-comparison.md. This is the only place the digest
# is pinned.
FROM ghcr.io/valhalla/valhalla@sha256:2d93fa977082bd57b19b74d19ea57413e5caba13b3ce71d72f50477ace37e06a

# Pull in Ubuntu security updates published since the pinned Valhalla
# build, so the image scan does not go red on OS-package CVEs that are
# already fixed upstream. Compose sets the runtime user, so switching
# to root for the install is safe.
USER root
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

ARG GG_VERSION=dev
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="gratis-gis routing" \
      org.opencontainers.image.version="${GG_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}"

COPY infra/routing/supervisor.sh /opt/routing/supervisor.sh

# The compose file also sets the user (10100:10100) so it can share the
# routing-data volume with portal-worker. Run as that user by default
# too, since the upgrade step above switched to root.
USER 10100:10100
ENTRYPOINT ["/bin/bash", "/opt/routing/supervisor.sh"]
