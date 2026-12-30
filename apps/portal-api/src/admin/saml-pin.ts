// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import type { PendingCerts } from './saml-certificates.js';

export interface SamlPin {
  entityId: string;
  preset: 'entra' | 'other';
  /** The attribute people are identified by, or null for the NameID. */
  identifyAttribute: string | null;
}

/** Where the background sign-out of a method stands. */
export interface SamlSignOut {
  /** stalled: a worker took it and has not been heard from for a while (the portal may have restarted). */
  state: 'waiting' | 'running' | 'stalled' | 'done';
  requestedAt: Date;
  total: number | null;
  done: number | null;
  failed: number | null;
  /** stopped: an error ended it. lookup: the list of people linked to the method could not be read. */
  error: 'stopped' | 'lookup' | null;
}

/** A worker that took a sign-out and has not been heard from is given up on after this long. */
export const SIGN_OUT_STALE_MS = 10 * 60_000;
/** The page shows a worker as paused after this long without a sign of life (they come every 30 seconds). */
export const SIGN_OUT_QUIET_MS = 90_000;

function toSignOut(
  r: { signedOutAt: Date; signOutStartedAt: Date | null; signOutFinishedAt: Date | null; signOutTotal: number | null; signOutDone: number | null; signOutFailed: number | null; signOutError: string | null },
  now: Date,
): SamlSignOut {
  const finished = r.signOutFinishedAt !== null && r.signOutFinishedAt.getTime() >= r.signedOutAt.getTime();
  const quiet = r.signOutStartedAt === null ? Infinity : now.getTime() - r.signOutStartedAt.getTime();
  return {
    state: finished ? 'done' : quiet < SIGN_OUT_QUIET_MS ? 'running' : quiet < SIGN_OUT_STALE_MS ? 'stalled' : 'waiting',
    requestedAt: r.signedOutAt, total: r.signOutTotal, done: r.signOutDone, failed: r.signOutFailed,
    error: r.signOutError === 'stopped' || r.signOutError === 'lookup' ? r.signOutError : null,
  };
}

export interface SamlWatch {
  orgId: string;
  alias: string;
  entityId: string;
  metadataUrl: string | null;
  fetchOkAt: Date | null;
  unreachableSince: Date | null;
  unreachableMailedAt: Date | null;
  pending: PendingCerts | null;
  pendingSeenAt: Date | null;
  pendingMailedAt: Date | null;
  pendingRemindedAt: Date | null;
  /** Why the last metadata read was refused by the checks (a weak key, no valid certificate), or null. */
  refusedReason: string | null;
  refusedSeenAt: Date | null;
  refusedMailedAt: Date | null;
}

function toWatch(r: {
  orgId: string; alias: string; entityId: string; metadataUrl: string | null; fetchOkAt: Date | null; unreachableSince: Date | null;
  unreachableMailedAt: Date | null; pendingCerts: unknown; pendingSeenAt: Date | null; pendingMailedAt: Date | null; pendingRemindedAt: Date | null;
  refusedReason: string | null; refusedSeenAt: Date | null; refusedMailedAt: Date | null;
}): SamlWatch {
  return {
    orgId: r.orgId, alias: r.alias, entityId: r.entityId, metadataUrl: r.metadataUrl, fetchOkAt: r.fetchOkAt, unreachableSince: r.unreachableSince,
    unreachableMailedAt: r.unreachableMailedAt, pending: (r.pendingCerts as PendingCerts | null) ?? null, pendingSeenAt: r.pendingSeenAt,
    pendingMailedAt: r.pendingMailedAt, pendingRemindedAt: r.pendingRemindedAt,
    refusedReason: r.refusedReason, refusedSeenAt: r.refusedSeenAt, refusedMailedAt: r.refusedMailedAt,
  };
}

/** The provider's entity ID the portal expects for each SAML sign-in method, held apart from Keycloak. */
@Injectable()
export class SamlPinStore {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `metadataUrl` is where the metadata came from (null for a file), so the daily pass can look for a new certificate.
   * Left out, the address held now is kept (a repin changes neither the metadata nor where it came from).
   */
  async set(
    orgId: string,
    alias: string,
    entityId: string,
    preset: SamlPin['preset'] = 'other',
    metadataUrl?: string | null,
    identifyAttribute?: string | null,
  ): Promise<void> {
    if (metadataUrl === undefined || identifyAttribute === undefined) {
      const was = await this.prisma.providerSamlPin.findFirst({ where: { orgId, alias, removedAt: null }, select: { metadataUrl: true, identifyAttribute: true } });
      if (metadataUrl === undefined) metadataUrl = was?.metadataUrl ?? null;
      if (identifyAttribute === undefined) identifyAttribute = was?.identifyAttribute ?? null;
    }
    await this.prisma.providerSamlPin.deleteMany({ where: { orgId, alias } });
    await this.prisma.providerSamlPin.create({ data: { orgId, alias, entityId, preset, metadataUrl, identifyAttribute } });
  }

  /**
   * Run `fn` holding a lock on the method's name, so two writers of its certificates (a click and the daily pass, or two
   * admins) cannot both pass a check and then both write. The lock is on the name, not on a row, so it also holds for a
   * method that has no row. `fn` may call Keycloak: each call stops after 15 seconds and a pass makes a handful, well
   * inside the 120 seconds the transaction is given.
   */
  async withLock<T>(orgId: string, alias: string, fn: () => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`saml-method:${orgId}:${alias}`}, 0))`;
        return fn();
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
  }

  /**
   * Everyone on the method was signed out at this moment: a token of the method issued before it is refused from now on.
   * Kept in its own table, never in the trust record, so a method that was not pinned can be signed out too and nothing
   * here makes or changes a pin.
   */
  async markSignedOut(orgId: string, alias: string, at: Date): Promise<void> {
    // A new request starts the count over; the background pass (saml-sign-out.service.ts) then picks it up.
    const reset = {
      signedOutAt: at, signOutStartedAt: null, signOutFinishedAt: null, signOutTotal: null, signOutDone: null, signOutFailed: null,
      signOutWorker: null, signOutError: null,
    };
    await this.prisma.providerSamlSignOut.upsert({ where: { orgId_alias: { orgId, alias } }, create: { orgId, alias, ...reset }, update: reset });
  }

  /** Where the sign-out of one method stands, or null when none was ever asked for. */
  async signOutState(orgId: string, alias: string, now: Date = new Date()): Promise<SamlSignOut | null> {
    const row = await this.prisma.providerSamlSignOut.findFirst({ where: { orgId, alias } });
    return row ? toSignOut(row, now) : null;
  }

  /** The sign-outs that nobody is working on, oldest request first. */
  async waitingSignOuts(now: Date): Promise<Array<{ orgId: string; alias: string; requestedAt: Date }>> {
    const rows = await this.prisma.providerSamlSignOut.findMany({ orderBy: { signedOutAt: 'asc' } });
    return rows.flatMap((r) => (toSignOut(r, now).state === 'waiting' ? [{ orgId: r.orgId, alias: r.alias, requestedAt: r.signedOutAt }] : []));
  }

  /**
   * Take the sign-out requested at `requestedAt` for the worker `worker`. False when another worker has it, it is done, or
   * a newer request replaced it.
   */
  async claimSignOut(orgId: string, alias: string, requestedAt: Date, worker: string, now: Date): Promise<boolean> {
    const r = await this.prisma.providerSamlSignOut.updateMany({
      where: {
        orgId, alias, signedOutAt: requestedAt,
        AND: [
          { OR: [{ signOutStartedAt: null }, { signOutStartedAt: { lt: new Date(now.getTime() - SIGN_OUT_STALE_MS) } }] },
          { OR: [{ signOutFinishedAt: null }, { signOutFinishedAt: { lt: requestedAt } }] },
        ],
      },
      data: { signOutStartedAt: now, signOutWorker: worker, signOutDone: 0, signOutFailed: 0, signOutError: null },
    });
    return r.count > 0;
  }

  /** A sign of life from the worker that holds the request, nothing else changed. False when it was replaced and must stop. */
  async signOutBeat(orgId: string, alias: string, requestedAt: Date, worker: string, now: Date): Promise<boolean> {
    const r = await this.prisma.providerSamlSignOut.updateMany({
      where: { orgId, alias, signedOutAt: requestedAt, signOutWorker: worker },
      data: { signOutStartedAt: now },
    });
    return r.count > 0;
  }

  /**
   * Record how far the sign-out has got, and that the worker is alive. Matches only the worker that holds the request, so
   * False means this worker was replaced (a newer request, or it was given up on) and must stop.
   */
  async signOutProgress(
    orgId: string,
    alias: string,
    requestedAt: Date,
    worker: string,
    now: Date,
    c: { total: number; done: number; failed: number; finished?: boolean; error?: 'stopped' | 'lookup' | null },
  ): Promise<boolean> {
    const r = await this.prisma.providerSamlSignOut.updateMany({
      where: { orgId, alias, signedOutAt: requestedAt, signOutWorker: worker },
      data: {
        signOutStartedAt: now, signOutTotal: c.total, signOutDone: c.done, signOutFailed: c.failed,
        ...(c.error !== undefined ? { signOutError: c.error } : {}),
        ...(c.finished === true ? { signOutFinishedAt: now } : {}),
      },
    });
    return r.count > 0;
  }

  /** The certificate watch of one method, or null when it has no row. */
  async watch(orgId: string, alias: string): Promise<SamlWatch | null> {
    const row = await this.prisma.providerSamlPin.findFirst({ where: { orgId, alias, removedAt: null } });
    return row ? toWatch(row) : null;
  }

  /** Every live method of every organization, for the daily pass. */
  async live(): Promise<SamlWatch[]> {
    const rows = await this.prisma.providerSamlPin.findMany({ where: { removedAt: null } });
    return rows.map(toWatch);
  }

  /** Every method's watch of one organization, by name. */
  async watchesOf(orgId: string): Promise<Record<string, SamlWatch>> {
    const rows = await this.prisma.providerSamlPin.findMany({ where: { orgId, removedAt: null } });
    return Object.fromEntries(rows.map((r) => [r.alias, toWatch(r)]));
  }

  /** Change the watch columns of a live method. */
  async setWatch(orgId: string, alias: string, data: Partial<Omit<SamlWatch, 'orgId' | 'alias' | 'entityId' | 'metadataUrl'>>): Promise<void> {
    await this.prisma.providerSamlPin.updateMany({
      where: { orgId, alias, removedAt: null },
      data: {
        ...(data.fetchOkAt !== undefined ? { fetchOkAt: data.fetchOkAt } : {}),
        ...(data.unreachableSince !== undefined ? { unreachableSince: data.unreachableSince } : {}),
        ...(data.unreachableMailedAt !== undefined ? { unreachableMailedAt: data.unreachableMailedAt } : {}),
        ...(data.pending !== undefined ? { pendingCerts: data.pending === null ? Prisma.DbNull : (data.pending as unknown as Prisma.InputJsonValue) } : {}),
        ...(data.pendingSeenAt !== undefined ? { pendingSeenAt: data.pendingSeenAt } : {}),
        ...(data.pendingMailedAt !== undefined ? { pendingMailedAt: data.pendingMailedAt } : {}),
        ...(data.pendingRemindedAt !== undefined ? { pendingRemindedAt: data.pendingRemindedAt } : {}),
        ...(data.refusedReason !== undefined ? { refusedReason: data.refusedReason } : {}),
        ...(data.refusedSeenAt !== undefined ? { refusedSeenAt: data.refusedSeenAt } : {}),
        ...(data.refusedMailedAt !== undefined ? { refusedMailedAt: data.refusedMailedAt } : {}),
      },
    });
  }

  async get(orgId: string, alias: string): Promise<SamlPin | null> {
    const row = await this.prisma.providerSamlPin.findFirst({
      where: { orgId, alias, removedAt: null },
      select: { entityId: true, preset: true, identifyAttribute: true },
    });
    return row ? { entityId: row.entityId, preset: row.preset === 'entra' ? 'entra' : 'other', identifyAttribute: row.identifyAttribute } : null;
  }

  /** Every pin of an organization, by method name. */
  async list(orgId: string): Promise<Record<string, SamlPin>> {
    const rows = await this.prisma.providerSamlPin.findMany({
      where: { orgId, removedAt: null },
      select: { alias: true, entityId: true, preset: true, identifyAttribute: true },
    });
    return Object.fromEntries(
      rows.map((r) => [r.alias, { entityId: r.entityId, preset: r.preset === 'entra' ? 'entra' : 'other', identifyAttribute: r.identifyAttribute } as SamlPin]),
    );
  }

  /** The method was removed. The row stays, marked, so the name is never given out again. */
  async forget(orgId: string, alias: string, wasSaml = false): Promise<void> {
    const r = await this.prisma.providerSamlPin.updateMany({ where: { orgId, alias, removedAt: null }, data: { removedAt: new Date() } });
    if (r.count > 0 || !wasSaml) return;
    // A SAML method that was never pinned (made in Keycloak by hand, or its pin was lost) still keeps its name.
    const any = await this.prisma.providerSamlPin.findFirst({ where: { orgId, alias }, select: { alias: true } });
    if (any === null) await this.prisma.providerSamlPin.create({ data: { orgId, alias, entityId: '', preset: 'other', removedAt: new Date() } });
  }

  /** Every short name this organization has used for a SAML method, removed ones included. */
  async usedNames(orgId: string): Promise<string[]> {
    const rows = await this.prisma.providerSamlPin.findMany({ where: { orgId }, select: { alias: true } });
    return rows.map((r) => r.alias);
  }
}
