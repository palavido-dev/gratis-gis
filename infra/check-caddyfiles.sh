#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# `caddy validate` on every Caddyfile, with placeholder values for the
# variables they read. Catches syntax errors and directive problems
# before a box does. Order-of-directive mistakes (such as a rewrite that
# runs before strip_prefix) are not syntax errors: those are covered by
# keeping dependent directives in a route block.
#
# The tenants file asks for a DNS provider module the stock image lacks,
# so for validation only the provider line and the challenge override are
# replaced by `issuer internal` in a temporary copy.
#
#   ./infra/check-caddyfiles.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${CADDY_VALIDATE_IMAGE:-caddy:2.11}"
command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cp "$SCRIPT_DIR/Caddyfile" "$tmp/Caddyfile"
sed -E -e 's/^(\s*)dns \{\$CLOUD_DNS_PROVIDER\}.*/\1issuer internal/' \
  -e '/^\s*dns_challenge_override_domain /d' \
  "$SCRIPT_DIR/Caddyfile.tenants" > "$tmp/Caddyfile.tenants"
chmod -R a+rX "$tmp"

run() {
  # nosemgrep: generic.secrets.security.detected-bcrypt-hash.detected-bcrypt-hash -- placeholder hash so Caddy can parse the config
  stats_hash='$2a$14$abcdefghijklmnopqrstuuAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  docker run --rm -v "$tmp:/c:ro" \
    -e ACME_EMAIL=ops@example.com -e AUTH_DOMAIN=auth.example.com \
    -e PORTAL_DOMAIN=portal.example.com -e STORAGE_DOMAIN=storage.example.com \
    -e STATS_USER=stats -e STATS_HASH="$stats_hash" \
    -e CLOUD_BASE_DOMAIN=example.com -e CLOUD_DNS_PROVIDER=cloudflare \
    -e ACME_DNS_OVERRIDE_DOMAIN= -e STORAGE_MODE=external -e S3_BUCKET=bucket \
    "$IMAGE" caddy validate --config "/c/$1" --adapter caddyfile
}

for f in Caddyfile Caddyfile.tenants; do
  echo "== $f"
  run "$f"
done
echo "Caddyfiles valid"
