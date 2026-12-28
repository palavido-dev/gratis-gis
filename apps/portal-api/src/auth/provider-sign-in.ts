// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { acceptedSinceChange } from '../admin/sign-in-tested.js';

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
 *
 * Every write is one statement that touches only that method's entry. A
 * statement takes the organization's row lock and works on the row as it is
 * after any other write has finished, so two methods saved together keep both
 * entries, a test sign-in cannot bring back an old "changed" time, and the
 * "accepted" write checks inside the same statement that the sign-in is
 * later than the current "changed" time.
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

  /** The method's client ID, addresses or secret changed (or it was just created): nothing before now proves it. */
  async markChanged(orgId: string, alias: string, now: Date = new Date()): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE organization
      SET provider_sign_ins = jsonb_set(
        COALESCE(provider_sign_ins, '{}'::jsonb),
        ARRAY[${alias}::text],
        COALESCE(provider_sign_ins -> ${alias}::text, '{}'::jsonb) || jsonb_build_object('changedAt', to_char(GREATEST(
          ${now.toISOString()}::timestamptz,
          COALESCE((provider_sign_ins -> ${alias}::text ->> 'changedAt')::timestamptz, ${now.toISOString()}::timestamptz)
        ) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
        true)
      WHERE id = ${orgId}::uuid`;
    this.proven.delete(`${orgId}/${alias}`);
  }

  /** The method was removed: a method that later reuses the name starts with a clean record. */
  async forget(orgId: string, alias: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE organization
      SET provider_sign_ins = provider_sign_ins - ${alias}::text
      WHERE id = ${orgId}::uuid AND provider_sign_ins IS NOT NULL AND jsonb_exists(provider_sign_ins, ${alias}::text)`;
    this.proven.delete(`${orgId}/${alias}`);
  }

  /**
   * Note that the portal accepted a sign-in through the method. Counts only
   * when that sign-in happened at or after the method's last change, which
   * the statement itself checks against the row as it is when the write runs.
   * Never throws: the note is best effort and is tried again on a later request.
   */
  async noteAccepted(orgId: string, alias: string | null, signedInAtSeconds: number | null): Promise<void> {
    if (alias === null || signedInAtSeconds === null) return;
    const key = `${orgId}/${alias}`;
    const seen = this.proven.get(key);
    if (seen !== undefined && Date.now() - seen < 60_000) return;
    try {
      const when = new Date(signedInAtSeconds * 1000).toISOString();
      const changed = await this.prisma.$executeRaw`
        UPDATE organization
        SET provider_sign_ins = jsonb_set(
          COALESCE(provider_sign_ins, '{}'::jsonb),
          ARRAY[${alias}::text],
          COALESCE(provider_sign_ins -> ${alias}::text, '{}'::jsonb) || jsonb_build_object('acceptedAt', ${when}::text),
          true)
        WHERE id = ${orgId}::uuid
          AND (
            provider_sign_ins -> ${alias}::text ->> 'changedAt' IS NULL
            OR ${when}::timestamptz >= (provider_sign_ins -> ${alias}::text ->> 'changedAt')::timestamptz
          )
          AND (
            provider_sign_ins -> ${alias}::text ->> 'acceptedAt' IS NULL
            OR ${when}::timestamptz > (provider_sign_ins -> ${alias}::text ->> 'acceptedAt')::timestamptz
          )`;
      // Nothing written means the method is already proven or this sign-in is too old to count.
      if (changed === 0) {
        const rec = (await this.records(orgId))[alias] ?? {};
        if (acceptedSinceChange(rec.acceptedAt, rec.changedAt)) this.proven.set(key, Date.now());
      } else {
        this.proven.set(key, Date.now());
      }
    } catch {
      // Tried again on a later request.
    }
  }
}
