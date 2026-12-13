// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import type { Response } from 'express';

import { PublicController } from './public.controller.js';

/**
 * The whole-collection read on the anonymous routes: an install that
 * turned unpaged reads off must refuse it here too, and the public
 * byte bound must be the one applied.
 */
describe('PublicController unpaged feature read', () => {
  const ITEM = '11111111-1111-7111-8111-111111111111';
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of [
      'GRATIS_FEATURE_QUERY_PAGE',
      'GRATIS_PUBLIC_FEATURE_QUERY_MAX_BYTES',
      'GRATIS_FEATURE_QUERY_MAX_BYTES',
    ]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function make() {
    const iterateFeatures = jest.fn(async function* () {
      yield [{ type: 'Feature', properties: { name: 'x'.repeat(200) } }];
    });
    const controller = new PublicController(
      {
        item: {
          findFirst: jest.fn().mockResolvedValue({
            id: ITEM,
            publicGeoBoundaryId: null,
            data: { version: 3, layers: [{ id: 'sites', geometryType: 'point', fields: [] }] },
          }),
        },
      } as never,
      { iterateFeatures } as never,
      {} as never,
      {} as never,
    );
    const body: string[] = [];
    const res = {
      headersSent: false,
      destroyed: false,
      setHeader: jest.fn(),
      write: (c: string) => {
        body.push(c);
        return true;
      },
      end: jest.fn(),
      destroy: jest.fn(),
    } as unknown as Response;
    return { controller, iterateFeatures, res, body };
  }

  it.each(['layerFeatures', 'layerGeojson'] as const)(
    '%s refuses an unpaged read when the install requires paging',
    async (method) => {
      process.env.GRATIS_FEATURE_QUERY_PAGE = 'required';
      const { controller, iterateFeatures, res, body } = make();
      await expect(controller[method](ITEM, 'sites', res)).rejects.toBeInstanceOf(BadRequestException);
      expect(iterateFeatures).not.toHaveBeenCalled();
      expect(body).toEqual([]);
    },
  );

  it('still streams an unpaged read when paging is not required', async () => {
    delete process.env.GRATIS_FEATURE_QUERY_PAGE;
    const { controller, iterateFeatures, res, body } = make();
    await controller.layerFeatures(ITEM, 'sites', res);
    expect(iterateFeatures).toHaveBeenCalledTimes(1);
    expect(body.join('')).toContain('"FeatureCollection"');
  });

  it('applies the public byte bound, not the signed-in one', async () => {
    delete process.env.GRATIS_FEATURE_QUERY_PAGE;
    process.env.GRATIS_FEATURE_QUERY_MAX_BYTES = '1000000000';
    process.env.GRATIS_PUBLIC_FEATURE_QUERY_MAX_BYTES = '100';
    const { controller, res } = make();
    await expect(controller.layerFeatures(ITEM, 'sites', res)).rejects.toBeInstanceOf(BadRequestException);
  });
});

/** The related records of one parent feature, read anonymously. */
describe('PublicController related records read', () => {
  const ITEM = '11111111-1111-7111-8111-111111111111';
  const PARENT = '22222222-2222-7222-8222-222222222222';

  function make() {
    const readFeaturePage = jest.fn().mockResolvedValue({
      features: [],
      nextCursor: null,
      asOf: new Date('2026-12-13T00:00:00Z'),
    });
    const controller = new PublicController(
      {
        item: {
          findFirst: jest.fn().mockResolvedValue({
            id: ITEM,
            publicGeoBoundaryId: null,
            data: {
              version: 3,
              layers: [
                { id: 'requests', geometryType: 'point', fields: [] },
                {
                  id: 'work_log',
                  geometryType: null,
                  parentLayerId: 'requests',
                  parentFkColumn: 'request_gid',
                  fields: [{ name: 'action', type: 'string' }],
                },
              ],
            },
          }),
        },
      } as never,
      { readFeaturePage } as never,
      {} as never,
      {} as never,
    );
    const res = { json: jest.fn() } as unknown as Response;
    return { controller, readFeaturePage, res };
  }

  it('filters a child table by its declared parent column', async () => {
    const { controller, readFeaturePage, res } = make();
    await controller.layerFeatures(ITEM, 'work_log', res, undefined, undefined, undefined, '20', undefined, 'request_gid', PARENT);
    expect(readFeaturePage).toHaveBeenCalledTimes(1);
    expect(readFeaturePage.mock.calls[0]![2]).toMatchObject({
      isTable: true,
      parentFkFilter: { column: 'request_gid', parentId: PARENT },
    });
  });

  it('refuses any other column, or a parent id that is not a uuid', async () => {
    const { controller, readFeaturePage, res } = make();
    await expect(
      controller.layerFeatures(ITEM, 'work_log', res, undefined, undefined, undefined, '20', undefined, 'action', PARENT),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.layerFeatures(ITEM, 'work_log', res, undefined, undefined, undefined, '20', undefined, 'request_gid', 'x'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.layerFeatures(ITEM, 'work_log', res, undefined, undefined, undefined, '20', undefined, 'request_gid'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(readFeaturePage).not.toHaveBeenCalled();
  });
});

/** An anonymous read never carries who created or edited a feature. */
describe('PublicController anonymous reads leave out editor ids', () => {
  const ITEM = '11111111-1111-7111-8111-111111111111';
  const withIds = () => ({
    type: 'Feature' as const,
    id: 'e1',
    geometry: null,
    properties: { name: 'x', _created_by: 'user-a', _edited_by: 'user-b', _created_at: 't' },
  });

  function make(v3: Record<string, unknown>) {
    const controller = new PublicController(
      {
        item: {
          findFirst: jest.fn().mockResolvedValue({
            id: ITEM,
            publicGeoBoundaryId: null,
            data: { version: 3, layers: [{ id: 'sites', geometryType: 'point', fields: [] }] },
          }),
        },
      } as never,
      v3 as never,
      {} as never,
      {} as never,
    );
    return controller;
  }

  it('a single-feature read', async () => {
    const controller = make({
      listFeatures: jest.fn().mockResolvedValue({ type: 'FeatureCollection', features: [withIds()] }),
    });
    const json = jest.fn();
    await controller.layerFeatures(ITEM, 'sites', { json } as unknown as Response, undefined, undefined, '33333333-3333-7333-8333-333333333333');
    const body = json.mock.calls[0]![0] as { features: Array<{ properties: Record<string, unknown> }> };
    expect(body.features[0]!.properties).toEqual({ name: 'x', _created_at: 't' });
  });

  it('a paged read', async () => {
    const controller = make({
      readFeaturePage: jest.fn().mockResolvedValue({ features: [withIds()], nextCursor: null, asOf: new Date() }),
    });
    const json = jest.fn();
    await controller.layerFeatures(ITEM, 'sites', { json } as unknown as Response, undefined, undefined, undefined, '10');
    const body = json.mock.calls[0]![0] as { features: Array<{ properties: Record<string, unknown> }> };
    expect(body.features[0]!.properties).not.toHaveProperty('_created_by');
    expect(body.features[0]!.properties).not.toHaveProperty('_edited_by');
  });

  it('a streamed read', async () => {
    const iterateFeatures = jest.fn(async function* () {
      yield [withIds()];
    });
    const controller = make({ iterateFeatures });
    const written: string[] = [];
    const res = {
      headersSent: false,
      destroyed: false,
      setHeader: jest.fn(),
      write: (c: string) => {
        written.push(c);
        return true;
      },
      end: jest.fn(),
      destroy: jest.fn(),
    } as unknown as Response;
    await controller.layerFeatures(ITEM, 'sites', res);
    const text = written.join('');
    expect(text).toContain('"name":"x"');
    expect(text).not.toContain('_created_by');
    expect(text).not.toContain('_edited_by');
  });
});
