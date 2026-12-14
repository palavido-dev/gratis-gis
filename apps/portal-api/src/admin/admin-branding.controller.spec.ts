// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { AdminBrandingController } from './admin-branding.controller';

describe('AdminBrandingController default basemap', () => {
  const user = { id: 'u1', orgId: 'org-1' } as never;

  function make(found: unknown) {
    const findFirst = jest.fn(async () => found);
    const update = jest.fn(async () => ({}));
    const prisma = {
      item: { findFirst },
      organization: { update, findFirst: jest.fn(async () => ({})) },
    } as never;
    return { ctrl: new AdminBrandingController(prisma), findFirst, update };
  }

  it('only accepts a basemap shared with the org or public', async () => {
    const { ctrl, findFirst } = make(null);
    await expect(
      ctrl.update(user, { defaultBasemapId: '11111111-1111-4111-8111-111111111111' } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    const where = (findFirst.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
    expect(where.access).toEqual({ in: ['org', 'public'] });
    expect(where.orgId).toBe('org-1');
  });
});
