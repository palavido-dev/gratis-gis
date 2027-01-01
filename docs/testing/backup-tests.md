# Backup tests

## B1. Continuous database backup against S3-compatible storage (2026-12-07 and 08)

**Version.** Branch at `c97c9901` (the continuous backup design before it was merged),
single-organization stack on a rented Linux server, backup bucket with Object Lock
(governance mode, 14 days) and a 14-day lifecycle. Not the current code.

| Step | Result |
| --- | --- |
| Setup, stanza, check, first full backup against the real bucket | Pass |
| The server's key cannot delete a stored version | Pass (delete by name only hides the file) |
| Expiry with three full backups under the lock | Pass |
| Restore to a time, both databases (the portal database and the sign-in service's) | Pass with limits: a marker row and a sign-in service user were checked through its admin API; no password sign-in |
| Missing objects script | Pass on a local storage service with versioning, **not** on the real bucket; the real attachment API flow was not used |
| Abrupt loss | Pass: 46 s lost (limit 300 s); timed archive after restore 36 s (limit 90 s) |
| Restore onto a second, brand new server with only a read-only key | Pass for the mechanics: about 6 minutes from server created to database restored and checked (restore 27.5 s, replay about a minute). The database held no organization data, so the row count comparison is weak, and nobody signed in on the new server |
| Self-hosted install unaffected by the overlay | Partial: the base Compose file has no archive mode; the literal check on a server without `.env.pitr` was not run |

Found: the step that brings back a hidden file needs a key that may delete versions;
this was not tested on the real bucket.

For the same feature on Azure Blob storage see [azure-tests.md](azure-tests.md) A1.
