// SPDX-License-Identifier: AGPL-3.0-or-later
import { MapBookRenderService } from './map-book-render.service.js';

const job = {
  id: 'j1',
  orgId: 'o1',
  userId: 'u1',
  mapId: 'm1',
  title: 'Sampling sites',
  pages: [{ page: 1 }],
  params: { scaleLabel: '1:4,800', scaleDen: 4800, system: 'imperial' },
};
const authUser = { id: 'u1', orgId: 'o1' };
const mapItem = {
  id: 'm1',
  title: 'Site map',
  type: 'map',
  data: {
    basemap: '',
    layers: [
      { id: 'a', source: { kind: 'data-layer', itemId: 'd1' } },
      { id: 'b', source: { kind: 'data-layer', itemId: 'd2' } },
    ],
  },
};

function make(
  opts: {
    row?: Record<string, unknown> | null;
    user?: unknown;
    job?: unknown;
    disabled?: boolean;
    readable?: string[];
  } = {},
) {
  const prisma = {
    printRenderToken: {
      create: jest.fn(async () => undefined),
      delete: jest.fn(async () => {
        if (opts.row === null) throw new Error('not found');
        return {
          token: 't',
          userId: 'u1',
          templateId: 'j1',
          mapId: 'm1',
          expiresAt: new Date(Date.now() + 30_000),
          ...(opts.row ?? {}),
        };
      }),
    },
    mapBookJob: { findFirst: jest.fn(async () => (opts.job === undefined ? job : opts.job)) },
    user: {
      findFirst: jest.fn(async () => ({
        fullName: 'Pat Lee',
        username: 'pat',
        disabledAt: opts.disabled ? new Date() : null,
      })),
    },
  };
  // The map as the caller may read it: only layers whose id is in `readable` stay.
  const items = {
    get: jest.fn(async () => mapItem),
    filterMapForViewer: jest.fn(async (_u: unknown, data: unknown) => {
      const d = data as { layers: Array<{ id?: string }> };
      return opts.readable
        ? { ...d, layers: d.layers.filter((l) => l.id && opts.readable!.includes(l.id)) }
        : data;
    }),
  };
  const authSync = {
    principalForUserId: jest.fn(async () => (opts.user === undefined ? authUser : opts.user)),
  };
  const printRead = { mint: jest.fn(() => 'cred') };
  const svc = new MapBookRenderService(
    prisma as never,
    items as never,
    authSync as never,
    printRead as never,
  );
  return { svc, prisma, items, printRead };
}

describe('MapBookRenderService', () => {
  it('mints a one-minute token that names the job and the map', async () => {
    const { svc, prisma } = make();
    const token = await svc.mintToken(job);
    expect(token).toHaveLength(48);
    expect(prisma.printRenderToken.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: 'u1', templateId: 'j1', mapId: 'm1' }),
    });
  });

  it('trades a good token for the bundle, as the person who asked', async () => {
    const { svc, items } = make();
    const bundle = await svc.loadByToken('t');
    expect(bundle).toMatchObject({
      jobId: 'j1',
      userDisplayName: 'Pat Lee',
      scaleLabel: '1:4,800',
      map: { id: 'm1' },
    });
    expect(items.get).toHaveBeenCalledWith(authUser, 'm1');
  });

  it('hands the page only the layers the person may read', async () => {
    const { svc, items } = make({ readable: ['a'] });
    const bundle = await svc.loadByToken('t');
    expect(items.filterMapForViewer).toHaveBeenCalledWith(authUser, mapItem.data);
    expect((bundle?.map.data as { layers: Array<{ id: string }> }).layers.map((l) => l.id)).toEqual(
      ['a'],
    );
  });

  it('lists the portal public addresses as normalized origins', async () => {
    const before = process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = 'https://Portal.Example.org:443/some/path';
    try {
      const { svc } = make();
      const bundle = await svc.loadByToken('t');
      expect(bundle?.publicOrigins).toContain('https://portal.example.org');
    } finally {
      if (before === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = before;
    }
  });

  it.each([
    ['an unknown or used token', { row: null }],
    ['an expired token', { row: { expiresAt: new Date(Date.now() - 1) } }],
    ['a person who is gone', { user: null }],
    ['a job that is not theirs or is gone', { job: null }],
    ['a person whose account is disabled', { disabled: true }],
  ])('answers null for %s', async (_name, opts) => {
    const { svc } = make(opts as never);
    expect(await svc.loadByToken('t')).toBeNull();
  });

  it('mints a fresh read credential for the job map, and refuses another org', async () => {
    const { svc } = make();
    const { svc: s2, printRead } = make();
    expect(await s2.readCredentialFor(job)).toBe('cred');
    expect(printRead.mint).toHaveBeenCalledWith('u1', ['d1', 'd2'], expect.any(Number), 180_000);
    await expect(svc.readCredentialFor({ ...job, orgId: 'o2' })).rejects.toThrow(/no longer/);
    const off = make({ disabled: true });
    await expect(off.svc.readCredentialFor(job)).rejects.toThrow(/no longer/);
  });

  it('adds the back index layers to the read credential and names them in the bundle', async () => {
    const withIndex = {
      ...job,
      params: {
        ...job.params,
        index: {
          layout: 'auto',
          layers: [{ itemId: 'd9', layerKey: 'points', field: 'name' }],
        },
      },
    };
    const { svc, printRead, items } = make({ job: withIndex });
    await svc.readCredentialFor(withIndex);
    expect(printRead.mint).toHaveBeenCalledWith('u1', ['d1', 'd2', 'd9'], expect.any(Number), 180_000);
    items.get.mockImplementation((async (_u: unknown, id: string) =>
      id === 'd9'
        ? { ...mapItem, id: 'd9', title: 'Sampling points', type: 'data_layer' }
        : mapItem) as never);
    const bundle = await svc.loadByToken('t');
    expect(bundle?.index).toEqual({
      layout: 'auto',
      layers: [{ itemId: 'd9', layerKey: 'points', field: 'name', name: 'Sampling points' }],
    });
  });
});
