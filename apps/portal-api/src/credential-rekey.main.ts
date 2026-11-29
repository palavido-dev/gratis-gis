// SPDX-License-Identifier: AGPL-3.0-or-later
import { Client } from 'pg';

import { isMultiTenant } from './common/tenancy.js';
import { assertDbRoleForUrl, systemDatabaseUrl } from './prisma/db-role-check.js';
import { assertCredentialKeyConfigured } from './items/credential-cipher.js';
import { formatRekeyReport, rekeyCredentials } from './items/credential-rekey.js';

/**
 * Re-encrypt stored credentials with the current CREDENTIAL_ENCRYPTION_KEY.
 * A dry run by default; `--apply` writes. Safe to stop and run again.
 *
 *   docker compose ... exec portal-api node /app/dist/credential-rekey.main.js
 *   docker compose ... exec portal-api node /app/dist/credential-rekey.main.js --apply
 *
 * Hosted installs (GRATIS_TENANCY=multi) run it on the system login
 * (SYSTEM_DATABASE_URL), which sees every org's rows, and need
 * MIGRATE_DATABASE_URL too: the owner login counts the stored
 * credentials a second time, and the run is not "done" unless the two
 * counts agree. Run as the app login it would see no rows, find nothing
 * to re-encrypt and report done, and removing the old key would then
 * lose every stored credential.
 *
 * Exit code 0 when every credential is on the current key, 1 when some
 * still need a run or cannot be read, 2 on a setup error.
 * See docs/operations/secret-rotation.md.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--apply');
  if (unknown.length > 0) {
    console.error(`Unknown argument: ${unknown.join(' ')}. The only option is --apply.`);
    return 2;
  }
  const multi = isMultiTenant();
  let url: string;
  try {
    url = systemDatabaseUrl(multi);
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const ownerUrl = process.env.MIGRATE_DATABASE_URL?.trim();
  if (multi && !ownerUrl) {
    console.error(
      'MIGRATE_DATABASE_URL (the owner login) is not set. A hosted install needs it for the independent count.',
    );
    return 2;
  }
  try {
    assertCredentialKeyConfigured();
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  if (multi) {
    // Stop before the first query if this is the wrong login.
    await assertDbRoleForUrl('system', url);
  }
  const client = new Client({ connectionString: url });
  const owner = ownerUrl ? new Client({ connectionString: ownerUrl }) : undefined;
  await client.connect();
  try {
    await owner?.connect();
    const report = await rekeyCredentials(client, {
      apply: args.includes('--apply'),
      ...(owner ? { ownerCount: owner } : {}),
    });
    for (const line of formatRekeyReport(report)) console.log(line);
    return report.done ? 0 : 1;
  } finally {
    await client.end();
    await owner?.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`Rekey failed: ${(err as Error).message}`);
    process.exitCode = 2;
  },
);
