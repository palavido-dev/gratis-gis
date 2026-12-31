// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap, Optional, UnauthorizedException } from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import { isMultiTenant } from '../common/tenancy.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { exactNameForms } from './username-forms.js';
import {
  judge,
  parseAllowedIps,
  emergencyAddressBody,
  providerRequiredBody,
  type ProviderOnlyPolicy,
  type ProviderOnlyVerdict,
} from './provider-only.js';

const CACHE_MS = 15_000;
const ALIAS_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** The alias an operator forces on, or null. Read each time so tests can set it. */
export function envProviderAlias(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.GRATIS_SIGN_IN_PROVIDER_ONLY?.trim().toLowerCase() ?? '';
  return v !== 'off' && ALIAS_RE.test(v) ? v : null;
}

/**
 * True when the operator set GRATIS_SIGN_IN_PROVIDER_ONLY=off. That forces
 * the requirement off whatever the app says, so an operator can get back in
 * when the setting saved in the app locked every admin out.
 */
export function envProviderForcedOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GRATIS_SIGN_IN_PROVIDER_ONLY?.trim().toLowerCase() === 'off';
}

/**
 * Reads the provider-only setting for the org and decides whether a
 * sign-in may pass. The answer is cached for a few seconds, so turning
 * the switch on or off is felt by every request within that time (and at
 * once on the replica that saved it).
 */
@Injectable()
export class ProviderOnlyService implements OnApplicationBootstrap {
  private readonly log = new Logger(ProviderOnlyService.name);
  private readonly cache = new Map<string, { at: number; policy: ProviderOnlyPolicy | null }>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly audit?: AdminAuditService,
  ) {}

  /**
   * When the server's own settings force the requirement on, there is no page
   * to choose an emergency admin on, so say loudly at start-up if
   * GRATIS_BREAK_GLASS_USER does not name an active admin of the organization.
   * (Whether that admin has a password is shown in Admin > Sign-in, which can ask Keycloak.)
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      if (isMultiTenant() || envProviderForcedOff() || envProviderAlias() === null) return;
      const org = await runAsSystem('auth-sync', async () =>
        await this.prisma.organization.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true } }),
      );
      if (!org) return;
      const policy = await this.load(org.id);
      if (policy?.breakGlassUserId === null || policy === null) {
        this.log.warn(
          'GRATIS_SIGN_IN_PROVIDER_ONLY is set, but GRATIS_BREAK_GLASS_USER does not name an active admin of the organization. If the provider is down, nobody can sign in with a password. Set it to an admin who has a password and restart.',
        );
      }
    } catch {
      // A failed check must never stop the server from starting.
    }
  }

  /** Forget cached answers, after the setting changed. */
  invalidate(): void {
    this.cache.clear();
  }

  /**
   * The policy for an org, or null when the install serves many orgs
   * (this control is for one-organization installs) or the switch is off.
   */
  async policyFor(orgId: string): Promise<ProviderOnlyPolicy | null> {
    if (isMultiTenant() || envProviderForcedOff()) return null;
    const hit = this.cache.get(orgId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.policy;
    const policy = await this.load(orgId);
    this.cache.set(orgId, { at: Date.now(), policy });
    return policy;
  }

  private async load(orgId: string): Promise<ProviderOnlyPolicy | null> {
    const org = await runAsSystem('auth-sync', async () =>
      await this.prisma.organization.findFirst({
        where: { id: orgId },
        select: {
          signInProviderOnly: true,
          breakGlassUserId: true,
          breakGlassAllowedIps: true,
        },
      }),
    );
    const envAlias = envProviderAlias();
    const alias = envAlias ?? org?.signInProviderOnly ?? null;
    if (alias === null) return null;
    let breakGlassUserId = org?.breakGlassUserId ?? null;
    let allowedIps: string[] = [];
    try {
      allowedIps = parseAllowedIps(org?.breakGlassAllowedIps ?? []);
    } catch {
      // A damaged list must not widen access: nobody gets in from an unknown place.
      allowedIps = ['0.0.0.0/32'];
    }
    const envUser = process.env.GRATIS_BREAK_GLASS_USER?.trim();
    const activeAdmin = async (by: 'id' | 'username', value: string): Promise<string | null> => {
      const select = { id: true, orgRole: true, deletedAt: true, disabledAt: true } as const;
      const row = await runAsSystem('auth-sync', async () =>
        by === 'id'
          ? await this.prisma.user.findFirst({ where: { orgId, id: value }, select })
          : await this.prisma.user.findFirst({ where: { orgId, username: { in: exactNameForms(value) } }, select }),
      );
      return row && row.orgRole === 'admin' && row.deletedAt === null && row.disabledAt === null ? row.id : null;
    };
    // The exemption holds only while the account is still an active admin,
    // whichever way it was named: a demoted or disabled account loses it.
    if (breakGlassUserId !== null && !(envAlias !== null && envUser)) {
      breakGlassUserId = await activeAdmin('id', breakGlassUserId);
    }
    if (envAlias !== null && envUser) {
      breakGlassUserId = await activeAdmin('username', envUser);
      const envIps = process.env.GRATIS_BREAK_GLASS_IPS?.trim();
      if (envIps) {
        try {
          allowedIps = parseAllowedIps(envIps.split(',').map((s) => s.trim()).filter(Boolean));
        } catch {
          allowedIps = ['0.0.0.0/32'];
        }
      }
    }
    return { alias, breakGlassUserId, allowedIps, source: envAlias !== null ? 'env' : 'org' };
  }

  /** The verdict for one signed-in person. 'refused' means a 401. */
  async verdict(
    orgId: string,
    who: { userId: string; idpAlias: string | null | undefined; ip: string | undefined },
  ): Promise<ProviderOnlyVerdict> {
    const policy = await this.policyFor(orgId);
    if (policy === null) return 'ok';
    return judge(policy, who);
  }

  /** Throws 401 unless the person may use the portal. Audits break-glass use. */
  async enforce(
    user: { id: string; orgId: string },
    idpAlias: string | null | undefined,
    req: { ip?: string | undefined; method?: string | undefined; path?: string | undefined },
  ): Promise<void> {
    const v = await this.verdict(user.orgId, { userId: user.id, idpAlias, ip: req.ip });
    if (v === 'ok') return;
    if (v === 'emergency_address') throw new UnauthorizedException(emergencyAddressBody());
    if (v === 'refused') {
      const policy = await this.policyFor(user.orgId);
      throw new UnauthorizedException(providerRequiredBody(policy?.alias ?? null));
    }
    void this.audit
      ?.record({
        orgId: user.orgId,
        actorUserId: user.id,
        action: 'admin.security',
        targetType: 'break_glass',
        targetId: user.id,
        outcome: 'succeeded',
        detail: { op: 'request', method: req.method ?? '', path: (req.path ?? '').slice(0, 60), ip: req.ip ?? '' },
      })
      .catch((err) => this.log.warn(`Break-glass audit write failed: ${String(err)}`));
  }

  /** Whether this user is the org's break-glass account while the switch is on. */
  async isBreakGlass(orgId: string, userId: string): Promise<boolean> {
    const policy = await this.policyFor(orgId);
    return policy !== null && policy.breakGlassUserId === userId;
  }
}
