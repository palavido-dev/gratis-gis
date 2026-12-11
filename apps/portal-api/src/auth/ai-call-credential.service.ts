// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { currentHost } from '../common/tenant-host.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { esriSigningSecret } from './esri-signing-secret.js';
import { deriveServerSigningKey } from '../storage/signing-key.js';
import { AuthSyncService, type AuthUser } from './auth-sync.service.js';
import {
  AI_CALL_KEY_LABEL,
  AI_CALL_TTL_MS,
  signAiCallCredential,
  verifyAiCallCredential,
} from './ai-call-credential.js';

export interface AiCallRequest {
  /** The handler is marked @McpReadable(). */
  routeAllowed: boolean;
  method: string;
  /** The address this request arrived for, lower case. */
  host: string;
}

/** Mints and checks the in-portal assistant's per-call credential. */
@Injectable()
export class AiCallCredentialService {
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
    this.key = deriveServerSigningKey(secret, AI_CALL_KEY_LABEL);
  }

  mint(a: { userId: string; orgId: string; host: string; turnId: string }, now = Date.now()): string {
    return signAiCallCredential(
      { uid: a.userId, org: a.orgId, host: a.host.toLowerCase(), tid: a.turnId, exp: now + AI_CALL_TTL_MS },
      this.key,
    );
  }

  /** The person a validly signed credential is for, or null. No database read. */
  signedUserId(token: string): string | null {
    return verifyAiCallCredential(token, this.key)?.uid ?? null;
  }

  async resolve(token: string, req: AiCallRequest): Promise<AuthUser> {
    const claims = verifyAiCallCredential(token, this.key);
    const bad = () => new UnauthorizedException('Assistant credential is invalid or expired.');
    if (!claims) throw bad();
    if (!req.routeAllowed || req.method.toUpperCase() !== 'GET') {
      throw new ForbiddenException('The assistant can only use the portal read routes it is given.');
    }
    // Only at the address the question was asked at.
    if (claims.host !== req.host.toLowerCase()) throw bad();
    // And the org that address belongs to must be the org the claim names.
    const hostOrg = currentHost()?.orgId;
    if (hostOrg !== undefined && hostOrg !== claims.org) throw bad();
    // The person must still be a live member of that org: disabling
    // someone stops the next tool call, not the next hour.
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
      throw bad();
    }
    const principal = await this.authSync.principalForUserId(claims.uid);
    if (!principal || principal.orgId !== claims.org) throw bad();
    return { ...principal, authKind: 'ai_call' };
  }
}
