# Keeping the App Store permission valid

DRAFT. Why some paths have one owner, and the settings that keep it that way.

The iOS field app is distributed through Apple's App Store under the
additional permission in [clients/ios/APP-STORE-EXCEPTION.md](../../clients/ios/APP-STORE-EXCEPTION.md).
That permission is only valid for code whose every copyright holder agreed.
So the paths in [.github/protected-paths.txt](../../.github/protected-paths.txt)
accept changes only from the owner or from someone with a signed [CLA](./CLA.md).

## What enforces it

1. `.github/CODEOWNERS` names `@palavido-dev` for every protected path.
2. Branch protection on `main`: `Protected paths` is one of the 19 required
   status checks (listed in [automated checks](../testing/automated-checks.md#required-on-main)),
   with one approving review required. Administrators can bypass the rules and
   the maintainer merges as an administrator, so for those merges waiting for
   green is the project's own rule. A required job cannot be renamed without
   changing the setting. "Require review from Code Owners" is deliberately left off: our own
   sessions merge as the owner, and GitHub does not let an author approve
   their own pull request, so it would block every merge that touches the
   engine. CODEOWNERS still requests the owner's review and shows who owns
   what. Settings are changed from the PC session; cloud sessions cannot.
3. The `Protected paths` workflow (`scripts/check-protected-paths.mjs`) fails
   a PR when a commit that touches a protected path was authored, committed or
   co-authored by anyone who is not the owner, one of our own tools, or listed
   in `.github/cla-signers.txt`. It also fails when the field engine starts
   importing a file that is not on the protected list.
4. A CLA bot for outside contributors. The check reads
   `.github/cla-signers.txt`. Signing can stay manual (comment, then the owner
   adds the login), or use a CLA Assistant app that writes to that file. Keep
   one source of truth.

Our own sessions commit as the owner, so they pass the check unchanged.

## Limits

- Git author fields can be faked, so the required check stops mistakes and
  casual attempts, not a determined forger. The owner still reads every PR
  that touches these paths before it merges.
- Dependabot bumps to these packages' dependencies pass (not our copyright to
  license). Review them like any change.
- A fix an outside contributor proposes can be re-implemented by the owner
  from a bug report instead of merged, which avoids a CLA entirely.
