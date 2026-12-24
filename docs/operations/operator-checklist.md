# Operator checklist

Short checklists for the people who run a GratisGIS install for an
organization. Each section says what to do and how to confirm it worked,
then links to the page with the details. Nothing here needs new software.

Settings named here are real. The recommended values are our suggestions
for shared devices, not defaults, and not the result of a study. Pick your
own where your security policy says otherwise.

## 1. When someone leaves

Turning a person off at your sign-in provider (Microsoft Entra, Okta and
so on) is not enough on its own. It stops new sign-ins only. Do both:

- [ ] Disable the person at the sign-in provider.
- [ ] In **Admin > Users**, turn the member off. This takes effect on their
      next request (the API caches users for about 10 seconds, and other
      server copies notice within that time), revokes their API keys, and
      turns off the matching Keycloak account so token refreshes fail. On an
      organization that has its own address, only that organization's
      membership is turned off. The login stays enabled for the person's
      other organizations.
- [ ] If they own items or collections other people depend on, reassign
      them first (only the owner or an org admin can).
- [ ] Remove them from groups that grant access to sensitive layers.

How to confirm:

- [ ] For every install: **Admin > Users** shows the member as off, and
      **Admin > Audit** shows the change. Export the audit
      ([request-log.md](request-log.md#3-admin-audit-download)) if you need
      a record for a leaver file.
- [ ] One-organization install: Keycloak also shows the user as disabled.
      You may sign out all of the user's sessions there. The portal does not
      end Keycloak sessions itself, so they can still be listed.
- [ ] Organization with its own address: leave Keycloak alone. Signing out
      that login would also sign the person out of their other
      organizations.
- [ ] If you know of an API key they made, it no longer works.

What still exists after this: unsent work on their phone or browser, and a
copy of whatever they downloaded for offline use. See sections 3 and 4, and
[auth-model.md](../auth-model.md#when-an-identity-provider-turns-someone-off)
for exactly what each credential does after a provider-side disable.

## 2. Sign-in length on shared devices

Three separate limits apply. They are not one setting.

| Where | Setting | Default | Suggested for shared devices |
| --- | --- | --- | --- |
| Web portal cookie | `GRATIS_SESSION_MAX_AGE_SECONDS` on `portal-web` | 365 days | 8 hours (`28800`) |
| Web portal cookie, idle | `GRATIS_SESSION_IDLE_SECONDS` on `portal-web` | no idle check | 30 minutes (`1800`) |
| Web session at the sign-in server | realm idle 1 hour, 10 hours in total | fixed in the realm | leave as is |
| Phone apps and the QGIS and ArcGIS Pro plugin | **Admin > Security**, "Phone and plugin sign-ins": idle limit and optional maximum | idle 30 days, no maximum | idle 3 days, maximum 14 days |

Notes:

- Restart `portal-web` after changing the cookie variables
  ([session.md](session.md)). A shorter cookie does not delete cookies
  already issued.
- A shorter phone limit also applies to sign-ins that already exist, because
  Keycloak checks it at the next refresh
  ([auth-model.md](../auth-model.md#session-security)). Check this once on
  your own install before relying on it.
- A phone whose limit has passed keeps its unsent work and asks for a
  sign-in when it is next online. Expect people to sign in again after a
  holiday.
- Shorter limits mean more sign-ins. If your provider enforces MFA, test
  what a field worker with poor signal experiences at a re-sign-in.

## 3. Handing over, reassigning or losing a tablet

Unsent work (records, drafts and photos waiting to send) stays on the device
after sign-out, on purpose, so nobody loses a day of work
([field-offline-recovery.md](../field-offline-recovery.md)).

Handing a tablet to someone else:

- [ ] The first person sends their work and finishes or discards any
      drafts, then signs out. The phone's sign-out notice says how many edits
      are not sent yet and that they stay on the phone. It does not count
      drafts and photos separately, so check those in the unsent list. Do not
      sign out with work left unless you mean to leave it there.
- [ ] If sending is impossible (no signal), use **Save unsent records to a
      file** in the unsent list, and keep the file somewhere your
      organization controls.
- [ ] The next person signs in with their own account. Work from the first
      person stays under the first person's account, and sends when they
      sign back in.
- [ ] In the browser app, a different person signing in on the same
      browser is asked whether to keep the previous person's unsent rows or
      remove them from the device.

Reassigning a tablet permanently, or a tablet that is lost:

- [ ] Disable the person (section 1). The apps then see the account is off.
- [ ] On company-managed phones, turn on `clear_on_revoke` so the app clears
      that account's downloaded data once the portal confirms the account is
      off. Unsent work is held, not cleared: it stays on the phone, is not
      sent, and sends if the account is turned back on. The person can save
      it to a file (the held-work screen calls this **Save a rescue file**).
      Add `clear_unsent_on_revoke` only if your policy says unsent work must
      be destroyed too. Then it is removed when the person taps Done, or
      after 14 days at the latest. Details,
      including what never triggers a clear (offline, expired sign-in,
      server error): [mobile-device-management.md](../mobile-device-management.md#when-access-is-removed).
- [ ] For a lost device, also use your device management's remote wipe. The
      apps' own clearing only runs when the app can reach the portal.
- [ ] Accept that unsent work on a lost or wiped device is gone unless it
      was sent. This is the reason to send often and to keep rescue files.

## 4. What may be stored offline

The apps keep, on the device: layers and records downloaded for offline use,
offline map areas, and unsent work. Sign-in tokens are kept in the phone's
secure storage (iOS Keychain, Android Keystore-backed storage). The apps
rely on the phone's own storage encryption. They do not add a second layer,
and the browser app keeps its data in the browser's own storage.

For surveys with sensitive answers:

- [ ] Require a screen lock and device encryption through your device
      management. This is the main protection for data on the device.
- [ ] Prefer company-managed phones with `portal_url`, `lock_portal_url`
      and `clear_on_revoke` ([mobile-device-management.md](../mobile-device-management.md)).
- [ ] Decide whether the collection should be taken offline at all. A
      collection that works only online leaves less on the device.
- [ ] Limit what the person can see with sharing: a rows limit of "own
      records" and an area limit
      ([item-permissions.md](../item-permissions.md#limits-on-a-share)).
      These only work when the layer is private and shared by name. If it is
      also shared with the whole organization or public, everyone gets every
      row and a share's own-records limit does nothing. Hiding single
      columns from a reader is not built.
- [ ] Set the voice and track log switches your policy needs
      ([field-app-switches.md](../field-app-switches.md)). Audio questions
      in forms are separate from voice capture and are not affected by the
      switch.
- [ ] Do not use the browser app on shared computers for sensitive work.
      Session expiry alone does not clear cached data; signing out does clear
      cached reads, and leaves unsent work in place.

## 5. Practice a restore

A backup that has never been restored is a hope, not a backup.

- [ ] Turn on continuous database backup and the file backup
      ([backup-design.md](../cloud/backup-design.md),
      [file-backup.md](../cloud/file-backup.md)).
- [ ] Run a restore drill onto a separate copy, never onto the live
      database: [restore-runbook.md](../cloud/restore-runbook.md) and the
      monthly drill, [pitr-test-plan.md](../cloud/pitr-test-plan.md#d-monthly-drill-throwaway-server).
- [ ] Write down the measured times: how long the restore took, the newest
      moment recovered, and how long until a person could sign in. Tell your
      users that number, not a guess.
- [ ] Also restore a deleted file from the file backup, and open a photo
      afterwards.
- [ ] Repeat after any change to storage or the database version, and at
      least once a quarter.
- [ ] Read the status note at the top of the restore runbook for what has
      and has not been proven.

## 6. Request logging and alerts

- [ ] Turn on `REQUEST_LOG=1` if your security team collects logs
      ([request-log.md](request-log.md)). It is off by default. It never
      records URLs, query strings, tokens or bodies, so it shows who called
      which route, not which record.
- [ ] Decide how long logs and the admin audit are kept
      (`GRATIS_ADMIN_AUDIT_RETENTION_DAYS`, default 400 days) and who owns
      exporting them before they are pruned.
- [ ] Collect Keycloak sign-in events too (same page).
- [ ] Choose who gets the alerts, by name, with a backup person: failed
      backups and silence from the backup status check
      ([backup-design.md](../cloud/backup-design.md)), disk space, and
      sign-in anomalies you define in your log tool.
- [ ] Send a test alert and confirm a person receives it. Email delivery of
      backup alerts has not been tested on a real mail path.
- [ ] Run `infra/doctor.sh` after changes and read what it warns about.

## 7. What to keep as proof for each release

Keep these for every version you put into production, in a place your
auditor can reach:

- [ ] The version and commit you deployed, and the release notes
      ([CHANGELOG.md](../../CHANGELOG.md)).
- [ ] The output of the signature check on the release manifest and the
      images, and the SBOM for each image
      ([verifying-releases.md](../verifying-releases.md)). Only deploy a
      build whose checks finished; the release deploy verifies the signed
      manifest and pulls by digest ([UPGRADING.md](../UPGRADING.md)).
- [ ] The pre-upgrade backup, and where it is.
- [ ] The `infra/doctor.sh` output after the upgrade.
- [ ] The date and result of your last restore drill (section 5).
- [ ] Any security reports you received that affect your version, who owns
      each one, and the due date you set. Review them on a schedule; do not
      leave that to whoever notices. Our target fix times are in
      [SECURITY.md](../../SECURITY.md).
