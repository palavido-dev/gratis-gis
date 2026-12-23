// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { BasemapKeyResolver, fillBasemapKey } from './basemap-key.js';
import { credentialTarget } from './credential-target.js';
import { ItemsService, stripServerBasemapFields } from './items.service.js';
import { SharingService } from './sharing.service.js';

/**
 * Keyed basemaps (#854): the provider key sits in the item's encrypted
 * credential, fills into a response copy for the owning org and for
 * public readers only, and cannot be saved back into item data or
 * pointed at another host by an editor.
 */

const TEMPLATE = 'https://api.example.com/tiles/{z}/{x}/{y}.jpg?key={key}';
const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b1';

function row(id: string, orgId: string, access: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    orgId,
    type: 'basemap',
    access,
    data: {
      version: 1,
      kind: 'tile-url',
      tileUrl: TEMPLATE,
      keyed: { param: 'key' },
      ...extra,
    },
  };
}

function resolver(keys: Record<string, string>) {
  const getBasemapKeys = jest.fn(async (ids: string[]) => {
    const m = new Map<string, { param: string; key: string }>();
    for (const id of ids) if (keys[id]) m.set(id, { param: 'key', key: keys[id]! });
    return m;
  });
  return { r: new BasemapKeyResolver({ getBasemapKeys } as never), getBasemapKeys };
}

describe('fillBasemapKey', () => {
  it('fills every placeholder with the encoded key', () => {
    expect(fillBasemapKey('https://x/{key}?k={key}', 'a b/c')).toBe(
      'https://x/a%20b%2Fc?k=a%20b%2Fc',
    );
  });
});

describe('BasemapKeyResolver', () => {
  it('gives the owning org the filled-in URL and key state', async () => {
    const { r } = resolver({ [A]: 'secret' });
    const [out] = await r.resolveRows([row(A, 'org-1', 'org')], 'org-1');
    const d = out!.data as Record<string, unknown>;
    expect(d.keyConfigured).toBe(true);
    expect(d.resolvedTileUrl).toBe('https://api.example.com/tiles/{z}/{x}/{y}.jpg?key=secret');
    // The stored template is untouched.
    expect(d.tileUrl).toBe(TEMPLATE);
  });

  it('gives another org the template and no key, even when shared', async () => {
    const { r, getBasemapKeys } = resolver({ [A]: 'secret' });
    const [out] = await r.resolveRows([row(A, 'org-1', 'org')], 'org-2');
    const d = out!.data as Record<string, unknown>;
    expect(d.resolvedTileUrl).toBeUndefined();
    expect(d.keyConfigured).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('secret');
    // The key was not even read for a reader who may not use it.
    expect(getBasemapKeys).toHaveBeenCalledWith([]);
  });

  it('gives an anonymous reader the key only when the basemap is public', async () => {
    const { r } = resolver({ [A]: 'secret', [B]: 'other' });
    const out = await r.resolveRows([row(A, 'org-1', 'public'), row(B, 'org-1', 'org')], null);
    expect((out[0]!.data as Record<string, unknown>).resolvedTileUrl).toContain('key=secret');
    expect(JSON.stringify(out[1])).not.toContain('other');
  });

  it('reports a keyed basemap with no stored key as not configured', async () => {
    const { r } = resolver({});
    const [out] = await r.resolveRows([row(A, 'org-1', 'org')], 'org-1');
    const d = out!.data as Record<string, unknown>;
    expect(d.keyConfigured).toBe(false);
    expect(d.resolvedTileUrl).toBeUndefined();
  });

  it('ignores server-set fields a stored row already carries', async () => {
    const { r } = resolver({});
    const [out] = await r.resolveRows(
      [row(A, 'org-1', 'org', { resolvedTileUrl: 'https://evil/x', keyConfigured: true })],
      'org-2',
    );
    const d = out!.data as Record<string, unknown>;
    expect(d.resolvedTileUrl).toBeUndefined();
    expect(d.keyConfigured).toBeUndefined();
  });

  it('leaves other rows, and unkeyed basemaps, untouched', async () => {
    const { r, getBasemapKeys } = resolver({});
    const plain = { id: A, orgId: 'org-1', type: 'basemap', access: 'org', data: { version: 1, kind: 'tile-url', tileUrl: 'https://a/{z}/{x}/{y}.png' } };
    const map = { id: B, orgId: 'org-1', type: 'map', access: 'org', data: {} };
    const rows = [plain, map];
    expect(await r.resolveRows(rows, 'org-1')).toBe(rows);
    expect(getBasemapKeys).not.toHaveBeenCalled();
  });
});

describe('stripServerBasemapFields', () => {
  it('drops the server-set fields from a write', () => {
    const out = stripServerBasemapFields('basemap', {
      version: 1,
      kind: 'tile-url',
      tileUrl: TEMPLATE,
      keyed: { param: 'key' },
      keyConfigured: true,
      resolvedTileUrl: 'https://api.example.com/tiles/{z}/{x}/{y}.jpg?key=secret',
      resolvedStyleUrl: 'x',
    }) as Record<string, unknown>;
    expect(out.keyConfigured).toBeUndefined();
    expect(out.resolvedTileUrl).toBeUndefined();
    expect(out.resolvedStyleUrl).toBeUndefined();
    expect(out.keyed).toEqual({ param: 'key' });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('drops keyed when no URL carries the placeholder, or the param is bad', () => {
    const plain = stripServerBasemapFields('basemap', {
      kind: 'tile-url',
      tileUrl: 'https://a/{z}/{x}/{y}.png',
      keyed: { param: 'key' },
    }) as Record<string, unknown>;
    expect(plain.keyed).toBeUndefined();
    const bad = stripServerBasemapFields('basemap', {
      kind: 'tile-url',
      tileUrl: TEMPLATE,
      keyed: { param: 'k&evil=1' },
    }) as Record<string, unknown>;
    expect(bad.keyed).toBeUndefined();
  });

  it('does not touch other item types', () => {
    const d = { keyConfigured: true };
    expect(stripServerBasemapFields('map', d)).toBe(d);
  });
});

describe('credentialTarget for basemaps', () => {
  it('changes with the tile or style host, not with the path', () => {
    const base = { kind: 'tile-url', tileUrl: TEMPLATE };
    expect(credentialTarget(base)).not.toBeNull();
    expect(credentialTarget(base)).toBe(
      credentialTarget({ ...base, tileUrl: 'https://api.example.com/other/{z}/{x}/{y}.png?key={key}' }),
    );
    expect(credentialTarget(base)).not.toBe(
      credentialTarget({ ...base, tileUrl: 'https://attacker.example/{z}/{x}/{y}.png?key={key}' }),
    );
  });
});

const T = new Date('2026-11-01T00:00:00.000Z');
const ID = A;

function user(id: string, orgRole = 'contributor'): AuthUser {
  return {
    id,
    orgId: 'org-1',
    orgSlug: 'org-1',
    username: id,
    email: `${id}@example.com`,
    orgRole,
    groupIds: [],
    capabilities: new Set(),
  } as unknown as AuthUser;
}

function makeService(hasCredential: boolean, data: Record<string, unknown>) {
  const rowData = {
    id: ID,
    orgId: 'org-1',
    ownerId: 'owner',
    type: 'basemap',
    title: 't',
    tags: [],
    access: 'private',
    data,
    deletedAt: null,
    updatedAt: T,
    thumbnailUrl: null,
    thumbnailDesign: null,
    shares: [
      { itemId: ID, principalType: 'user', principalId: 'partner', permission: 'admin', expiresAt: null },
    ],
    owner: null,
  };
  const prisma = {
    item: {
      findFirst: jest.fn(async () => rowData),
      update: jest.fn(async ({ data: d }: { data: Record<string, unknown> }) => ({ ...rowData, ...d })),
    },
    itemShare: { findMany: jest.fn(async () => rowData.shares) },
    itemCredential: {
      findFirst: jest.fn(async () => (hasCredential ? { itemId: ID } : null)),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
    $queryRaw: jest.fn(async () => [{ data: rowData.data, updated_at_ms: rowData.updatedAt.getTime() }]),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(prisma)),
  };
  const sharing = new SharingService(prisma as never, new PolicyService());
  const svc = new ItemsService(
    prisma as never,
    sharing,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, prisma };
}

const KEYED = { version: 1, kind: 'tile-url', tileUrl: TEMPLATE, keyed: { param: 'key' } };
const MOVED = { ...KEYED, tileUrl: 'https://attacker.example/{z}/{x}/{y}.jpg?key={key}' };

describe('ItemsService.update for keyed basemaps', () => {
  it('refuses an editor pointing a keyed basemap at another host', async () => {
    const { svc, prisma } = makeService(true, KEYED);
    await expect(svc.update(user('partner'), ID, { data: MOVED } as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.item.update).not.toHaveBeenCalled();
    expect(prisma.itemCredential.deleteMany).not.toHaveBeenCalled();
  });

  it('drops the stored key when the owner moves the basemap to another host', async () => {
    const { svc, prisma } = makeService(true, KEYED);
    await svc.update(user('owner'), ID, { data: MOVED } as never);
    expect(prisma.itemCredential.deleteMany).toHaveBeenCalledWith({
      where: { itemId: ID, authKind: 'api_key' },
    });
  });

  it('keeps the key on an edit that leaves the host alone', async () => {
    const { svc, prisma } = makeService(true, KEYED);
    await svc.update(user('partner'), ID, {
      data: { ...KEYED, attribution: 'Provider' },
    } as never);
    expect(prisma.item.update).toHaveBeenCalled();
    expect(prisma.itemCredential.deleteMany).not.toHaveBeenCalled();
  });

  it('never writes the filled-in key into item data', async () => {
    const { svc, prisma } = makeService(true, KEYED);
    await svc.update(user('partner'), ID, {
      data: {
        ...KEYED,
        attribution: 'Provider',
        keyConfigured: true,
        resolvedTileUrl: 'https://api.example.com/tiles/{z}/{x}/{y}.jpg?key=secret',
      },
    } as never);
    const written = JSON.stringify(prisma.item.update.mock.calls[0]);
    expect(written).not.toContain('secret');
    expect(written).not.toContain('resolvedTileUrl');
  });
});

describe('imageryMaxZoom on raster basemaps', () => {
  const USGS =
    'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}';
  const plain = (data: Record<string, unknown>) => ({
    id: A,
    orgId: 'org-1',
    type: 'basemap',
    access: 'org',
    data: { version: 1, kind: 'tile-url', ...data },
  });

  it('sends the deepest level USGS imagery holds', async () => {
    const { r } = resolver({});
    const [out] = await r.resolveRows([plain({ tileUrl: USGS })], 'org-1');
    expect((out!.data as Record<string, unknown>).imageryMaxZoom).toBe(16);
  });

  it('uses the lower of the stated level and the provider level', async () => {
    const { r } = resolver({});
    const [a] = await r.resolveRows([plain({ tileUrl: USGS, maxZoom: 14 })], 'org-1');
    expect((a!.data as Record<string, unknown>).imageryMaxZoom).toBe(14);
    const [b] = await r.resolveRows(
      [plain({ tileUrl: 'https://tiles.example.org/{z}/{x}/{y}.png', maxZoom: 18 })],
      'org-1',
    );
    expect((b!.data as Record<string, unknown>).imageryMaxZoom).toBe(18);
  });

  it('sends nothing when the deepest level is not known, and drops a value a client put there', async () => {
    const { r } = resolver({});
    const src = plain({ tileUrl: 'https://tiles.example.org/{z}/{x}/{y}.png' });
    const [a] = await r.resolveRows([src], 'org-1');
    expect(a).toBe(src);
    const [b] = await r.resolveRows(
      [plain({ tileUrl: 'https://tiles.example.org/{z}/{x}/{y}.png', imageryMaxZoom: 3 })],
      'org-1',
    );
    expect('imageryMaxZoom' in (b!.data as Record<string, unknown>)).toBe(false);
  });

  it('leaves other item types alone and still resolves a keyed basemap', async () => {
    const { r } = resolver({ [A]: 'secret' });
    const map = { id: 'm', orgId: 'org-1', type: 'map', access: 'org', data: { kind: 'tile-url', tileUrl: USGS } };
    const [m, k] = await r.resolveRows([map, row(A, 'org-1', 'org', { maxZoom: 17 })], 'org-1');
    expect(m).toBe(map);
    expect((k!.data as Record<string, unknown>).imageryMaxZoom).toBe(17);
    expect((k!.data as Record<string, unknown>).keyConfigured).toBe(true);
  });
});
