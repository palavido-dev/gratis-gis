// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The row shapes route (GET .../row-shapes): who may call it, what it refuses, and what the answer says about precision, Z and M.

import { BadRequestException, ForbiddenException, HttpException, StreamableFile } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { DataLayerFeaturesController } from './features.controller.js';

const ID1 = '51000000-0000-4000-8000-000000000001';
const ID2 = '51000000-0000-4000-8000-000000000002';
const ID3 = '51000000-0000-4000-8000-000000000003';

function make(access: { geoLimit?: unknown; rowScope?: string; isTable?: boolean } = {}, found: Array<{ id: string; geometry: string | null; zmFlag: number | null; tooLarge?: boolean; notSent?: boolean }> = []) {
  const readShapes = jest.fn(async () => found.map((f) => ({ tooLarge: false, notSent: false, ...f })));
  const c = Object.create(DataLayerFeaturesController.prototype) as DataLayerFeaturesController;
  const bag = c as unknown as Record<string, unknown>;
  bag['assertV3Layer'] = jest.fn(async () => ({ geoLimit: null, rowScope: 'all', isTable: false, layer: { syncVersion: 7 }, ...access }));
  bag['v3'] = { readShapes };
  return { c, readShapes };
}
const user = { id: 'u1', orgId: 'o1' } as never;

/** A response that keeps its headers and tells when it was closed, as a real one does. */
function fakeRes() {
  const out: { status?: number; type?: string; text?: string; headers: Record<string, string>; destroyed: boolean } = { headers: {}, destroyed: false };
  const events = new EventEmitter();
  const res = {
    setHeader: (k: string, v: string) => { out.headers[k] = v; },
    once: (e: string, f: () => void) => events.once(e, f),
    get destroyed() { return out.destroyed; },
    writableEnded: false,
    destroy: () => { out.destroyed = true; events.emit('close'); },
    /** The reader finished or went away. */
    close: () => events.emit('close'),
    /** The whole answer has been written out. */
    finish: () => events.emit('finish'),
  };
  return { res: res as never, out, close: () => res.close(), finish: () => res.finish(), raw: res };
}
type Shape = { id: string; found: boolean; hasShape: boolean; hasZ: boolean; hasM: boolean; tooLarge: boolean; notSent: boolean; geometry: { coordinates: number[] } | null };
/** Calls the route and returns what it sent, parsed. */
async function ask(c: DataLayerFeaturesController, ids: string | undefined, asOf?: string) {
  const { res, out, close } = fakeRes();
  const sent = await c.rowShapes(user, 'item', 'lyr', ids, asOf, res);
  const chunks: Buffer[] = [];
  for await (const ch of sent.getStream()) chunks.push(Buffer.from(ch as Buffer));
  out.text = Buffer.concat(chunks).toString('utf8');
  out.type = sent.getHeaders().type;
  out.status = 200;
  close();   // read out: the place is free again
  return { out, body: JSON.parse(out.text) as { coordinateSystem: string; decimals: number; simplified: boolean; syncVersion: number; shapes: Shape[] } };
}
const call = (c: DataLayerFeaturesController, ids: string | undefined, asOf?: string) => c.rowShapes(user, 'item', 'lyr', ids, asOf, fakeRes().res);

describe('the row shapes route', () => {
  it('is refused to someone limited to an area or to their own rows, and for a table', async () => {
    await expect(make({ geoLimit: { type: 'Polygon' } }).c.rowShapes(user, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ rowScope: 'own' }).c.rowShapes(user, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ isTable: true }).c.rowShapes(user, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses no ids, too many ids, an id that is not an id, and a bad time, and reads nothing then', async () => {
    const { c, readShapes } = make();
    await expect(call(c, undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(call(c, '')).rejects.toBeInstanceOf(BadRequestException);
    const many = Array.from({ length: 101 }, (_, i) => `51000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    await expect(call(c, many)).rejects.toBeInstanceOf(BadRequestException);
    await expect(call(c, `${ID1},not-an-id`)).rejects.toBeInstanceOf(BadRequestException);
    await expect(call(c, ID1, 'yesterday')).rejects.toBeInstanceOf(BadRequestException);
    expect(readShapes).not.toHaveBeenCalled();
  });

  it('answers in the order asked, says what it did not round or simplify, and flags Z and M', async () => {
    const { c } = make({}, [
      { id: ID1, geometry: '{"type":"Point","coordinates":[1.123456789012345,2]}', zmFlag: 0 },
      { id: ID2, geometry: '{"type":"Point","coordinates":[1,2]}', zmFlag: 3 },
    ]);
    const a = (await ask(c, `${ID3},${ID1},${ID2}`)).body;
    expect(a).toMatchObject({ coordinateSystem: 'EPSG:4326', decimals: 15, simplified: false, syncVersion: 7 });
    expect(a.shapes.map((s) => s.id)).toEqual([ID3, ID1, ID2]);
    expect(a.shapes[0]).toMatchObject({ found: false, hasShape: false, geometry: null });
    expect(a.shapes[1]).toMatchObject({ found: true, hasShape: true, hasZ: false, hasM: false });
    expect(a.shapes[1]!.geometry!.coordinates[0]).toBe(1.123456789012345);
    expect(a.shapes[2]).toMatchObject({ hasZ: true, hasM: true });
  });

  it('says a shape that is too large or was not sent still exists, with no geometry', async () => {
    const { c } = make({}, [
      { id: ID1, geometry: null, zmFlag: 0, tooLarge: true },
      { id: ID2, geometry: null, zmFlag: 0, notSent: true },
    ]);
    const a = (await ask(c, `${ID1},${ID2}`)).body;
    expect(a.shapes[0]).toMatchObject({ found: true, hasShape: true, tooLarge: true, notSent: false, geometry: null });
    expect(a.shapes[1]).toMatchObject({ found: true, hasShape: true, tooLarge: false, notSent: true, geometry: null });
  });

  it('says found with no shape for a row that has none', async () => {
    const { c } = make({}, [{ id: ID1, geometry: null, zmFlag: null }]);
    const a = (await ask(c, ID1)).body;
    expect(a.shapes[0]).toMatchObject({ found: true, hasShape: false, geometry: null });
  });

  it('sends the geometry text as it came, as json', async () => {
    const { c } = make({}, [{ id: ID1, geometry: '{"type":"Point","coordinates":[1.123456789012345,2]}', zmFlag: 0 }]);
    const { out } = await ask(c, ID1);
    expect(out.type).toBe('application/json');
    expect(out.text).toContain('"geometry":{"type":"Point","coordinates":[1.123456789012345,2]}');   // spliced in, not rewritten
  });

  it('keeps the place until the answer has been read out: one call per person, two per server, freed when the response closes', async () => {
    const { c } = make({}, [{ id: ID1, geometry: null, zmFlag: null }]);
    const r1 = fakeRes();
    await c.rowShapes(user, 'item', 'lyr', ID1, undefined, r1.res);       // answered, but still being read out
    // The same person is told to wait, with when to come back.
    const f = fakeRes();
    await expect(c.rowShapes(user, 'item', 'lyr', ID1, undefined, f.res)).rejects.toMatchObject({ status: 429 });
    expect(f.out.headers['Retry-After']).toBe('5');
    // A second person takes the second place; a third is refused.
    const r2 = fakeRes();
    await c.rowShapes({ id: 'u2', orgId: 'o1' } as never, 'item', 'lyr', ID1, undefined, r2.res);
    await expect(c.rowShapes({ id: 'u3', orgId: 'o1' } as never, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toBeInstanceOf(HttpException);
    // Closing the first response frees its place, once: a second close frees nothing more.
    r1.close(); r1.close();
    const r3 = fakeRes();
    await c.rowShapes({ id: 'u3', orgId: 'o1' } as never, 'item', 'lyr', ID1, undefined, r3.res);
    await expect(c.rowShapes({ id: 'u4', orgId: 'o1' } as never, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toMatchObject({ status: 429 });
    r2.close(); r3.close();
    // Both places are free again.
    const r4 = fakeRes();
    await expect(c.rowShapes(user, 'item', 'lyr', ID1, undefined, r4.res)).resolves.toBeInstanceOf(StreamableFile);
    r4.close();
  });

  describe('on a server that hosts several organizations', () => {
    beforeEach(() => {
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
    });
    afterEach(() => {
      delete process.env.GRATIS_TENANCY;
      resetTenancyModeForTests();
    });

    it('holds one organization to half the places and frees a place when the answer is written out', async () => {
      const { c } = make({}, [{ id: ID1, geometry: null, zmFlag: null }]);
      const a1 = fakeRes();
      await c.rowShapes({ id: 'a1', orgId: 'oa' } as never, 'item', 'lyr', ID1, undefined, a1.res);
      await expect(c.rowShapes({ id: 'a2', orgId: 'oa' } as never, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toMatchObject({ status: 429 });
      const b1 = fakeRes();
      await c.rowShapes({ id: 'b1', orgId: 'ob' } as never, 'item', 'lyr', ID1, undefined, b1.res);
      // The answer is written out but the caller has not hung up: the place is free.
      a1.finish();
      const a2 = fakeRes();
      await c.rowShapes({ id: 'a2', orgId: 'oa' } as never, 'item', 'lyr', ID1, undefined, a2.res);
      a2.close(); b1.close();
    });
  });

  it('frees the place when the read fails, and gives none to a caller who has already gone', async () => {
    const { c, readShapes } = make({}, []);
    readShapes.mockRejectedValueOnce(new Error('database'));
    await expect(c.rowShapes(user, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toThrow('database');
    const gone = fakeRes();
    gone.raw.destroy();
    await expect(c.rowShapes(user, 'item', 'lyr', ID1, undefined, gone.res)).rejects.toBeInstanceOf(HttpException);
    // Neither left a place taken.
    const ok = fakeRes();
    await expect(c.rowShapes(user, 'item', 'lyr', ID1, undefined, ok.res)).resolves.toBeInstanceOf(StreamableFile);
    ok.close();
  });

  it('keeps the place while the query still runs after the caller has dropped', async () => {
    const slow = make({}, []);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    (slow.c as unknown as { v3: { readShapes: unknown } }).v3.readShapes = jest.fn(async () => { await held; return []; });
    const r1 = fakeRes();
    const first = slow.c.rowShapes(user, 'item', 'lyr', ID1, undefined, r1.res);
    await new Promise((r) => setTimeout(r, 5));
    r1.close();   // the caller has gone, the query has not finished
    await expect(slow.c.rowShapes(user, 'item', 'lyr', ID1, undefined, fakeRes().res)).rejects.toMatchObject({ status: 429 });
    release();
    await first;
    // Finished and already closed: the place is free now.
    const r2 = fakeRes();
    await expect(slow.c.rowShapes(user, 'item', 'lyr', ID1, undefined, r2.res)).resolves.toBeInstanceOf(StreamableFile);
    r2.close();
  });

  it('cuts a response that is never read out, so it cannot keep a place for good', async () => {
    jest.useFakeTimers();
    try {
      const { c } = make({}, [{ id: ID1, geometry: null, zmFlag: null }]);
      const r = fakeRes();
      await c.rowShapes(user, 'item', 'lyr', ID1, undefined, r.res);
      expect(r.out.destroyed).toBe(false);
      jest.advanceTimersByTime(301_000);
      expect(r.out.destroyed).toBe(true);
      const again = fakeRes();
      await expect(c.rowShapes(user, 'item', 'lyr', ID1, undefined, again.res)).resolves.toBeInstanceOf(StreamableFile);
      again.close();
    } finally {
      jest.useRealTimers();
    }
  });
});
