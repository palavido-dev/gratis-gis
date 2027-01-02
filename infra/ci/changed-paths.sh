#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Decides which slow CI jobs a change can affect, so a pull request that
# only touches one area does not pay for the others.
#
#   infra/ci/changed-paths.sh           (in a workflow; writes $GITHUB_OUTPUT)
#   infra/ci/changed-paths.sh --self-test
#
# Outputs (each "true" or "false"):
#   android   Android client, emulator and release smoke jobs
#   nas       NAS compose boot job
#   pointcloud  point-cloud worker unit tests
#   python    Python client job
#   images    Trivy image scans (anything that can change an image)
#
# Everything is "true" for a push to main, a tag, a manual run, a scan
# that cannot list the changed files, and any change to this script or
# to the CI workflows, so the full suite still gates every release.
# A job skipped through `if:` reports success to branch protection, so
# required checks never hang waiting for a job that did not run.
#
# Environment: EVENT_NAME, REPO, PR_NUMBER, GH_TOKEN (pull requests only).
set -euo pipefail

# classify: reads changed paths on stdin, prints "name=true|false" lines.
classify() {
  local files
  files="$(cat)"
  local all=false
  if [ -z "$files" ] || grep -qE '^(infra/ci/|\.github/workflows/(ci|security)\.yml$)' <<<"$files"; then
    all=true
  fi
  match() { # match <name> <extended regex>
    if [ "$all" = true ] || grep -qE "$2" <<<"$files"; then echo "$1=true"; else echo "$1=false"; fi
  }
  # The field engine bundle is built from the workspace packages the
  # Android jobs consume (network-trace tracing included), so a lockfile
  # or shared-package change counts.
  # tools/voice-cases/ holds the spoken cases the Android voice test reads too.
  match android '^(clients/android/|tools/voice-cases/|packages/(field-engine|form-schema|network-trace|shared-types)/|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|package\.json$|tsconfig\.base\.json$|turbo\.json$|patches/)'
  # The NAS boot job pulls published edge images and boots the pasted
  # compose file, so only the compose and install files matter.
  match nas '^(infra/|deploy/|docker-compose)'
  # test_runner_units.py also reads the shared parser cases below.
  match pointcloud '^(tools/pointcloud-worker/|apps/portal-api/src/storage/object-key-cases\.json$)'
  match python '^clients/python/'
  # Images: everything except areas that never reach an image. Docs,
  # Markdown, e2e tests, the Android client and the Python client's
  # tests stay out. The rest of clients/python is copied into the
  # script-runner image, so it counts.
  if [ "$all" = true ] || grep -qvE '^(docs/|e2e/|clients/android/|clients/python/tests/|tools/voice-cases/|.*\.md$)' <<<"$files"; then
    echo "images=true"
  else
    echo "images=false"
  fi
}

self_test() {
  local out fail=0
  check() { # check <description> <expected lines, space separated> <<< files
    out="$(classify | tr '\n' ' ')"
    if [ "$out" != "$2 " ]; then echo "FAIL $1: got '$out' want '$2'"; fail=1; else echo "ok   $1"; fi
  }
  check "android only" "android=true nas=false pointcloud=false python=false images=false" \
    <<<"clients/android/app/build.gradle.kts"
  check "shared voice cases" "android=true nas=false pointcloud=false python=false images=false" \
    <<<"tools/voice-cases/voice-cases.json"
  check "docs only" "android=false nas=false pointcloud=false python=false images=false" \
    <<<"docs/foo.md"
  check "api code" "android=false nas=false pointcloud=false python=false images=true" \
    <<<"apps/portal-api/src/x.ts"
  check "python client code reaches an image" "android=false nas=false pointcloud=false python=true images=true" \
    <<<"clients/python/pyproject.toml"
  check "python client tests only" "android=false nas=false pointcloud=false python=true images=false" \
    <<<"clients/python/tests/test_x.py"
  check "shared parser cases" "android=false nas=false pointcloud=true python=false images=true" \
    <<<"apps/portal-api/src/storage/object-key-cases.json"
  check "network trace engine code" "android=true nas=false pointcloud=false python=false images=true" \
    <<<"packages/network-trace/src/prepare.ts"
  check "lockfile" "android=true nas=false pointcloud=false python=false images=true" \
    <<<"pnpm-lock.yaml"
  check "workflow edit runs all" "android=true nas=true pointcloud=true python=true images=true" \
    <<<".github/workflows/ci.yml"
  check "empty runs all" "android=true nas=true pointcloud=true python=true images=true" \
    <<<""
  return $fail
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
  exit $?
fi

emit() { # emit <lines>: to GITHUB_OUTPUT when set, else stdout
  if [ -n "${GITHUB_OUTPUT:-}" ]; then cat >>"$GITHUB_OUTPUT"; else cat; fi
}

files=""
if [ "${EVENT_NAME:-}" = "pull_request" ] && [ -n "${PR_NUMBER:-}" ]; then
  # Any failure, or a list at the API's 3000-file cap, clears the list
  # so classify() runs everything.
  if ! files="$(gh api --paginate "repos/${REPO}/pulls/${PR_NUMBER}/files?per_page=100" \
    --jq '.[] | .filename, (.previous_filename // empty)' 2>/dev/null)"; then
    files=""
  fi
  if [ "$(printf '%s\n' "$files" | sed '/^$/d' | wc -l)" -ge 3000 ]; then files=""; fi
fi

printf '%s\n' "$files" | sed '/^$/d' | classify | tee /dev/stderr | emit
