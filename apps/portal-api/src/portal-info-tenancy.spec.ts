// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Request } from 'express';

import { resetTenancyModeForTests } from './common/tenancy.js';
import { resetExpressionTimeZoneCacheForTests } from './expressions/time-zone.js';
import { PortalInfoController } from './portal-info.controller.js';
import type { PrismaService } from './prisma/prisma.service.js';

/**
 * The portal name and time zone in GET /portal-info. Two orgs; the
 * oldest is A. A one-org install always describes its own org. An
 * install serving many describes the signed-in caller's org, and
 * never another org for a signed-out caller.
 */
const A = { id: 'org-a', name: 'Alpha', landingTitle: 'Alpha Maps', timeZone: 'Europe/Paris' };
const B = { id: 'org-b', name: 'Beta', landingTitle: null, timeZone: 'America/Denver' };

function controller() {
  const prisma = {
    organization: {
      findFirst: jest.fn(
        async (args?: { where?: { id?: string } }) =>
          (args?.where?.id ? [A, B].find((o) => o.id === args.where!.id) : A) ?? null,
      ),
    },
  };
  return new PortalInfoController(prisma as unknown as PrismaService, { policyFor: async () => null } as never);
}

const req = (orgId?: string): Request =>
  ({
    user: orgId ? { orgId } : null,
    headers: {},
    protocol: 'https',
    get: () => 'portal.test',
  }) as unknown as Request;

describe.each(['single', 'multi'] as const)('portal-info (%s mode)', (mode) => {
  const saved = { tenancy: process.env.GRATIS_TENANCY, name: process.env.PORTAL_NAME };
  beforeEach(() => {
    if (mode === 'multi') process.env.GRATIS_TENANCY = 'multi';
    else delete process.env.GRATIS_TENANCY;
    process.env.PORTAL_NAME = 'Hosted Portal';
    resetTenancyModeForTests();
    resetExpressionTimeZoneCacheForTests();
  });
  afterAll(() => {
    for (const [key, env] of [
      ['GRATIS_TENANCY', saved.tenancy],
      ['PORTAL_NAME', saved.name],
    ] as const) {
      if (env === undefined) delete process.env[key];
      else process.env[key] = env;
    }
    resetTenancyModeForTests();
    resetExpressionTimeZoneCacheForTests();
  });

  it('signed in as an org B user', async () => {
    const info = await controller().info(req(B.id));
    if (mode === 'multi') {
      expect(info).toMatchObject({ name: 'Beta', timeZone: 'America/Denver' });
    } else {
      expect(info).toMatchObject({ name: 'Alpha Maps', timeZone: 'Europe/Paris' });
    }
  });

  it('signed out', async () => {
    const info = await controller().info(req());
    if (mode === 'multi') {
      expect(info).toMatchObject({ name: 'Hosted Portal', timeZone: 'UTC' });
    } else {
      expect(info).toMatchObject({ name: 'Alpha Maps', timeZone: 'Europe/Paris' });
    }
  });
});

describe('portal-info field app policy', () => {
  const saved = { voice: process.env.PORTAL_FIELD_VOICE, tracks: process.env.PORTAL_FIELD_TRACK_LOGS };
  afterEach(() => {
    for (const [key, env] of [
      ['PORTAL_FIELD_VOICE', saved.voice],
      ['PORTAL_FIELD_TRACK_LOGS', saved.tracks],
    ] as const) {
      if (env === undefined) delete process.env[key];
      else process.env[key] = env;
    }
  });

  it('says everything is on by default, so an upgrade changes nothing', async () => {
    delete process.env.PORTAL_FIELD_VOICE;
    delete process.env.PORTAL_FIELD_TRACK_LOGS;
    const info = await controller().info(req());
    expect(info.fieldPolicy).toEqual({ voice: 'on', trackLogs: 'on' });
  });

  it('carries the operator\'s switches to a signed-out app too, so they hold from the first sign-in', async () => {
    process.env.PORTAL_FIELD_VOICE = 'on_device';
    process.env.PORTAL_FIELD_TRACK_LOGS = 'off';
    const info = await controller().info(req());
    expect(info.fieldPolicy).toEqual({ voice: 'on_device', trackLogs: 'off' });
  });
});

describe('portal-info provider name never waits for Keycloak', () => {
  const prisma = { organization: { findFirst: async () => A } };
  const make = (listIdentityProviders: () => Promise<unknown>) =>
    new PortalInfoController(
      prisma as unknown as PrismaService,
      { policyFor: async () => ({ alias: 'entra' }) } as never,
      { listIdentityProviders } as never,
    );
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it('answers at once while a hung Keycloak is still being asked, and asks only once', async () => {
    const list = jest.fn(() => new Promise<never>(() => undefined));
    const c = make(list);
    const t0 = Date.now();
    const a = await c.info(req());
    await c.info(req());
    expect(Date.now() - t0).toBeLessThan(500);
    expect(a.auth.providerOnly).toBe('entra');
    expect(a.auth.providerOnlyName).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('gives the name from the next answer once the refresh finishes', async () => {
    const c = make(async () => [{ alias: 'entra', displayName: 'Microsoft', enabled: true, domain: null }]);
    expect((await c.info(req())).auth.providerOnlyName).toBeNull();
    await tick();
    expect((await c.info(req())).auth.providerOnlyName).toBe('Microsoft');
  });

  it('keeps the last name and does not retry for 30 seconds after a failure', async () => {
    const list = jest.fn(async () => {
      throw new Error('down');
    });
    const c = make(list);
    await c.info(req());
    await tick();
    await c.info(req());
    await c.info(req());
    expect(list).toHaveBeenCalledTimes(1);
  });
});
