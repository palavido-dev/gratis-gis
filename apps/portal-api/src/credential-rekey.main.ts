// SPDX-License-Identifier: AGPL-3.0-or-later
import { Client } from 'pg';

import { assertCredentialKeyConfigured } from './items/credential-cipher.js';
import { formatRekeyReport, rekeyCredentials } from './items/credential-rekey.js';

/**
 * Re-encrypt stored credentials with the current CREDENTIAL_ENCRYPTION_KEY.
 * A dry run by default; `--apply` writes. Safe to stop and run again.
 *
 *   docker compose ... exec portal-api node /app/dist/credential-rekey.main.js
 *   docker compose ... exec portal-api node /app/dist/credential-rekey.main.js --apply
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
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set.');
    return 2;
  }
  try {
    assertCredentialKeyConfigured();
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await rekeyCredentials(client, { apply: args.includes('--apply') });
    for (const line of formatRekeyReport(report)) console.log(line);
    return report.done ? 0 : 1;
  } finally {
    await client.end();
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
