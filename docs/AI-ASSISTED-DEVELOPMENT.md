# How GratisGIS uses AI

GratisGIS is built with AI coding tools. This page says how, so users,
contributors, and foundations reviewing the project can judge it on
the facts.

## The short version

- **AI assists. People decide.** Every feature starts as a decision by
  the maintainer, usually from a public issue, a bug report, or a user
  request.
- **AI writes much of the first draft of the code.** The maintainer
  directs it with written plans, design docs, and coding rules kept
  in the repository.
- **The project is built on languages the maintainer already knows
  well.** If AI tools disappeared tomorrow, the maintainer could keep
  supporting and developing GratisGIS, only more slowly.
- **People own the result.** The maintainer answers for the project,
  whoever or whatever typed the code.

Most of the code in GratisGIS was written with AI assistance. That is
not something the project hides. The maintainer sets direction and
makes the design calls. His name is on the product, and he is the one
who answers for it.

## Who decides what

| Decision | Made by |
| --- | --- |
| What to build, and in what order | Maintainer, from public issues and user feedback |
| Architecture, data model, security defaults | Maintainer, written up in `ARCHITECTURE.md` and `docs/` |
| Licensing and dependency choices | Maintainer |
| First draft of code, tests, and docs | Often an AI coding tool, under the maintainer's direction |
| Releases | Maintainer, on the schedule in `docs/VERSIONING.md` |

## Automated checks

These run in GitHub Actions on pushes and pull requests:

- **Type checking, linting, and tests.** The repository has about
  800 test files across the API, web app, and Python client.
- **CodeQL** static analysis for TypeScript (`security.yml`).
- **Semgrep** rules (`semgrep.yml`).
- **Trivy** scans of the source tree and the published container
  images.
- **`pnpm audit`**, which fails the build on high or critical
  advisories.
- **An SPDX header check**, so every first-party source file carries
  `SPDX-License-Identifier: AGPL-3.0-or-later`.
- **Dependabot** for weekly dependency updates. Patch and minor
  updates merge automatically once CI and the security checks pass.
  Major updates are handled by hand.

## Licensing and provenance

- GratisGIS is licensed AGPL-3.0-or-later. Third-party components and
  their licenses are listed in `THIRD_PARTY_NOTICES.md`.
- The code has no proprietary dependencies, and nothing in it is tied
  to one person's machine (no local file paths or OS-specific
  libraries).
- The design, structure, selection, and editing of the code are the
  maintainer's work. AI tools produce drafts within that structure.
  The project knows the law on copyright in AI-assisted code is still
  unsettled in some places. Its position is that the human direction
  described here is real authorship, and it distributes the result
  under the AGPL in good faith.
- The git history has not been rewritten. Commits made by autonomous
  agent tools, such as Cursor's background agent, show the tool as
  author or co-author. Most AI-assisted commits are authored by the
  maintainer, who directed them. Individual commits are not tagged
  for AI use; this page is the project's disclosure instead.

## Outside contributions

- Contributions that used AI are welcome. Say so in the pull request
  description and take responsibility for the change
  (see `CONTRIBUTING.md`).

## How people stay in the loop

- Work is tracked in public
  [issues](https://github.com/palavido-dev/gratis-gis/issues) and
  [discussions](https://github.com/palavido-dev/gratis-gis/discussions).
- The demo site has a feedback form that sends reports to the
  maintainer, so people without a GitHub account can report bugs too.
- Every release has a changelog entry written for people, not
  machines.

## Questions

If you have concerns about how AI is used here, open a discussion or
email the maintainer. The project would rather answer the question
than have it go unasked.
