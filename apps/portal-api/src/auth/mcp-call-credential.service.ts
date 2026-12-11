// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { labelClient } from '../oauth/oauth-core.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { esriSigningSecret } from './esri-signing-secret.js';
import { deriveServerSigningKey } from '../storage/signing-key.js';
import { AuthSyncService, type AuthUser } from './auth-sync.service.js';
import type { McpCap } from './mcp-decorators.js';
import {
  MCP_CALL_KEY_LABEL,
  CAP_RULES,
  MCP_CALL_TTL_MS,
  type McpCallCap,
  signMcpCallCredential,
  verifyMcpCallCredential,
} from './mcp-call-credential.js';

export interface McpCallRequest {
  /** The handler is marked @McpReadable(). */
  routeAllowed: boolean;
  /** The capability the handler is marked with (@McpCreatable()), if any. */
  routeCap?: McpCap | undefined;
  method: string;
  /** The address this request arrived for, lower case. */
  host: string;
}

/** Mints and checks the assistant's per-call credential. */
@Injectable()
export class McpCallCredentialService {
  private readonly key: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly authSync: AuthSyncService,
    cfg: ConfigService,
  ) {
    // The credential stands for a whole user, so it is signed with the
    // dedicated signing secret, not the storage secret other services hold.
    // Older installs without one fall back to the storage secret
    // (esri-signing-secret.ts).
    const { secret } = esriSigningSecret({
      GRATIS_SIGNING_SECRET: cfg.get<string>('GRATIS_SIGNING_SECRET'),
      MINIO_SECRET_KEY: cfg.get<string>('MINIO_SECRET_KEY'),
    });
    this.key = deriveServerSigningKey(secret, MCP_CALL_KEY_LABEL);
  }

  mint(a: { grantId: string; userId: string; orgId: string; cap?: McpCallCap }, now = Date.now()): string {
    return signMcpCallCredential(
      { cap: a.cap ?? 'read', gid: a.grantId, uid: a.userId, org: a.orgId, exp: now + MCP_CALL_TTL_MS },
      this.key,
    );
  }

  /** The person a validly signed credential is for, or null. No database read. */
  signedUserId(token: string): string | null {
    return verifyMcpCallCredential(token, this.key)?.uid ?? null;
  }

  async resolve(token: string, req: McpCallRequest): Promise<AuthUser> {
    const claims = verifyMcpCallCredential(token, this.key);
    if (!claims) throw new UnauthorizedException('Assistant credential is invalid or expired.');
    // Each credential does one kind of thing. A read credential is GET on a
    // readable route; a create credential is POST on a create-door route.
    // Any other pairing is refused, including a create credential on a read
    // route and a read credential on the create door.
    const method = req.method.toUpperCase();
    if (claims.cap === 'read') {
      if (!req.routeAllowed || method !== 'GET' || req.routeCap !== undefined) {
        throw new ForbiddenException('An assistant can only use the portal read routes it is given.');
      }
    } else if (req.routeCap !== claims.cap || !CAP_RULES[claims.cap].methods.includes(method)) {
      throw new ForbiddenException('This assistant credential only works on the routes of its own kind.');
    }
    // The connection must still exist, for this org and person, and the
    // person must still be a live member: ending a connection or
    // disabling someone stops the next call, not the next hour.
    const grant = await this.prisma.oauthGrant.findFirst({
      where: { id: claims.gid, orgId: claims.org, userId: claims.uid, revokedAt: null },
      select: { hostname: true, scopes: true, client: { select: { name: true, redirectUris: true } } },
    });
    // Only at the address the connection was made at.
    if (!grant || grant.hostname !== req.host) throw new UnauthorizedException('Assistant credential is invalid or expired.');
    if (claims.cap !== 'read') {
      // The person's own yes (the grant's scope) AND the org's switch, read
      // now: turning the switch off stops the next call, not the next token.
      const rule = CAP_RULES[claims.cap];
      const org = await this.prisma.organization.findFirst({
        where: { id: claims.org },
        select: { mcpEnabled: true, assistantCreateEnabled: true, assistantEditEnabled: true },
      });
      if (!grant.scopes.includes(rule.scope) || org?.mcpEnabled !== true || org[rule.orgFlag] !== true) {
        throw new ForbiddenException('This connection is not allowed to do that.');
      }
    }
    const row = await this.prisma.user.findFirst({
      where: { id: claims.uid, orgId: claims.org },
      select: { deletedAt: true, disabledAt: true, autoDisableAt: true, orgRole: true },
    });
    if (
      !row ||
      row.deletedAt !== null ||
      row.disabledAt !== null ||
      row.orgRole === 'guest' ||
      (row.autoDisableAt !== null && row.autoDisableAt.getTime() <= Date.now() && row.orgRole !== 'admin')
    ) {
      throw new UnauthorizedException('Assistant credential is invalid or expired.');
    }
    const principal = await this.authSync.principalForUserId(claims.uid);
    if (!principal || principal.orgId !== claims.org) {
      throw new UnauthorizedException('Assistant credential is invalid or expired.');
    }
    return {
      ...principal,
      authKind: 'mcp_call',
      mcpGrant: {
        id: claims.gid,
        // Only a name the portal can vouch for is shown; see labelClient.
        client: labelClient(grant.client.redirectUris).known,
      },
    };
  }
}
