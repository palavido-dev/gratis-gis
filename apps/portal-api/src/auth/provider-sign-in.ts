// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

/**
 * When a person really signed in, in seconds: the token's `auth_time`. It
 * stays put when a session is refreshed, which the token's issue time does
 * not, so an old session that only refreshed after a change is never taken
 * for a new sign-in. Null when the token has none: nothing is then proven.
 */
export function realSignInTime(claims: { auth_time?: unknown }): number | null {
  const t = claims.auth_time;
  return typeof t === 'number' && Number.isFinite(t) ? t : null;
}

export interface SignInRecord {
  /** When the client ID, addresses or secret last changed (ISO time). */
  changedAt?: string;
  /** The time of the latest sign-in the portal accepted through the method (ISO time). */
  acceptedAt?: string;
}

function read(json: unknown): Record<string, SignInRecord> {
  const out: Record<string, SignInRecord> = {};
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return out;
  for (const [alias, v] of Object.entries(json as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) continue;
    const r = v as Record<string, unknown>;
    const rec: SignInRecord = {};
    if (typeof r.changedAt === 'string') rec.changedAt = r.changedAt;
    if (typeof r.acceptedAt === 'string') rec.acceptedAt = r.acceptedAt;
    out[alias] = rec;
  }
  return out;
}

/**
 * The portal's own record of which sign-in methods have been proven: kept in
 * the database, so a sign-in being noted can never undo an admin's edit to
 * the method in Keycloak.
 */
@Injectable()
export class ProviderSignInService {
  /** What the last look showed, so a request does not read the row every time. */
  private readonly proven = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  async records(orgId: string): Promise<Record<string, SignInRecord>> {
    const org = await this.prisma.organization.findFirst({ where: { id: orgId }, select: { providerSignIns: true } });
    return read(org?.providerSignIns);
  }

  /** The method's client ID, addresses or secret changed: nothing before now proves it. */
  async markChanged(orgId: string, alias: string, now: Date = new Date()): Promise<void> {
    const all = await this.records(orgId);
    all[alias] = { ...(all[alias] ?? {}), changedAt: now.toISOString() };
    await this.save(orgId, all);
    this.proven.delete(`${orgId}/${alias}`);
  }

  /** The method was removed: a method that later reuses the name starts with a clean record. */
  async forget(orgId: string, alias: string): Promise<void> {
    const all = await this.records(orgId);
    if (!(alias in all)) return;
    delete all[alias];
    await this.save(orgId, all);
    this.proven.delete(`${orgId}/${alias}`);
  }

  /**
   * Note that the portal accepted a sign-in through the method. Counts only
   * when that sign-in happened after the method's last change. Never throws:
   * the note is best effort and is tried again on a later request.
   */
  async noteAccepted(orgId: string, alias: string | null, signedInAtSeconds: number | null): Promise<void> {
    if (alias === null || signedInAtSeconds === null) return;
    const key = `${orgId}/${alias}`;
    const seen = this.proven.get(key);
    if (seen !== undefined && Date.now() - seen < 60_000) return;
    try {
      const all = await this.records(orgId);
      const rec = all[alias] ?? {};
      const changed = rec.changedAt ? Date.parse(rec.changedAt) : 0;
      const accepted = rec.acceptedAt ? Date.parse(rec.acceptedAt) : NaN;
      if (!Number.isNaN(accepted) && !Number.isNaN(changed) && accepted >= changed) {
        this.proven.set(key, Date.now());
        return;
      }
      const when = signedInAtSeconds * 1000;
      if (Number.isNaN(changed) || when < changed) return;
      all[alias] = { ...rec, acceptedAt: new Date(when).toISOString() };
      await this.save(orgId, all);
      this.proven.set(key, Date.now());
    } catch {
      // Tried again on a later request.
    }
  }

  private async save(orgId: string, all: Record<string, SignInRecord>): Promise<void> {
    await this.prisma.organization.update({
      where: { id: orgId },
      data: { providerSignIns: all as unknown as object },
    });
  }
}
