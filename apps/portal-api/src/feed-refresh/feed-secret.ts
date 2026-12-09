// SPDX-License-Identifier: AGPL-3.0-or-later
import { decryptCredential, encryptCredential } from '../items/credential-cipher.js';

/** AAD binds the secret to its feed row, so a row cannot be moved. */
export function feedSecretAad(feedId: string): string {
  return `feed-refresh:${feedId}`;
}

export function encryptFeedSecret(feedId: string, value: string): { ciphertext: string; iv: string } {
  return encryptCredential(value, feedSecretAad(feedId));
}

/** Plaintext of a stored secret, or null when none is stored or it cannot be read. */
export function decryptFeedSecret(
  feedId: string,
  row: { encryptedSecret: string | null; secretIv: string | null },
): string | null {
  if (!row.encryptedSecret || !row.secretIv) return null;
  try {
    return decryptCredential(row.encryptedSecret, row.secretIv, feedSecretAad(feedId));
  } catch {
    return null;
  }
}
