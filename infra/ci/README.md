# CI releases and deploys

Releases and deploys run from GitHub Actions, so they need no one's
laptop. A pull request that merges is the only human step.

| To do this | Merge a pull request that |
|---|---|
| Release the portal (vX.Y.Z) | is `chore(release): X.Y.Z` from `release/vX.Y.Z` (`.github/workflows/release-tag.yml`) |
| Release the Android or iOS beta | changes `infra/ci/targets/android.release` or `ios.release` to `X.Y.Z` (`mobile-release-tag.yml`) |
| Deploy a host | changes `infra/ci/targets/<target>.ref` to a main commit sha or a vX.Y.Z tag (`deploy.yml`) |
| Roll a host back | puts the old ref back in that file |

Lines starting with `#` and blank lines in those files are ignored.

The `<target>.ref` files do not exist until a host is first deployed this
way: add one in the pull request that makes the first deploy, with the sha
on a line of its own. A manual run that names a target with no file and
gives no ref stops with a message saying so.

## How a deploy is kept safe

- The ref must be on main. The runner checks it, and the host checks it
  again before it deploys (a host needs `gg-ci-deploy` installed again by
  `setup-deploy-target.sh` to get the second check). The demo target
  refuses a commit whose CI run failed, was cancelled or does not exist; a
  run still in progress is allowed. Staging needs a green run.
- Each host has its own SSH key, stored as a secret of a GitHub
  environment that only main can use. On the host the key is tied to
  `gg-ci-deploy` (`restrict,command=`), so it can only run `deploy <ref>`,
  `rollback` and `status`, with a sha or a release tag as the ref.
- After a deploy the host health URL must answer, then the public one.
  If not, the commit that was live before is deployed again. If the new
  ref adds database migrations, or that cannot be checked, the job stops
  instead, because migrations only go forward.
- Rolling back restores code only. Going back to code older than
  migrations the database already has is refused unless a manual run sets
  `allow_schema_ahead`.
- The runner sends the commit it checked (never a tag name), so a moved
  tag cannot change what is deployed.
- Host, user, health URL and pinned host key are environment secrets, so
  public Actions logs mask them.

## Set up a host (once)

Run `infra/ci/setup-deploy-target.sh` from a machine that has admin SSH
to the host and an authenticated `gh` with admin on the repository. It
creates the key, installs the wrapper, restricts the key, and stores the
secrets. It never prints key material. Revoke a host by
deleting its `gg-ci-deploy-<target>` line from `authorized_keys`.
