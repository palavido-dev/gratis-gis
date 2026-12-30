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

  private readonly samlCache = new Map<string, { at: number; aliases: Set<string> }>();

  /**
   * The organization's live SAML methods, by name (a cached read of the pins kept when each was added). A SAML
   * method has no refresh token to ask about, so it is held to a sign-in age instead, switched on for every one.
   */
  async samlAliases(orgId: string): Promise<Set<string>> {
    const hit = this.samlCache.get(orgId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.aliases;
    try {
      const rows = await this.prisma.providerSamlPin.findMany({ where: { orgId, removedAt: null }, select: { alias: true } });
      const aliases = new Set(rows.map((r) => r.alias));
      this.samlCache.set(orgId, { at: Date.now(), aliases });
      return aliases;
    } catch {
      // A failed read must never block a request: no SAML limit for that call.
      return new Set();
    }
  }

  /** Whether any method of the organization has the check switched on (a cached read; the environment can still force it off). */
  async anyEnabled(orgId: string): Promise<boolean> {
    const hit = this.cache.get(orgId);
    let raw: unknown;
    if (hit && Date.now() - hit.at < CACHE_MS) raw = hit.raw;
    else {
      try {
        const org = await this.prisma.organization.findFirst({ where: { id: orgId }, select: { providerChecks: true } });
        raw = org?.providerChecks ?? null;
        this.cache.set(orgId, { at: Date.now(), raw });
      } catch {
        return false;
      }
    }
    if (raw === null || typeof raw !== 'object') return false;
    return Object.values(raw as Record<string, unknown>).some((v) => (v as { enabled?: unknown } | null)?.enabled === true);
  }

  async save(orgId: string, alias: string, setting: Omit<ProviderCheckSetting, 'enabledAt'>): Promise<void> {
    const org = await this.prisma.organization.findFirst({ where: { id: orgId }, select: { providerChecks: true } });
    const current = (org?.providerChecks ?? {}) as Record<string, unknown>;
    const before = readProviderCheckSetting(current, alias);
    // The time the switch went on is kept while it stays on, so people with no stored token have a fixed start.
    const enabledAt = setting.enabled ? (before.enabled && before.enabledAt ? before.enabledAt : new Date()) : null;
    const next = {
      ...current,
      [alias]: {
        enabled: setting.enabled,
        ...(setting.limitSaved ? { limitHours: setting.limitHours } : {}),
        ...(enabledAt ? { enabledAt: enabledAt.toISOString() } : {}),
      },
    };
    await this.prisma.organization.update({
      where: { id: orgId },
      data: { providerChecks: next as unknown as Prisma.InputJsonValue },
    });
    this.invalidate();
  }
}
