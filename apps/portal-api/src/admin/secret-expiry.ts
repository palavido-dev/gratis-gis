// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

/** Which secret a date is for: the one the sign-in itself uses, or the copy the provider check keeps. */
export type SecretKind = 'signin' | 'check' | 'cert';

/** The kinds an admin may enter. 'cert' (the last day a SAML method's signing certificate is valid) is kept by the portal itself. */
export const SECRET_KINDS: readonly SecretKind[] = ['signin', 'check'];

/** Warnings start this many days before the end date, and again at the second step. */
export const FIRST_WARNING_DAYS = 30;
export const SECOND_WARNING_DAYS = 7;

/** The longest ahead a date may be. Entra's longest secret is two years; other providers may differ. */
const MAX_YEARS_AHEAD = 5;

const DAY_MS = 86_400_000;

export type ExpiryState = 'ok' | 'soon' | 'week' | 'expired';

export interface ExpiryView {
  /** The end date, YYYY-MM-DD. */
  expiresOn: string;
  /** Whole days from today to the end date. Negative once it has passed. */
  daysLeft: number;
  state: ExpiryState;
}

/** Today's date in UTC as YYYY-MM-DD. */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function dayNumber(ymd: string): number {
  return Math.round(Date.parse(`${ymd}T00:00:00Z`) / DAY_MS);
}

/** True for a real calendar date written as YYYY-MM-DD. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

/**
 * The end date as it stands today. The secret works through the end date, so it has expired once today is
 * after it. A notice is "soon" from 30 days out and "week" from 7 days out.
 */
export function expiryView(expiresOn: string, today: string): ExpiryView {
  const daysLeft = dayNumber(expiresOn) - dayNumber(today);
  const state: ExpiryState =
    daysLeft < 0 ? 'expired' : daysLeft <= SECOND_WARNING_DAYS ? 'week' : daysLeft <= FIRST_WARNING_DAYS ? 'soon' : 'ok';
  return { expiresOn, daysLeft, state };
}

/** Refuse a date that is not a real date, has already passed, or is implausibly far ahead. */
export function assertAcceptableExpiry(value: unknown, today: string = todayUtc()): string {
  if (!isCalendarDate(value)) throw new BadRequestException('Enter the end date as a date, such as 2027-06-30.');
  // One day of slack: after 4 PM Pacific it is already tomorrow in UTC, and today's date must still be accepted.
  if (dayNumber(value) < dayNumber(today) - 1) {
    throw new BadRequestException('That date has already passed. Enter the end date of the new secret.');
  }
  if (dayNumber(value) - dayNumber(today) > MAX_YEARS_AHEAD * 366) {
    throw new BadRequestException(`That date is more than ${MAX_YEARS_AHEAD} years away. Check the end date shown next to the secret.`);
  }
  return value;
}

/**
 * The one notice due for a state, or null. A date entered late sends only the step it has reached, never the
 * earlier ones it missed.
 */
export function dueNotice(state: ExpiryState): 'first' | 'second' | 'expired' | null {
  if (state === 'expired') return 'expired';
  if (state === 'week') return 'second';
  if (state === 'soon') return 'first';
  return null;
}

/** The dates the admin entered, per sign-in method. */
@Injectable()
export class SecretExpiryStore {
  constructor(private readonly prisma: PrismaService) {}

  /** Every date of an organization, keyed `${alias}:${kind}`. */
  async forOrg(orgId: string, now: Date = new Date()): Promise<Record<string, ExpiryView>> {
    const rows = await this.prisma.providerSecretExpiry.findMany({
      where: { orgId },
      select: { alias: true, kind: true, expiresOn: true },
    });
    const today = todayUtc(now);
    const out: Record<string, ExpiryView> = {};
    for (const r of rows) out[`${r.alias}:${r.kind}`] = expiryView(r.expiresOn.toISOString().slice(0, 10), today);
    return out;
  }

  /** Record a new end date, which starts the notices again, or clear it with null. */
  async set(orgId: string, alias: string, kind: SecretKind, expiresOn: string | null): Promise<void> {
    if (expiresOn === null) {
      await this.prisma.providerSecretExpiry.deleteMany({ where: { orgId, alias, kind } });
      return;
    }
    const date = new Date(`${expiresOn}T00:00:00Z`);
    const existing = await this.prisma.providerSecretExpiry.findFirst({
      where: { orgId, alias, kind },
      select: { expiresOn: true },
    });
    if (existing && existing.expiresOn.getTime() === date.getTime()) return;
    await this.prisma.providerSecretExpiry.deleteMany({ where: { orgId, alias, kind } });
    await this.prisma.providerSecretExpiry.create({ data: { orgId, alias, kind, expiresOn: date } });
  }

  /** The method was removed. */
  async forget(orgId: string, alias: string): Promise<void> {
    await this.prisma.providerSecretExpiry.deleteMany({ where: { orgId, alias } });
  }
}
