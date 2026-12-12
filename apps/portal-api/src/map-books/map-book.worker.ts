// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { MapBookJob } from '@prisma/client';
import { resolvePaperInches } from '@gratis-gis/shared-types';
import { PDFDocument } from 'pdf-lib';
// puppeteer-core is ESM-only; see the note in print-render.service.ts.
import puppeteer from 'puppeteer-core';

import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { hostRoutingEnabled, tenantOrigin } from '../common/tenant-host.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  answerPrintRequest,
  createPrintFetchBudget,
  createPrintRequestFilter,
} from '../print/print-request-filter.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { MAP_BOOK_HEARTBEAT_MS, MapBookJobsService } from './map-book-jobs.service.js';
import { MapBookRenderService } from './map-book-render.service.js';
import type { PlannedPage } from './map-book-request.js';

/**
 * Makes the PDFs of map books (design section 8).
 *
 * Runs in portal-worker, one book at a time per process. For each book
 * one Chromium page is opened on the preview route and reused: for each
 * map page the worker asks it to move the map and waits for it to settle,
 * prints that page to a one page PDF, and writes progress. A page that
 * fails is tried once more, then the book fails and names the page. At the
 * end the pages are joined with pdf-lib into one file, stored, and the row
 * becomes ready for a week.
 *
 * The cover, overview and back index come with the page furniture slice.
 */

const POLL_INTERVAL_MS = 3_000;
const SWEEP_EVERY_TICKS = 20;
/** Longest one page may take, tiles and data included. */
const PAGE_TIMEOUT_MS = 90_000;
/** Longest the page may take to build its map. */
const READY_TIMEOUT_MS = 60_000;
/** Third-party bytes one page may buffer; the print filter's budget is refilled for every page. */
const PAGE_FETCH_BYTES = 200 * 1024 * 1024;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What the worker needs from the browser, so a test can stand in for Chromium. */
export interface BookSession {
  /** Draw map page `index` (0-based) and return its one page PDF. Returns the layers that failed to load. */
  renderPage(index: number, credential: string): Promise<{ pdf: Uint8Array; failed: string[] }>;
  close(): Promise<void>;
}

class Cancelled extends Error {}

@Injectable()
export class MapBookWorker implements OnModuleInit {
  private readonly log = new Logger(MapBookWorker.name);
  private ticksSinceSweep = 0;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: MapBookJobsService,
    private readonly render: MapBookRenderService,
    private readonly storage: StorageService,
  ) {}

  async onModuleInit() {
    await runAsSystem('job-recover', () => this.sweep()).catch((err) => {
      this.log.warn(`Map book recovery on boot failed: ${msg(err)}`);
    });
    this.running = true;
    void this.loop();
    this.log.log('Map book worker started (3s poll interval).');
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        this.ticksSinceSweep += 1;
        if (this.ticksSinceSweep >= SWEEP_EVERY_TICKS) {
          this.ticksSinceSweep = 0;
          await runAsSystem('cron:map-book-sweep', () => this.sweep()).catch((err) => {
            this.log.warn(`Map book sweep failed: ${msg(err)}`);
          });
        }
        const job = await runAsSystem('job-claim', () => this.jobs.claimNext());
        if (job) {
          await runAsOrg(job.orgId, () => this.run(job)).catch((err) => {
            this.log.error(`Unhandled error making map book ${job.id}: ${msg(err)}`);
          });
        } else {
          await sleep(POLL_INTERVAL_MS);
        }
      } catch (err) {
        this.log.warn(`Map book poll errored, backing off: ${msg(err)}`);
        await sleep(10_000);
      }
    }
  }

  /** End dead books, delete expired and orphaned PDFs, drop old rows. */
  async sweep(): Promise<void> {
    await this.jobs.recoverStale();
    await this.expireDue();
    await this.deleteOrphans();
    await this.jobs.purgeOld();
  }

  /** Delete the stored PDF of every book past its expiry. The row stays if the delete fails. */
  async expireDue(): Promise<void> {
    for (const row of await this.jobs.dueForExpiry()) {
      if (row.storageKey) {
        const gone = await this.storage.deleteObject(row.storageKey, orgOwner(row.orgId));
        if (!gone) continue;
      }
      await this.jobs.markExpired(row.id);
    }
  }

  /** Delete uploads of books that ended before they were ready. The key stays if the delete fails. */
  async deleteOrphans(): Promise<void> {
    for (const o of await this.jobs.orphanedPendingKeys()) {
      const gone = await this.storage.deleteObject(o.key, orgOwner(o.orgId));
      if (gone) await this.jobs.clearPendingKey(o.id);
    }
  }

  /** A timer beats beside the run, so a slow page is not mistaken for a dead worker. */
  async run(job: MapBookJob): Promise<void> {
    const timer = setInterval(() => {
      this.jobs.heartbeat(job.id).catch((err) => {
        this.log.warn(`Map book ${job.id} heartbeat failed: ${msg(err)}`);
      });
    }, MAP_BOOK_HEARTBEAT_MS);
    timer.unref();
    const root = process.env.MAP_BOOK_WORK_DIR || tmpdir();
    const dir = await mkdtemp(join(root, 'map-book-'));
    try {
      const pdfPath = join(dir, 'book.pdf');
      const failedLayers = await this.make(job, pdfPath);
      if (failedLayers.size > 0) {
        await this.jobs.addWarnings(job.id, { failedLayers: Array.from(failedLayers) });
      }
      await this.store(job, pdfPath);
    } catch (err) {
      if (err instanceof Cancelled) {
        await this.jobs.finish(job.id, 'cancelled');
      } else {
        this.log.warn(`Map book ${job.id} failed: ${msg(err)}`);
        await this.jobs.finish(job.id, 'failed', msg(err));
      }
    } finally {
      clearInterval(timer);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Draw every map page and join them. Returns the titles of layers that failed on any page. */
  private async make(job: MapBookJob, pdfPath: string): Promise<Set<string>> {
    const pages = job.pages as unknown as PlannedPage[];
    const failedLayers = new Set<string>();
    const book = await PDFDocument.create();
    const session = await this.openSession(job);
    try {
      for (let i = 0; i < pages.length; i += 1) {
        if (await this.jobs.shouldStop(job.id)) throw new Cancelled();
        const credential = await this.render.readCredentialFor(job);
        let result;
        try {
          result = await session.renderPage(i, credential);
        } catch (first) {
          this.log.warn(`Map book ${job.id} page ${i + 1} failed once: ${msg(first)}`);
          try {
            result = await session.renderPage(i, await this.render.readCredentialFor(job));
          } catch (second) {
            throw new Error(`Page ${i + 1} could not be drawn: ${msg(second)}`);
          }
        }
        for (const t of result.failed) failedLayers.add(t);
        const one = await PDFDocument.load(result.pdf);
        const [copied] = await book.copyPages(one, [0]);
        if (copied) book.addPage(copied);
        await this.jobs.beat(job.id, i + 1, pages.length);
      }
    } finally {
      await session.close().catch(() => undefined);
    }
    await writeFile(pdfPath, await book.save());
    return failedLayers;
  }

  /** Upload, recording the key first so a crash or a cancel cannot leave bytes nobody owns. */
  private async store(job: MapBookJob, pdfPath: string): Promise<void> {
    const key = this.storage.newExportKey(job.orgId);
    await this.jobs.setPendingKey(job.id, key);
    const { sizeBytes } = await this.storage.uploadExportArchive(
      job.orgId,
      pdfPath,
      undefined,
      'application/pdf',
      key,
    );
    const ready = await this.jobs.markReady(job.id, key, sizeBytes);
    if (!ready) {
      // Cancelled or swept while uploading: this upload is ours to delete.
      const gone = await this.storage.deleteObject(key, orgOwner(job.orgId));
      if (gone) await this.jobs.clearPendingKey(job.id);
      await this.jobs.finish(job.id, 'cancelled');
      return;
    }
  }

  /** Open Chromium on the preview route for this book. Replaced in tests. */
  async openSession(job: MapBookJob): Promise<BookSession> {
    const endpoints = (process.env.CHROMIUM_WS_ENDPOINTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (endpoints.length === 0) {
      throw new Error('Map books need the Chromium service, and it is not set up on this install.');
    }
    const endpoint = endpoints[Math.floor(Math.random() * endpoints.length)]!;
    const previewBase = process.env.PRINT_PREVIEW_BASE_URL ?? 'http://portal-web:3000';
    const params = (job.params ?? {}) as { paper?: { size: never; orientation: never } };
    const paper = params.paper ?? { size: 'letter' as never, orientation: 'landscape' as never };
    const sheet = resolvePaperInches({ ...paper, marginIn: 0 });
    const org = await this.prisma.organization.findFirst({
      where: { id: job.orgId },
      select: { slug: true },
    });
    const token = await this.render.mintToken(job);
    const url = `${previewBase}/map-book-preview/${encodeURIComponent(job.id)}?renderToken=${encodeURIComponent(token)}`;

    const done = new AbortController();
    const budget = createPrintFetchBudget(done.signal);
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint });
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      if (hostRoutingEnabled() && org) {
        const origin = tenantOrigin(org.slug);
        if (origin !== null) {
          const u = new URL(origin);
          await page.setExtraHTTPHeaders({
            'x-forwarded-host': u.host,
            'x-forwarded-proto': u.protocol.replace(':', ''),
          });
        }
      }
      const decide = createPrintRequestFilter([
        previewBase,
        process.env.PUBLIC_URL,
        process.env.PORTAL_BASE_URL,
      ]);
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        void answerPrintRequest(request, decide, undefined, budget);
      });
      await page.setViewport({
        width: Math.round(sheet.w * 96),
        height: Math.round(sheet.h * 96),
      });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForFunction('window.__mapBook && window.__mapBook.ready === true', {
        timeout: READY_TIMEOUT_MS,
      });
      return {
        renderPage: async (index, credential) => {
          budget.remainingBytes = PAGE_FETCH_BYTES;
          const shown = (await Promise.race([
            page.evaluate(`window.__mapBook.showPage(${index}, ${JSON.stringify(credential)})`),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('the page took too long')), PAGE_TIMEOUT_MS),
            ),
          ])) as { failed: string[] };
          const pdf = await page.pdf({
            printBackground: true,
            width: `${sheet.w}in`,
            height: `${sheet.h}in`,
            margin: { top: '0in', right: '0in', bottom: '0in', left: '0in' },
            pageRanges: '1',
          });
          return { pdf, failed: shown.failed };
        },
        close: async () => {
          done.abort();
          for (const wake of budget.waiting.splice(0)) wake();
          await context.close().catch(() => undefined);
          await browser.disconnect().catch(() => undefined);
        },
      };
    } catch (err) {
      done.abort();
      await context.close().catch(() => undefined);
      await browser.disconnect().catch(() => undefined);
      throw err;
    }
  }
}
