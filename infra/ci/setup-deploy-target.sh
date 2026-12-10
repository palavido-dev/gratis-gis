#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# One-time setup of CI deploys for one host, run by the repo owner from
# a machine that already has admin SSH to the host and an authenticated
# `gh` with admin on this repository. It never prints key material.
#
#   infra/ci/setup-deploy-target.sh \
#     --env deploy-demo --target demo \
#     --ssh root@HOST --repo-dir /opt/gratis-gis \
#     --health-url https://DOMAIN/health [--pre-hook 'cmd'] \
#     [--ssh-opts '-i /path/to/admin-key']
#
# What it does:
#   1. Makes a fresh ed25519 key pair in a temp dir.
#   2. Installs infra/ci/gg-ci-deploy on the host and writes its config.
#   3. Adds the public key to the host with `restrict,command=` so the
#      key can only run the deploy wrapper.
#   4. Pins the host key, creates the GitHub environment (main only), stores the private key as an environment
#      secret, and the host details as environment variables.
#   5. Deletes the temp dir. The private key lives only in GitHub.
set -euo pipefail

env_name="" target="" ssh_dest="" repo_dir="" health="" pre_hook="" ssh_opts=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) env_name="$2"; shift 2 ;;
    --target) target="$2"; shift 2 ;;
    --ssh) ssh_dest="$2"; shift 2 ;;
    --repo-dir) repo_dir="$2"; shift 2 ;;
    --health-url) health="$2"; shift 2 ;;
    --pre-hook) pre_hook="$2"; shift 2 ;;
    --ssh-opts) ssh_opts="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
for v in env_name target ssh_dest repo_dir health; do
  [[ -n "${!v}" ]] || { echo "missing --${v//_/-}" >&2; exit 2; }
done
[[ "$target" =~ ^[a-z0-9-]+$ ]] || { echo "bad --target" >&2; exit 2; }

repo="${GG_REPO:-palavido-dev/gratis-gis}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
host="${ssh_dest#*@}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# shellcheck disable=SC2086
ssh_admin() { ssh $ssh_opts -o BatchMode=yes "$ssh_dest" "$@"; }
# shellcheck disable=SC2086
scp_admin() { scp $ssh_opts -o BatchMode=yes "$@"; }

ssh-keygen -q -t ed25519 -N '' -C "gg-ci-deploy-$target" -f "$tmp/key"

if grep -q $'\r' "$here/gg-ci-deploy"; then
  echo "gg-ci-deploy has CRLF line endings (a Windows checkout); it would fail with bash\\r on the host. Fix with: git checkout -- infra/ci (the repo forces LF) or dos2unix." >&2
  exit 1
fi
scp_admin "$here/gg-ci-deploy" "$ssh_dest:/tmp/gg-ci-deploy.new"
conf="$(printf 'REPO_DIR=%s\nHEALTH_URL=%s\nPRE_DEPLOY_HOOK=%s\n' "$repo_dir" "$health" "$pre_hook")"
pub="$(cat "$tmp/key.pub")"
ssh_admin "sudo -n true 2>/dev/null || [ \"\$(id -u)\" = 0 ]" \
  || { echo "need root or passwordless sudo on the host" >&2; exit 1; }
ssh_admin "bash -s" <<REMOTE
set -euo pipefail
S=""; [ "\$(id -u)" = 0 ] || S="sudo -n"
\$S install -m 0755 -o root -g root /tmp/gg-ci-deploy.new /usr/local/sbin/gg-ci-deploy
rm -f /tmp/gg-ci-deploy.new
\$S mkdir -p /etc/gratisgis /var/lib/gratisgis-ci
# The wrapper runs as the ssh user and reads its config from here. The
# directory is root-owned and open to that user's group only; the files
# in it keep their own modes.
\$S chown root:"\$(id -gn)" /etc/gratisgis
\$S chmod 750 /etc/gratisgis
cat <<'CONFEOF' | \$S tee /etc/gratisgis/ci-deploy.conf >/dev/null
$conf
CONFEOF
\$S chown root:"\$(id -gn)" /etc/gratisgis/ci-deploy.conf
\$S chmod 640 /etc/gratisgis/ci-deploy.conf
\$S chown "\$(id -un)" /var/lib/gratisgis-ci
\$S mkdir -p /var/lock && \$S touch /var/lock/gratisgis-deploy.lock && \$S chown "\$(id -un)" /var/lock/gratisgis-deploy.lock
# /var/lock is a tmpfs on most hosts; recreate the lock file at boot.
printf 'f /var/lock/gratisgis-deploy.lock 0644 %s - -\n' "\$(id -un)" | \$S tee /etc/tmpfiles.d/gratisgis-ci.conf >/dev/null
mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys
grep -v 'gg-ci-deploy-$target\$' ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.new || true
printf '%s\n' 'restrict,command="/usr/local/sbin/gg-ci-deploy" $pub' >> ~/.ssh/authorized_keys.new
mv ~/.ssh/authorized_keys.new ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
REMOTE

# The pinned host key comes from this machine's own known_hosts, which
# the admin already trusts. ssh-keyscan would trust whatever answers.
known="$(ssh-keygen -F "$host" 2>/dev/null | grep -v '^#' || true)"
if [[ -z "$known" ]]; then
  echo "No entry for $host in known_hosts. Connect to it once by hand first." >&2
  exit 1
fi

gh api -X PUT "repos/$repo/environments/$env_name" --input - >/dev/null <<JSON
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
JSON
gh api -X POST "repos/$repo/environments/$env_name/deployment-branch-policies" -f name=main -f type=branch >/dev/null 2>&1 \
  || echo "Note: main policy not added (already there, or the call failed); check the environment's branch rules." >&2

gh secret set DEPLOY_SSH_KEY --env "$env_name" --repo "$repo" <"$tmp/key" >/dev/null
# Secrets, not variables: Actions logs of this public repository would
# show variables, and masks only apply to secrets.
gh secret set DEPLOY_HOST --env "$env_name" --repo "$repo" --body "$host" >/dev/null
gh secret set DEPLOY_USER --env "$env_name" --repo "$repo" --body "${ssh_dest%@*}" >/dev/null
printf '%s\n' "$known" | gh secret set DEPLOY_KNOWN_HOSTS --env "$env_name" --repo "$repo" >/dev/null
gh secret set DEPLOY_HEALTH_URL --env "$env_name" --repo "$repo" --body "$health" >/dev/null

echo "Done: $target is set up. Environment $env_name has the key and host details."
