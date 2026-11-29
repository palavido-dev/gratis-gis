# Secret rotation

## Credential encryption key

`CREDENTIAL_ENCRYPTION_KEY` encrypts the credentials the portal stores
so it can use them later:

- saved service connections (ArcGIS, PostGIS Live and other items with a
  credential), in `item_credential`;
- each organization's AI provider key, in `org_ai_provider`;
- the SMTP password and the OpenAddresses token, in `system_setting`.

Rotate it when it may have leaked (an `.env.prod` copied somewhere it
should not be, an old server, an admin who has left) or when a policy
asks for it. Replacing the key without the steps below makes every
stored credential unreadable.

Each stored credential records which key encrypted it. During a
rotation the portal reads with both keys and writes with the new one, so
nothing stops working at any point.

These steps are for the VPS stack (`infra/docker-compose.prod.yml`).
Rotation on a NAS is not supported yet, because the NAS rewrites its
`env` file on every start.

1. **Back up first.** Make a backup from the admin Backup page and keep
   a copy of `infra/.env.prod`.
2. **Generate a new key:** `openssl rand -base64 32`.
3. **Swap the keys** in `infra/.env.prod`. Move the current value of
   `CREDENTIAL_ENCRYPTION_KEY` into `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS`,
   and put the new key in `CREDENTIAL_ENCRYPTION_KEY`:

   ```
   CREDENTIAL_ENCRYPTION_KEY=<new key>
   CREDENTIAL_ENCRYPTION_KEY_PREVIOUS=<old key>
   ```

   Run `./infra/deploy.sh`. New and changed credentials now use the new
   key, and the old ones still read with the old key.
4. **Check what will change** with a dry run. It writes nothing and
   prints counts only, never a secret:

   ```
   docker compose -f infra/docker-compose.prod.yml exec portal-api \
     node /app/dist/credential-rekey.main.js
   ```

5. **Re-encrypt** with `--apply`:

   ```
   docker compose -f infra/docker-compose.prod.yml exec portal-api \
     node /app/dist/credential-rekey.main.js --apply
   ```

   Each credential is rewritten in its own statement, and only if it has
   not changed since it was read. If the run is interrupted, every
   credential is still readable (with one key or the other), and running
   the command again carries on. It exits with 0 and says
   `Every stored credential uses the current key` when it is finished.
6. **Remove the old key.** Run the dry run from step 4 again, right
   before you remove the key, and only continue if it reports
   `Every stored credential uses the current key`. A dry run from
   before the `--apply` is not enough: saving the geocoder or SMTP
   settings while the rekey runs can write an old-key secret back after
   the rekey has moved it, and a secret under a missing key reads as
   empty with no error. Then clear `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS`
   and run `./infra/deploy.sh` again. From then on the old key opens
   nothing in the live database. Avoid saving settings in the admin area
   while steps 5 and 6 are running.

If the rekey reports **unreadable** credentials, no configured key opens
them, for example because they were saved under a key from before an
earlier rotation. They are left unchanged. Add the key they were written
with to `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS` (several keys can be listed,
separated by commas) and run it again, or re-enter those credentials in
the portal.

**Copies other than the live database.** Point-in-time recovery and
WAL archives, off-site backup copies and database snapshots still hold
credentials encrypted with the old key. Treat the old key as secret for
as long as any of them is kept, and keep it with them if you may restore
from one.

**Keep the old key with your old backups.** A backup made before the
rotation still holds credentials encrypted with the old key. To restore
one, set that key in `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS`, restore, and
run the rekey again.

Rotating this key does not change the upstream secrets themselves. If
the key leaked together with a copy of the database, also change the
passwords and API keys that were stored (the ArcGIS account, the AI
provider key, the SMTP password) at their source.

## Sign-in token secret

`GRATIS_SIGNING_SECRET` (ArcGIS Pro and QGIS sign-in tokens) can be
changed at any time. Set a new random value (`openssl rand -base64 36`)
in `infra/.env.prod` and run `./infra/deploy.sh`. On a NAS, delete the
`GRATIS_SIGNING_SECRET` line from `env` on the `boot` volume and start
the app again; the bootstrap generates a new one. Tokens signed
with the old value stop working at once. They last at most 60 minutes
anyway, and ArcGIS Pro and QGIS ask the user to sign in again.
