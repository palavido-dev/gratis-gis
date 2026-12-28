# Contributing to GratisGIS

Thanks for considering contributing! This doc explains how the project is
organized and how to propose changes.

New to the project, or a GIS student who does not write much code?
Start with [docs/STUDENTS.md](./docs/STUDENTS.md). Docs, testing,
translations, and feedback are all welcome contributions.

AI tools and agents are welcome here. What I'm hoping to build is a
community of people who care about GIS and this project. So please
don't open any pull requests that are paid for through a third-party
bounty platform, such as Averray. If you found GratisGIS that way and it
interests you, come say hi in
[Discussions](https://github.com/palavido-dev/gratis-gis/discussions).
I'd love to have you.

## Project state

GratisGIS is at the version shown on the
[latest release](https://github.com/palavido-dev/gratis-gis/releases/latest). The core portal, web maps, forms, App
Builder, field PWA, and the observation-log engine with Cedar policy
authorization are the supported surface (see the status section in the
[README](./README.md)). Dashboards ship as web-app layouts, including
KPI Dashboard and Operations Board. Dedicated document report templates
are not built yet. A native iPhone app is on the
[App Store](https://apps.apple.com/app/id6843453653), and a native
Android app is in beta. The public
surface in [docs/VERSIONING.md](./docs/VERSIONING.md) follows semver;
internals under `packages/` may still move. The issue tracker reflects
near-term work from [ROADMAP.md](./ROADMAP.md).

Translations and locale review: see
[CONTRIBUTING-TRANSLATIONS.md](./CONTRIBUTING-TRANSLATIONS.md)
(Weblate is the chosen platform; git PRs are the workflow until
hosting lands).

## Branching & PRs

Releases go out on the second Tuesday of each month (see
[docs/VERSIONING.md](./docs/VERSIONING.md#release-schedule)). In the
week before, main takes fixes only; a feature PR that is ready then
merges after the release.

- `main` is always deployable.
- Feature work happens on branches named `feat/<short-slug>`; bug fixes on
  `fix/<short-slug>`.
- PRs require passing CI (lint, typecheck, test, build).
- Dependabot opens dependency pull requests (see
  `.github/dependabot.yml`). Patch and minor updates squash-merge
  themselves once the CI and Security workflows are green
  (`.github/workflows/dependabot-automerge.yml`). A grouped update
  merges only when every dependency in the group is patch or minor,
  so the highest bump is patch or minor too. A major stays open for Matthew,
  including a group that contains one. A Node base-image bump uses
  the same rule. The workflow does not check out the pull request.

## Commit messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(portal-api): add /groups/:id/members endpoint
fix(portal-web): don't crash on items with no thumbnail
docs: flesh out deployment guide
```

## Code style

- Prettier + ESLint are enforced. Run `pnpm format && pnpm lint`.
- TypeScript strict mode is non-negotiable; don't `any`-your-way-out.
- Shared contracts go in `packages/shared-types`. If a type is used by
  two or more apps, move it there.

## UX: guided before raw input

A hard product rule, not a suggestion. If a feature asks a user for a
non-trivial input (polygon, schema, list of values, URL, color, rows
of data), the **primary path must be visual, guided, or upload**:
draw on a map, pick from a list, upload a file, choose an existing
portal item, step through a wizard. Raw paste / typed-JSON / manual
coordinate entry is an *advanced fallback* behind a disclosure, not
the default way in. See the full rule in
[docs/design-system.md](./docs/design-system.md#principles) (rule 7).

Reviewers: if a PR adds a surface that lands on a textarea or a long
text input as the primary entry point, push back and ask for the
guided path first. The paste field can live in the PR, just not at
the front.

## How this project is built

Matthew designs and directs the project, and he is the final say. AI
assists with the coding. Releases follow the monthly schedule in
[docs/VERSIONING.md](./docs/VERSIONING.md#release-schedule). Matthew
makes the product, security-default, and licensing calls. The full
account of how AI is used, and the checks every change passes, is in
[docs/AI-ASSISTED-DEVELOPMENT.md](./docs/AI-ASSISTED-DEVELOPMENT.md).

Contributions that used AI assistance are welcome when the contributor
takes responsibility for the change and says so in the pull request
description.

## Writing style (code comments, docs, commits, PRs)

These rules apply everywhere we write prose for this project: code
comments, commit messages, PR descriptions, docs, and markdown files.

- **No em dashes.** Do not use the em dash character (U+2014), and do
  not use two consecutive hyphens as a substitute for one. Pick a comma,
  colon, period, or parenthesis based on what the sentence actually
  needs.
- **Say when AI assisted with the writing.** Put that in the pull
  request description, as described in
  [How this project is built](#how-this-project-is-built). You still
  own the change.
- **Plain, direct prose.** Short sentences over long ones. Concrete nouns
  over puffy abstractions. No "we're excited to announce" style.
- **Commit messages** follow [Conventional Commits](https://www.conventionalcommits.org/)
  and contain no em dashes and no marketing tone.

A pre-commit check may be added later to enforce the em dash rule
automatically; until then, self-policing is expected.

## Documentation with every behavior change

Keep docs continuously up to date. Ship documentation **in the
same PR (and preferably the same commits) as the code** — not as
a later follow-up. If a PR changes something a person can see or
call:

- Update or add help under `apps/portal-web/content/help/`
  (including rewriting pages that describe options the code does
  not implement).
- If the help page names a UI control, tab, wizard, dialog, or
  multi-step process the reader has to perform, include a real
  screenshot under `apps/portal-web/public/help/` and reference
  it from the markdown. No exceptions. See
  [`docs/help-screenshots.md`](./docs/help-screenshots.md).
- Add a plain-English entry at the top of
  `apps/portal-web/content/changelog/user-visible.md` when a
  non-technical visitor would notice (this feeds the landing-page
  What's new card and `/whats-new`). When cutting a version tag,
  add a `## [X.Y.Z] - YYYY-MM-DD` banner above that release's
  entries so the history page can group by version.
- Update `CHANGELOG.md` under Unreleased.
- Touch README / `docs/*` / package READMEs when the public
  surface or status line moved.

Skip What's new for pure internals; still update help and
CHANGELOG when an existing page or engineer note would be wrong.

## Tests

- Unit tests live next to source (`foo.ts` → `foo.spec.ts`).
- The authorization algorithm (`items/sharing.service.ts`) must have
  high coverage. it's the bedrock.

## Where should my change go?

| Change | Location |
| --- | --- |
| Add a new item type | `packages/shared-types` + `prisma/schema.prisma` + docs |
| New backend endpoint | `apps/portal-api/src/<module>` |
| Change how sharing works | `apps/portal-api/src/items/sharing.service.ts` (review carefully!) |
| New shared UI component | `packages/ui` |
| New app (field-app, app-builder, …) | `apps/<name>` |
| Infra (Docker Compose, installer, deploy scripts) | `/infra` |

Dev and production infra both live in `/infra` (`docker-compose.yml`,
`docker-compose.prod.yml`, `docker-compose.nas.yml`, `install.sh`,
`bootstrap.sh`, `deploy.sh`, `nas-init.py`). There is no Helm chart
and no TrueNAS catalog app. `/deploy` only holds a placeholder for a
future `get.gratisgis.org` one-liner; the script there exits without
installing anything. Stack changes do not go in `/deploy`. The
one-paste NAS file is `infra/docker-compose.nas.yml`, generated from
`docker-compose.nas.yml.tmpl` and `nas-init.py`.

## Licensing

GratisGIS is licensed under the GNU Affero General Public License,
version 3.0 or later (AGPL-3.0-or-later). See [LICENSE](./LICENSE) for
the full text.

By submitting a contribution (pull request, patch, doc edit, anything
touching this repository), you agree that your contribution is licensed
under the same AGPL-3.0-or-later terms as the rest of the project. No
separate Contributor License Agreement is required.

One exception: the iOS field app and the field engine files bundled into it
(listed in [.github/protected-paths.txt](./.github/protected-paths.txt)) are
distributed through the App Store, which needs every copyright holder's
agreement to an additional permission. Pull requests that change those paths
need a signed [CLA](./docs/legal/CLA.md) first, or can be left as a bug report
for the maintainer to fix. See [docs/legal/PROTECTED-PATHS.md](./docs/legal/PROTECTED-PATHS.md).

New source files should carry an SPDX header on the first line:

```
// SPDX-License-Identifier: AGPL-3.0-or-later
```

(Or the equivalent comment syntax for the file's language.) A shell
script keeps its shebang on line 1 and puts the header on the next
line. A `'use client'` file keeps that directive as the first
statement, with the header comment on the line above it, which is
what the existing client components do. The existing tree was swept
in one pass; please do not remove headers when editing.

`pnpm check:spdx` (CI runs `scripts/check-spdx.sh`) fails when a
tracked source file is missing
`SPDX-License-Identifier: AGPL-3.0-or-later` in its first 10 lines.
Do not add a header to an applied Prisma migration under
`apps/portal-api/prisma/migrations/`: editing one changes its
checksum. `next-env.d.ts` is exempt because Next.js rewrites it.
The rest of the exemption list is in the script.
