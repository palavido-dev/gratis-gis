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
