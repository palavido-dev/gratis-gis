// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, constants, link, readdir, rename, rm, stat, statfs, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  OnModuleInit} from '@nestjs/common';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { isMultiTenant } from '../common/tenancy.js';
import { formatSize } from '../ingest/ingest-upload-handle.js';
import { BASEMAP_ATTRIBUTION, resolveBasemapSource } from '../offline-package/basemap-source.js';
import { tileLayerMaxBytes } from '../storage/tile-layer-limits.js';
import { StorageService } from '../storage/storage.service.js';
import {
  DEFAULT_MAX_ZOOM,
  extractArgs,
  MAX_ZOOM_LIMIT,
  parseBbox,
  parseDryRun,
  parseMaxZoom,
  parseProgressPercent,
  pathInside,
  requiredDiskBytes,
  safeArchiveName,
  TileDownloadInputError,
  type Bbox,
  type DryRunResult,
} from './tile-download-core.js';
import {
  appendHistory,
  cancelRequested,
  HEARTBEAT_MS,
  heartbeat,
  readActive,
  readHistory,
  release,
  requestCancel,
  tryAcquire,
} from './tile-download-state.js';
import { importDirFromEnv, SETTLE_MS } from './tile-import-files.js';
import { TileImportService } from './tile-import.service.js';
import { TileLayerService } from './tile-layer.service.js';

/** The dry run reads archive directories only, so it is quick. */
/** Size checks one replica runs at once. */
const MAX_ESTIMATES = 2;
const ESTIMATE_TIMEOUT_MS = 5 * 60 * 1000;
/** A download that has not finished by now is not going to. */
const DOWNLOAD_TIMEOUT_MS = 12 * 60 * 60 * 1000;
/** Leftover partial files older than this are removed at start-up. */
const STALE_PART_MS = 10 * 60 * 1000;

export type DownloadState = 'downloading' | 'done' | 'failed' | 'cancelled';

export interface DownloadJob {
  id: string;
  orgId: string;
  fileName: string;
  bbox: Bbox;
  maxZoom: number;
  state: DownloadState;
  /** 0 to 100. */
  percent: number;
  /** Size of the finished file, from the estimate before it started. */
  sizeBytes: number;
  importWhenDone: boolean;
  /** What happened after the file was written, for the page. */
  note: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface DownloadOverview {
  enabled: boolean;
  /** Why the page cannot start a download. */
  reason: 'not-configured' | 'read-only' | null;
  freeBytes: number | null;
  totalBytes: number | null;
  maxBytes: number;
  maxZoom: { default: number; limit: number };
  /** Host of the archive the area is cut from, never the full address. */
  sourceHost: string;
  attribution: string;
  jobs: DownloadJob[];
}

export interface DownloadEstimate {
  tiles: number;
  bytes: number;
  requiredFreeBytes: number;
  freeBytes: number | null;
  /** False when something would stop the download; `reason` says what. */
  ok: boolean;
  reason: string | null;
}

/** Runs the pmtiles CLI. Replaced in tests. */
export interface PmtilesRunner {
  run(args: string[], opts: { timeoutMs: number; onOutput?: (text: string) => void }): { done: Promise<string>; kill(): void };
}

/** Injection token for a replacement runner (tests). */
export const PMTILES_RUNNER = Symbol('PMTILES_RUNNER');

export function pmtilesBin(): string {
  return 'pmtiles';
}

export const cliRunner: PmtilesRunner = {
  run(args, { timeoutMs, onOutput }) {
    let child: ChildProcess | null = null;
    const done = new Promise<string>((resolve, reject) => {
      child = spawn(pmtilesBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      const collect = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        out += text;
        if (out.length > 64 * 1024) out = `...${out.slice(-32 * 1024)}`;
        onOutput?.(text);
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      const timer = setTimeout(() => {
        child?.kill('SIGKILL');
        reject(new Error(`The map data tool did not finish within ${Math.round(timeoutMs / 60000)} minutes.`));
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Could not run the map data tool: ${err.message}`));
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(signal ? `The map data tool was stopped (${signal}).` : `The map data tool failed:\n${out.slice(-600)}`));
      });
    });
    return { done, kill: () => child?.kill('SIGTERM') };
  },
};

/** Replace every address in a message with its host: the source can be a mirror with credentials in its address. */
function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'`)\]]+/gi, (m) => hostOf(m));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}

/**
 * Admin > Get map data. Cuts an area out of a street map archive over
 * HTTP range requests (pmtiles extract) straight into the import
 * folder, where the import page takes over. Design and decisions:
 * plan/tile-download-design.md.
 *
 * State lives in the import folder (tile-download-state.ts), not in
 * memory, because several API replicas share it: one download at a
 * time across all of them, and status or cancel work from any replica.
 * A replica that dies mid-download leaves a lock whose heartbeat goes
 * stale; the next reader clears it and removes the partial file. The
 * source archive is chosen by the operator, never by the request.
 */
@Injectable()
export class TileDownloadService implements OnModuleInit {
  private readonly log = new Logger(TileDownloadService.name);
  /** The download this replica is running, if any. */
  private active: { job: DownloadJob; kill: () => void; cancelled: boolean } | null = null;
  /** Size estimates in flight on this replica. */
  private estimating = 0;

  private readonly runner: PmtilesRunner;

  constructor(
    private readonly imports: TileImportService,
    private readonly tileLayer: TileLayerService,
    private readonly storage: StorageService,
    @Optional() @Inject(PMTILES_RUNNER) runner?: PmtilesRunner,
  ) {
    this.runner = runner ?? cliRunner;
  }

  async onModuleInit(): Promise<void> {
    const dir = importDirFromEnv();
    if (!dir || isMultiTenant()) return;
    try {
      // Reaps a dead replica's lock and partial file; a live one is left alone.
      if (await readActive<DownloadJob>(dir)) return;
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.pmtiles.part')) continue;
        const st = await stat(join(dir, name)).catch(() => null);
        if (st && Date.now() - st.mtimeMs > STALE_PART_MS) {
          await rm(join(dir, name), { force: true });
          this.log.log(`Removed a leftover partial download: ${name}`);
        }
      }
    } catch {
      // The folder may not be readable; the page reports that.
    }
  }

  private dirOrThrow(): string {
    if (isMultiTenant()) throw new NotFoundException();
    const dir = importDirFromEnv();
    if (!dir) {
      throw new ServiceUnavailableException(
        'Import from a server folder is not set up. Set PORTAL_TILE_IMPORT_DIR to a folder the portal can write to.',
      );
    }
    return dir;
  }

  private async writable(dir: string): Promise<boolean> {
    try {
      await access(dir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private async disk(dir: string): Promise<{ free: number; total: number } | null> {
    try {
      const st = await statfs(dir);
      const bsize = Number(st.bsize);
      return { free: Number(st.bavail) * bsize, total: Number(st.blocks) * bsize };
    } catch {
      return null;
    }
  }

  private async sourceOrThrow(): Promise<string> {
    try {
      return await resolveBasemapSource();
    } catch (err) {
      throw new ServiceUnavailableException(redactUrls(err instanceof Error ? err.message : String(err)));
    }
  }

  async overview(user: AuthUser): Promise<DownloadOverview> {
    if (isMultiTenant()) throw new NotFoundException();
    const dir = importDirFromEnv();
    const base = {
      maxBytes: tileLayerMaxBytes(),
      maxZoom: { default: DEFAULT_MAX_ZOOM, limit: MAX_ZOOM_LIMIT },
      attribution: BASEMAP_ATTRIBUTION,
      jobs: [] as DownloadJob[],
    };
    const configured = (process.env.PORTAL_BASEMAP_PMTILES_URL ?? '').trim();
    const sourceHost = configured ? hostOf(configured) : 'build.protomaps.com';
    if (!dir) {
      return { ...base, enabled: false, reason: 'not-configured', freeBytes: null, totalBytes: null, sourceHost };
    }
    const active = await readActive<DownloadJob>(dir);
    const history = await readHistory<DownloadJob>(dir);
    base.jobs = [...(active ? [active] : []), ...history].filter((j) => j.orgId === user.orgId);
    const disk = await this.disk(dir);
    const writable = await this.writable(dir);
    return {
      ...base,
      enabled: writable,
      reason: writable ? null : 'read-only',
      freeBytes: disk?.free ?? null,
      totalBytes: disk?.total ?? null,
      sourceHost,
    };
  }

  private mapInput<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof TileDownloadInputError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  /** Size of an area, checked against the limits, without writing anything. */
  async estimate(user: AuthUser, input: { bbox: unknown; maxZoom?: unknown; importWhenDone?: unknown }): Promise<DownloadEstimate> {
    const dir = this.dirOrThrow();
    void user;
    const bbox = this.mapInput(() => parseBbox(input.bbox));
    const maxZoom = this.mapInput(() => parseMaxZoom(input.maxZoom));
    if (this.estimating >= MAX_ESTIMATES) {
      throw new HttpException('Too many size checks are running. Try again in a moment.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.estimating += 1;
    try {
      const source = await this.sourceOrThrow();
      const probe = await this.dryRun(source, bbox, maxZoom);
      return await this.verdict(dir, probe, input.importWhenDone === true);
    } finally {
      this.estimating -= 1;
    }
  }

  private async dryRun(source: string, bbox: Bbox, maxZoom: number): Promise<DryRunResult> {
    let output: string;
    try {
      output = await this.runner.run(extractArgs(source, '/dev/null', bbox, maxZoom, true), { timeoutMs: ESTIMATE_TIMEOUT_MS }).done;
    } catch (err) {
      throw new ServiceUnavailableException(redactUrls(err instanceof Error ? err.message : String(err)));
    }
    const probe = parseDryRun(output);
    if (!probe) {
      throw new ServiceUnavailableException(
        `Could not read the size from the map data tool. Output was:\n${redactUrls(output).slice(-400)}`,
      );
    }
    return probe;
  }

  private async verdict(dir: string, probe: DryRunResult, importWhenDone: boolean): Promise<DownloadEstimate> {
    // Importing copies the file into tile storage, which is usually on the
    // same disk as this folder, so both copies exist at once.
    const required = requiredDiskBytes(probe.bytes, importWhenDone);
    const disk = await this.disk(dir);
    const result = (reason: string | null): DownloadEstimate => ({
      tiles: probe.tiles,
      bytes: probe.bytes,
      requiredFreeBytes: required,
      freeBytes: disk?.free ?? null,
      ok: reason === null,
      reason,
    });
    if (probe.tiles === 0) return result('The map has no data for this area. Move or enlarge the area.');
    const cap = tileLayerMaxBytes();
    if (probe.bytes > cap) {
      return result(
        `This area is about ${formatSize(probe.bytes)}, over the largest tile file this server accepts (${formatSize(cap)}). Pick a smaller area or lower the detail. An administrator can raise the limit with PORTAL_TILE_LAYER_MAX_GB.`,
      );
    }
    if (disk && disk.free < required) {
      return result(
        `This area is about ${formatSize(probe.bytes)} and needs about ${formatSize(required)} free on the import folder's disk. It has ${formatSize(disk.free)} free. Pick a smaller area, lower the detail, or free some space.`,
      );
    }
    if (importWhenDone && this.storage.usesLocalDisk()) {
      const space = await this.tileLayer.checkUploadSpace({ fileName: 'area.pmtiles', sizeBytes: probe.bytes });
      if (!space.ok) return result(space.reason ?? 'Not enough free disk space to import this file afterwards.');
    }
    return result(null);
  }

  async start(
    user: AuthUser,
    input: { bbox: unknown; maxZoom?: unknown; name?: unknown; importWhenDone?: unknown; title?: unknown },
  ): Promise<DownloadJob> {
    const dir = this.dirOrThrow();
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException('Getting map data needs a contributor or admin role.');
    }
    return this.prepare(user, dir, input);
  }

  private async prepare(
    user: AuthUser,
    dir: string,
    input: { bbox: unknown; maxZoom?: unknown; name?: unknown; importWhenDone?: unknown; title?: unknown },
  ): Promise<DownloadJob> {
    if (!(await this.writable(dir))) {
      throw new HttpException(
        'The import folder is mounted read-only. Mount it writable to let the portal download map data into it.',
        HttpStatus.CONFLICT,
      );
    }
    const bbox = this.mapInput(() => parseBbox(input.bbox));
    const maxZoom = this.mapInput(() => parseMaxZoom(input.maxZoom));
    const importWhenDone = input.importWhenDone === true;
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const fileName = safeArchiveName(input.name, `streets-${stamp}-z${maxZoom}`);
    const finalPath = this.mapInput(() => pathInside(dir, fileName));
    const partPath = this.mapInput(() => pathInside(dir, `${fileName}.part`));
    if (await stat(finalPath).then(() => true, () => false)) {
      throw new ConflictException(`${fileName} is already in the import folder. Choose another name, or remove that file first.`);
    }

    const source = await this.sourceOrThrow();
    const probe = await this.dryRun(source, bbox, maxZoom);
    const verdict = await this.verdict(dir, probe, importWhenDone);
    if (!verdict.ok) {
      throw new HttpException(
        verdict.reason ?? 'This area cannot be downloaded.',
        probe.bytes > tileLayerMaxBytes() ? HttpStatus.PAYLOAD_TOO_LARGE : probe.tiles === 0 ? HttpStatus.BAD_REQUEST : HttpStatus.INSUFFICIENT_STORAGE,
      );
    }

    const job: DownloadJob = {
      id: randomUUID(),
      orgId: user.orgId,
      fileName,
      bbox,
      maxZoom,
      state: 'downloading',
      percent: 0,
      sizeBytes: probe.bytes,
      importWhenDone,
      note: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    // One download across every replica: the lock file is created exclusively.
    if (!(await tryAcquire(dir, job))) {
      throw new ConflictException('A map data download is already running. Wait for it to finish or cancel it.');
    }
    const title =
      typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim().slice(0, 200) : undefined;
    void this.run(user, dir, job, source, partPath, finalPath, title);
    return job;
  }

  private async run(
    user: AuthUser,
    dir: string,
    job: DownloadJob,
    source: string,
    partPath: string,
    finalPath: string,
    title: string | undefined,
  ): Promise<void> {
    const running = this.runner.run(extractArgs(source, partPath, job.bbox, job.maxZoom, false), {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      onOutput: (text) => {
        const pct = parseProgressPercent(text);
        if (pct !== null) job.percent = pct;
      },
    });
    const active = { job, kill: running.kill, cancelled: false };
    this.active = active;
    // Keep the lock fresh, publish progress, and honor a cancel asked of any replica.
    const beatState = { stopping: false };
    let inFlight: Promise<void> = Promise.resolve();
    const beat = setInterval(() => {
      inFlight = (async () => {
        if (beatState.stopping) return;
        if (!active.cancelled && (await cancelRequested(dir, job.id))) {
          active.cancelled = true;
          active.kill();
        }
        if (!beatState.stopping) await heartbeat(dir, job).catch(() => undefined);
      })();
    }, HEARTBEAT_MS);
    try {
      await running.done;
      if (active.cancelled) throw new Error('cancelled');
      // Link, not rename: a file of the same name copied in while this ran is never overwritten.
      await this.moveIntoPlace(partPath, finalPath);
      // The import page refuses a file changed in the last minute. This
      // file is whole, so date it past that window.
      const old = new Date(Date.now() - 2 * SETTLE_MS);
      await utimes(finalPath, old, old).catch(() => undefined);
      job.percent = 100;
      job.state = 'done';
      this.log.log(`Downloaded ${job.fileName} (${job.sizeBytes} B expected)`);
      if (job.importWhenDone) await this.startImport(user, job, title);
    } catch (err) {
      await rm(partPath, { force: true }).catch(() => undefined);
      if (active.cancelled) {
        job.state = 'cancelled';
      } else {
        job.state = 'failed';
        job.error = redactUrls(err instanceof Error ? err.message : String(err));
        this.log.warn(`Download of ${job.fileName} failed: ${job.error}`);
      }
    } finally {
      // Stop the heartbeat for good before the lock is released, so a beat
      // already in flight cannot write the lock back afterwards.
      beatState.stopping = true;
      clearInterval(beat);
      await inFlight.catch(() => undefined);
      job.finishedAt = new Date().toISOString();
      this.active = null;
      await appendHistory(dir, job).catch(() => undefined);
      await release(dir).catch(() => undefined);
    }
  }

  private async moveIntoPlace(partPath: string, finalPath: string): Promise<void> {
    try {
      await link(partPath, finalPath);
      await rm(partPath, { force: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new Error('A file with that name appeared in the import folder during the download. Choose another name.');
      // Some network file systems have no hard links. Check, then rename.
      if (await stat(finalPath).then(() => true, () => false)) {
        throw new Error('A file with that name appeared in the import folder during the download. Choose another name.');
      }
      await rename(partPath, finalPath);
    }
  }

  private async startImport(user: AuthUser, job: DownloadJob, title: string | undefined): Promise<void> {
    try {
      await this.imports.start(user, { fileName: job.fileName, mode: 'new', ...(title ? { title } : {}) });
      job.note = 'importing';
    } catch (err) {
      // The file is in the folder either way, so this is not a failure of the download.
      job.note = `The file is ready in the import folder, but the import did not start: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async cancel(user: AuthUser, id: string): Promise<DownloadJob> {
    const dir = this.dirOrThrow();
    const job = await readActive<DownloadJob>(dir);
    if (!job || job.id !== id || job.orgId !== user.orgId) {
      throw new ConflictException('That download is not running.');
    }
    // Any replica can ask; the one running it stops on its next heartbeat.
    await requestCancel(dir, id);
    if (this.active?.job.id === id) {
      this.active.cancelled = true;
      this.active.kill();
    }
    return job;
  }
}
