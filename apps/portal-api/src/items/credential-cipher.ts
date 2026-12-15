// SPDX-License-Identifier: AGPL-3.0-or-later
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM encryption for stored credentials (#36).
 *
 * The current key comes from CREDENTIAL_ENCRYPTION_KEY, base64-encoded
 * 32 bytes; every new write uses it. During a key rotation,
 * CREDENTIAL_ENCRYPTION_KEY_PREVIOUS holds the retired key (or several,
 * separated by commas), which is only ever used to decrypt. The IV is
 * per-row, 12 random bytes. The caller's AAD (the item id, org id or
 * setting key) is bound into the GCM tag so a row can't be moved to
 * another owner without failing at decrypt time.
 *
 * Stored payload format, in the existing TEXT columns:
 *   v2.<keyId>.<base64(ciphertext || authTag)>   written from now on
 *   <base64(ciphertext || authTag)>              written before rotation
 * keyId is the first 16 hex characters of SHA-256(key): enough to pick
 * the right key, and it reveals nothing about the key itself. '.' is not
 * in the base64 alphabet, so the two formats cannot be confused. A row
 * in the old format names no key, so decrypt tries each known key; the
 * GCM tag makes a wrong key fail rather than return garbage.
 *
 * Rotation is done by `credential-rekey.main.ts`; see
 * docs/operations/secret-rotation.md.
 */

const KEY_LENGTH = 32; // AES-256
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const PREFIX = 'v2';

interface CredentialKey {
  id: string;
  key: Buffer;
}

interface KeyRing {
  current: CredentialKey;
  previous: CredentialKey[];
}

let cachedRing: KeyRing | null = null;

/** Fingerprint used as the key id in stored payloads. */
export function credentialKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function decodeKey(raw: string, name: string): CredentialKey {
  const text = raw.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    throw new Error(`${name} must be base64-encoded.`);
  }
  const key = Buffer.from(text, 'base64');
  if (key.length !== KEY_LENGTH) {
    throw new Error(`${name} must decode to ${KEY_LENGTH} bytes (got ${key.length}).`);
  }
  return { id: credentialKeyId(key), key };
}

/**
 * Load the current key and any retired keys. Cached after the first
 * read. Throws synchronously if a key is missing or malformed: a
 * deployment without a key cannot store credentials at all, and a
 * mistyped retired key would silently make rows unreadable.
 */
function loadKeys(): KeyRing {
  if (cachedRing) return cachedRing;
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'CREDENTIAL_ENCRYPTION_KEY is not set. Generate one with: ' +
        "node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"",
    );
  }
  const current = decodeKey(raw, 'CREDENTIAL_ENCRYPTION_KEY');
  const previous: CredentialKey[] = [];
  for (const part of (process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS ?? '').split(',')) {
    if (part.trim() === '') continue;
    const key = decodeKey(part, 'Each CREDENTIAL_ENCRYPTION_KEY_PREVIOUS entry');
    // The current key listed again, or a retired key listed twice,
    // changes nothing; skip it rather than refuse to start.
    if (key.id === current.id || previous.some((p) => p.id === key.id)) continue;
    previous.push(key);
  }
  cachedRing = { current, previous };
  return cachedRing;
}

/**
 * Throw (with the same message encrypt would) unless the keys are set
 * and valid. For callers that must know before they write anything
 * that a credential will be storable, so they do not leave a half-made
 * record behind when it is not.
 */
export function assertCredentialKeyConfigured(): void {
  loadKeys();
}

/** Id of the key new writes use. */
export function currentCredentialKeyId(): string {
  return loadKeys().current.id;
}

/** Ids of the retired keys this process can still decrypt with. */
export function previousCredentialKeyIds(): string[] {
  return loadKeys().previous.map((k) => k.id);
}

/**
 * The key id a stored payload names, or null for a payload written
 * before key ids were recorded.
 */
export function storedCredentialKeyId(ciphertext: string): string | null {
  const parts = ciphertext.split('.');
  return parts.length === 3 && parts[0] === PREFIX ? parts[1]! : null;
}

/** True when the payload is already encrypted with the current key. */
export function isCurrentCredentialKey(ciphertext: string): boolean {
  return storedCredentialKeyId(ciphertext) === currentCredentialKeyId();
}

/**
 * Encrypt a plaintext string for storage with the current key. Returns
 * the IV and the tagged payload, ready for TEXT columns. `aad` is bound
 * into the GCM tag; pass the owner id so a row can't silently move
 * between owners at the SQL level.
 */
export function encryptCredential(
  plaintext: string,
  aad: string,
): { ciphertext: string; iv: string } {
  const { current } = loadKeys();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', current.key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: `${PREFIX}.${current.id}.${Buffer.concat([enc, tag]).toString('base64')}`,
    iv: iv.toString('base64'),
  };
}

function decryptWith(key: Buffer, body: Buffer, ivBuf: Buffer, aad: string): string {
  const ct = body.subarray(0, body.length - TAG_LENGTH);
  const tag = body.subarray(body.length - TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', key, ivBuf, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/**
 * Decrypt a stored credential with whichever known key wrote it.
 * Throws if no known key matches, the AAD (owner id) does not match
 * what was encrypted, or the payload has been tampered with. Callers
 * should treat any thrown Error as "credential unusable, behave as if
 * there is no credential."
 */
export function decryptCredential(ciphertext: string, iv: string, aad: string): string {
  const ring = loadKeys();
  const ivBuf = Buffer.from(iv, 'base64');
  if (ivBuf.length !== IV_LENGTH) {
    throw new Error(`IV must be ${IV_LENGTH} bytes after base64 decode.`);
  }
  const named = storedCredentialKeyId(ciphertext);
  const body = Buffer.from(named === null ? ciphertext : ciphertext.split('.')[2]!, 'base64');
  if (body.length <= TAG_LENGTH) {
    throw new Error('Ciphertext too short to contain a GCM tag.');
  }
  const keys = [ring.current, ...ring.previous];
  if (named !== null) {
    const match = keys.find((k) => k.id === named);
    if (!match) {
      throw new Error(`Credential was encrypted with key ${named}, which this install does not have.`);
    }
    return decryptWith(match.key, body, ivBuf, aad);
  }
  let lastError: unknown = null;
  for (const k of keys) {
    try {
      return decryptWith(k.key, body, ivBuf, aad);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Credential could not be decrypted.');
}

/**
 * Test-only helper: clear the cached keys. Lets test setup change
 * CREDENTIAL_ENCRYPTION_KEY(_PREVIOUS) between cases without restarting
 * the Node process. Not exported through the items service; only
 * called directly from test files and the rekey CLI.
 */
export function _resetKeyCacheForTests(): void {
  cachedRing = null;
}
