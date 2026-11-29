// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ROLE_BASELINES, type CapabilityKey } from '../auth/capabilities.js';
import type { KeycloakAdminService } from '../admin/keycloak-admin.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { UsersController } from './users.controller.js';

/**
 * `/users/me` is what the web app reads to mirror server gates such as
 * `can_publish_items`. It spreads the AuthUser, whose `capabilities` is
 * a Set, and JSON.stringify turns a Set into `{}`: the web never saw a
 * single capability and fell back to comparing `orgRole`, which ignores
 * every per-user override an admin grants. This pins the wire shape.
 */
function userWithRole(role: 'viewer' | 'contributor' | 'admin'): AuthUser {
  return {
    id: '00000000-0000-0000-0000-0000000000aa',
    orgId: '00000000-0000-0000-0000-0000000000bb',
    orgSlug: 'demo',
    username: 'pat',
    email: 'pat@example.test',
    orgRole: role,
    groupIds: [],
    capabilities: new Set<CapabilityKey>(ROLE_BASELINES[role]),
  };
}

function makeController(
  cfg?: Record<string, string>,
  operatorOrg = '00000000-0000-0000-0000-0000000000bb',
) {
  const prisma = {
    user: {
      findFirst: jest.fn().mockResolvedValue({
        avatarUrl: null,
        fullName: 'Pat Example',
      }),
    },
    organization: {
      // `where` asks for one organization; no `where` is the oldest, so the
      // operator unless an env says otherwise.
      findFirst: jest.fn(async (args?: { where?: unknown }) =>
        args?.where ? { name: 'Demo', slug: 'demo' } : { id: operatorOrg },
      ),
    },
  } as unknown as PrismaService;
  const kc = {
    isConfigured: jest.fn().mockReturnValue(false),
  } as unknown as KeycloakAdminService;
  return new UsersController(
    prisma,
    kc,
    cfg ? ({ get: (k: string) => cfg[k] } as never) : undefined,
  );
}

describe('UsersController.me', () => {
  it('reports the trash retention the purge job uses', async () => {
    expect((await makeController().me(userWithRole('viewer'))).trashRetentionDays).toBe(30);
    const out = await makeController({ RECYCLE_BIN_RETENTION_DAYS: '7' }).me(
      userWithRole('viewer'),
    );
    expect(out.trashRetentionDays).toBe(7);
  });

  it('emits capabilities as a sorted array that survives JSON', async () => {
    const out = await makeController().me(userWithRole('contributor'));
    const wire = JSON.parse(JSON.stringify(out)) as {
      capabilities: unknown;
    };
    expect(wire.capabilities).toEqual(
      [...ROLE_BASELINES.contributor].sort(),
    );
    expect(wire.capabilities).toContain('can_publish_items');
  });

  it('reflects a per-user grant, not just the role baseline', async () => {
    // The whole point of shipping the set: an admin grants a viewer
    // `can_publish_items` and the web must see it without the role
    // changing.
    const granted = userWithRole('viewer');
    (granted.capabilities as Set<CapabilityKey>).add('can_publish_items');
    const out = await makeController().me(granted);
    expect(out.orgRole).toBe('viewer');
    expect(out.capabilities).toContain('can_publish_items');
  });

  it('says whether an admin belongs to the operator organization', async () => {
    expect((await makeController().me(userWithRole('admin'))).operator).toBe(true);
    const other = makeController(undefined, '00000000-0000-0000-0000-0000000000cc');
    expect((await other.me(userWithRole('admin'))).operator).toBe(false);
    // Only admins can be operators; nobody else pays the lookup.
    expect((await makeController().me(userWithRole('contributor'))).operator).toBe(false);
  });

  it('keeps every other field the web already reads', async () => {
    const out = await makeController().me(userWithRole('admin'));
    expect(out).toMatchObject({
      id: '00000000-0000-0000-0000-0000000000aa',
      orgId: '00000000-0000-0000-0000-0000000000bb',
      orgRole: 'admin',
      username: 'pat',
      fullName: 'Pat Example',
      firstName: 'Pat',
      lastName: 'Example',
      avatarUrl: null,
      orgName: 'Demo',
      orgSlug: 'demo',
    });
  });
});

describe('UsersController.updateMe identity fields', () => {
  function build() {
    const prisma = {
      user: {
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue({ avatarUrl: null, fullName: 'Pat' }),
      },
      organization: {
        findFirst: jest.fn(async (args?: { where?: unknown }) =>
          args?.where
            ? { name: 'Demo', slug: 'demo' }
            : { id: '00000000-0000-0000-0000-0000000000bb' },
        ),
      },
    } as unknown as PrismaService;
    const updateUser = jest.fn().mockResolvedValue({});
    const kc = {
      isConfigured: jest.fn().mockReturnValue(true),
      updateUser,
    } as unknown as KeycloakAdminService;
    return { controller: new UsersController(prisma, kc), updateUser };
  }

  it('refuses an email change made with an API key', async () => {
    const { controller, updateUser } = build();
    const user = { ...userWithRole('contributor'), authKind: 'api_key' as const };
    await expect(
      controller.updateMe(user, { email: 'attacker@example.test' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('still lets an API key set the avatar', async () => {
    const { controller, updateUser } = build();
    const user = { ...userWithRole('contributor'), authKind: 'api_key' as const };
    await controller.updateMe(user, {
      // The default MinIO public base and bucket when nothing is configured.
      avatarUrl: 'http://localhost:9000/gratisgis/user-avatar/00000000-0000-4000-8000-000000000001',
    });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('answers 503 when Keycloak admin is not configured', async () => {
    const prisma = {} as unknown as PrismaService;
    const kc = {
      isConfigured: jest.fn().mockReturnValue(false),
    } as unknown as KeycloakAdminService;
    const controller = new UsersController(prisma, kc);
    await expect(
      controller.updateMe(userWithRole('viewer'), { firstName: 'P' }),
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('UsersController avatar and Keycloak lookups', () => {
  const cfg = {
    get: (k: string) =>
      ({ MINIO_PUBLIC_BASE: 'https://files.example.org', MINIO_BUCKET: 'gg' })[k],
  };

  function controllerWith(kcGetUser = jest.fn().mockResolvedValue({ firstName: 'Pat', lastName: 'E' })) {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      user: {
        findFirst: jest.fn().mockResolvedValue({ avatarUrl: null, fullName: 'Pat E' }),
        update,
      },
      organization: {
        findFirst: jest.fn(async (args?: { where?: unknown }) =>
          args?.where
            ? { name: 'Demo', slug: 'demo' }
            : { id: '00000000-0000-0000-0000-0000000000bb' },
        ),
      },
    } as unknown as PrismaService;
    const kc = {
      isConfigured: jest.fn().mockReturnValue(true),
      getUser: kcGetUser,
    } as unknown as KeycloakAdminService;
    return { controller: new UsersController(prisma, kc, cfg as never), update, kcGetUser };
  }

  it('refuses an avatar URL that is not one of the portal uploads', async () => {
    const { controller, update } = controllerWith();
    await expect(
      controller.updateMe(userWithRole('contributor'), {
        avatarUrl: 'https://tracker.example/p.gif?u=1',
      }),
    ).rejects.toThrow(/uploaded to this portal/);
    await expect(
      controller.updateMe(userWithRole('contributor'), {
        avatarUrl: 'https://tracker.example/gg/user-avatar/00000000-0000-4000-8000-000000000001',
      }),
    ).rejects.toThrow(/uploaded to this portal/);
    expect(update).not.toHaveBeenCalled();
  });

  it('accepts its own upload URL and null', async () => {
    const { controller, update } = controllerWith();
    await controller.updateMe(userWithRole('contributor'), {
      avatarUrl: 'https://files.example.org/gg/user-avatar/00000000-0000-4000-8000-000000000001',
    });
    await controller.updateMe(userWithRole('contributor'), { avatarUrl: null });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('accepts an upload in the org key layout for the caller org only', async () => {
    const { controller, update } = controllerWith();
    const own = userWithRole('contributor');
    const base = 'https://files.example.org/gg/user-avatar';
    const name = '00000000-0000-4000-8000-000000000001';
    await controller.updateMe(own, { avatarUrl: `${base}/o/${own.orgId}/${name}` });
    expect(update).toHaveBeenCalledTimes(1);
    const other = '00000000-0000-0000-0000-0000000000cc';
    for (const avatarUrl of [
      `${base}/o/${other}/${name}`,
      `${base}/o/${own.orgId.toUpperCase()}/${name}`,
      `${base}/o/${own.orgId}/../${other}/${name}`,
      `${base}/o/${own.orgId}/x/${name}`,
      `${base}/o/${own.orgId}/${name}?v=1`,
      `${base}/o/${own.orgId}%2F${name}`,
      `${base}/o/${own.orgId}`,
      `https://files.example.org/gg/item-thumb/o/${own.orgId}/${name}`,
    ]) {
      await expect(controller.updateMe(own, { avatarUrl })).rejects.toThrow(/uploaded to this portal/);
    }
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('asks Keycloak for names once, with a timeout, not on every /me', async () => {
    const { controller, kcGetUser } = controllerWith();
    const u = userWithRole('contributor');
    const first = await controller.me(u);
    await controller.me(u);
    expect(first.firstName).toBe('Pat');
    expect(kcGetUser).toHaveBeenCalledTimes(1);
    expect(kcGetUser.mock.calls[0][1]).toEqual({ timeoutMs: expect.any(Number) });
  });
});
