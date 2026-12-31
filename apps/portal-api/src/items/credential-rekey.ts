// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  currentCredentialKeyId,
  decryptCredential,
  encryptCredential,
  isCurrentCredentialKey,
} from './credential-cipher.js';
import { offsiteSecretAadForRow } from '../backup/offsite-config.js';
import { endpointPolicy } from '../backup/offsite-endpoint.js';

/**
 * Re-encrypt every stored credential with the current key
 * (CREDENTIAL_ENCRYPTION_KEY), reading old rows with the retired keys
 * in CREDENTIAL_ENCRYPTION_KEY_PREVIOUS.
 *
 * Crash safety comes from doing one row per statement, each a
 * compare-and-set on the old payload: at any instant a row holds either
 * its old payload (readable with a retired key) or its new one
 * (readable with the current key). There is no third state, so a crash
 * at any point leaves every row readable while both keys are set, and a
 * second run picks up where the first stopped. The compare-and-set also
 * means a credential the app rewrote in the meantime (already under the
 * current key) is left alone.
 *
 * Never logs plaintext or key material.
 */

/** Where credentials live, and the AAD each one was encrypted with. */
export interface CredentialSource {
  table: string;
  pk: string;
  ciphertext: string;
  iv: string;
  /** SQL for the AAD the writer bound, as a text expression on the row. */
  aadSql: string;
  /**
   * When the AAD cannot be written in SQL, aadSql returns text the row
   * gives and this turns it into the AAD the writer bound.
   */
  aadFromRow?: (raw: string) => string;
}

/** The AAD a source's row was written with. */
export function sourceAad(src: CredentialSource, raw: string): string {
  return src.aadFromRow ? src.aadFromRow(raw) : raw;
}

/**
 * Every table that stores encryptCredential output. A new caller of
 * encryptCredential must be added here, or rotation will leave its rows
 * on the retired key (the rekey spec checks this list against the code).
 */
export const CREDENTIAL_SOURCES: readonly CredentialSource[] = [
  // credential.service.ts: AAD is the item id.
  { table: 'item_credential', pk: 'id', ciphertext: 'encrypted_payload', iv: 'iv', aadSql: 'item_id::text' },
  // ai-config.service.ts: AAD is `ai-provider:<org id>`.
  {
    table: 'org_ai_provider',
    pk: 'org_id',
    ciphertext: 'encrypted_secret',
    iv: 'encrypted_secret_iv',
    aadSql: "'ai-provider:' || org_id::text",
  },
  // feed-refresh: AAD is `feed-refresh:<id>`.
  {
    table: 'feed_refresh',
    pk: 'id',
    ciphertext: 'encrypted_secret',
    iv: 'secret_iv',
    aadSql: "'feed-refresh:' || id::text",
  },
  // export-ago: the target org token of a sign-in. AAD is `ago-export:<id>`.
  {
    table: 'ago_export_job',
    pk: 'id',
    ciphertext: 'encrypted_token',
    iv: 'token_iv',
    aadSql: "'ago-export:' || id::text",
  },
  // system-settings.service.ts (smtp) and geocoder-settings.ts
  // (managed-geocoder): AAD is the setting key.
  { table: 'system_setting', pk: 'key', ciphertext: 'encrypted_secret', iv: 'encrypted_secret_iv', aadSql: 'key' },
  // auth/provider-check.service.ts: a person's identity provider refresh token. AAD is `provider-token:<user id>:<alias>`.
  {
    table: 'provider_token',
    pk: 'user_id',
    ciphertext: 'ciphertext',
    iv: 'iv',
    aadSql: "'provider-token:' || user_id::text || ':' || alias",
  },
  // auth/provider-check.service.ts: the sign-in app's client secret. AAD is `provider-check-secret:<org id>:<alias>`.
  {
    table: 'provider_check_secret',
    // Composite key: org and alias, joined.
    pk: "org_id::text || ':' || alias",
    ciphertext: 'ciphertext',
    iv: 'iv',
    aadSql: "'provider-check-secret:' || org_id::text || ':' || alias",
  },
  // backup/offsite.service.ts: the off-site secret key's AAD binds the
  // endpoint and access key id it was saved with (secretAad there);
  // the signing key seed uses a fixed AAD.
  {
    table: 'backup_config',
    pk: 'id',
    ciphertext: 'offsite_secret_encrypted',
    iv: 'offsite_secret_iv',
    // The writer binds the endpoint and key id it resolved, the saved
    // ones or else the server environment's, so this resolves them the
    // same way (offsiteSecretAadForRow) instead of reading columns.
    aadSql:
      "jsonb_build_object('endpoint', offsite_endpoint, 'accessKeyId', offsite_access_key_id)::text",
    aadFromRow: (raw) => {
      const v = JSON.parse(raw) as { endpoint: string | null; accessKeyId: string | null };
      return offsiteSecretAadForRow(
        { offsiteEndpoint: v.endpoint, offsiteAccessKeyId: v.accessKeyId },
        (name) => process.env[name],
        endpointPolicy(),
      );
    },
  },
  {
    table: 'backup_config',
    pk: 'id',
    ciphertext: 'offsite_signing_key_encrypted',
    iv: 'offsite_signing_key_iv',
    aadSql: "'backup-offsite:signing-key'",
  },
];

/** The subset of a pg client this needs. */
export interface Queryable {
  query<R = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface TableReport {
  table: string;
  total: number;
  /** Already on the current key before this run. */
  current: number;
  /** Re-encrypted by this run (0 on a dry run). */
  rekeyed: number;
  /** Would be re-encrypted (dry run), or changed underneath this run. */
  pending: number;
  /** No known key decrypts it. Left untouched. */
  unreadable: number;
}

export interface RekeyOptions {
  apply: boolean;
  /**
   * A second connection, as the table owner, that counts the stored
   * credentials again. Used in multi mode, where the main connection is
   * the system login: a login that saw no rows would find nothing to
   * re-encrypt and report done, and the operator would then remove the
   * old key and lose every credential. `done` needs this independent
   * count to equal the rows seen, table by table.
   */
  ownerCount?: Queryable;
  /** Test hook: throw after this many rows have been rewritten. */
  crashAfterRows?: number;
}

export interface RekeyReport {
  keyId: string;
  apply: boolean;
  tables: TableReport[];
  /** True when every row is on the current key, none is unreadable, and any owner count agrees. */
  done: boolean;
  /** Tables where the owner connection counted other than the rows seen. Empty when it agrees or was not asked. */
  countMismatches: Array<{ table: string; seen: number; owner: number }>;
  /** True when an independent owner count was taken. */
  ownerCounted: boolean;
}

export class SimulatedCrash extends Error {}

export async function rekeyCredentials(client: Queryable, opts: RekeyOptions): Promise<RekeyReport> {
  const keyId = currentCredentialKeyId();
  const tables: TableReport[] = [];
  let rewritten = 0;
  for (const src of CREDENTIAL_SOURCES) {
    const report: TableReport = { table: src.table, total: 0, current: 0, rekeyed: 0, pending: 0, unreadable: 0 };
    tables.push(report);
    // Identifiers come from the constant list above, never from input.
    const { rows } = await client.query<{ pk: string; ct: string; iv: string; aad: string }>(
      `SELECT ${src.pk}::text AS pk, ${src.ciphertext} AS ct, ${src.iv} AS iv, ${src.aadSql} AS aad
       FROM ${src.table}
       WHERE ${src.ciphertext} IS NOT NULL AND ${src.iv} IS NOT NULL
       ORDER BY 1`,
    );
    for (const row of rows) {
      report.total += 1;
      if (isCurrentCredentialKey(row.ct)) {
        report.current += 1;
        continue;
      }
      let plaintext: string;
      try {
        plaintext = decryptCredential(row.ct, row.iv, sourceAad(src, row.aad));
      } catch {
        report.unreadable += 1;
        continue;
      }
      if (!opts.apply) {
        report.pending += 1;
        continue;
      }
      const next = encryptCredential(plaintext, sourceAad(src, row.aad));
      const updated = await client.query(
        `UPDATE ${src.table} SET ${src.ciphertext} = $1, ${src.iv} = $2
         WHERE ${src.pk}::text = $3 AND ${src.ciphertext} = $4 AND ${src.iv} = $5`,
        [next.ciphertext, next.iv, row.pk, row.ct, row.iv],
      );
      if (updated.rowCount === 1) {
        report.rekeyed += 1;
        rewritten += 1;
        if (opts.crashAfterRows !== undefined && rewritten >= opts.crashAfterRows) {
          throw new SimulatedCrash(`stopped after ${rewritten} rows`);
        }
      } else {
        // Rewritten or deleted since the SELECT. A rerun checks it again.
        report.pending += 1;
      }
    }
  }
  const countMismatches: RekeyReport['countMismatches'] = [];
  if (opts.ownerCount) {
    // tables[i] is the report of CREDENTIAL_SOURCES[i] (a table with two
    // credential columns appears twice).
    for (const [i, src] of CREDENTIAL_SOURCES.entries()) {
      const { rows } = await opts.ownerCount.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${src.table}
         WHERE ${src.ciphertext} IS NOT NULL AND ${src.iv} IS NOT NULL`,
      );
      const owner = Number(rows[0]?.n ?? 0);
      const seen = tables[i]?.total ?? 0;
      if (owner !== seen) countMismatches.push({ table: src.table, seen, owner });
    }
  }
  const done =
    countMismatches.length === 0 &&
    tables.every((t) => t.pending === 0 && t.unreadable === 0 && t.current + t.rekeyed === t.total);
  return {
    keyId,
    apply: opts.apply,
    tables,
    done,
    countMismatches,
    ownerCounted: opts.ownerCount !== undefined,
  };
}

/** Lines for the CLI. Counts and table names only. */
export function formatRekeyReport(report: RekeyReport): string[] {
  const lines = [
    `${report.apply ? 'Rekey' : 'Dry run (pass --apply to write)'}: current key ${report.keyId}`,
  ];
  for (const t of report.tables) {
    lines.push(
      `  ${t.table}: ${t.total} stored, ${t.current} already current, ` +
        (report.apply ? `${t.rekeyed} re-encrypted, ${t.pending} changed during the run, ` : `${t.pending} to re-encrypt, `) +
        `${t.unreadable} unreadable`,
    );
  }
  for (const m of report.countMismatches) {
    lines.push(
      `  COUNT MISMATCH in ${m.table}: this connection saw ${m.seen} stored, the owner login counts ${m.owner}. ` +
        'This connection cannot see every row, so nothing below can be trusted.',
    );
  }
  if (report.countMismatches.length > 0) {
    lines.push(
      'Do NOT remove CREDENTIAL_ENCRYPTION_KEY_PREVIOUS. Run this with SYSTEM_DATABASE_URL set to the system login ' +
        '(not the app login).',
    );
  } else if (report.done) {
    lines.push('Every stored credential uses the current key. CREDENTIAL_ENCRYPTION_KEY_PREVIOUS can be removed.' +
      (report.ownerCounted ? ' An independent count on the owner login agrees.' : ''));
  } else if (report.tables.some((t) => t.unreadable > 0)) {
    lines.push(
      'Some credentials cannot be read with any configured key. They were not changed. ' +
        'Add the key they were written with to CREDENTIAL_ENCRYPTION_KEY_PREVIOUS, or re-enter them.',
    );
  } else {
    lines.push('Keep CREDENTIAL_ENCRYPTION_KEY_PREVIOUS set. Run again with --apply until this says every credential is current.');
  }
  return lines;
}
