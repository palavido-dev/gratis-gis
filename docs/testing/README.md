# Test records

What has been tested, on which version, on what date, how, with what result, and
what was found and fixed. Pages that describe the code and are not records
(isolation test design, the manual UX checklist) are listed at the end.

## How to read these records

- **Each record names the version it ran on.** A record does not cover any later
  version. Where later changes touched the same area, the record says so, and
  the automated checks ([automated-checks.md](automated-checks.md)) are what
  cover the change.
- **These are our own tests and reviews.** They are not an outside audit, a
  penetration test or a certification.
- Results are reported as recorded. A step that was not run is listed as not run.
  [not-tested.md](not-tested.md) gathers those in one place.
- Measurements describe one setup on one day. They are not capacity promises.

## Records

| Record | Date | Subject | Version |
| --- | --- | --- | --- |
| [azure-tests.md](azure-tests.md) A1 | 2026-12-23 | Azure template, install, secrets, backup to Blob, restore drills, VM backup, logs | Template PR 2032 and 2046, application `f98512b5` to `81afc2c6` |
| [azure-tests.md](azure-tests.md) A2 | 2026-12-23 and 24 | Managed Azure database: setup, migrations, restore, failed upgrade, isolation suite | `c511c85c3`, `3545305d`, `3dfeb1f6` |
| [load-tests.md](load-tests.md) L1, L2 | 2026-12-23, 24 | Simulated phone crews on a 4 vCPU install; managed against bundled database | `f98512b5` to `81afc2c6`, `c511c85c3` |
| [sign-in-tests.md](sign-in-tests.md) S1 | 2026-12-27 | Real Microsoft Entra ID sign-in on an Azure install | `d2881361` |
| [sign-in-tests.md](sign-in-tests.md) S2 | every change | Sign-in against a real Keycloak in CI | current |
| [backup-tests.md](backup-tests.md) B1 | 2026-12-07 and 08 | Continuous database backup on a rented server with S3-compatible storage with Object Lock | `c97c9901` (branch before merge) |
| [automated-checks.md](automated-checks.md) | every change | CI, security scans, isolation suite, Azure template check | current |

## Other test material

- [org-isolation.md](org-isolation.md): how the organization isolation suite works.
- [org-addresses.md](org-addresses.md): the address rules and their tests.
- [ux-checklist.md](ux-checklist.md): a manual walkthrough of the shipped features.
- [../cloud/pitr-test-plan.md](../cloud/pitr-test-plan.md): the backup test plan,
  with its status.
- Reviews by the project itself: source reviews of the whole code base were done
  in December 2026 by reading, without running a live system. They are our own
  reviews, not an outside audit or a penetration test. What they led to is in the
  [CHANGELOG](../../CHANGELOG.md).
