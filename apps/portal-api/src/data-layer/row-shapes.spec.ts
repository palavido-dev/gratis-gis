// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The row shapes route (GET .../row-shapes): who may call it, what it refuses, and what the answer says about precision, Z and M.

import { BadRequestException, ForbiddenException } from '@nestjs/common';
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

describe('the row shapes route', () => {
  it('is refused to someone limited to an area or to their own rows, and for a table', async () => {
    await expect(make({ geoLimit: { type: 'Polygon' } }).c.rowShapes(user, 'item', 'lyr', ID1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ rowScope: 'own' }).c.rowShapes(user, 'item', 'lyr', ID1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ isTable: true }).c.rowShapes(user, 'item', 'lyr', ID1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses no ids, too many ids, an id that is not an id, and a bad time, and reads nothing then', async () => {
    const { c, readShapes } = make();
    await expect(c.rowShapes(user, 'item', 'lyr', undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(c.rowShapes(user, 'item', 'lyr', '')).rejects.toBeInstanceOf(BadRequestException);
    const many = Array.from({ length: 101 }, (_, i) => `51000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    await expect(c.rowShapes(user, 'item', 'lyr', many)).rejects.toBeInstanceOf(BadRequestException);
    await expect(c.rowShapes(user, 'item', 'lyr', `${ID1},not-an-id`)).rejects.toBeInstanceOf(BadRequestException);
    await expect(c.rowShapes(user, 'item', 'lyr', ID1, 'yesterday')).rejects.toBeInstanceOf(BadRequestException);
    expect(readShapes).not.toHaveBeenCalled();
  });

  it('answers in the order asked, says what it did not round or simplify, and flags Z and M', async () => {
    const { c } = make({}, [
      { id: ID1, geometry: '{"type":"Point","coordinates":[1.123456789012345,2]}', zmFlag: 0 },
      { id: ID2, geometry: '{"type":"Point","coordinates":[1,2]}', zmFlag: 3 },
    ]);
    const a = await c.rowShapes(user, 'item', 'lyr', `${ID3},${ID1},${ID2}`);
    expect(a).toMatchObject({ coordinateSystem: 'EPSG:4326', decimals: 15, simplified: false, syncVersion: 7 });
    expect(a.shapes.map((s) => s.id)).toEqual([ID3, ID1, ID2]);
    expect(a.shapes[0]).toMatchObject({ found: false, hasShape: false, geometry: null });
    expect(a.shapes[1]).toMatchObject({ found: true, hasShape: true, hasZ: false, hasM: false });
    expect((a.shapes[1]!.geometry as { coordinates: number[] }).coordinates[0]).toBe(1.123456789012345);
    expect(a.shapes[2]).toMatchObject({ hasZ: true, hasM: true });
  });

  it('says a shape that is too large or was not sent still exists, with no geometry', async () => {
    const { c } = make({}, [
      { id: ID1, geometry: null, zmFlag: 0, tooLarge: true },
      { id: ID2, geometry: null, zmFlag: 0, notSent: true },
    ]);
    const a = await c.rowShapes(user, 'item', 'lyr', `${ID1},${ID2}`);
    expect(a.shapes[0]).toMatchObject({ found: true, hasShape: true, tooLarge: true, notSent: false, geometry: null });
    expect(a.shapes[1]).toMatchObject({ found: true, hasShape: true, tooLarge: false, notSent: true, geometry: null });
  });

  it('says found with no shape for a row that has none', async () => {
    const { c } = make({}, [{ id: ID1, geometry: null, zmFlag: null }]);
    const a = await c.rowShapes(user, 'item', 'lyr', ID1);
    expect(a.shapes[0]).toMatchObject({ found: true, hasShape: false, geometry: null });
  });
});
