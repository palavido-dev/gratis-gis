// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { BASEMAP_KEY_PARAM_PATTERN } from '@gratis-gis/shared-types';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  decryptCredential,
  encryptCredential,
} from './credential-cipher.js';

/**
 * Per-item stored credentials for secured external services (#36).
 *
 * Three auth schemes today:
 *   - 'bearer'       : Authorization: Bearer <token>
 *   - 'basic'        : Authorization: Basic <base64(user:pass)>
 *   - 'arcgis_token' : ?token=<token> appended to each request URL
 *   - 'api_key'      : provider key for a keyed basemap (#854)
 *
 * Encryption: AES-256-GCM via credential-cipher.ts. Plaintext
 * never leaves this module's `getCredentialForProxy`; the public
 * read methods only return metadata ("a credential is set, of
 * kind X"). Callers must hold admin on the item to set or clear
 * credentials -- enforcement lives in the controller via the
 * existing canAdmin gate.
 */

export type AuthKind = 'bearer' | 'basic' | 'arcgis_token' | 'api_key';

export const AUTH_KINDS: readonly AuthKind[] = [
  'bearer',
  'basic',
  'arcgis_token',
  'api_key',
];

/** Plaintext payload per scheme, validated at write time. */
export type CredentialPayload =
  | { kind: 'bearer'; token: string }
  | { kind: 'basic'; username: string; password: string }
  // `referer` is set when the token came from our own username and
  // password exchange, which binds it to that referer; the data call
  // must then send the same Referer header.
  | { kind: 'arcgis_token'; token: string; referer?: string }
  // A provider API key for a keyed basemap (#854). `param` is the query
  // parameter the provider reads it from. Never used by the proxy: the
  // basemap carries a `{key}` placeholder and BasemapKeyResolver fills
  // it in for readers allowed to use the key.
  | { kind: 'api_key'; param: string; key: string };

/** Read-side metadata: enough for the editor to render
 *  "credential set ✓" without exposing the secret. */
export interface CredentialMeta {
  kind: AuthKind;
  hasSecret: true;
  updatedAt: Date;
  updatedBy: string;
}

@Injectable()
export class CredentialService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Set or replace the credential for an item. Caller has already
   * been authz-checked at the controller. Plaintext is encrypted
   * synchronously here; the upsert ensures we never have two
   * credentials for the same item.
   */
  async setCredential(
    itemId: string,
    actorId: string,
    payload: CredentialPayload,
  ): Promise<CredentialMeta> {
    if (!AUTH_KINDS.includes(payload.kind)) {
      throw new BadRequestException(`Unknown auth kind: ${payload.kind}`);
    }
    const plaintext = serializePayload(payload);
    const { ciphertext, iv } = encryptCredential(plaintext, itemId);
    const row = await this.prisma.itemCredential.upsert({
      where: { itemId },
      update: {
        authKind: payload.kind,
        encryptedPayload: ciphertext,
        iv,
        updatedBy: actorId,
      },
      create: {
        itemId,
        authKind: payload.kind,
        encryptedPayload: ciphertext,
        iv,
        updatedBy: actorId,
      },
    });
    return {
      kind: row.authKind as AuthKind,
      hasSecret: true,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    };
  }

  /** Read-side metadata. Returns null when no credential is set. */
  async getCredentialMeta(itemId: string): Promise<CredentialMeta | null> {
    const row = await this.prisma.itemCredential.findFirst({
      where: { itemId },
    });
    if (!row) return null;
    return {
      kind: row.authKind as AuthKind,
      hasSecret: true,
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy,
    };
  }

  /**
   * The stored provider keys for a set of basemap items, by item id.
   * Only `api_key` credentials count. A row that no longer decrypts is
   * left out, so the basemap renders without a key rather than failing
   * the whole list. Plaintext stays inside the server process.
   */
  async getBasemapKeys(
    itemIds: string[],
  ): Promise<Map<string, { param: string; key: string }>> {
    const out = new Map<string, { param: string; key: string }>();
    if (itemIds.length === 0) return out;
    const rows = await this.prisma.itemCredential.findMany({
      where: { itemId: { in: itemIds }, authKind: 'api_key' },
    });
    for (const row of rows) {
      try {
        const p = parsePayload(
          'api_key',
          decryptCredential(row.encryptedPayload, row.iv, row.itemId),
        );
        if (p.kind === 'api_key') {
          out.set(row.itemId, { param: p.param, key: p.key });
        }
      } catch {
        // Fail closed for this row only.
      }
    }
    return out;
  }

  /** Drop the credential entirely. No-op when none exists. */
  async clearCredential(itemId: string): Promise<void> {
    await this.prisma.itemCredential.deleteMany({ where: { itemId } });
  }

  /**
   * Resolve the plaintext payload for the proxy controller. Throws
   * NotFoundException when no credential is configured -- callers
   * should let that bubble up as a 404 so a misconfigured item
   * doesn't masquerade as a successful upstream call.
   *
   * Stays in the service module (not exported) so the proxy is the
   * only path that can reach plaintext. The HTTP layer never sees
   * the secret directly: the proxy reads the response body and
   * forwards bytes only.
   */
  async getCredentialForProxy(itemId: string): Promise<CredentialPayload> {
    const row = await this.prisma.itemCredential.findFirst({
      where: { itemId },
    });
    if (!row) {
      throw new NotFoundException('Item has no stored credential');
    }
    let plaintext: string;
    try {
      plaintext = decryptCredential(row.encryptedPayload, row.iv, itemId);
    } catch {
      // Treat decrypt failure (key rotation, tampering, AAD
      // mismatch) the same as "no credential" so the proxy fails
      // closed rather than leaking that something went wrong.
      throw new NotFoundException('Item has no stored credential');
    }
    return parsePayload(row.authKind as AuthKind, plaintext);
  }
}

/** Pack a payload into the JSON shape we store. Kind is implicit
 *  in the column so the JSON only carries the secret fields. */
function serializePayload(payload: CredentialPayload): string {
  switch (payload.kind) {
    case 'bearer':
    case 'arcgis_token':
      if (!payload.token || payload.token.length === 0) {
        throw new BadRequestException('Token must be non-empty');
      }
      return JSON.stringify({ token: payload.token });
    case 'api_key':
      if (!payload.key || payload.key.trim().length === 0) {
        throw new BadRequestException('Key must be non-empty');
      }
      if (!BASEMAP_KEY_PARAM_PATTERN.test(payload.param)) {
        throw new BadRequestException('Key parameter name is not valid');
      }
      return JSON.stringify({ param: payload.param, key: payload.key.trim() });
    case 'basic':
      if (!payload.username || !payload.password) {
        throw new BadRequestException('Username and password are required');
      }
      return JSON.stringify({
        username: payload.username,
        password: payload.password,
      });
  }
}

/** Reverse of serializePayload. Throws if the on-disk shape
 *  doesn't match the kind column (corruption / hand-editing). */
function parsePayload(kind: AuthKind, plaintext: string): CredentialPayload {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(plaintext) as Record<string, unknown>;
  } catch {
    throw new Error('Stored credential JSON is malformed.');
  }
  switch (kind) {
    case 'bearer':
      if (typeof parsed.token !== 'string') {
        throw new Error('Stored bearer credential missing token.');
      }
      return { kind: 'bearer', token: parsed.token };
    case 'arcgis_token':
      if (typeof parsed.token !== 'string') {
        throw new Error('Stored arcgis_token credential missing token.');
      }
      return { kind: 'arcgis_token', token: parsed.token };
    case 'api_key':
      if (typeof parsed.key !== 'string' || typeof parsed.param !== 'string') {
        throw new Error('Stored api_key credential missing key.');
      }
      return { kind: 'api_key', param: parsed.param, key: parsed.key };
    case 'basic':
      if (
        typeof parsed.username !== 'string' ||
        typeof parsed.password !== 'string'
      ) {
        throw new Error('Stored basic credential missing username/password.');
      }
      return {
        kind: 'basic',
        username: parsed.username,
        password: parsed.password,
      };
  }
}
