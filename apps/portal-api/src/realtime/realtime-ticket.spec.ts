// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { RealtimeService } from './realtime.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { fakeTicketTable } from './ticket-table.fake.js';

function fakeUser(id = 'u1'): AuthUser {
  return {
    id,
    orgId: 'o1',
    orgSlug: 'demo',
    username: 'alice',
    email: 'a@example.com',
    orgRole: 'contributor',
    groupIds: [],
    capabilities: new Set(),
  };
}

describe('RealtimeService tickets', () => {
  it('mints and consumes a single-use ticket for the same map', async () => {
    const tickets = fakeTicketTable();
    const prisma = {
      realtimeTicket: tickets,
      item: {
        findFirst: jest.fn().mockResolvedValue({
          id: '11111111-1111-4111-8111-111111111111',
          type: 'map',
          deletedAt: null,
          orgId: 'o1',
          access: 'org',
          ownerId: 'u1',
        }),
      },
      itemShare: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const sharing = { canRead: jest.fn().mockReturnValue(true) };
    const svc = new RealtimeService(prisma as never, sharing as never);
    const mapId = '11111111-1111-4111-8111-111111111111';
    const issued = await svc.mintTicket(fakeUser(), mapId);
    expect(issued.ticket.length).toBeGreaterThan(10);
    expect(issued.wsPath).toContain(mapId);
    expect(issued.wsPath).toContain(issued.ticket);

    const consumed = await svc.consumeTicket(issued.ticket, mapId);
    expect(consumed.connectionId).toBe(issued.connectionId);
    expect(consumed.user.id).toBe('u1');

    await expect(svc.consumeTicket(issued.ticket, mapId)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects a ticket for a different mapId', async () => {
    const tickets = fakeTicketTable();
    const prisma = {
      realtimeTicket: tickets,
      item: {
        findFirst: jest.fn().mockResolvedValue({
          id: '11111111-1111-4111-8111-111111111111',
          type: 'map',
          deletedAt: null,
          orgId: 'o1',
          access: 'org',
          ownerId: 'u1',
        }),
      },
      itemShare: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const sharing = { canRead: jest.fn().mockReturnValue(true) };
    const svc = new RealtimeService(prisma as never, sharing as never);
    const mapId = '11111111-1111-4111-8111-111111111111';
    const issued = await svc.mintTicket(fakeUser(), mapId);
    await expect(
      svc.consumeTicket(issued.ticket, '22222222-2222-4222-8222-222222222222'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('RealtimeService tickets across two instances', () => {
  const mapId = '11111111-1111-4111-8111-111111111111';
  function instance(tickets: ReturnType<typeof fakeTicketTable>) {
    const prisma = {
      realtimeTicket: tickets,
      item: {
        findFirst: jest.fn().mockResolvedValue({
          id: mapId,
          type: 'map',
          deletedAt: null,
          orgId: 'o1',
          access: 'org',
          ownerId: 'u1',
        }),
      },
      itemShare: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    return new RealtimeService(prisma as never, { canRead: jest.fn().mockReturnValue(true) } as never);
  }

  it('accepts a ticket handed out by the other instance, for the same person', async () => {
    const tickets = fakeTicketTable();
    const a = instance(tickets);
    const b = instance(tickets);
    const issued = await a.mintTicket(fakeUser('u7'), mapId, 'conn-x', true);
    const consumed = await b.consumeTicket(issued.ticket, mapId);
    expect(consumed.user.id).toBe('u7');
    expect(consumed.user.capabilities).toBeInstanceOf(Set);
    expect(consumed.connectionId).toBe('conn-x');
    expect(consumed.person).toBe(true);
  });

  it('lets only one instance use a ticket when both ask at the same moment', async () => {
    const tickets = fakeTicketTable();
    const a = instance(tickets);
    const b = instance(tickets);
    const issued = await a.mintTicket(fakeUser(), mapId);
    const results = await Promise.allSettled([
      a.consumeTicket(issued.ticket, mapId),
      b.consumeTicket(issued.ticket, mapId),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('refuses an expired ticket, stores only a hash, and sweeps old ones when a new one is made', async () => {
    const tickets = fakeTicketTable();
    const a = instance(tickets);
    const old = await a.mintTicket(fakeUser(), mapId);
    expect([...tickets.rows.keys()]).not.toContain(old.ticket);
    for (const row of tickets.rows.values()) row.expiresAt = new Date(Date.now() - 1);
    await expect(instance(tickets).consumeTicket(old.ticket, mapId)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    // a second expired row is swept by the next mint
    const stale = await a.mintTicket(fakeUser(), mapId);
    for (const row of tickets.rows.values()) row.expiresAt = new Date(Date.now() - 1);
    await a.mintTicket(fakeUser(), mapId);
    await new Promise((r) => setImmediate(r));
    expect(tickets.rows.size).toBe(1);
    void stale;
  });

  it('does not take a drawing ticket as a presence ticket', async () => {
    const tickets = fakeTicketTable();
    const a = instance(tickets);
    const issued = await a.mintTicket(fakeUser(), mapId);
    for (const row of tickets.rows.values()) row.kind = 'collab';
    await expect(a.consumeTicket(issued.ticket, mapId)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('RealtimeService heartbeat ownership', () => {
  const mapId = '11111111-1111-4111-8111-111111111111';
  function svc() {
    const tickets = fakeTicketTable();
    const prisma = {
      realtimeTicket: tickets,
      item: {
        findFirst: jest.fn().mockResolvedValue({
          id: mapId,
          type: 'map',
          deletedAt: null,
          orgId: 'o1',
          access: 'org',
          ownerId: 'u1',
        }),
      },
      itemShare: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const sharing = { canRead: jest.fn().mockReturnValue(true) };
    return new RealtimeService(prisma as never, sharing as never);
  }

  it("refuses a heartbeat that names another user's connection", async () => {
    const s = svc();
    const a = await s.heartbeat(fakeUser('u1'), mapId, { connectionId: 'conn-a' });
    await expect(
      s.heartbeat(fakeUser('u2'), mapId, {
        connectionId: a.me.connectionId,
        cursor: { lng: 10, lat: 10 },
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const roster = await s.list(fakeUser('u1'), mapId);
    expect(roster.find((m) => m.connectionId === 'conn-a')?.cursor).toBeNull();
  });
});
