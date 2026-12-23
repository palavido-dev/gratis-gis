#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Write release-manifest.json for a release tag: the version, the exact
# commit the tag points at, and the digest of every image published for
# it. publish-images.yml signs this file (cosign, keyless) and attaches
# it to the GitHub release. infra/deploy.sh verifies that signature for
# a release tag (gg_verify_release_manifest in infra/lib-deploy.sh) and
# pulls the images by the digests in the file.
#
#   VERSION=2.5.0 SHA=<commit> OWNER=palavido-dev infra/release-manifest.sh > release-manifest.json
#
# Environment:
#   VERSION   X.Y.Z without the leading v (required)
#   SHA       full commit sha the tag points at (required)
#   OWNER     registry owner (default palavido-dev)
#   DIGEST_CMD  command that prints the sha256 digest of an image ref
#               (default: docker buildx imagetools inspect). Tests set it.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="${VERSION:?VERSION is required}"
sha="${SHA:?SHA is required}"
owner="${OWNER:-palavido-dev}"

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad VERSION: $version" >&2; exit 1; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "SHA must be 40 hex characters" >&2; exit 1; }

images=(postgres portal-api portal-web portal-web-demo pointcloud-worker chromium routing script-runner)

digest_of() {
  if [[ -n "${DIGEST_CMD:-}" ]]; then
    $DIGEST_CMD "$1"
  else
    docker buildx imagetools inspect "$1" --format '{{.Manifest.Digest}}'
  fi
}

compose_rev="$(sed -n 's/^  GRATIS_COMPOSE_REV: &GRATIS_COMPOSE_REV "\([0-9][0-9]*\)".*/\1/p' "$root/infra/docker-compose.nas.yml" | head -n1)"
[[ -n "$compose_rev" ]] || { echo "cannot read GRATIS_COMPOSE_REV" >&2; exit 1; }

entries=()
for name in "${images[@]}"; do
  ref="ghcr.io/${owner}/gratis-gis/${name}:v${version}"
  d="$(digest_of "$ref")"
  [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "no digest for $ref (got '$d')" >&2; exit 1; }
  entries+=("$(jq -n --arg n "$name" --arg r "ghcr.io/${owner}/gratis-gis/${name}@${d}" '{($n): $r}')")
done

printf '%s\n' "${entries[@]}" | jq -s --arg v "$version" --arg c "$sha" --arg rev "$compose_rev" \
  --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
  {
    schema: 1,
    version: $v,
    tag: ("v" + $v),
    commit: $c,
    created: $t,
    images: (add),
    requires_compose_rev: ($rev | tonumber),
    min_from_version: null,
    manual_only: [],
    breaking: []
  }'
