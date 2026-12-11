// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { TravelTimeJobsController } from './travel-time-jobs.controller.js';
import { TravelTimeJobsService } from './travel-time-jobs.service.js';

const user = { id: 'u1', orgId: 'o1', orgRole: 'contributor' } as unknown as AuthUser;
const admin = { id: 'u2', orgId: 'o1', orgRole: 'admin' } as unknown as AuthUser;
const body = {
  title: 'Stations',
  mode: 'auto',
  minutes: [5, 10],
  points: [{ id: 'a', lon: -81.6326, lat: 38.3498 }],
};

function row(extra: Record<string, unknown> = {}) {
  return {
    id: 'j1',
    orgId: 'o1',
    userId: 'u1',
    state: 'queued',
    params: { title: 'Stations' },
    targetItemId: 'item-1',
    total: 1,
    processed: 0,
    drawn: 0,
    skipped: {},
    error: null,
    createdAt: new Date('2026-12-09T00:00:00Z'),
    finishedAt: null,
    ...extra,
  };
}

function make(opts: { active?: boolean; holder?: string; recent?: number; enqueueError?: Error } = {}) {
  const jobs = {
    activeHolder: jest.fn(async () => (opts.active ? { userId: opts.holder ?? 'u1', name: 'Pat Lee' } : null)),
    startedLastHour: jest.fn(async () => opts.recent ?? 0),
    enqueue: jest.fn(async () => {
      if (opts.enqueueError) throw opts.enqueueError;
      return row();
    }),
    toWire: TravelTimeJobsService.prototype.toWire,
    getForUser: jest.fn(async () => row()),
    listForUser: jest.fn(async () => [row()]),
    requestCancel: jest.fn(async () => row({ state: 'cancelled' })),
  };
  const items = {
    create: jest.fn(async () => ({ id: 'item-1' })),
    remove: jest.fn(async () => undefined),
  };
  const controller = new TravelTimeJobsController(jobs as never, items as never);
  return { controller, jobs, items };
}

describe('TravelTimeJobsController', () => {
  it('makes the result layer for the caller, then queues the batch in the caller org', async () => {
    const { controller, jobs, items } = make();
    const out = await controller.create(user, body);
    expect(out.targetItemId).toBe('item-1');
    expect(items.create).toHaveBeenCalledWith(user, expect.objectContaining({ type: 'data_layer', title: 'Stations' }));
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'o1', userId: 'u1', targetItemId: 'item-1' }),
    );
  });

  it('refuses a bad request before making anything', async () => {
    const { controller, items } = make();
    await expect(controller.create(user, { ...body, points: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('refuses while the organization already has a batch, before making anything', async () => {
    const { controller, items } = make({ active: true });
    await expect(controller.create(user, body)).rejects.toBeInstanceOf(ConflictException);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('says who holds the slot when it is someone else, and limits how often one person starts', async () => {
    const other = make({ active: true, holder: 'u9' });
    await expect(other.controller.create(user, body)).rejects.toThrow(/Pat Lee has a travel time batch/);
    const busy = make({ recent: 6 });
    await expect(busy.controller.create(user, body)).rejects.toMatchObject({ status: 429 });
    expect(busy.items.create).not.toHaveBeenCalled();
  });

  it('takes back the empty layer when another batch got in first', async () => {
    const { controller, items } = make({ enqueueError: new ConflictException('busy') });
    await expect(controller.create(user, body)).rejects.toBeInstanceOf(ConflictException);
    expect(items.remove).toHaveBeenCalledWith(user, 'item-1');
  });

  it('shows an admin every batch of the org and anyone else their own', async () => {
    const { controller, jobs } = make();
    await controller.list(user);
    expect(jobs.listForUser).toHaveBeenLastCalledWith('o1', 'u1', false);
    await controller.list(admin);
    expect(jobs.listForUser).toHaveBeenLastCalledWith('o1', 'u2', true);
  });

  it('answers 404 for a batch that is not visible', async () => {
    const { controller, jobs } = make();
    jobs.getForUser.mockResolvedValueOnce(null as never);
    await expect(controller.get(user, '3f2c1b0a-9d8e-4f7a-8b6c-5d4e3f2a1b0c')).rejects.toBeInstanceOf(NotFoundException);
    jobs.requestCancel.mockResolvedValueOnce(null as never);
    await expect(controller.cancel(user, '3f2c1b0a-9d8e-4f7a-8b6c-5d4e3f2a1b0c')).rejects.toBeInstanceOf(NotFoundException);
  });
});
