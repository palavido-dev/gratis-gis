// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin > Get map data: off without a folder or on a many-org install,
// refuses a read-only folder, an empty, oversized or too-big-for-the-disk
// area, runs one download at a time, writes the archive whole or not at
// all, and never shows the source address.

import { chmodSync, existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException, HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { TileDownloadService, type PmtilesRunner } from './tile-download.service.js';

const ORG = randomUUID();
const USER = {
  id: randomUUID(),
  orgId: ORG,
  orgRole: 'admin',
  capabilities: new Set(['can_publish_items']),
} as never;
const BBOX = [-81.7, 38.3, -81.6, 38.4];
const SOURCE = 'https://mirror.example.test/secret-token/planet.pmtiles';

const dryRunText = (tiles: number, size: string) =>
  `Region tiles ${tiles}, result tile entries ${tiles}\nExtract transferred ${size} (overfetch 0.05) for an archive size of ${size}`;

interface Control {
  finish(): void;
  fail(message: string): void;
}

/** A runner whose real download waits until the test lets it finish. */
function fakeRunner(opts: { dry?: string; progress?: string } = {}) {
  const calls: string[][] = [];
  const control: Control = { finish: () => undefined, fail: () => undefined };
  const runner: PmtilesRunner = {
    run(args, { onOutput }) {
      calls.push(args);
      if (args.includes('--dry-run')) {
        return { done: Promise.resolve(opts.dry ?? dryRunText(10, '2 MB')), kill: () => undefined };
      }
      const out = args[2]!;
      let killed = false;
      const done = new Promise<string>((resolve, reject) => {
        writeFileSync(out, 'tiles');
        if (opts.progress) onOutput?.(opts.progress);
        const check: NodeJS.Timeout = setInterval(() => {
          if (killed) {
            clearInterval(check);
            reject(new Error('The map data tool was stopped (SIGTERM).'));
          }
        }, 5);
        control.finish = () => {
          clearInterval(check);
          resolve('ok');
        };
        control.fail = (m) => {
          clearInterval(check);
          reject(new Error(m));
        };
      });
      return { done, kill: () => (killed = true) };
    },
  };
  return { runner, calls, control };
}

function build(runner: PmtilesRunner, importStart = jest.fn(async () => ({}))) {
  const storage = { usesLocalDisk: () => false };
  const tileLayer = { checkUploadSpace: jest.fn(async () => ({ ok: true })) };
  const svc = new TileDownloadService({ start: importStart } as never, tileLayer as never, storage as never, runner);
  return { svc, importStart, tileLayer };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tile-download-'));
  process.env.PORTAL_TILE_IMPORT_DIR = dir;
  process.env.PORTAL_BASEMAP_PMTILES_URL = SOURCE;
  delete process.env.GRATIS_TENANCY;
  resetTenancyModeForTests();
});
afterEach(() => {
  delete process.env.PORTAL_TILE_IMPORT_DIR;
  delete process.env.PORTAL_BASEMAP_PMTILES_URL;
  delete process.env.GRATIS_TENANCY;
  resetTenancyModeForTests();
});

/** The files a person sees in the folder: state files start with a dot. */
const visible = () => readdirSync(dir).filter((n) => !n.startsWith('.'));

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('availability', () => {
  it('is off without an import folder', async () => {
    delete process.env.PORTAL_TILE_IMPORT_DIR;
    const o = await build(fakeRunner().runner).svc.overview(USER);
    expect(o.enabled).toBe(false);
    expect(o.reason).toBe('not-configured');
  });

  it('does not exist on a many-org install', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    const { svc } = build(fakeRunner().runner);
    await expect(svc.overview(USER)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.start(USER, { bbox: BBOX })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reports a read-only folder and shows only the source host', async () => {
    chmodSync(dir, 0o555);
    try {
      if (process.getuid?.() === 0) return; // root ignores permission bits
      const o = await build(fakeRunner().runner).svc.overview(USER);
      expect(o.enabled).toBe(false);
      expect(o.reason).toBe('read-only');
    } finally {
      chmodSync(dir, 0o755);
    }
    const ok = await build(fakeRunner().runner).svc.overview(USER);
    expect(ok.enabled).toBe(true);
    expect(ok.sourceHost).toBe('mirror.example.test');
    expect(JSON.stringify(ok)).not.toContain('secret-token');
    expect(ok.freeBytes).toBeGreaterThan(0);
  });
});

describe('estimate', () => {
  it('reports size and tiles from a dry run', async () => {
    const { runner, calls } = fakeRunner({ dry: dryRunText(1234, '48.5 MB') });
    const e = await build(runner).svc.estimate(USER, { bbox: BBOX, maxZoom: 13 });
    expect(e).toMatchObject({ tiles: 1234, bytes: 48_500_000, ok: true, reason: null });
    expect(calls[0]).toContain('--dry-run');
    expect(calls[0]).toContain('--maxzoom=13');
  });

  it('refuses a bad area before running anything', async () => {
    const { runner, calls } = fakeRunner();
    await expect(build(runner).svc.estimate(USER, { bbox: [10, 0, 5, 1] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(runner).svc.estimate(USER, { bbox: BBOX, maxZoom: 99 })).rejects.toBeInstanceOf(BadRequestException);
    expect(calls).toHaveLength(0);
  });

  it('says no for an empty area, an oversized one and a full disk', async () => {
    expect((await build(fakeRunner({ dry: dryRunText(0, '1 kB') }).runner).svc.estimate(USER, { bbox: BBOX })).reason).toMatch(/no data/);
    expect((await build(fakeRunner({ dry: dryRunText(5, '90 GB') }).runner).svc.estimate(USER, { bbox: BBOX })).reason).toMatch(/largest tile file/);
    const full = await build(fakeRunner({ dry: dryRunText(5, '900 TB') }).runner).svc.estimate(USER, { bbox: BBOX });
    expect(full.ok).toBe(false);
  });

  it('reports a tool whose output it cannot read', async () => {
    const { svc } = build(fakeRunner({ dry: 'something new' }).runner);
    await expect(svc.estimate(USER, { bbox: BBOX })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('checks the import afterwards only when asked', async () => {
    const { svc, tileLayer } = build(fakeRunner().runner);
    await svc.estimate(USER, { bbox: BBOX });
    expect(tileLayer.checkUploadSpace).not.toHaveBeenCalled();
  });
});

describe('two replicas sharing one folder', () => {
  it('allows one download, shows it to both and cancels from the other', async () => {
    const a = fakeRunner();
    const b = fakeRunner();
    const first = build(a.runner).svc;
    const second = build(b.runner).svc;
    const job = await first.start(USER, { bbox: BBOX, name: 'x' });
    await expect(second.start(USER, { bbox: BBOX, name: 'x' })).rejects.toBeInstanceOf(ConflictException);
    await expect(second.start(USER, { bbox: BBOX, name: 'y' })).rejects.toBeInstanceOf(ConflictException);
    expect((await second.overview(USER)).jobs.map((j) => j.id)).toEqual([job.id]);
    await second.cancel(USER, job.id);
    // The replica that runs it sees the request on its next heartbeat.
    await new Promise((r) => setTimeout(r, 2600));
    expect(job.state).toBe('cancelled');
    expect((await second.overview(USER)).jobs[0]).toMatchObject({ id: job.id, state: 'cancelled' });
    expect(visible()).toEqual([]);
    expect(existsSync(join(dir, '.tile-download.lock'))).toBe(false);
  }, 10_000);

  it('clears the lock of a replica that died, with its partial file', async () => {
    const dead = { id: 'dead', orgId: ORG, fileName: 'old.pmtiles', state: 'downloading', error: null, finishedAt: null, heartbeatAt: new Date(Date.now() - 120_000).toISOString() };
    writeFileSync(join(dir, '.tile-download.lock'), JSON.stringify(dead));
    writeFileSync(join(dir, 'old.pmtiles.part'), 'half');
    const { svc } = build(fakeRunner().runner);
    const o = await svc.overview(USER);
    expect(o.jobs[0]).toMatchObject({ id: 'dead', state: 'failed' });
    expect(existsSync(join(dir, 'old.pmtiles.part'))).toBe(false);
    await expect(svc.start(USER, { bbox: BBOX, name: 'new' })).resolves.toBeDefined();
  });
});

describe('download', () => {
  it('writes the archive whole, dated past the settle window, and starts the import', async () => {
    const { runner, calls, control } = fakeRunner({ progress: 'fetching chunks  40% |###|' });
    const { svc, importStart } = build(runner);
    const job = await svc.start(USER, { bbox: BBOX, name: 'West Virginia', importWhenDone: true, title: 'WV streets' });
    expect(job.fileName).toBe('west-virginia.pmtiles');
    expect(job.percent).toBe(40);
    // Written under a temporary name until it is whole.
    expect(visible()).toEqual(['west-virginia.pmtiles.part']);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['--minzoom=0', '--maxzoom=14']));
    control.finish();
    await settle();
    expect(job.state).toBe('done');
    expect(visible()).toEqual(['west-virginia.pmtiles']);
    expect(Date.now() - statSync(join(dir, 'west-virginia.pmtiles')).mtimeMs).toBeGreaterThan(60_000);
    expect(importStart).toHaveBeenCalledWith(USER, { fileName: 'west-virginia.pmtiles', mode: 'new', title: 'WV streets' });
    expect(job.note).toBe('importing');
  });

  it('keeps the file when the import cannot start', async () => {
    const { runner, control } = fakeRunner();
    const { svc } = build(runner, jest.fn(async () => Promise.reject(new Error('An import is already running.'))));
    const job = await svc.start(USER, { bbox: BBOX, importWhenDone: true });
    control.finish();
    await settle();
    expect(job.state).toBe('done');
    expect(job.note).toMatch(/already running/);
  });

  it('runs one at a time', async () => {
    const { runner, control } = fakeRunner();
    const { svc } = build(runner);
    await svc.start(USER, { bbox: BBOX, name: 'a' });
    await expect(svc.start(USER, { bbox: BBOX, name: 'b' })).rejects.toBeInstanceOf(ConflictException);
    control.finish();
    await settle();
    await expect(svc.start(USER, { bbox: BBOX, name: 'b' })).resolves.toBeDefined();
  });

  it('removes the partial file and hides the address when the tool fails', async () => {
    const { runner, control } = fakeRunner();
    const { svc } = build(runner);
    const job = await svc.start(USER, { bbox: BBOX, name: 'x' });
    control.fail(`GET ${SOURCE}?sig=abc: connection reset`);
    await settle();
    expect(job.state).toBe('failed');
    expect(job.error).toContain('mirror.example.test');
    expect(job.error).not.toContain('secret-token');
    expect(job.error).not.toContain('sig=abc');
    expect(visible()).toEqual([]);
  });

  it('cancels and cleans up', async () => {
    const { runner } = fakeRunner();
    const { svc } = build(runner);
    const job = await svc.start(USER, { bbox: BBOX, name: 'x' });
    await svc.cancel(USER, job.id);
    await settle();
    await settle();
    expect(job.state).toBe('cancelled');
    expect(job.error).toBeNull();
    expect(visible()).toEqual([]);
    await expect(svc.cancel(USER, job.id)).rejects.toBeInstanceOf(ConflictException);
    expect((await svc.overview(USER)).jobs[0]).toMatchObject({ id: job.id, state: 'cancelled' });
  });

  it('never replaces a file that is already there', async () => {
    writeFileSync(join(dir, 'x.pmtiles'), 'old');
    const { svc } = build(fakeRunner().runner);
    await expect(svc.start(USER, { bbox: BBOX, name: 'x' })).rejects.toBeInstanceOf(ConflictException);
    expect(existsSync(join(dir, 'x.pmtiles'))).toBe(true);
  });

  it('does not overwrite a file copied in during the download', async () => {
    const { runner, control } = fakeRunner();
    const { svc } = build(runner);
    const job = await svc.start(USER, { bbox: BBOX, name: 'x' });
    writeFileSync(join(dir, 'x.pmtiles'), 'someone else');
    control.finish();
    await settle();
    expect(job.state).toBe('failed');
    expect(job.error).toMatch(/appeared/);
  });

  it('refuses an area that does not fit, with the reason', async () => {
    const { svc } = build(fakeRunner({ dry: dryRunText(5, '90 GB') }).runner);
    await expect(svc.start(USER, { bbox: BBOX })).rejects.toBeInstanceOf(HttpException);
  });
});

describe('finishing', () => {
  it('leaves no lock behind and keeps the outcome when a beat is in flight', async () => {
    const { runner, control } = fakeRunner();
    const { svc } = build(runner);
    const job = await svc.start(USER, { bbox: BBOX, name: 'x' });
    await new Promise((r) => setTimeout(r, 1900)); // right before a beat
    control.finish();
    await new Promise((r) => setTimeout(r, 300));
    expect(job.state).toBe('done');
    expect(existsSync(join(dir, '.tile-download.lock'))).toBe(false);
    await new Promise((r) => setTimeout(r, 2200));
    expect(existsSync(join(dir, '.tile-download.lock'))).toBe(false);
    expect((await svc.overview(USER)).jobs[0]).toMatchObject({ id: job.id, state: 'done' });
  }, 10_000);
});
