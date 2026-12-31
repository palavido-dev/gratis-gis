// SPDX-License-Identifier: AGPL-3.0-or-later
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  _resetKeyCacheForTests,
  credentialKeyId,
  currentCredentialKeyId,
  decryptCredential,
  encryptCredential,
  isCurrentCredentialKey,
  previousCredentialKeyIds,
  storedCredentialKeyId,
} from './credential-cipher.js';

const OLD = randomBytes(32);
const NEW = randomBytes(32);
const OTHER = randomBytes(32);
const b64 = (k: Buffer) => k.toString('base64');

function useKeys(current: Buffer, previous: Buffer[] = []): void {
  process.env.CREDENTIAL_ENCRYPTION_KEY = b64(current);
  if (previous.length > 0) process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS = previous.map(b64).join(',');
  else delete process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
  _resetKeyCacheForTests();
}

/** The payload format written before key ids were recorded. */
function legacyEncrypt(key: Buffer, plaintext: string, aad: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: Buffer.concat([enc, cipher.getAuthTag()]).toString('base64'),
    iv: iv.toString('base64'),
  };
}

const saved = {
  key: process.env.CREDENTIAL_ENCRYPTION_KEY,
  previous: process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS,
};
afterAll(() => {
  if (saved.key === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
  else process.env.CREDENTIAL_ENCRYPTION_KEY = saved.key;
  if (saved.previous === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
  else process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS = saved.previous;
  _resetKeyCacheForTests();
});

describe('credential cipher keys', () => {
  it('writes the current key id into the payload and reads it back', () => {
    useKeys(NEW);
    const enc = encryptCredential('s3cret', 'item-1');
    expect(enc.ciphertext.startsWith(`v2.${credentialKeyId(NEW)}.`)).toBe(true);
    expect(storedCredentialKeyId(enc.ciphertext)).toBe(currentCredentialKeyId());
    expect(isCurrentCredentialKey(enc.ciphertext)).toBe(true);
    expect(decryptCredential(enc.ciphertext, enc.iv, 'item-1')).toBe('s3cret');
    expect(enc.ciphertext).not.toContain('s3cret');
  });

  it('reads a payload written before key ids, with the same key', () => {
    useKeys(OLD);
    const enc = legacyEncrypt(OLD, 'legacy', 'item-1');
    expect(storedCredentialKeyId(enc.ciphertext)).toBeNull();
    expect(isCurrentCredentialKey(enc.ciphertext)).toBe(false);
    expect(decryptCredential(enc.ciphertext, enc.iv, 'item-1')).toBe('legacy');
  });

  it('reads old rows with a retired key after the key changes', () => {
    useKeys(OLD);
    const named = encryptCredential('named-old', 'a');
    const legacy = legacyEncrypt(OLD, 'legacy-old', 'b');
    useKeys(NEW, [OLD]);
    expect(previousCredentialKeyIds()).toEqual([credentialKeyId(OLD)]);
    expect(decryptCredential(named.ciphertext, named.iv, 'a')).toBe('named-old');
    expect(decryptCredential(legacy.ciphertext, legacy.iv, 'b')).toBe('legacy-old');
    expect(isCurrentCredentialKey(named.ciphertext)).toBe(false);
    // New writes use the new key.
    expect(storedCredentialKeyId(encryptCredential('x', 'c').ciphertext)).toBe(credentialKeyId(NEW));
  });

  it('refuses, naming the key id, when the writing key is not configured', () => {
    useKeys(OLD);
    const named = encryptCredential('gone', 'a');
    useKeys(NEW);
    expect(() => decryptCredential(named.ciphertext, named.iv, 'a')).toThrow(credentialKeyId(OLD));
    const legacy = legacyEncrypt(OLD, 'gone', 'a');
    expect(() => decryptCredential(legacy.ciphertext, legacy.iv, 'a')).toThrow();
  });

  it('still binds the owner: a retired key does not open a row moved to another owner', () => {
    useKeys(OLD);
    const enc = encryptCredential('bound', 'owner-1');
    useKeys(NEW, [OLD]);
    expect(() => decryptCredential(enc.ciphertext, enc.iv, 'owner-2')).toThrow();
  });

  it('rejects a tampered key id rather than trying other keys', () => {
    useKeys(NEW, [OLD]);
    const enc = encryptCredential('x', 'a');
    const swapped = enc.ciphertext.replace(credentialKeyId(NEW), credentialKeyId(OLD));
    expect(() => decryptCredential(swapped, enc.iv, 'a')).toThrow();
  });

  it('refuses to start with a malformed retired key, and ignores duplicates', () => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = b64(NEW);
    process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS = 'not base64!';
    _resetKeyCacheForTests();
    expect(() => encryptCredential('x', 'a')).toThrow(/CREDENTIAL_ENCRYPTION_KEY_PREVIOUS/);
    process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS = b64(randomBytes(16));
    _resetKeyCacheForTests();
    expect(() => encryptCredential('x', 'a')).toThrow(/32 bytes/);
    useKeys(NEW, [OLD, NEW, OLD, OTHER]);
    expect(previousCredentialKeyIds()).toEqual([credentialKeyId(OLD), credentialKeyId(OTHER)]);
  });

  it('still accepts a current key written in URL-safe base64', () => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = NEW.toString('base64url');
    delete process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
    _resetKeyCacheForTests();
    expect(currentCredentialKeyId()).toBe(credentialKeyId(NEW));
  });
});

describe('credential rekey sources', () => {
  // credential-rekey.ts lists every table encryptCredential output is
  // stored in. A new caller would otherwise keep its rows on the
  // retired key and break when the operator removes it.
  it('every caller of encryptCredential is a known rekey source', () => {
    const root = join(__dirname, '..');
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('.spec.ts')) {
          const text = readFileSync(path, 'utf8');
          if (/\bencryptCredential\b/.test(text) && !path.endsWith('credential-cipher.ts') && !path.endsWith('credential-rekey.ts')) {
            callers.push(relative(root, path));
          }
        }
      }
    };
    walk(root);
    expect(callers.sort()).toEqual([
      'auth/provider-check.service.ts',
      'backup/offsite.service.ts',
      'export-ago/export-ago.service.ts',
      'export-ago/export-oauth.ts',
      'feed-refresh/feed-secret.ts',
      'geocoder/geocoder-settings.ts',
      'items/credential.service.ts',
      'llm/ai-config.service.ts',
      'notifications/system-settings.service.ts',
    ]);
  });
});

describe('GCM tag length', () => {
  it('a decipher pinned to 16 bytes refuses a truncated tag', () => {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update('secret', 'utf8'), c.final()]);
    const tag = c.getAuthTag();
    const pinned = (t: Buffer) => {
      const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      d.setAuthTag(t);
      return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
    };
    expect(pinned(tag)).toBe('secret');
    expect(() => pinned(tag.subarray(0, 4))).toThrow();
  });
});
