// SPDX-License-Identifier: AGPL-3.0-or-later
import { PDFDocument } from 'pdf-lib';

import { decodeCoded, encodeCoded } from './map-book-codes.js';
import { MapBookWorker, PageBudgetError, stackOf, type BookSession } from './map-book.worker.js';

async function onePage(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([100, 100]);
  return doc.save();
}

const job = {
  id: 'j1',
  orgId: '73000000-0000-4000-8000-00000000000a',
  userId: 'u1',
  mapId: 'm1',
  pages: [{ page: 1 }, { page: 2 }, { page: 3 }],
  params: {},
};

function make(
  opts: {
    stopAfter?: number;
    failPage?: number;
    failTimes?: number;
    ready?: boolean;
    incompleteAlways?: number;
  } = {},
) {
  let stopChecks = 0;
  const jobs = {
    shouldStop: jest.fn(async () => {
      stopChecks += 1;
      return opts.stopAfter !== undefined && stopChecks > opts.stopAfter;
    }),
    beat: jest.fn(async () => undefined),
    heartbeat: jest.fn(async () => undefined),
    addWarnings: jest.fn(async () => undefined),
    finish: jest.fn(async () => true),
    setPendingKey: jest.fn(async () => undefined),
    clearPendingKey: jest.fn(async () => undefined),
    markReady: jest.fn(async () => opts.ready ?? true),
    dueForExpiry: jest.fn(async () => []),
    markExpired: jest.fn(async () => undefined),
    orphanedPendingKeys: jest.fn(async () => []),
    recoverStale: jest.fn(async () => []),
    purgeOld: jest.fn(async () => 0),
  };
  const render = { readCredentialFor: jest.fn(async () => 'cred') };
  const storage = {
    newExportKey: jest.fn(() => 'org-export/o/x/key'),
    uploadExportArchive: jest.fn(async () => ({ key: 'org-export/o/x/key', sizeBytes: 1234 })),
    deleteObject: jest.fn(async () => true),
  };
  const worker = new MapBookWorker({} as never, jobs as never, render as never, storage as never);
  const attempts = new Map<string, number>();
  const closed = jest.fn(async () => undefined);
  const session: BookSession = {
    renderSheet: jest.fn(async (sheet: { kind: string; index?: number }) => {
      const key = sheet.kind === 'map' ? `map${sheet.index}` : sheet.kind;
      const n = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, n);
      const index = sheet.kind === 'map' ? (sheet.index ?? 0) : -1;
      if (opts.failPage === index && n <= (opts.failTimes ?? 1)) {
        throw new Error('tiles never loaded');
      }
      return {
        pdf: await onePage(),
        failed: index === 1 ? ['Wells'] : [],
        outOfRange: index === 0 ? ['Trees'] : [],
        incomplete: opts.incompleteAlways === index,
        noBasemap: false,
      };
    }),
    prepareIndex: jest.fn(async () => ({
      sheets: 2,
      listed: 10,
      outside: 3,
      asOf: { 'item1:points': 't1' },
    })),
    close: closed,
  };
  worker.openSession = jest.fn(async () => session);
  return { worker, jobs, storage, session, closed };
}

const indexed = { ...job, params: { index: { layout: 'auto', layers: [] } } };

describe('MapBookWorker', () => {
  it('adds the back index pages after the map pages and notes entries outside every page', async () => {
    const { worker, jobs, session } = make();
    await worker.run(indexed as never);
    // cover, overview, three map pages, two index pages
    expect(session.renderSheet).toHaveBeenCalledTimes(7);
    expect(session.renderSheet).toHaveBeenLastCalledWith({ kind: 'index', index: 1 }, 'cred');
    expect(jobs.addWarnings).toHaveBeenCalledWith('j1', {
      failedLayers: ['Wells'],
      outOfRangeLayers: ['Trees'],
      outside: 3,
    });
    expect(jobs.markReady).toHaveBeenCalled();
  });

  it('lays the index out again on the fresh browser page after a retry', async () => {
    const { worker, session } = make({ failPage: -1, failTimes: 0 });
    let failed = false;
    (session.renderSheet as jest.Mock).mockImplementation(async (sheet: { kind: string }) => {
      if (sheet.kind === 'index' && !failed) {
        failed = true;
        throw new Error('boom');
      }
      return { pdf: await onePage(), failed: [], incomplete: false, noBasemap: false };
    });
    await worker.run(indexed as never);
    expect(worker.openSession).toHaveBeenCalledTimes(2);
    expect(session.prepareIndex).toHaveBeenCalledTimes(2);
    // The second read is pinned to the first snapshot of the data.
    expect(session.prepareIndex).toHaveBeenLastCalledWith('cred', { 'item1:points': 't1' });
  });

  it('fails the book when the index would push it past the page cap', async () => {
    const { worker, jobs, session } = make();
    (session.prepareIndex as jest.Mock).mockResolvedValue({
      sheets: 400,
      listed: 9000,
      outside: 0,
      asOf: {},
    });
    await worker.run(indexed as never);
    expect(jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      expect.stringContaining('index needs 400 pages'),
    );
    expect(jobs.markReady).not.toHaveBeenCalled();
    // Refused before a single page is drawn.
    expect(session.renderSheet).not.toHaveBeenCalled();
  });

  it('opens the browser page again every so many sheets to keep its memory flat', async () => {
    const { worker, session, jobs } = make();
    const big = { ...job, pages: Array.from({ length: 100 }, (_, i) => ({ page: i + 1 })) };
    await worker.run(big as never);
    expect(session.renderSheet).toHaveBeenCalledTimes(102);
    // 102 sheets: a fresh page after sheets 25, 50, 75 and 100, plus the first one.
    expect(worker.openSession).toHaveBeenCalledTimes(5);
    expect(jobs.markReady).toHaveBeenCalled();
  });

  it('lays the index out again after a refresh only when an index sheet needs it', async () => {
    const { worker, session } = make();
    const big = {
      ...indexed,
      pages: Array.from({ length: 100 }, (_, i) => ({ page: i + 1 })),
    };
    await worker.run(big as never);
    // Once at the start, once for the index sheets after the browser page was reopened.
    expect(session.prepareIndex).toHaveBeenCalledTimes(2);
  });

  it('says the map is gone, without a retry, when it was deleted mid-book', async () => {
    const { worker, jobs, session } = make();
    const gone = Object.assign(new Error('Item not found'), { getStatus: () => 404 });
    const render = (worker as unknown as { render: { readCredentialFor: jest.Mock } }).render;
    render.readCredentialFor.mockRejectedValue(gone);
    await worker.run(job as never);
    expect(jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      expect.stringContaining('map was deleted'),
    );
    expect(session.renderSheet).not.toHaveBeenCalled();
    expect(worker.openSession).toHaveBeenCalledTimes(1);
  });

  it('names the page when the browser cannot be opened again', async () => {
    const { worker, jobs, session } = make({ failPage: 1, failTimes: 1 });
    let calls = 0;
    (worker.openSession as jest.Mock).mockImplementation(async () => {
      calls += 1;
      if (calls > 1) throw new Error('browser stopped');
      return session;
    });
    await worker.run(job as never);
    expect(jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      encodeCoded('Page 2 could not be loaded. Try again, or ask your administrator.', {
        code: 'failLoad',
        params: { part: 'map', n: 2 },
      }),
    );
  });

  it('fails the book with the index sentence when the index is too large', async () => {
    const { worker, jobs, session } = make();
    (session.prepareIndex as jest.Mock).mockRejectedValue(
      new Error('Evaluation failed: Error: The index would list too many entries.'),
    );
    await worker.run(indexed as never);
    expect(jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      'The index would list too many entries.',
    );
  });

  it('draws every page, stores one PDF and marks the book ready', async () => {
    const { worker, jobs, storage, session, closed } = make();
    await worker.run(job as never);
    // cover, overview, three map pages
    expect(session.renderSheet).toHaveBeenCalledTimes(5);
    expect(jobs.beat).toHaveBeenLastCalledWith('j1', 5, 5);
    expect(jobs.setPendingKey).toHaveBeenCalledWith('j1', 'org-export/o/x/key');
    expect(storage.uploadExportArchive).toHaveBeenCalledWith(
      job.orgId,
      expect.stringContaining('book.pdf'),
      undefined,
      'application/pdf',
      'org-export/o/x/key',
    );
    expect(jobs.markReady).toHaveBeenCalledWith('j1', 'org-export/o/x/key', 1234);
    expect(jobs.addWarnings).toHaveBeenCalledWith('j1', {
      failedLayers: ['Wells'],
      outOfRangeLayers: ['Trees'],
    });
    expect(worker.openSession).toHaveBeenCalledTimes(1);
    expect(jobs.finish).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalled();
  });

  it('tries a page that fails once more, then fails the book and names the page', async () => {
    const once = make({ failPage: 1, failTimes: 1 });
    await once.worker.run(job as never);
    expect(once.jobs.markReady).toHaveBeenCalled();
    // The retry runs on a fresh browser page, not the one that just failed.
    expect(once.worker.openSession).toHaveBeenCalledTimes(2);
    expect(once.closed).toHaveBeenCalledTimes(2);
    const twice = make({ failPage: 1, failTimes: 2 });
    await twice.worker.run(job as never);
    expect(twice.jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      expect.stringContaining('Page 2'),
    );
    expect(twice.storage.uploadExportArchive).not.toHaveBeenCalled();
    expect(twice.closed).toHaveBeenCalled();
  });

  it('lists a page that printed while the browser refused requests, without a retry', async () => {
    const { worker, jobs, session } = make();
    (session.renderSheet as jest.Mock).mockImplementation(
      async (sheet: { index?: number; kind: string }) => ({
        pdf: await onePage(),
        failed: [],
        incomplete: false,
        noBasemap: false,
        failedRequests: sheet.kind === 'map' && sheet.index === 2 ? 4 : 0,
      }),
    );
    await worker.run(job as never);
    expect(jobs.addWarnings).toHaveBeenCalledWith('j1', { incompletePages: [3] });
    expect(worker.openSession).toHaveBeenCalledTimes(1);
  });

  it('shows a plain sentence, not the library text, when the browser step fails', async () => {
    const { worker, jobs } = make();
    (worker.openSession as jest.Mock).mockRejectedValue({ not: 'an Error' });
    await worker.run(job as never);
    expect(jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      encodeCoded('The map page could not be loaded. Try again, or ask your administrator.', {
        code: 'failLoad',
        params: {},
      }),
    );
    const other = make();
    (other.session.renderSheet as jest.Mock).mockRejectedValue(
      new Error('waitForFunction failed: frame got detached.'),
    );
    await other.worker.run(job as never);
    const text = decodeCoded((other.jobs.finish as jest.Mock).mock.calls[0]![2] as string).english!;
    expect(text).toMatch(/^The cover could not be drawn\./);
    expect(text).not.toMatch(/detached/);
  });

  it('names the page when it needed more map data than one page may download', async () => {
    const { worker, jobs, session } = make();
    (session.renderSheet as jest.Mock).mockImplementation(
      async (sheet: { kind: string; index?: number }) => {
        if (sheet.kind === 'map' && sheet.index === 1) {
          throw new PageBudgetError('needed more map data than one page may download (200 MB).');
        }
        return { pdf: await onePage(), failed: [], incomplete: false, noBasemap: false };
      },
    );
    await worker.run(job as never);
    expect(jobs.finish).toHaveBeenCalledWith(
      'j1',
      'failed',
      expect.stringContaining('Page 2 needed more map data than one page may download'),
    );
  });

  it('does not show a browser TypeError as the index sentence', async () => {
    const { worker, jobs, session } = make();
    (session.prepareIndex as jest.Mock).mockRejectedValue(
      new Error('Evaluation failed: TypeError: Cannot read properties of undefined'),
    );
    await worker.run(indexed as never);
    const text = decodeCoded((jobs.finish as jest.Mock).mock.calls[0]![2] as string).english;
    expect(text).toBe('The index could not be made. Try again, or ask your administrator.');
  });

  it('retries a page printed while tiles were loading, then says so in the warnings', async () => {
    const { worker, jobs } = make({ incompleteAlways: 2 });
    await worker.run(job as never);
    expect(worker.openSession).toHaveBeenCalledTimes(2);
    expect(jobs.markReady).toHaveBeenCalled();
    expect(jobs.addWarnings).toHaveBeenCalledWith('j1', {
      failedLayers: ['Wells'],
      outOfRangeLayers: ['Trees'],
      incompletePages: [3],
    });
  });

  it('stops at the next page when the book is cancelled, and uploads nothing', async () => {
    const { worker, jobs, storage, session } = make({ stopAfter: 1 });
    await worker.run(job as never);
    expect(session.renderSheet).toHaveBeenCalledTimes(1);
    expect(jobs.finish).toHaveBeenCalledWith('j1', 'cancelled');
    expect(storage.uploadExportArchive).not.toHaveBeenCalled();
  });

  it('deletes its own upload when the book was cancelled while it uploaded', async () => {
    const { worker, jobs, storage } = make({ ready: false });
    await worker.run(job as never);
    expect(storage.deleteObject).toHaveBeenCalledWith('org-export/o/x/key', expect.anything());
    expect(jobs.clearPendingKey).toHaveBeenCalledWith('j1');
    expect(jobs.finish).toHaveBeenCalledWith('j1', 'cancelled');
  });

  it('deletes the PDF of an expired book before it marks the row, and keeps the row if that fails', async () => {
    const { worker, jobs, storage } = make();
    jobs.dueForExpiry.mockResolvedValue([
      { id: 'a', orgId: job.orgId, storageKey: 'k1' },
      { id: 'b', orgId: job.orgId, storageKey: 'k2' },
    ] as never);
    storage.deleteObject.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await worker.expireDue();
    expect(jobs.markExpired).toHaveBeenCalledTimes(1);
    expect(jobs.markExpired).toHaveBeenCalledWith('a');
  });

  it('sweeps uploads that no book owns, keeping the key when the delete fails', async () => {
    const { worker, jobs, storage } = make();
    jobs.orphanedPendingKeys.mockResolvedValue([
      { id: 'a', orgId: job.orgId, key: 'k1' },
      { id: 'b', orgId: job.orgId, key: 'k2' },
    ] as never);
    storage.deleteObject.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await worker.deleteOrphans();
    expect(jobs.clearPendingKey).toHaveBeenCalledTimes(1);
    expect(jobs.clearPendingKey).toHaveBeenCalledWith('a');
  });
});

describe('stackOf', () => {
  it('keeps the frames, drops the message lines and hides the render token', () => {
    const e = new Error('first\nsecond line of the message');
    e.stack =
      'Error: first\nsecond line of the message\n' +
      '    at draw (http://web/map-book-preview/j?renderToken=abc123&x=1:10:5)\n' +
      '    at run (http://web/_next/static/chunks/a.js:1:2)';
    const out = stackOf(e);
    expect(out).toContain('at draw');
    expect(out).toContain('at run');
    expect(out).not.toContain('second line');
    expect(out).not.toContain('abc123');
    expect(out).toContain('renderToken=...&x=1');
  });

  it('is empty for something that is not an error', () => {
    expect(stackOf('nope')).toBe('');
  });
});
