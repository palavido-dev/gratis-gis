// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_SETTING, readProviderCheckSetting, type ProviderCheckSetting } from './provider-check.js';

const CACHE_MS = 15_000;
const SAML_LIST_MS = 5 * 60_000;

/** The saved provider check settings of an organization, read through a short cache like the provider-only setting. */
@Injectable()
export class ProviderCheckSettingsService {
  private readonly logger = new Logger(ProviderCheckSettingsService.name);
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

  private readonly samlCache = new Map<string, { at: number; aliases: Set<string>; signedOut: Map<string, Date> }>();
  private readonly authTimeSeen = new Map<string, boolean>();

  /** Whether the latest sign-in through a SAML method carried a sign-in time (auth_time). Without one its limit cannot work. */
  noteAuthTime(alias: string, present: boolean): void {
    this.authTimeSeen.set(alias, present);
  }

  /** True when the latest token through the method had no sign-in time, so the daily limit is not being applied. */
  authTimeMissing(alias: string): boolean {
    return this.authTimeSeen.get(alias) === false;
  }

  private samlLister: (() => Promise<string[]>) | null = null;
  private listed: { at: number; aliases: string[] } | null = null;
  private refreshing: Promise<void> | null = null;
  private lastFailed = false;

  /**
   * Where to ask which sign-in methods are SAML in Keycloak (set by the admin module, which owns that connection).
   * Where SAML is switched on, the list is read once now, in the background.
   */
  setSamlLister(fn: (() => Promise<string[]>) | null): void {
    this.samlLister = fn;
    this.listed = null;
    this.samlCache.clear();
    if (fn !== null && process.env.GRATIS_SAML === 'on') this.refreshList();
  }

  /** One read of Keycloak at a time, never awaited by a request. The last known list is kept when it fails. */
  private refreshList(): void {
    if (this.samlLister === null || this.refreshing !== null) return;
    const lister = this.samlLister;
    this.refreshing = (async () => {
      try {
        const aliases = await lister();
        this.listed = { at: Date.now(), aliases };
        this.lastFailed = false;
      } catch (e) {
        // Keep the last known list, and wait the full interval before trying again. Say so once per outage.
        this.listed = { at: Date.now(), aliases: this.listed?.aliases ?? [] };
        if (!this.lastFailed) {
          this.logger.warn(`Could not read the SAML sign-in methods from Keycloak (${e instanceof Error ? e.message : 'error'}); using the last known list.`);
        }
        this.lastFailed = true;
      } finally {
        this.refreshing = null;
        this.samlCache.clear();
      }
    })();
  }

  /**
   * The SAML methods Keycloak held at the last read, which may be minutes old. A request never waits for the read:
   * an old or missing list starts a refresh in the background. Nothing is read at all while SAML is switched off
   * and no pinned SAML method is known (`known`), so installs without SAML never ask Keycloak.
   */
  private fromKeycloak(known: boolean): string[] {
    if (this.samlLister === null) return [];
    const stale = this.listed === null || Date.now() - this.listed.at >= SAML_LIST_MS;
    if (stale && (known || process.env.GRATIS_SAML === 'on')) this.refreshList();
    return this.listed?.aliases ?? [];
  }

  /**
   * The organization's live SAML methods, by name: the pins kept when each was added, plus any SAML method Keycloak
   * held at the last read (one made by hand has no pin, and an unexpected SAML method is the one to hold to a sign-in
   * age). A SAML method has no refresh token to ask about, so it is held to a sign-in age instead.
   */
  async samlAliases(orgId: string): Promise<Set<string>> {
    const hit = this.samlCache.get(orgId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.aliases;
    const aliases = new Set<string>();
    const signedOut = new Map<string, Date>();
    try {
      const rows = await this.prisma.providerSamlPin.findMany({ where: { orgId, removedAt: null }, select: { alias: true } });
      for (const r of rows) aliases.add(r.alias);
      const cuts = await this.prisma.providerSamlSignOut.findMany({ where: { orgId }, select: { alias: true, signedOutAt: true } });
      for (const c of cuts) signedOut.set(c.alias, c.signedOutAt);
    } catch {
      // A failed read must never block a request: the pins are skipped for that call.
    }
    for (const a of this.fromKeycloak(aliases.size > 0)) aliases.add(a);
    this.samlCache.set(orgId, { at: Date.now(), aliases, signedOut });
    return aliases;
  }

  /** When everyone on a SAML method was last signed out by an admin, or null. A cached read, so other instances may be up to 15 seconds behind. */
  async samlSignedOutAt(orgId: string, alias: string): Promise<Date | null> {
    await this.samlAliases(orgId);
    return this.samlCache.get(orgId)?.signedOut.get(alias) ?? null;
  }

  /** Forget what was read about the SAML methods, so a change made here shows at once on this instance. */
  invalidateSaml(): void {
    this.samlCache.clear();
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

  async save(
    orgId: string,
    alias: string,
    setting: Omit<ProviderCheckSetting, 'enabledAt' | 'keyWindowDays' | 'keyWindowSaved'> & { keyWindowDays?: number },
  ): Promise<void> {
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
        // Saved by its own setting; a save that does not mention it keeps what was chosen.
        ...(setting.keyWindowDays !== undefined
          ? { keyWindowDays: setting.keyWindowDays }
          : before.keyWindowSaved
            ? { keyWindowDays: before.keyWindowDays }
            : {}),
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
