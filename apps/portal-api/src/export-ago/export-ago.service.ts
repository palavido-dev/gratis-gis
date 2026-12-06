// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Prisma, type AgoExportJob } from '@prisma/client';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { currentBaseUrl, currentHost } from '../common/tenant-host.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { AgoConnectionsService } from '../import-ago/connections.service.js';
import { normalizeAgoUrl } from '../import-ago/ago-url.js';
import { decryptCredential, encryptCredential } from '../items/credential-cipher.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { createExportSource } from '../org-export/org-export-source.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AgoTokenError, AgoWriteClient } from './ago-write-client.js';
import {
  STATE_TTL_MS,
  buildCodeAuthorizeUrl,
  exchangeCode,
  newPkce,
  openState,
  sealState,
} from './export-oauth.js';
import {
  EXPORT_CATEGORIES,
  planExport,
  runExport,
  type ExportCategory,
  type ExportSelection,
  type MapKind,
  type MapRow,
  type MapStore,
  type PlanReport,
  type RunResult,
} from './export-runner.js';

/** Longest the token of one sign-in is asked to live, in minutes. */
export const TOKEN_MINUTES = 120;
/** Exports running at once in this process. */
export const EXPORT_MAX_RUNNING = 1;

/** Version of the consent the admin agreed to; bump when the wording changes. */
export const CONSENT_VERSION = 3;
export const CONSENT_STATEMENT = [
  'Signing in gives this portal the use of the whole ArcGIS account you sign in with for up to two hours. ArcGIS sign-ins have no narrower scope; the portal only uses it to create the items listed in the dry run, and deletes it when the export ends.',
  'An organization export includes every member\'s items, private ones too.',
  'Items are created under the ArcGIS account you sign in with.',
  'If you choose to replace layers that changed, each of those ArcGIS layers is emptied and refilled.',
  'Sharing sets who can see what you sent, in your ArcGIS organization and in the groups you send. It never makes anything public, and groups are created with only you as a member.',
];
const HEARTBEAT_MS = 30_000;
const RECLAIM_INTERVAL_MS = 60_000;
const RECLAIM_AFTER_MS = 5 * 60_000;
const STALE_MESSAGE =
  'The export stopped before it finished (the server was interrupted). Sign in again and run it again: what was already sent is remembered.';

/** ArcGIS privileges a run needs, by what is sent. */
const PRIVILEGES: Record<ExportCategory, string[]> = {
  feature_layers: ['portal:user:createItem', 'portal:user:publishFeatures'],
  files: ['portal:user:createItem'],
  web_maps: ['portal:user:createItem'],
  groups: ['portal:user:createGroup'],
  sharing: ['portal:user:shareToOrg', 'portal:user:shareToGroup'],
};

export interface AgoExportJobDto {
  id: string;
  status: AgoExportJob['status'];
  portalUrl: string;
  targetUsername: string;
  consent: unknown;
  selection: unknown;
  plan: PlanReport | null;
  report: RunResult | null;
  total: number;
  done: number;
  currentItem: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** When the sign-in stops working. Null once the token is gone. */
  tokenExpiresAt: string | null;
}

function toDto(row: AgoExportJob): AgoExportJobDto {
  return {
    id: row.id,
    status: row.status as AgoExportJobDto['status'],
    portalUrl: row.portalUrl,
    targetUsername: row.targetUsername,
    consent: row.consent,
    selection: row.selection,
    plan: (row.plan as PlanReport | null) ?? null,
    report: (row.report as RunResult | null) ?? null,
    total: row.total,
    done: row.done,
    currentItem: row.currentItem,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    tokenExpiresAt: row.encryptedToken && row.tokenExpiresAt ? row.tokenExpiresAt.toISOString() : null,
  };
}

const tokenAad = (id: string) => `ago-export:${id}`;

export function selectionHash(s: ExportSelection): string {
  const norm = {
    categories: [...s.categories].sort(),
    excludeItemIds: [...s.excludeItemIds].sort(),
    onChanged: s.onChanged,
  };
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex');
}

export function normalizeSelection(raw: Partial<ExportSelection> | undefined, allowed: readonly string[]): ExportSelection {
  const categories = (raw?.categories ?? [...allowed]) as ExportCategory[];
  if (!Array.isArray(categories) || categories.length === 0) throw new BadRequestException('Pick at least one thing to send.');
  for (const c of categories) {
    if (!(EXPORT_CATEGORIES as readonly string[]).includes(c)) throw new BadRequestException(`Unknown category "${String(c)}".`);
    if (!allowed.includes(c)) throw new BadRequestException(`"${c}" was not part of what you agreed to send when you signed in.`);
  }
  const exclude = raw?.excludeItemIds ?? [];
  if (!Array.isArray(exclude) || exclude.length > 5000 || exclude.some((x) => typeof x !== 'string' || x.length > 64)) {
    throw new BadRequestException('excludeItemIds must be a list of item ids.');
  }
  const onChanged = raw?.onChanged ?? 'skip';
  if (onChanged !== 'skip' && onChanged !== 'replace') throw new BadRequestException('onChanged must be "skip" or "replace".');
  return { categories: [...new Set(categories)], excludeItemIds: [...new Set(exclude)], onChanged };
}

@Injectable()
export class ExportAgoService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(ExportAgoService.name);
  private running = 0;
  private reclaimTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: AgoConnectionsService,
    private readonly engine: DataLayerEngine,
    private readonly storage: StorageService,
    private readonly audit: AdminAuditService,
    private readonly leader: LeaderElectionService,
  ) {}

  onApplicationBootstrap(): void {
    this.reclaimTimer = setInterval(() => void this.reclaimSafely(), RECLAIM_INTERVAL_MS);
    this.reclaimTimer.unref();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    if (this.reclaimTimer) clearInterval(this.reclaimTimer);
  }

  // ---------------------------------------------------------- sign-in

  /**
   * Step one. The admin names what they agree to send (the consent for
   * this export, separate from the import connection) and gets the
   * address to sign in at. Nothing is stored yet: the sealed state
   * carries what the callback needs.
   */
  async startSignIn(
    user: AuthUser,
    dto: { connectionId: string; redirectUri: string; categories: string[]; acknowledge: boolean },
  ): Promise<{ authorizeUrl: string; state: string }> {
    if (dto.acknowledge !== true) {
      throw new BadRequestException('Confirm that you agree to send this organization\'s content to ArcGIS.');
    }
    const selection = normalizeSelection({ categories: dto.categories as ExportCategory[] }, EXPORT_CATEGORIES);
    if (!isHttps(dto.redirectUri)) throw new BadRequestException('redirectUri must be an https:// URL.');
    const expected = expectedRedirectOrigin();
    if (expected === null) {
      throw new BadRequestException('This portal\'s own address is not configured, so the sign-in cannot start.');
    }
    if (new URL(dto.redirectUri).origin !== expected) {
      throw new BadRequestException('redirectUri must be on this portal\'s own address.');
    }
    const conn = await this.connections.getById(user, dto.connectionId);
    const normalized = normalizeAgoUrl(conn.orgUrl);
    if (!normalized) throw new BadRequestException('The saved ArcGIS address is not usable.');
    const { verifier, challenge } = newPkce();
    const state = sealState({
      orgId: user.orgId,
      userId: user.id,
      connectionId: conn.id,
      redirectUri: dto.redirectUri,
      verifier,
      categories: selection.categories,
      expires: Date.now() + STATE_TTL_MS,
    });
    return {
      state,
      authorizeUrl: buildCodeAuthorizeUrl({
        sharingRestBase: normalized.sharingRestBase,
        clientId: conn.clientId,
        redirectUri: dto.redirectUri,
        state,
        challenge,
        expirationMinutes: TOKEN_MINUTES,
      }),
    };
  }

  /** Step two: the callback page hands over the one-time code. */
  async completeSignIn(user: AuthUser, dto: { code: string; state: string }): Promise<AgoExportJobDto> {
    const st = openState(dto.state, user.id);
    if (!st || st.orgId !== user.orgId) throw new BadRequestException('This sign-in link has expired or is not yours. Start again.');
    const conn = await this.connections.getById(user, st.connectionId);
    const normalized = normalizeAgoUrl(conn.orgUrl);
    if (!normalized) throw new BadRequestException('The saved ArcGIS address is not usable.');
    let tok;
    try {
      tok = await exchangeCode({
        sharingRestBase: normalized.sharingRestBase,
        clientId: conn.clientId,
        redirectUri: st.redirectUri,
        code: dto.code,
        verifier: st.verifier,
      });
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : 'Sign-in failed.');
    }
    // Who and where, from the portal itself.
    const probe = new AgoWriteClient({ portalUrl: normalized.sharingRestBase, token: tok.token });
    let self;
    try {
      self = await probe.portalSelf();
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : 'ArcGIS did not answer.');
    }
    const host = new URL(normalized.sharingRestBase).host.toLowerCase();
    const targetKey = `${host}|${self.id ?? ''}`;
    const id = randomUUID();
    const sealed = encryptCredential(tok.token, tokenAad(id));
    const consent = {
      acknowledged: true,
      consentVersion: CONSENT_VERSION,
      statement: CONSENT_STATEMENT,
      categories: st.categories,
      at: new Date().toISOString(),
      byUserId: user.id,
      targetHost: host,
      targetUsername: tok.username,
    };
    const row = await this.prisma.agoExportJob.create({
      data: {
        id,
        orgId: user.orgId,
        createdBy: user.id,
        status: 'signed_in',
        portalUrl: normalized.sharingRestBase,
        targetKey,
        targetUsername: tok.username,
        consent,
        encryptedToken: sealed.ciphertext,
        tokenIv: sealed.iv,
        tokenExpiresAt: tok.expiresAt,
      },
    });
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'export.ago.consent',
      targetType: 'ago_export',
      targetId: id,
      outcome: 'succeeded',
      detail: { categories: st.categories, targetHost: host },
    });
    return toDto(row);
  }

  // ------------------------------------------------------ plan and run

  async get(user: AuthUser, id: string): Promise<AgoExportJobDto> {
    return toDto(await this.mine(user, id));
  }

  async list(user: AuthUser): Promise<AgoExportJobDto[]> {
    const rows = await this.prisma.agoExportJob.findMany({
      where: { orgId: user.orgId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map(toDto);
  }

  /** Dry run: reads everything, sends nothing, writes the report. */
  async startPlan(user: AuthUser, id: string, raw: Partial<ExportSelection> | undefined): Promise<AgoExportJobDto> {
    return this.withSlot(() => this.startPlanInner(user, id, raw));
  }

  private async startPlanInner(user: AuthUser, id: string, raw: Partial<ExportSelection> | undefined): Promise<AgoExportJobDto> {
    const job = await this.mineAsSigner(user, id);
    if (!['signed_in', 'planned'].includes(job.status)) throw new ConflictException(`This export is ${job.status}; it cannot be planned now.`);
    this.assertToken(job);
    const consent = job.consent as { categories: string[] };
    const selection = normalizeSelection(raw, consent.categories);
    const updated = await this.claim(() => this.prisma.agoExportJob.updateMany({
      where: { id, orgId: user.orgId, status: job.status },
      data: {
        status: 'planning',
        selection: selection as unknown as Prisma.InputJsonValue,
        plan: Prisma.DbNull,
        errorMessage: null,
        done: 0,
        total: 0,
        lastHeartbeatAt: new Date(),
      },
    }));
    if (updated.count !== 1) throw new ConflictException('This export changed while you were starting it. Reload and try again.');
    const dto = toDto(await this.mine(user, id));
    this.launch(user, id, () => this.doPlan(user.orgId, user.id, id));
    return dto;
  }

  /** Run what the admin saw in the dry run. A different selection needs a new dry run. */
  async startRun(user: AuthUser, id: string, raw: Partial<ExportSelection> | undefined): Promise<AgoExportJobDto> {
    return this.withSlot(() => this.startRunInner(user, id, raw));
  }

  private async startRunInner(user: AuthUser, id: string, raw: Partial<ExportSelection> | undefined): Promise<AgoExportJobDto> {
    const job = await this.mineAsSigner(user, id);
    if (job.status !== 'planned' || !job.plan) throw new ConflictException('Run the dry run first, then send.');
    this.assertToken(job);
    const plan = job.plan as unknown as PlanReport;
    if (plan.blockers?.length) throw new ConflictException(`This cannot be sent yet: ${plan.blockers[0]}`);
    const consent = job.consent as { categories: string[] };
    const selection = normalizeSelection(raw ?? (job.selection as Partial<ExportSelection>), consent.categories);
    if (selectionHash(selection) !== selectionHash(plan.selection)) {
      throw new ConflictException('The choices changed since the dry run. Run the dry run again.');
    }
    const updated = await this.claim(() => this.prisma.agoExportJob.updateMany({
      where: { id, orgId: user.orgId, status: 'planned' },
      data: { status: 'queued', report: Prisma.DbNull, errorMessage: null, done: 0, lastHeartbeatAt: new Date() },
    }));
    if (updated.count !== 1) throw new ConflictException('This export changed while you were starting it. Reload and try again.');
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'export.ago.run',
      targetType: 'ago_export',
      targetId: id,
      outcome: 'succeeded',
      detail: { categories: selection.categories, targetHost: new URL(job.portalUrl).host },
    });
    const dto = toDto(await this.mine(user, id));
    this.launch(user, id, () => this.doRun(user.orgId, user.id, id, selection));
    return dto;
  }

  async cancel(user: AuthUser, id: string): Promise<AgoExportJobDto> {
    const job = await this.mine(user, id);
    if (['signed_in', 'planned'].includes(job.status)) {
      const row = await this.prisma.agoExportJob.update({
        where: { id },
        data: { status: 'cancelled', finishedAt: new Date(), encryptedToken: null, tokenIv: null },
      });
      return toDto(row);
    }
    if (['planning', 'queued', 'running'].includes(job.status)) {
      const row = await this.prisma.agoExportJob.update({ where: { id }, data: { cancelRequested: true } });
      return toDto(row);
    }
    return toDto(job);
  }

  // --------------------------------------------------------- internals

  /** The job, only for the admin whose ArcGIS sign-in it holds. */
  private async mineAsSigner(user: AuthUser, id: string): Promise<AgoExportJob> {
    const job = await this.mine(user, id);
    if (job.createdBy !== user.id) {
      throw new ForbiddenException('Only the admin who signed in to ArcGIS for this export can plan or run it.');
    }
    return job;
  }

  /** Run a status change; the one-active-export-per-org index turns a clash into a plain message. */
  private async claim<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This organization already has an export planning or running. Wait for it to finish or cancel it.');
      }
      throw e;
    }
  }

  /** Refuse a start when this server is already busy, or the org already has an active export. */
  private assertCapacity(): void {
    if (this.running >= EXPORT_MAX_RUNNING) {
      throw new ConflictException('Another export is running on this server. Try again in a few minutes.');
    }
  }

  /**
   * Take this server's one slot before anything else is checked, in the
   * same tick as the check, so two orgs cannot both pass it. A start that
   * fails gives the slot back; one that launches keeps it until the work
   * ends.
   */
  private async withSlot<T>(start: () => Promise<T>): Promise<T> {
    this.assertCapacity();
    this.running += 1;
    try {
      return await start();
    } catch (e) {
      this.running -= 1;
      throw e;
    }
  }

  private async mine(user: AuthUser, id: string): Promise<AgoExportJob> {
    const row = await this.prisma.agoExportJob.findFirst({ where: { id, orgId: user.orgId } });
    if (!row) throw new NotFoundException('Export not found.');
    return row;
  }

  private assertToken(job: AgoExportJob): void {
    if (!job.encryptedToken || !job.tokenIv || !job.tokenExpiresAt || job.tokenExpiresAt.getTime() < Date.now() + 60_000) {
      throw new ConflictException('The ArcGIS sign-in has expired. Sign in again; what was already sent is remembered.');
    }
  }

  private launch(user: AuthUser, id: string, fn: () => Promise<void>): void {
    const orgId = user.orgId;
    // The slot was taken by withSlot; the end of the work gives it back.
    setImmediate(() => {
      void runAsOrg(orgId, fn)
        .catch(async (e: unknown) => {
          this.log.error(`Export ${id} failed outside its handler: ${e instanceof Error ? e.message : String(e)}`);
          await this.finish(orgId, id, 'failed', { errorMessage: 'The export could not run.' }).catch(() => undefined);
        })
        .finally(() => {
          this.running -= 1;
        });
    });
  }

  private async clientFor(job: AgoExportJob, signal?: AbortSignal): Promise<AgoWriteClient> {
    const token = decryptCredential(job.encryptedToken!, job.tokenIv!, tokenAad(job.id));
    const client = new AgoWriteClient({ portalUrl: job.portalUrl, token, ...(signal ? { signal } : {}) });
    for (const s of await client.trustedServers()) {
      try {
        client.trustOrigin(s);
      } catch {
        /* not a URL */
      }
    }
    return client;
  }

  private store(orgId: string, targetKey: string): MapStore {
    return {
      get: async (kind: MapKind, sourceId: string): Promise<MapRow | null> => {
        const r = await this.prisma.agoExportMap.findFirst({ where: { orgId, targetKey, kind, sourceId } });
        return r
          ? {
              kind: r.kind as MapKind,
              sourceId: r.sourceId,
              targetId: r.targetId,
              targetUrl: r.targetUrl,
              state: r.state as 'creating' | 'done',
              fingerprint: r.fingerprint,
              meta: (r.meta as Record<string, unknown>) ?? {},
            }
          : null;
      },
      put: async (row: MapRow): Promise<void> => {
        const data = {
          targetId: row.targetId,
          targetUrl: row.targetUrl,
          state: row.state,
          fingerprint: row.fingerprint,
          meta: row.meta as Prisma.InputJsonValue,
          sentAt: new Date(),
        };
        await this.prisma.agoExportMap.upsert({
          where: { orgId_targetKey_kind_sourceId: { orgId, targetKey, kind: row.kind, sourceId: row.sourceId } },
          create: { orgId, targetKey, kind: row.kind, sourceId: row.sourceId, ...data },
          update: data,
        });
      },
    };
  }

  private async sourceFor(orgId: string, userId: string) {
    return createExportSource(
      this.prisma,
      this.engine,
      async (key) => {
        const obj = await this.storage.streamObject(key, orgOwner(orgId));
        return { body: obj.body, size: obj.contentLength ?? null };
      },
      { orgId, scope: 'org', requestedBy: userId },
    );
  }

  private beat(id: string, data: Prisma.AgoExportJobUpdateManyMutationInput): Promise<unknown> {
    return this.prisma.agoExportJob.updateMany({ where: { id }, data: { ...data, lastHeartbeatAt: new Date() } });
  }

  private async finish(
    orgId: string,
    id: string,
    status: 'planned' | 'succeeded' | 'failed' | 'cancelled',
    data: Prisma.AgoExportJobUpdateManyMutationInput,
  ): Promise<void> {
    // The token goes the moment the job is over, except after a dry run,
    // where the same sign-in is still needed for the run.
    const wipe = status !== 'planned' ? { encryptedToken: null, tokenIv: null } : {};
    await this.prisma.agoExportJob.updateMany({
      where: { id, orgId },
      data: { ...data, ...wipe, status, finishedAt: new Date(), currentItem: null },
    });
  }

  private async cancelled(id: string): Promise<boolean> {
    const r = await this.prisma.agoExportJob.findFirst({ where: { id }, select: { cancelRequested: true } });
    return r?.cancelRequested === true;
  }

  private async doPlan(orgId: string, userId: string, id: string): Promise<void> {
    const job = await this.prisma.agoExportJob.findFirst({ where: { id, orgId } });
    if (!job || job.status !== 'planning') return;
    const heartbeat = setInterval(() => void this.beat(id, {}).catch(() => undefined), HEARTBEAT_MS);
    heartbeat.unref();
    try {
      const client = await this.clientFor(job);
      const selection = job.selection as unknown as ExportSelection;
      const source = await this.sourceFor(orgId, userId);
      const report = await planExport({
        orgId,
        source,
        selection,
        store: this.store(orgId, job.targetKey),
        client,
        progress: async (done, total, note) => {
          await this.beat(id, { done, total, currentItem: note });
        },
      });
      // What the signed-in ArcGIS user may do.
      const self = await client.portalSelf();
      const privileges = self.user?.privileges;
      if (Array.isArray(privileges)) {
        for (const cat of selection.categories) {
          for (const p of PRIVILEGES[cat]) {
            if (!privileges.includes(p)) report.blockers.push(`The ArcGIS user "${job.targetUsername}" lacks the privilege ${p}, which sending ${cat.replace('_', ' ')} needs. Ask an ArcGIS administrator for a role that has it.`);
          }
        }
      } else {
        report.warnings.push('ArcGIS did not list this user\'s privileges, so they were not checked. A run may stop at the first thing the user may not do.');
      }
      if (!client.serversReadable) report.warnings.push('ArcGIS did not list the servers it uses, so a run may refuse a service it creates on another server. This is usual on Enterprise portals set up with a separate hosting server; the run reports it if it happens.');
      if (client.throttleWaits > 0) report.warnings.push('ArcGIS asked us to slow down during the check.');
      await this.finish(orgId, id, 'planned', {
        plan: report as unknown as Prisma.InputJsonValue,
        done: report.layers.length + report.files.length + report.webMaps.length + report.groups.length,
        total: report.layers.length + report.files.length,
      });
      // `finish` stamps finished_at; a plan is not the end of the job.
      await this.prisma.agoExportJob.updateMany({ where: { id, orgId }, data: { finishedAt: null } });
    } catch (e) {
      const expired = e instanceof AgoTokenError;
      await this.finish(orgId, id, 'failed', {
        errorMessage: expired ? 'The ArcGIS sign-in has expired. Sign in again.' : e instanceof Error ? e.message : 'The dry run failed.',
      });
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async doRun(orgId: string, userId: string, id: string, selection: ExportSelection): Promise<void> {
    const job = await this.prisma.agoExportJob.findFirst({ where: { id, orgId } });
    if (!job || job.status !== 'queued') return;
    await this.prisma.agoExportJob.update({ where: { id }, data: { status: 'running', startedAt: new Date(), lastHeartbeatAt: new Date() } });
    const heartbeat = setInterval(() => void this.beat(id, {}).catch(() => undefined), HEARTBEAT_MS);
    heartbeat.unref();
    const abort = new AbortController();
    const cancelPoll = setInterval(() => {
      void this.cancelled(id).then((c) => c && abort.abort()).catch(() => undefined);
    }, 5_000);
    cancelPoll.unref();
    try {
      const client = await this.clientFor(job, abort.signal);
      const source = await this.sourceFor(orgId, userId);
      const planned = job.plan as unknown as PlanReport | null;
      const result = await runExport({
        planned: planned ? new Set([
          ...planned.layers.map((l) => l.itemId),
          ...planned.files.map((f) => f.itemId),
          ...(planned.webMaps ?? []).map((m) => m.itemId),
          ...(planned.groups ?? []).map((g) => g.groupId),
        ]) : null,
        orgId,
        source,
        selection,
        store: this.store(orgId, job.targetKey),
        client,
        username: job.targetUsername,
        progress: async (done, total, note) => {
          await this.beat(id, { done, total, currentItem: note });
        },
        cancelled: () => this.cancelled(id),
      });
      const wasCancelled = await this.cancelled(id);
      await this.finish(orgId, id, wasCancelled ? 'cancelled' : 'succeeded', {
        report: result as unknown as Prisma.InputJsonValue,
      });
    } catch (e) {
      const expired = e instanceof AgoTokenError;
      const wasCancelled = await this.cancelled(id).catch(() => false);
      await this.finish(orgId, id, wasCancelled ? 'cancelled' : 'failed', {
        errorMessage: wasCancelled
          ? 'Cancelled.'
          : expired
            ? 'The ArcGIS sign-in expired part way. Sign in again and run it again: what was already sent is remembered and not sent twice.'
            : e instanceof Error
              ? e.message
              : 'The export failed.',
      });
    } finally {
      clearInterval(heartbeat);
      clearInterval(cancelPoll);
    }
  }

  // ---------------------------------------------------------- housekeeping

  private async reclaimSafely(): Promise<void> {
    if (this.stopping || !this.leader.shouldRun()) return;
    try {
      await runAsSystem('export-ago-recover', () => this.recoverStale());
    } catch (e) {
      this.log.warn(`Export recovery failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Fail abandoned jobs and drop every token that is past its life or no longer needed. */
  async recoverStale(maxAgeMs: number = RECLAIM_AFTER_MS): Promise<void> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    await this.prisma.agoExportJob.updateMany({
      where: {
        status: { in: ['planning', 'queued', 'running'] },
        OR: [{ lastHeartbeatAt: { lt: cutoff } }, { lastHeartbeatAt: null, createdAt: { lt: cutoff } }],
      },
      data: { status: 'failed', finishedAt: new Date(), currentItem: null, errorMessage: STALE_MESSAGE, encryptedToken: null, tokenIv: null },
    });
    await this.prisma.agoExportJob.updateMany({
      where: { encryptedToken: { not: null }, tokenExpiresAt: { lt: new Date() } },
      data: { encryptedToken: null, tokenIv: null },
    });
  }
}

/**
 * The origin the sign-in page must send the admin back to: the address
 * of the org the request came in on when requests are routed by
 * address, else the configured portal address. Null when neither is
 * known, so the caller refuses instead of accepting any address.
 */
export function expectedRedirectOrigin(): string | null {
  const portalBase = process.env.PORTAL_BASE_URL?.trim();
  const publicUrl = process.env.PUBLIC_URL?.trim();
  let base: string;
  if (currentHost() || portalBase) base = currentBaseUrl();
  else if (publicUrl) base = publicUrl;
  else return null;
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}

function isHttps(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
