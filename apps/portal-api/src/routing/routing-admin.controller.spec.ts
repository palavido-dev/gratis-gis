// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import { extractBytes } from '../geocoder/geocoder-regions.js';
import { maxExtractBytes, RoutingAdminController } from './routing-admin.controller.js';

jest.mock('../geocoder/geocoder-regions.js', () => ({
  geofabrikRegions: jest.fn(async () => [
    {
      id: 'us/west-virginia',
      name: 'West Virginia',
      pbfUrl: 'https://download.geofabrik.de/north-america/us/west-virginia-latest.osm.pbf',
    },
  ]),
  geofabrikOutlines: jest.fn(),
  extractBytes: jest.fn(),
}));

const user = { id: 'u1', orgId: 'o1' } as never;

function setup(stored: Record<string, unknown> = {}) {
  let row: { value: Record<string, unknown> } | null = Object.keys(stored).length ? { value: stored } : null;
  const prisma = {
    systemSetting: {
      findFirst: jest.fn(async () => row),
      upsert: jest.fn(async ({ create, update }: { create: { value: Record<string, unknown> }; update: { value: Record<string, unknown> } }) => {
        row = row ? update : create;
      }),
    },
  };
  const audit = { record: jest.fn(async () => undefined) };
  const controller = new RoutingAdminController(prisma as never, audit as never, {} as never);
  return { controller, prisma, audit, read: () => row?.value };
}

describe('Admin routing', () => {
  const realLock = process.env.PORTAL_LOCK_ADMIN_TIER;
  afterEach(() => {
    if (realLock === undefined) delete process.env.PORTAL_LOCK_ADMIN_TIER;
    else process.env.PORTAL_LOCK_ADMIN_TIER = realLock;
  });

  it('saves the picked regions and the rebuild schedule, and records who did it', async () => {
    const { controller, audit, read } = setup();
    const view = await controller.save(user, { regions: [{ id: 'us/west-virginia' }], refresh: 'monthly' });
    expect(view.settings.regions.map((r) => r.id)).toEqual(['us/west-virginia']);
    expect(view.settings.refresh).toBe('monthly');
    expect(read()).toMatchObject({ refresh: 'monthly' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.routing' }));
  });

  it('refuses a pick whose map data is bigger than anything measured', async () => {
    const { controller } = setup();
    (extractBytes as jest.Mock).mockResolvedValueOnce(3 * 1024 * 1024 * 1024);
    await expect(controller.save(user, { regions: [{ id: 'us/west-virginia' }] })).rejects.toThrow(/too large/);
    (extractBytes as jest.Mock).mockResolvedValueOnce(100 * 1024 * 1024);
    await expect(controller.save(user, { regions: [{ id: 'us/west-virginia' }] })).resolves.toBeDefined();
    // A size that cannot be read does not block the save.
    (extractBytes as jest.Mock).mockRejectedValueOnce(new Error('no answer'));
    await expect(controller.save(user, { regions: [{ id: 'us/west-virginia' }] })).resolves.toBeDefined();
    expect(maxExtractBytes({ ROUTING_MAX_EXTRACT_BYTES: '500' } as never)).toBe(500);
    expect(maxExtractBytes({} as never)).toBe(1024 * 1024 * 1024);
  });

  it('refuses a region Geofabrik does not list, and too many regions', async () => {
    const { controller } = setup();
    await expect(controller.save(user, { regions: [{ id: 'mars/olympus' }] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      controller.save(user, { regions: Array.from({ length: 9 }, () => ({ id: 'us/west-virginia' })) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('queues a build only when regions are picked and none is already running', async () => {
    await expect(setup().controller.build(user)).rejects.toBeInstanceOf(BadRequestException);
    const running = setup({
      regions: [{ id: 'a', name: 'A', pbfUrl: 'https://download.geofabrik.de/a.osm.pbf' }],
      status: 'building',
    });
    await expect(running.controller.build(user)).rejects.toBeInstanceOf(ConflictException);
    const idle = setup({
      regions: [{ id: 'a', name: 'A', pbfUrl: 'https://download.geofabrik.de/a.osm.pbf' }],
      status: 'ready',
    });
    const view = await idle.controller.build(user);
    expect(view.settings.status).toBe('queued');
  });

  it('is read-only on a locked portal', async () => {
    process.env.PORTAL_LOCK_ADMIN_TIER = '1';
    const { controller } = setup();
    await expect(controller.save(user, { regions: [] })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.build(user)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
