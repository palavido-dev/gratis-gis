// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Request, Response } from 'express';

import { runWithHost } from '../common/tenant-host.js';
import { OpenDownloadController } from './open-download.controller.js';

const ITEM = '11111111-1111-7111-8111-111111111111';

function make(found: unknown) {
  const findFirst = jest.fn().mockResolvedValue(found);
  const iterateFeatures = jest.fn(async function* () {
    yield [];
  });
  const controller = new OpenDownloadController(
    { item: { findFirst } } as never,
    { iterateFeatures } as never,
  );
  const req = { on: jest.fn() } as unknown as Request;
  const res = { setHeader: jest.fn(), on: jest.fn() } as unknown as Response;
  return { controller, findFirst, iterateFeatures, req, res };
}

describe('OpenDownloadController gate', () => {
  it('only looks up public, open, live data layers', async () => {
    const { controller, findFirst, req, res } = make(null);
    await expect(controller.download(ITEM, 'sites', 'csv', req, res)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({
      type: 'data_layer',
      access: 'public',
      openData: true,
      deletedAt: null,
    });
  });

  it('looks only in the org of the address it was asked on', async () => {
    const { controller, findFirst, req, res } = make(null);
    await runWithHost({ slug: 'a', orgId: 'org-a', host: 'a.example.test' }, async () => {
      await expect(controller.download(ITEM, 'sites', 'csv', req, res)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({ orgId: 'org-a' });
  });

  it('404s a bad id without a lookup', async () => {
    const { controller, findFirst, req, res } = make(null);
    await expect(controller.download('nope', 'sites', 'csv', req, res)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('400s an unknown format before any lookup', async () => {
    const { controller, findFirst, req, res } = make(null);
    await expect(controller.download(ITEM, 'sites', 'geopackage', req, res)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('404s a layer the item does not have, and reads nothing', async () => {
    const { controller, iterateFeatures, req, res } = make({
      id: ITEM,
      title: 't',
      orgId: 'o',
      publicGeoBoundaryId: null,
      data: { version: 3, layers: [{ id: 'other', name: 'other' }] },
    });
    await expect(controller.download(ITEM, 'sites', 'csv', req, res)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(iterateFeatures).not.toHaveBeenCalled();
  });

  it('refuses a table of an item with a public geographic limit', async () => {
    // The engine skips the clip for a table, so it would download whole.
    const { controller, iterateFeatures, req, res } = make({
      id: ITEM,
      title: 't',
      orgId: 'o',
      publicGeoBoundaryId: '22222222-2222-7222-8222-222222222222',
      data: { version: 3, layers: [{ id: 'visits', name: 'visits', geometryType: null }] },
    });
    await expect(controller.download(ITEM, 'visits', 'csv', req, res)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(iterateFeatures).not.toHaveBeenCalled();
  });
});
