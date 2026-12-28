// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_SETTING, readProviderCheckSetting, type ProviderCheckSetting } from './provider-check.js';

const CACHE_MS = 15_000;

/** The saved provider check settings of an organization, read through a short cache like the provider-only setting. */
@Injectable()
export class ProviderCheckSettingsService {
  private readonly cache = new Map<string, { at: number; raw: unknown }>();

  constructor(private readonly prisma: PrismaService) {}

  invalidate(): void {
    this.cache.clear();
  }

  async forAlias(orgId: string, alias: string): Promise<ProviderCheckSetting> {
    const hit = this.cache.get(orgId);
    if (hit && Date.now() - hit.at < CACHE_MS) return readProviderCheckSetting(hit.raw, alias);
    try {
      const org = await this.prisma.organization.findFirst({ where: { id: orgId }, select: { providerChecks: true } });
      this.cache.set(orgId, { at: Date.now(), raw: org?.providerChecks ?? null });
      return readProviderCheckSetting(org?.providerChecks ?? null, alias);
    } catch {
      // A failed read must never block a request: the check stays off for that call.
      return DEFAULT_SETTING;
    }
  }

  async save(orgId: string, alias: string, setting: ProviderCheckSetting): Promise<void> {
    const org = await this.prisma.organization.findFirst({ where: { id: orgId }, select: { providerChecks: true } });
    const current = (org?.providerChecks ?? {}) as Record<string, unknown>;
    const next = { ...current, [alias]: { enabled: setting.enabled, limitHours: setting.limitHours } };
    await this.prisma.organization.update({
      where: { id: orgId },
      data: { providerChecks: next as unknown as Prisma.InputJsonValue },
    });
    this.invalidate();
  }
}
