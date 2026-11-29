// SPDX-License-Identifier: AGPL-3.0-or-later
import 'reflect-metadata';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { OrgStateService } from './org-state.service.js';
import type { OrgStateName } from './org-state.js';

function setup(state: OrgStateName | null, updated = 1) {
  const prisma = {
    organization: {
      findFirst: jest.fn(() => Promise.resolve(state === null ? null : { state })),
      updateMany: jest.fn(() => Promise.resolve({ count: updated })),
    },
    item: { findFirst: jest.fn() },
  };
  return { service: new OrgStateService(prisma as never), prisma };
}

describe('OrgStateService.transition', () => {
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it('applies an allowed move and records the reason', async () => {
    const { service, prisma } = setup('active');
    await expect(service.transition('o1', 'read_only', 'invoice overdue')).resolves.toEqual({
      from: 'active',
      to: 'read_only',
    });
    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', state: 'active' },
      data: expect.objectContaining({ state: 'read_only', stateReason: 'invoice overdue' }),
    });
  });

  it('refuses a move the lifecycle does not allow, and writes nothing', async () => {
    const { service, prisma } = setup('active');
    await expect(service.transition('o1', 'deleting')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.transition('o1', 'provisioning')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.organization.updateMany).not.toHaveBeenCalled();
  });

  it('refuses any move out of deleting', async () => {
    const { service } = setup('deleting');
    await expect(service.transition('o1', 'active')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a move to the same state', async () => {
    const { service } = setup('active');
    await expect(service.transition('o1', 'active')).rejects.toBeInstanceOf(ConflictException);
  });

  it('answers 404 for an unknown org', async () => {
    const { service } = setup(null);
    await expect(service.transition('o1', 'suspended')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses when the state changed under it', async () => {
    const { service } = setup('active', 0);
    await expect(service.transition('o1', 'read_only')).rejects.toBeInstanceOf(ConflictException);
  });

  it('drops the cached state so the change shows at once here', async () => {
    const { service, prisma } = setup('active');
    await service.stateOf('o1');
    await service.transition('o1', 'suspended');
    await service.stateOf('o1');
    // read for the first stateOf, read inside transition, read after.
    expect(prisma.organization.findFirst).toHaveBeenCalledTimes(3);
  });
});
