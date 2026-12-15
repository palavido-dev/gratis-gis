#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Exercise infra/release-manifest.sh with a fake digest command.
#   bash infra/release-manifest.test.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cat > "$work/fake" <<'F'
#!/usr/bin/env bash
if [[ "$1" == *"/routing:"* && -n "${FAKE_BAD:-}" ]]; then echo "oops"; exit 0; fi
printf 'sha256:%064d\n' "${#1}"
F
chmod +x "$work/fake"
sha="$(printf 'a%.0s' {1..40})"
out="$(VERSION=2.5.0 SHA="$sha" DIGEST_CMD="$work/fake" bash "$root/infra/release-manifest.sh")"
fail=0
chk() { if ! jq -e "$1" <<<"$out" >/dev/null; then echo "FAIL: $1"; fail=1; fi; }
chk '.schema == 1 and .version == "2.5.0" and .tag == "v2.5.0"'
chk ".commit == \"$sha\""
chk '(.images | keys | length) == 7'
chk '.images["portal-api"] | test("^ghcr.io/palavido-dev/gratis-gis/portal-api@sha256:[0-9]{64}$")'
chk '.requires_compose_rev | type == "number"'
for bad in "VERSION=v2.5.0" "VERSION=2.5" ; do
  if env VERSION=2.5.0 SHA="$sha" DIGEST_CMD="$work/fake" "$bad" bash "$root/infra/release-manifest.sh" >/dev/null 2>&1; then echo "FAIL: accepted $bad"; fail=1; fi
done
if VERSION=2.5.0 SHA=abc DIGEST_CMD="$work/fake" bash "$root/infra/release-manifest.sh" >/dev/null 2>&1; then echo "FAIL: short sha accepted"; fail=1; fi
if FAKE_BAD=1 VERSION=2.5.0 SHA="$sha" DIGEST_CMD="$work/fake" bash "$root/infra/release-manifest.sh" >/dev/null 2>&1; then echo "FAIL: bad digest accepted"; fail=1; fi
[[ "$fail" == 0 ]] && echo "release-manifest tests passed"
exit "$fail"
