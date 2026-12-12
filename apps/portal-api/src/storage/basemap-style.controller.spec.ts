// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The native style route: the style is read under the style file's own
// sharing, comes back with absolute addresses, and refuses anything that
// is not a style kept on this portal.

import { Readable } from 'node:stream';

import { BadRequestException, NotFoundException } from '@nestjs/common';

import { BasemapStyleController } from './basemap-style.controller.js';
import { withNativeStyleUrl } from '../items/basemap-key.js';

jest.mock('./storage.controller.js', () => ({ findItemIdOwningKey: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { findItemIdOwningKey } = require('./storage.controller.js') as { findItemIdOwningKey: jest.Mock };

const U = '0a1b2c3d-1111-4222-8333-444455556666';
const ORG = 'aaaaaaaa-1111-4222-8333-444455556666';
const BASE = 'https://portal.example.test';
const USER = { id: 'u', orgId: ORG } as never;
const STYLE = { version: 8, glyphs: '/basemap/fonts/{fontstack}/{range}.pbf', sources: {}, layers: [] };

function build(opts: { basemapData?: unknown; canRead?: boolean; body?: string } = {}) {
  const items = {
    get: jest.fn(async (_u: unknown, id: string) =>
      id === 'bm'
        ? { id: 'bm', type: 'basemap', orgId: ORG, data: opts.basemapData ?? { kind: 'style-url', styleUrl: `/api/portal/storage/private/item-file/${U}` } }
        : { id, type: 'file', orgId: ORG, data: {} },
    ),
  };
  const sharing = { canRead: jest.fn(() => opts.canRead !== false) };
  const prisma = { itemShare: { findMany: jest.fn(async () => []) } };
  const storage = {
    streamObject: jest.fn(async () => ({ body: Readable.from([Buffer.from(opts.body ?? JSON.stringify(STYLE))]) })),
  };
  const controller = new BasemapStyleController(items as never, sharing as never, prisma as never, storage as never);
  const res = { setHeader: jest.fn(), send: jest.fn() };
  const req = { headers: { host: 'portal.example.test' }, protocol: 'https' };
  return { controller, res, req, storage, items };
}

beforeEach(() => {
  process.env.PORTAL_BASE_URL = BASE;
  findItemIdOwningKey.mockReset().mockResolvedValue('file-item');
});
afterEach(() => {
  delete process.env.PORTAL_BASE_URL;
});

describe('native style route', () => {
  it('returns the style with absolute addresses', async () => {
    const { controller, res, req } = build();
    await controller.nativeStyle(USER, 'bm' as never, req as never, res as never);
    const sent = JSON.parse((res.send as jest.Mock).mock.calls[0][0]);
    expect(sent.glyphs).toBe(`${BASE}/basemap/fonts/{fontstack}/{range}.pbf`);
  });

  it('answers not found when the style file may not be read', async () => {
    const { controller, res, req, storage } = build({ canRead: false });
    await expect(controller.nativeStyle(USER, 'bm' as never, req as never, res as never)).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.streamObject).not.toHaveBeenCalled();
  });

  it('refuses a basemap whose style is elsewhere, and bad content', async () => {
    const elsewhere = build({ basemapData: { kind: 'style-url', styleUrl: 'https://cdn.example/style.json' } });
    await expect(elsewhere.controller.nativeStyle(USER, 'bm' as never, elsewhere.req as never, elsewhere.res as never)).rejects.toBeInstanceOf(BadRequestException);
    const junk = build({ body: 'not json' });
    await expect(junk.controller.nativeStyle(USER, 'bm' as never, junk.req as never, junk.res as never)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is not for other kinds of item', async () => {
    const other = build({ basemapData: { kind: 'tile-url', tileUrl: 'https://x/{z}/{x}/{y}.png' } });
    await expect(other.controller.nativeStyle(USER, 'bm' as never, other.req as never, other.res as never)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('withNativeStyleUrl', () => {
  const row = (data: unknown, type = 'basemap') => ({ id: 'bm', type, orgId: ORG, data });
  const env = { PORTAL_BASE_URL: `${BASE}/` } as NodeJS.ProcessEnv;

  it('adds the address for a style kept on this portal, and leaves the stored one alone', () => {
    const out = withNativeStyleUrl(row({ kind: 'style-url', styleUrl: '/api/portal/storage/private/item-file/x' }), env);
    expect((out.data as Record<string, unknown>).nativeStyleUrl).toBe(`${BASE}/api/basemaps/bm/native-style`);
    expect((out.data as Record<string, unknown>).styleUrl).toBe('/api/portal/storage/private/item-file/x');
  });
  it('adds nothing for absolute styles, other kinds, or without a configured address', () => {
    const abs = row({ kind: 'style-url', styleUrl: 'https://cdn.example/s.json' });
    expect(withNativeStyleUrl(abs, env)).toBe(abs);
    const other = row({ kind: 'style-url', styleUrl: '/x' }, 'map');
    expect(withNativeStyleUrl(other, env)).toBe(other);
    const rel = row({ kind: 'style-url', styleUrl: '/x' });
    expect(withNativeStyleUrl(rel, {} as NodeJS.ProcessEnv)).toBe(rel);
  });
});
