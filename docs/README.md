# Documentation index for reviewers

If you are reading the repository to judge whether GratisGIS fits your
environment, start here. Each line says what the page covers and, where it
matters, what has and has not been tested.

## Running it on Azure

- [cloud/azure.md](cloud/azure.md): the whole path on Azure, from the template to
  Microsoft Entra ID sign-in, backups, restore, updates, monitoring and removal.
- [cloud/external-database.md](cloud/external-database.md): a managed Azure
  Database for PostgreSQL server instead of the database on the VM.
- [cloud/azure-hardening.md](cloud/azure-hardening.md): optional hardened image,
  own registry, patching, outbound rules, scanning. Not tested on Azure yet.
- [network-requirements.md](network-requirements.md): every port and host the
  install reaches.
- [deployment.md](deployment.md), [UPGRADING.md](UPGRADING.md),
  [verifying-releases.md](verifying-releases.md): install, upgrade, and checking
  a release's signature.

## What has been tested

- [testing/README.md](testing/README.md): the index of test records, with the
  version and date of each.
- [testing/not-tested.md](testing/not-tested.md): what has **not** been tested.
- [testing/automated-checks.md](testing/automated-checks.md): the checks that run
  on every change.

## Security and access

- [../SECURITY.md](../SECURITY.md): how to report a problem, and fix times.
- [auth-model.md](auth-model.md): how sign-in, tokens, roles and API keys work,
  and what a disabled person can still do.
- [sign-in-providers.md](sign-in-providers.md): Entra, Okta, Google and others,
  requiring your provider, the emergency admin.
- [operations/operator-checklist.md](operations/operator-checklist.md): what an
  operator does when someone leaves, on shared devices, and for restores.
- [operations/secret-rotation.md](operations/secret-rotation.md),
  [operations/request-log.md](operations/request-log.md),
  [operations/behind-a-waf.md](operations/behind-a-waf.md).
- [testing/org-isolation.md](testing/org-isolation.md) and
  [security/raw-sql-inventory.md](security/raw-sql-inventory.md): the isolation
  test suite and the list of every raw SQL site.
- [cloud/backup-design.md](cloud/backup-design.md),
  [cloud/restore-runbook.md](cloud/restore-runbook.md),
  [cloud/file-backup.md](cloud/file-backup.md): backup and restore.

Everything else under `docs/` is reference for using and developing the portal.
