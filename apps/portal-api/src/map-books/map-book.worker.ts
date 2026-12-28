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
import { isMapBooksEnabled } from './map-books-config.js';
import { encodeCoded, type MapBookCode } from './map-book-codes.js';
import { MAP_BOOK_HEARTBEAT_MS, MapBookJobsService } from './map-book-jobs.service.js';
import { MapBookRenderService } from './map-book-render.service.js';
import { mapBookMaxPages, type MapBookWarnings, type PlannedPage } from './map-book-request.js';
import { chromiumEndpoints } from '../common/chromium-endpoints.js';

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
 * The cover and overview come first, the back index (when asked for) last.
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
/** Text for the log. Library errors are not always Error objects, so never print "[object Object]". */
const msg = (e: unknown): string => {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string' && m) return m;
    try {
      return JSON.stringify(e);
    } catch {
      return 'an unknown error';
    }
  }
  return String(e);
};
/** The stack for the log, on its own lines, so a failure inside the page can be traced. */
export const stackOf = (e: unknown): string =>
  e instanceof Error && e.stack
    ? `\n${e.stack
        .split('\n')
        .filter((line) => /^\s+at /.test(line))
        .slice(0, 8)
        .join('\n')
        // The preview page's address carries the one-time render token.
        .replace(/renderToken=[^&\s)]+/g, 'renderToken=...')}`
    : '';

/**
 * The preview page throws its own sentences for the person; only those are shown. Anything else
 * from the browser, a TypeError for one, is logged and replaced.
 */
const PAGE_SENTENCE =
  /Error:\s*((?:The index would list|The index needs|Could not read the index layer|The index layer ")[^\n]*)\s*$/s;

const GENERIC_FAILURE = 'The map book could not be made. Try again, or ask your administrator.';
const MAP_GONE =
  'The map was deleted, or you can no longer open it, so the book could not be finished.';
const mapGone = () => new BookError(MAP_GONE, { code: 'mapGone' });
/** Pages drawn before the browser page is thrown away and opened again (keeps its memory flat). */
const RECYCLE_EVERY = 25;

/** What the worker needs from the browser, so a test can stand in for Chromium. */
export interface BookSession {
  /** Draw map page `index` (0-based) and return its one page PDF. Returns the layers that failed to load. */
  renderSheet(
    sheet: Sheet,
    credential: string,
  ): Promise<{
    pdf: Uint8Array;
    failed: string[];
    /** Visible layers left out of this page because its scale is outside their zoom range. */
    outOfRange?: string[];
    incomplete: boolean;
    noBasemap: boolean;
    /** Requests the browser could not complete while the page was drawn (a tile blocked or refused). */
    failedRequests?: number;
    /** Where the time went, for the log: showing the page, then printing it. */
    timings?: { showMs: number; printMs: number; fetchedBytes: number };
  }>;
  /** Read the index layers and lay the back index out. Returns how many index pages it makes. */
  prepareIndex(
    credential: string,
    asOf?: Record<string, string>,
  ): Promise<{ sheets: number; listed: number; outside: number; asOf: Record<string, string> }>;
  close(): Promise<void>;
}

/** One printed sheet of the book, in order: cover, overview, then the map pages. */
export type Sheet =
  | { kind: 'cover' }
  | { kind: 'overview' }
  | { kind: 'map'; index: number }
  | { kind: 'index'; index: number };

class Cancelled extends Error {}

/** Which part of the book a sentence is about, so the page can name it in its language. */
type PartOf = { part: 'map' | 'index'; n: number } | { part: 'cover' | 'overview' };

/** A sentence written for the person who asked for the book. Anything else is logged and replaced. */
class BookError extends Error {
  constructor(
    message: string,
    readonly coded?: MapBookCode,
  ) {
    super(message);
  }
}

/** A page asked for more map data than one page may download. The book names the page. */
export class PageBudgetError extends BookError {}

interface BookNotes {
  failedLayers: Set<string>;
  outOfRangeLayers: Set<string>;
  incompletePages: number[];
  noBasemap: boolean;
  outside: number;
}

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
        // Off means off: nothing is claimed, so a book queued before the switch went off waits.
        const job = isMapBooksEnabled()
          ? await runAsSystem('job-claim', () => this.jobs.claimNext())
          : null;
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
      const notes = await this.make(job, pdfPath);
      const warnings: MapBookWarnings = {};
      if (notes.failedLayers.size > 0) warnings.failedLayers = Array.from(notes.failedLayers);
      if (notes.outOfRangeLayers.size > 0)
        warnings.outOfRangeLayers = Array.from(notes.outOfRangeLayers);
      if (notes.incompletePages.length > 0) warnings.incompletePages = notes.incompletePages;
      if (notes.noBasemap) warnings.noBasemap = true;
      if (notes.outside > 0) warnings.outside = notes.outside;
      if (Object.keys(warnings).length > 0) await this.jobs.addWarnings(job.id, warnings);
      await this.store(job, pdfPath).catch((err) => {
        this.log.warn(`Map book ${job.id} could not be stored: ${msg(err)}`);
        throw new BookError(
          'The finished book could not be saved. Try again, or ask your administrator.',
          { code: 'failSave' },
        );
      });
    } catch (err) {
      if (err instanceof Cancelled) {
        await this.jobs.finish(job.id, 'cancelled');
      } else {
        this.log.warn(`Map book ${job.id} failed: ${msg(err)}${stackOf(err)}`);
        await this.jobs.finish(
          job.id,
          'failed',
          err instanceof BookError
            ? encodeCoded(err.message, err.coded)
            : encodeCoded(GENERIC_FAILURE, { code: 'failGeneric' }),
        );
      }
    } finally {
      clearInterval(timer);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Draw every map page and join them. */
  private async make(job: MapBookJob, pdfPath: string): Promise<BookNotes> {
    const pages = job.pages as unknown as PlannedPage[];
    const notes: BookNotes = {
      failedLayers: new Set(),
      outOfRangeLayers: new Set(),
      incompletePages: [],
      noBasemap: false,
      outside: 0,
    };
    const book = await PDFDocument.create();
    // Opening can fail in ways that read badly ("[object Object]"), so say it in a sentence.
    // The map can be deleted, or the person's access removed, while a long book is running.
    const credentialFor = async () => {
      try {
        return await this.render.readCredentialFor(job);
      } catch (err) {
        const status = (err as { getStatus?: () => number } | null)?.getStatus?.();
        if (
          status === 401 ||
          status === 403 ||
          status === 404 ||
          /can no longer be found/.test(msg(err))
        ) {
          throw mapGone();
        }
        throw err;
      }
    };
    const open = async (name = 'The map page', part?: PartOf) => {
      try {
        return await this.openSession(job);
      } catch (err) {
        if (err instanceof BookError) throw err;
        this.log.warn(`Map book ${job.id} could not open the page: ${msg(err)}`);
        // Say whether the map is simply gone before blaming the browser.
        await credentialFor();
        throw new BookError(`${name} could not be loaded. Try again, or ask your administrator.`, {
          code: 'failLoad',
          params: part ? { ...part } : {},
        });
      }
    };
    let session = await open();
    // A page that fails, or prints while tiles are still loading, gets one more try on a
    // fresh browser page: after a timeout or a crash the old one cannot be trusted.
    const draw = async (sheet: Sheet) => {
      if (sheet.kind === 'index') await ensureIndex();
      const credential = await credentialFor();
      return session.renderSheet(sheet, credential);
    };
    const hasIndex = !!(job.params as { index?: unknown } | null)?.index;
    let indexReady = false;
    let indexSheetCount = 0;
    let indexSnapshot: Record<string, string> | undefined;
    const prepare = async () => {
      const credential = await credentialFor();
      try {
        return await session.prepareIndex(credential, indexSnapshot);
      } catch (err) {
        // The page puts its own sentence after a prefix; show just the sentence.
        const text = msg(err);
        const sentence = PAGE_SENTENCE.exec(text);
        if (sentence) throw new BookError(sentence[1]!);
        this.log.warn(`Map book ${job.id} index could not be read: ${text}`);
        throw new BookError('The index could not be made. Try again, or ask your administrator.', {
          code: 'failIndex',
        });
      }
    };
    // Whether the browser page in use holds the laid out index.
    let indexOnPage = false;
    const fresh = async (name?: string, part?: PartOf) => {
      await session.close().catch(() => undefined);
      session = await open(name, part);
      indexOnPage = false;
    };
    // A new browser page has lost the index, so it is laid out again only when an index
    // sheet needs it (the map pages do not).
    const ensureIndex = async () => {
      if (!indexReady || indexOnPage) return;
      // The same snapshot of the data, so the index has the same pages as before.
      const again = await prepare();
      if (again.sheets !== indexSheetCount) {
        throw new BookError('The index changed while the book was being made.', {
          code: 'indexChanged',
        });
      }
      indexOnPage = true;
    };
    const partOf = (sheet: Sheet): PartOf =>
      sheet.kind === 'map' || sheet.kind === 'index'
        ? { part: sheet.kind, n: sheet.index + 1 }
        : { part: sheet.kind };
    const nameOf = (sheet: Sheet) =>
      sheet.kind === 'map'
        ? `Page ${sheet.index + 1}`
        : sheet.kind === 'index'
          ? `Index page ${sheet.index + 1}`
          : sheet.kind === 'cover'
            ? 'The cover'
            : 'The overview';
    try {
      const sheets: Sheet[] = [
        { kind: 'cover' },
        { kind: 'overview' },
        ...pages.map((_, index): Sheet => ({ kind: 'map', index })),
      ];
      // The index is laid out first, so a book whose index cannot fit is refused before
      // any map page is drawn (not hours later).
      if (hasIndex) {
        const made = await prepare();
        indexReady = true;
        indexOnPage = true;
        indexSnapshot = made.asOf;
        indexSheetCount = made.sheets;
        if (pages.length + made.sheets > mapBookMaxPages()) {
          throw new BookError(
            `The index needs ${made.sheets.toLocaleString('en-US')} pages, which with the map pages is more than the ${mapBookMaxPages().toLocaleString('en-US')} a book can have. Index fewer layers or pick a smaller area.`,
            { code: 'indexTooLong', params: { count: made.sheets, max: mapBookMaxPages() } },
          );
        }
        notes.outside = made.outside;
        for (let n = 0; n < made.sheets; n += 1) sheets.push({ kind: 'index', index: n });
      }
      let drawn = 0;
      for (let i = 0; i < sheets.length; i += 1) {
        const sheet = sheets[i]!;
        const name = nameOf(sheet);
        if (await this.jobs.shouldStop(job.id)) throw new Cancelled();
        let result;
        try {
          result = await draw(sheet);
          if (result.incomplete) throw new Error('the map was still loading tiles');
        } catch (first) {
          if (first instanceof BookError && first.message === MAP_GONE) throw first;
          this.log.warn(
            `Map book ${job.id} ${name} needs another try: ${msg(first)}${stackOf(first)}`,
          );
          await fresh(name, partOf(sheet));
          try {
            result = await draw(sheet);
          } catch (second) {
            if (second instanceof PageBudgetError) {
              throw new BookError(`${name} ${second.message}`, {
                code: 'pageBudget',
                params: { ...partOf(sheet) },
              });
            }
            if (second instanceof BookError) throw second;
            this.log.warn(
              `Map book ${job.id} ${name} could not be drawn: ${msg(second)}${stackOf(second)}`,
            );
            throw new BookError(
              `${name} could not be drawn. Try again, pick a closer setting (fewer feet per inch), or use a lighter basemap. If it keeps failing, ask your administrator.`,
              { code: 'pageDraw', params: { ...partOf(sheet) } },
            );
          }
        }
        if (result.timings) {
          const t = result.timings;
          this.log.log(
            `Map book ${job.id} ${name}: shown in ${t.showMs} ms, printed in ${t.printMs} ms, ` +
              `${Math.round(t.fetchedBytes / 1024)} KB fetched, ${Math.round(result.pdf.length / 1024)} KB of PDF`,
          );
        }
        // A page can print white without the page code noticing (tiles refused by the
        // browser), so any request that failed on a map page marks it as incomplete.
        const blank = (result.failedRequests ?? 0) > 0;
        if ((result.incomplete || blank) && sheet.kind === 'map') {
          if (!notes.incompletePages.includes(sheet.index + 1)) {
            notes.incompletePages.push(sheet.index + 1);
          }
        }
        if (result.noBasemap) notes.noBasemap = true;
        for (const t of result.failed) notes.failedLayers.add(t);
        for (const t of result.outOfRange ?? []) notes.outOfRangeLayers.add(t);
        drawn += 1;
        // A failed reopening is about the page that comes next, not the one just drawn.
        const next = sheets[i + 1];
        if (drawn % RECYCLE_EVERY === 0 && next) await fresh(nameOf(next), partOf(next));
        const one = await PDFDocument.load(result.pdf);
        const [copied] = await book.copyPages(one, [0]);
        if (copied) book.addPage(copied);
        await this.jobs.beat(job.id, i + 1, sheets.length);
      }
    } finally {
      await session.close().catch(() => undefined);
    }
    await writeFile(pdfPath, await book.save());
    return notes;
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
    const endpoints = chromiumEndpoints();
    if (endpoints.length === 0) {
      throw new BookError(
        'Map books need the Chromium service, and it is not set up on this install. Ask your administrator.',
        { code: 'noChromium' },
      );
    }
    const endpoint = endpoints[Math.floor(Math.random() * endpoints.length)]!;
    const previewBase = process.env.PRINT_PREVIEW_BASE_URL ?? 'http://portal-web:3000';
    const params = (job.params ?? {}) as { paper?: { size: never; orientation: never } };
    const paper = params.paper ?? { size: 'letter' as never, orientation: 'landscape' as never };
    const paperIn = resolvePaperInches({ ...paper, marginIn: 0 });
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
      // Only requests to the portal's own web app get these. On the whole page they would
      // also go to the tile servers, whose CORS preflight refuses them (blank basemap).
      let forwardHeaders: Record<string, string> | undefined;
      if (hostRoutingEnabled() && org) {
        const origin = tenantOrigin(org.slug);
        if (origin !== null) {
          const u = new URL(origin);
          forwardHeaders = {
            'x-forwarded-host': u.host,
            'x-forwarded-proto': u.protocol.replace(':', ''),
          };
        }
      }
      const decide = createPrintRequestFilter([
        previewBase,
        process.env.PUBLIC_URL,
        process.env.PORTAL_BASE_URL,
      ]);
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        void answerPrintRequest(request, decide, undefined, budget, forwardHeaders);
      });
      let failedRequests = 0;
      page.on('requestfailed', (request) => {
        const reason = request.failure()?.errorText ?? '';
        // The map cancels tiles it no longer needs, and the filter blocks some requests on
        // purpose (fonts, sprites); neither means a blank page. Only tiles, images and data count.
        if (reason === 'net::ERR_ABORTED' || reason === 'net::ERR_BLOCKED_BY_CLIENT') return;
        if (request.url().startsWith('data:')) return;
        const kind = request.resourceType();
        if (kind === 'image' || kind === 'fetch' || kind === 'xhr') failedRequests += 1;
      });
      await page.setViewport({
        width: Math.round(paperIn.w * 96),
        height: Math.round(paperIn.h * 96),
        // 150 dpi of map (design section 8); CSS pixels and the zoom maths do not change.
        deviceScaleFactor: 150 / 96,
      });
      // The index read is long; the page asks for a fresh credential as it goes.
      await page.exposeFunction('__mapBookCredential', () => this.render.readCredentialFor(job));
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForFunction('window.__mapBook && window.__mapBook.ready === true', {
        timeout: READY_TIMEOUT_MS,
      });
      return {
        renderSheet: async (sheet, credential) => {
          budget.remainingBytes = PAGE_FETCH_BYTES;
          budget.spent = false;
          failedRequests = 0;
          budget.failedFetches = 0;
          let timer: NodeJS.Timeout | undefined;
          const t0 = Date.now();
          const shown = (await Promise.race([
            page.evaluate(
              sheet.kind === 'cover'
                ? 'window.__mapBook.showCover()'
                : sheet.kind === 'overview'
                  ? `window.__mapBook.showOverview(${JSON.stringify(credential)})`
                  : sheet.kind === 'index'
                    ? `window.__mapBook.showIndex(${sheet.index})`
                    : `window.__mapBook.showPage(${sheet.index}, ${JSON.stringify(credential)})`,
            ),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('the page took too long')),
                PAGE_TIMEOUT_MS,
              );
            }),
          ]).finally(() => clearTimeout(timer))) as {
            failed: string[];
            outOfRange?: string[];
            incomplete: boolean;
            noBasemap: boolean;
          };
          if (budget.spent) {
            throw new PageBudgetError(
              'needed more map data than one page may download (200 MB). Pick a closer setting (fewer feet per inch) or a lighter basemap.',
            );
          }
          const t1 = Date.now();
          const pdf = await page.pdf({
            printBackground: true,
            width: `${paperIn.w}in`,
            height: `${paperIn.h}in`,
            margin: { top: '0in', right: '0in', bottom: '0in', left: '0in' },
            pageRanges: '1',
          });
          return {
            pdf,
            failed: shown.failed,
            outOfRange: shown.outOfRange ?? [],
            incomplete: shown.incomplete,
            noBasemap: shown.noBasemap,
            failedRequests: failedRequests + (budget.failedFetches ?? 0),
            timings: {
              showMs: t1 - t0,
              printMs: Date.now() - t1,
              fetchedBytes: PAGE_FETCH_BYTES - budget.remainingBytes,
            },
          };
        },
        prepareIndex: async (credential, asOf) => {
          budget.remainingBytes = PAGE_FETCH_BYTES;
          return (await page.evaluate(
            `window.__mapBook.prepareIndex(${JSON.stringify(credential)}, ${JSON.stringify(asOf ?? {})})`,
          )) as { sheets: number; listed: number; outside: number; asOf: Record<string, string> };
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
