// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { createCanvas, loadImage } from '@napi-rs/canvas';
import { PbfWriter } from 'pbf';

import { RenderPool, RenderQueueFullError } from './render-pool.js';
import { renderMvtToPng, type TileStyle } from './tile-render.js';

// A tiny MVT writer, enough for specs.
const zig = (n: number) => (n << 1) ^ (n >> 31);
function geometry(type: 'point' | 'line' | 'polygon', rings: Array<Array<[number, number]>>): number[] {
  const out: number[] = [];
  let cx = 0;
  let cy = 0;
  for (const ring of rings) {
    const [x0, y0] = ring[0]!;
    out.push((1 & 7) | (1 << 3), zig(x0 - cx), zig(y0 - cy));
    cx = x0;
    cy = y0;
    if (type === 'point') continue;
    out.push((2 & 7) | ((ring.length - 1) << 3));
    for (const [x, y] of ring.slice(1)) {
      out.push(zig(x - cx), zig(y - cy));
      cx = x;
      cy = y;
    }
    if (type === 'polygon') out.push((7 & 7) | (1 << 3));
  }
  return out;
}
function mvt(layerName: string, features: Array<{ type: 'point' | 'line' | 'polygon'; rings: Array<Array<[number, number]>> }>): Uint8Array {
  const pbf = new PbfWriter();
  pbf.writeMessage(3, (_: unknown, p: PbfWriter) => {
    p.writeVarintField(15, 2);
    p.writeStringField(1, layerName);
    for (const f of features) {
      p.writeMessage(2, (_f: unknown, fp: PbfWriter) => {
        fp.writeVarintField(3, f.type === 'point' ? 1 : f.type === 'line' ? 2 : 3);
        fp.writePackedVarint(4, geometry(f.type, f.rings));
      }, null);
    }
    p.writeVarintField(5, 4096);
  }, null);
  return pbf.finish();
}

async function pixel(png: Buffer, x: number, y: number): Promise<[number, number, number, number]> {
  const img = await loadImage(png);
  const c = createCanvas(img.width, img.height);
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  const d = g.getImageData(x, y, 1, 1).data;
  return [d[0]!, d[1]!, d[2]!, d[3]!];
}

const SQUARE: Array<[number, number]> = [[1024, 1024], [3072, 1024], [3072, 3072], [1024, 3072], [1024, 1024]];
const HOLE: Array<[number, number]> = [[1800, 1800], [1800, 2300], [2300, 2300], [2300, 1800], [1800, 1800]];

describe('renderMvtToPng', () => {
  it('draws a polygon filled, with its hole left clear', async () => {
    const png = await renderMvtToPng(mvt('features', [{ type: 'polygon', rings: [SQUARE, HOLE] }]));
    expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');
    const fill = await pixel(png, 80, 80); // inside, outside the hole
    expect(fill[3]).toBeGreaterThan(60);
    expect(fill[2]).toBeGreaterThan(fill[0]);
    expect((await pixel(png, 128, 128))[3]).toBe(0); // inside the hole
    expect((await pixel(png, 5, 5))[3]).toBe(0); // outside the polygon
  });

  it('draws lines and points, and reads a gzipped tile', async () => {
    const raw = mvt('features', [
      { type: 'line', rings: [[[0, 2048], [4096, 2048]]] },
      { type: 'point', rings: [[[1024, 512]]] },
    ]);
    const png = await renderMvtToPng(gzipSync(raw));
    expect((await pixel(png, 128, 128))[3]).toBe(255);
    expect((await pixel(png, 64, 32))[3]).toBe(255);
    expect((await pixel(png, 200, 20))[3]).toBe(0);
  });

  it('ignores layers other than features unless asked', async () => {
    const t = mvt('labels', [{ type: 'point', rings: [[[2048, 2048]]] }]);
    expect((await pixel(await renderMvtToPng(t), 128, 128))[3]).toBe(0);
    expect((await pixel(await renderMvtToPng(t, { layers: ['labels'] }), 128, 128))[3]).toBe(255);
  });

  it('answers an empty tile with a transparent PNG', async () => {
    const png = await renderMvtToPng(new Uint8Array(0), { size: 64 });
    expect((await pixel(png, 10, 10))[3]).toBe(0);
  });

  it('honours the size and refuses a bad size or colour', async () => {
    const png = await renderMvtToPng(mvt('features', []), { size: 512 });
    expect((await loadImage(png)).width).toBe(512);
    await expect(renderMvtToPng(new Uint8Array(0), { size: 5000 })).rejects.toThrow(RangeError);
    const bad: TileStyle = { fillColor: 'url(x)', fillOpacity: 1, outlineColor: '#000000', outlineWidth: 1, lineColor: '#000000', lineWidth: 1, pointColor: '#000000', pointRadius: 1, pointOutlineColor: '#000000', pointOutlineWidth: 1 };
    await expect(renderMvtToPng(new Uint8Array(0), { style: bad })).rejects.toThrow(RangeError);
  });

  it('stops at maxFeatures', async () => {
    const t = mvt('features', [
      { type: 'point', rings: [[[512, 512]]] },
      { type: 'point', rings: [[[3000, 3000]]] },
    ]);
    const png = await renderMvtToPng(t, { maxFeatures: 1 });
    expect((await pixel(png, 32, 32))[3]).toBe(255);
    expect((await pixel(png, 187, 187))[3]).toBe(0);
  });

  it('rejects garbage without hanging', async () => {
    await expect(renderMvtToPng(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff]))).rejects.toThrow();
  });
});

describe('RenderPool', () => {
  it('runs jobs up to its limit, queues the rest and refuses beyond the queue', async () => {
    const releases: Array<() => void> = [];
    const pool = new RenderPool({
      workers: 1,
      maxQueue: 1,
      executor: () => new Promise<Buffer>((resolve) => releases.push(() => resolve(Buffer.from('png')))),
    });
    const a = pool.render({ mvt: new Uint8Array() });
    const b = pool.render({ mvt: new Uint8Array() });
    await expect(pool.render({ mvt: new Uint8Array() })).rejects.toBeInstanceOf(RenderQueueFullError);
    expect(pool.queued).toBe(1);
    releases.shift()!();
    await a;
    await new Promise((r) => setImmediate(r));
    releases.shift()!();
    await expect(b).resolves.toEqual(Buffer.from('png'));
    expect(pool.queued).toBe(0);
  });

  it('passes an executor failure to the caller and keeps working', async () => {
    let n = 0;
    const pool = new RenderPool({
      workers: 1,
      executor: async () => {
        if (n++ === 0) throw new Error('boom');
        return Buffer.from('ok');
      },
    });
    await expect(pool.render({ mvt: new Uint8Array() })).rejects.toThrow('boom');
    await expect(pool.render({ mvt: new Uint8Array() })).resolves.toEqual(Buffer.from('ok'));
  });

  it('draws through the real function when no worker is compiled', async () => {
    const pool = new RenderPool({ workerScript: '/nonexistent/render.worker.js' });
    const png = await pool.render({ mvt: mvt('features', [{ type: 'point', rings: [[[2048, 2048]]] }]) });
    expect((await pixel(png, 128, 128))[3]).toBe(255);
    await pool.close();
  });
});

describe('RenderPool with real workers that misbehave', () => {
  // A stand-in worker: `slow` replies after a delay, `crash` throws outside any
  // promise (as an out of memory error would), anything else replies at once.
  const dir = mkdtempSync(join(tmpdir(), 'pool-'));
  const script = join(dir, 'worker.cjs');
  writeFileSync(
    script,
    `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (job) => {
  const kind = job.mvt[0];
  if (kind === 2) { setTimeout(() => { throw new Error('boom'); }, 20); return; }
  const reply = () => parentPort.postMessage({ id: job.id, png: Uint8Array.from([kind, 1, 2]) });
  if (kind === 1) setTimeout(reply, 150); else reply();
});`,
  );
  const job = (kind: number) => ({ mvt: Uint8Array.from([kind]) });

  it('fails only the job on the crashed worker and keeps the healthy one in service', async () => {
    const pool = new RenderPool({ workers: 2, workerScript: script });
    const slow = pool.render(job(1));
    const crash = pool.render(job(2));
    const results = await Promise.allSettled([slow, crash]);
    expect(results[0]!.status).toBe('fulfilled');
    expect(results[1]!.status).toBe('rejected');
    await new Promise((r) => setTimeout(r, 100));
    expect(pool.idleWorkers).toBe(2); // the healthy worker is free, and the dead one was replaced
    await expect(pool.render(job(0))).resolves.toBeInstanceOf(Buffer);
    await pool.close();
  });

  it('hands queued jobs to the replacement worker', async () => {
    const pool = new RenderPool({ workers: 1, workerScript: script });
    const crash = pool.render(job(2));
    const queued = pool.render(job(0));
    await expect(crash).rejects.toThrow();
    await expect(queued).resolves.toBeInstanceOf(Buffer);
    await pool.close();
  });
});

describe('RenderPool with a worker that cannot load', () => {
  it('backs off instead of respawning in a loop, and fails queued tiles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pool-bad-'));
    const script = join(dir, 'worker.cjs');
    writeFileSync(script, `throw new Error('cannot load');`);
    const pool = new RenderPool({ workers: 1, workerScript: script });
    const first = pool.render({ mvt: Uint8Array.from([0]) }).then(() => null, (e: unknown) => e);
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 700));
    // 200 ms, then 400 ms: at most a few starts in 700 ms, not hundreds.
    const starts = (pool as unknown as { startFailures: number }).startFailures;
    expect(starts).toBeGreaterThan(0);
    expect(starts).toBeLessThanOrEqual(4);
    // setTimeout can fire a millisecond early against Date.now(), so allow a little slack under the 700 ms wait.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(690);
    await pool.close();
    expect(await first).toBeInstanceOf(Error);
  });
});
