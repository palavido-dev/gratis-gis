// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHmac } from 'node:crypto';

import { deriveServerSigningKey } from '../storage/signing-key.js';

/** The longest source description the portal accepts. Real ones are a few hundred characters. */
export const MAX_IDENTITY_LENGTH = 1000;

/** The most sources one lookup may ask about: a big map's layers in one call. */
export const MAX_LOOKUP_SOURCES = 100;

/** The most items one lookup considers for each source: the newest few. */
export const MAX_LOOKUP_CANDIDATES = 5;

/** The most items one lookup checks the caller's access to, in all. Past it the rest are left out (no match, never a wrong one). */
export const MAX_VISIBILITY_CHECKS = 150;

/** The most other-people rows read for each source, newest first, so a few hidden copies cannot hide a visible older one. */
export const MAX_LOOKUP_ROWS_PER_SOURCE = 25;

/** The most records one lookup reads, however many sources it asks about. */
export const MAX_LOOKUP_ROWS = 500;

/**
 * Put a source description in one form, so two people who describe the same feature class
 * differently (case, stray spaces) get the same fingerprint. The ArcGIS Pro add-in already
 * sends a normalized form; this is the portal's own pass, not a trust in the client's.
 */
export function normalizeIdentity(raw: string): string {
  return raw.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The key for one organization: the server secret, a purpose label and the org id. */
export function orgFingerprintKey(secret: string, orgId: string): Buffer {
  return deriveServerSigningKey(secret, `source-fingerprint:${orgId}`);
}

/** The fingerprint of a source in one organization. Two organizations never share one. */
export function fingerprintOf(key: Buffer, identity: string): string {
  return createHmac('sha256', key).update(normalizeIdentity(identity)).digest('hex');
}

/**
 * A short public id for a key (not the key): the start of an HMAC of a fixed word under it. Stored with
 * each fingerprint, so after the signing secret changes, the old records can be recognised as made under
 * an earlier key. They then simply never match, and the layer is published again as a duplicate.
 */
export function keyIdOf(key: Buffer): string {
  return createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);
}
