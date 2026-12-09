// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { GeocoderAdminController } from './geocoder-admin.controller.js';
import { readGeocoderSetting, writeGeocoderSetting } from './geocoder-settings.js';

jest.mock('./geocoder-settings.js', () => ({
  readGeocoderSetting: jest.fn(),
  writeGeocoderSetting: jest.fn(async () => undefined),
}));

const user = { id: 'u1', orgId: 'o1' } as never;
const region = { id: 'us/west-virginia', name: 'West Virginia', pbfUrl: 'https://download.geofabrik.de/a.osm.pbf' };

function stored(over: { openAddresses: boolean; oaToken: string | null; status?: string }) {
  (readGeocoderSetting as jest.Mock).mockResolvedValue({
    oaToken: over.oaToken,
    settings: {
      regions: [region],
      tiger: false,
      openAddresses: over.openAddresses,
      oaAccount: null,
      refresh: 'off',
      status: over.status ?? 'none',
      statusMessage: null,
      startedAt: null,
      builtAt: null,
      builtRegions: [],
      packBytes: null,
      log: [],
    },
  });
}

function setup() {
  const audit = { record: jest.fn(async () => undefined) };
  return { controller: new GeocoderAdminController({} as never, audit as never), audit };
}

describe('Admin geocoder build', () => {
  const realLock = process.env.PORTAL_LOCK_ADMIN_TIER;
  beforeEach(() => {
    delete process.env.PORTAL_LOCK_ADMIN_TIER;
    jest.clearAllMocks();
  });
  afterAll(() => {
    if (realLock !== undefined) process.env.PORTAL_LOCK_ADMIN_TIER = realLock;
  });

  it('refuses a build when OpenAddresses is on but no token is stored, and queues nothing', async () => {
    stored({ openAddresses: true, oaToken: null });
    const { controller, audit } = setup();
    await expect(controller.build(user)).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.build(user)).rejects.toThrow(/not connected/);
    expect(writeGeocoderSetting).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('still queues a build when OpenAddresses is off, with or without a token', async () => {
    stored({ openAddresses: false, oaToken: null });
    const { controller } = setup();
    await controller.build(user);
    expect(writeGeocoderSetting).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'queued', startedAt: null }),
    );
  });

  it('queues a build when OpenAddresses is on and a token is stored', async () => {
    stored({ openAddresses: true, oaToken: 'tok' });
    const { controller } = setup();
    await controller.build(user);
    expect(writeGeocoderSetting).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'queued' }),
    );
  });
});
