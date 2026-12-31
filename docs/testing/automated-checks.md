# Automated checks that run on every change

These run in GitHub Actions on pull requests and on pushes to `main` (and to
the `release/x.y.x` branches where noted). The definitions are in
[`.github/workflows`](../../.github/workflows). The project's own rule
is to merge only with green checks and a review. GitHub enforces the
required checks listed below on `main`, and container images are
published only for a commit whose CI and Security runs passed. These
checks test the code and the scripts. They do not
replace the real-environment runs in the other records here, and a green run
says nothing about anything the checks do not cover (see [not-tested.md](not-tested.md)).

## Every pull request and every push to main

| Check (workflow, job) | What it does |
| --- | --- |
| CI, "Lint, typecheck, test, build" | Lint, type check, unit tests and the build of the API and web app. Includes the repository's own guards for raw SQL (every raw query site is listed in [../security/raw-sql-inventory.md](../security/raw-sql-inventory.md)) and for database batching rules |
| CI, organization isolation (same job) | Starts the real API against a real PostgreSQL with two organizations and calls every route as the wrong organization, in single mode, with several organizations, and with each organization at its own address ([org-isolation.md](org-isolation.md)). Runs again through a non-superuser database administrator, as on a managed server. CI fails if the suites are skipped |
| CI, "SPDX license headers", "Documented version matches package.json" | Licence header and version consistency |
| CI, "Append idempotency and analysis lease" | Database tests of the observation log's append and lease rules |
| CI, "External database setup and migrations as a plain owner" | Runs `init-external-db.sh` as a non-superuser administrator, then all migrations as the plain owner login, the isolation suite through the restricted logins, and the upgrade script's external-database handling |
| CI, "External database certificate checks" | `verify-full` and `require` certificate behaviour with psql, Node, JDBC and Prisma against a private authority |
| CI, "Backup and password recovery scripts", "Keycloak reset and maintenance gate" | Recovery scripts, and against a real Keycloak: password reset, provider group claims, provider-only sign-in, the text a disabled user gets, the portal account and the install step that adds sign-in claims |
| CI, "Playwright UX journeys", "Playwright hosted-mode journeys" | Browser journeys through the web app; the second runs them with each organization at its own address |
| CI, "NAS compose config", "Fresh-clone pnpm dev" | The Compose files render, and a fresh checkout starts in development mode |
| CI, "DuckDB spatial under the page policy" | Checks that analysis in the browser still works under the page's content security policy |
| CI, upgrade script tests (`infra/lib-upgrade.test.sh`, `infra/upgrade-external.test.sh`) | The upgrade script's safety copy, check and rollback logic, including for an external database |
| Security, "pnpm audit" | Known vulnerabilities in dependencies |
| Security, "Trivy filesystem scan", "Trivy image scan" | Vulnerabilities and misconfiguration in the repository and the built images. Images of third-party services (Keycloak, Caddy, storage, browser) are scanned in a report-only job |
| Security, "CodeQL (typescript)" | Static analysis of the TypeScript code |
| Semgrep | The project's own rule fixtures run on every change; a report-only job runs the community rule packs |
| Gitleaks | Secret scanning of new commits on every pull request |
| Protected paths | Keeps the code covered by the iOS app's licence permission inside its list, and flags a commit to it from anyone but the owner or a contributor agreement signer |
| Field app parity, Question type parity | Fail a pull request that leaves the Android and iPhone apps out of step, or adds a form question type that the web form and both phone apps do not all name |
| Dependabot auto-merge gate | Tests the rules that decide which dependency updates may merge themselves |

## Only when the matching files change

| Check | Runs when | What it does |
| --- | --- | --- |
| Azure template (`azure-bicep.yml`) | `infra/azure/**` | Builds and lints the Bicep template, checks the example parameters, runs ShellCheck, checks the first-boot text is unchanged, and runs the tests for the secret sync, seeding, metadata guard, registry login and server parameter scripts |
| Continuous backup on Azurite (`pitr-azurite.yml`) | Backup scripts, Compose files for the database | Setup, status, restore and expire against an Azure Blob emulator (a shared key only, not a managed identity) |
| File backup (`files-backup.yml`) | File copy scripts | ShellCheck and shell tests, and copy and restore against Azurite |
| CI, "Android client", "Android emulator", "Android release smoke" | Android client files change | Android unit tests, an emulator run and a release build smoke test |
| CI, "Unit tests on a simulator" (`ios-spike.yml`) | iPhone app files change | The iPhone app's unit tests on a macOS simulator |
| CI, "NAS compose boot" | NAS files change | A stack boots on the NAS Compose files |
| CI, "Python client", "Point-cloud worker unit tests" | Those packages change | Their unit tests |
| Postgres image (`postgres-image.yml`) | `infra/postgres/**` | Builds the database image |

## On a schedule

| Check | When | What it does |
| --- | --- | --- |
| Security (all scanners) | Mondays | Re-scans in case advisories change without a code change |
| Gitleaks, full history | Mondays | Scans the whole history. Known false positives are listed in `.gitleaksignore` |
| OWASP ZAP baseline | Wednesdays | A passive scan of a running stack on the NAS Compose files. Report only |
| Anonymous smoke test of the public demo | Daily | Loads public pages of the demo |
| Publish images | Mondays, and on a green main | Rebuilds images; only the tip of `main` whose CI and Security runs passed is published |

## Required on main

Branch protection on `main` requires these 19 checks and one approving review.
"Require branches to be up to date" is off. Administrators can bypass the
rules, and the maintainer merges as an administrator, so for those merges
waiting for green checks is the project's own rule, not something GitHub
enforces.

1. Lint, typecheck, test, build
2. SPDX license headers
3. Documented version matches package.json
4. Append idempotency and analysis lease
5. External database setup and migrations as a plain owner
6. External database certificate checks (psql, Node, JDBC, Prisma)
7. Backup and password recovery scripts
8. Keycloak reset and maintenance gate
9. Playwright UX journeys
10. Playwright hosted-mode journeys
11. DuckDB spatial under the page policy
12. Android client
13. Android emulator
14. Security summary
15. semgrep
16. gitleaks (new commits)
17. Protected paths
18. Field app parity
19. Question type parity

GitHub matches a required check by its job name, so a job in this list cannot
be renamed without changing the setting at the same time. A renamed job would
otherwise never report and would block every pull request.

## Release gate

Container images are published only for a commit whose CI and Security runs
passed. A release tag's images are signed, and the signed manifest of image
digests is checked by `deploy.sh` before it pulls anything
([../UPGRADING.md](../UPGRADING.md)).

## What these are not

Passing them is not an outside audit, a penetration test or a certification.
They check specific, written expectations. The Azurite jobs, for example, do not
test managed identity sign-in, soft delete or immutability; those were checked
on a real subscription ([azure-tests.md](azure-tests.md)).
