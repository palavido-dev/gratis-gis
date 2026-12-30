// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';

import { certValidNow, readCertificate, splitCertificates } from './saml-metadata.js';

/** The most signing certificates a method may hold at once (the old one and the new one, with room for a second change). */
export const MAX_SIGNING_CERTIFICATES = 6;

/** A certificate change that was seen in the provider's metadata and has not been trusted yet. */
export interface PendingCerts {
  /** Certificates in the metadata that the method does not hold. */
  fresh: Array<{ fingerprint: string; notAfter: string; notBefore?: string }>;
  /** Fingerprints the method holds that the metadata no longer lists. */
  gone: string[];
  /** The provider's ID in the metadata is not the one the method was added with. Never trusted here. */
  entityChanged: boolean;
}

export interface CertDelta {
  fresh: Array<{ fingerprint: string; notAfter: string; notBefore: string; b64: string }>;
  gone: string[];
  /** How many of the held certificates that are valid now the metadata still lists. */
  kept: number;
}

function fingerprintsOf(list: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const b64 of list) {
    const info = readCertificate(b64);
    if (info !== null) out.set(info.fingerprint, b64);
  }
  return out;
}

/** What the metadata adds to, and takes away from, the certificates a method holds. Unreadable certificates count as neither. */
export function certDelta(stored: string[], found: string[]): CertDelta {
  const have = fingerprintsOf(stored);
  const seen = fingerprintsOf(found);
  const fresh: CertDelta['fresh'] = [];
  for (const [fingerprint, b64] of seen) {
    if (have.has(fingerprint)) continue;
    const info = readCertificate(b64);
    if (info !== null) fresh.push({ fingerprint, notAfter: info.notAfter.toISOString(), notBefore: info.notBefore.toISOString(), b64 });
  }
  const gone = [...have.keys()].filter((f) => !seen.has(f));
  let kept = 0;
  for (const [fingerprint, b64] of have) {
    const info = readCertificate(b64);
    if (seen.has(fingerprint) && info !== null && certValidNow(info)) kept += 1;
  }
  return { fresh, gone, kept };
}

/** One value for "this change", so the same change is mailed once and a different one is mailed again. */
export function pendingKey(p: PendingCerts): string {
  return createHash('sha256')
    .update(JSON.stringify([p.fresh.map((c) => c.fingerprint).sort(), [...p.gone].sort(), p.entityChanged]))
    .digest('hex');
}

/** What the admin's "Trust it" must send back: a digest of exactly the new certificates they were shown. */
export function trustDigest(fresh: Array<{ fingerprint: string }>): string {
  return createHash('sha256')
    .update(JSON.stringify(fresh.map((c) => c.fingerprint).sort()))
    .digest('hex');
}

/**
 * The certificates a method holds with the new ones added alongside, expired ones left out. Null when that would be
 * more than the cap: the admin has to stop trusting an old one first, and is told so.
 */
export function withTrusted(stored: string[], fresh: Array<{ b64: string }>, now: Date): string[] | null {
  const live = [...stored, ...fresh.map((f) => f.b64)].filter((b) => {
    const i = readCertificate(b);
    return i !== null && i.notAfter.getTime() >= now.getTime();
  });
  const unique = [...new Set(live)];
  return unique.length > MAX_SIGNING_CERTIFICATES ? null : unique;
}

/**
 * The certificates left when one is no longer trusted, or null when that is not allowed: it is not held, or no valid
 * certificate would be left (the last one is never removed, so sign-in never stops by this).
 */
export function withoutCertificate(stored: string[], fingerprint: string, now: Date): string[] | null {
  const keep: string[] = [];
  let found = false;
  for (const b64 of stored) {
    const info = readCertificate(b64);
    if (info !== null && info.fingerprint === fingerprint) found = true;
    else keep.push(b64);
  }
  if (!found) return null;
  // What stays must include a certificate valid now (started and not ended): one that starts later does not keep sign-in working.
  const valid = keep.some((b) => {
    const i = readCertificate(b);
    return i !== null && certValidNow(i, now);
  });
  return valid ? keep : null;
}

/**
 * The certificates left after the expired ones are dropped, or null when nothing should change: nothing has expired, or
 * dropping would leave none that is still valid (then the admin has to act, and the notices say so).
 */
export function withoutExpired(stored: string[], now: Date): string[] | null {
  const keep: string[] = [];
  let dropped = 0;
  for (const b64 of stored) {
    const info = readCertificate(b64);
    if (info !== null && info.notAfter.getTime() < now.getTime()) dropped += 1;
    else keep.push(b64);
  }
  if (dropped === 0) return null;
  const valid = keep.some((b) => {
    const i = readCertificate(b);
    return i !== null && certValidNow(i, now);
  });
  return valid ? keep : null;
}

/** The last day any held certificate is valid (the day sign-in stops working if nothing is done), or null. */
export function lastValidDay(config: Record<string, string>): string | null {
  let latest: Date | null = null;
  for (const b64 of splitCertificates(config.signingCertificate)) {
    const info = readCertificate(b64);
    if (info !== null && (latest === null || info.notAfter.getTime() > latest.getTime())) latest = info.notAfter;
  }
  return latest === null ? null : latest.toISOString().slice(0, 10);
}
