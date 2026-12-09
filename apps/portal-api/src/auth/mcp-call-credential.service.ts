// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaService } from '../prisma/prisma.service.js';
import { deriveServerSigningKey } from '../storage/signing-key.js';
import { AuthSyncService, type AuthUser } from './auth-sync.service.js';
import {
  MCP_CALL_KEY_LABEL,
  MCP_CALL_TTL_MS,
  signMcpCallCredential,
  verifyMcpCallCredential,
} from './mcp-call-credential.js';

export interface McpCallRequest {
  /** The handler is marked @McpReadable(). */
  routeAllowed: boolean;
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
    this.key = deriveServerSigningKey(cfg.get<string>('MINIO_SECRET_KEY', 'devpassword'), MCP_CALL_KEY_LABEL);
  }

  mint(a: { grantId: string; userId: string; orgId: string; host: string }, now = Date.now()): string {
    return signMcpCallCredential(
      { gid: a.grantId, uid: a.userId, org: a.orgId, host: a.host, exp: now + MCP_CALL_TTL_MS },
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
    if (!req.routeAllowed || req.method.toUpperCase() !== 'GET') {
      throw new ForbiddenException('An assistant can only use the portal read routes it is given.');
    }
    if (req.host !== claims.host) {
      throw new UnauthorizedException('Assistant credential is invalid or expired.');
    }
    // The connection must still exist, for this org and person, and the
    // person must still be a live member: ending a connection or
    // disabling someone stops the next call, not the next hour.
    const grant = await this.prisma.oauthGrant.findFirst({
      where: { id: claims.gid, orgId: claims.org, userId: claims.uid, revokedAt: null },
      select: { id: true },
    });
    if (!grant) throw new UnauthorizedException('Assistant credential is invalid or expired.');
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
    return { ...principal, authKind: 'mcp_call' };
  }
}
