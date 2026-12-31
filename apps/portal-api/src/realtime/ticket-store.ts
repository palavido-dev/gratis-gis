// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { CapabilityKey } from '../auth/capabilities.js';
import { runAsSystem } from '../common/tenant-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Live-connection tickets, kept in Postgres so the instance that hands
 * one out and the instance that receives the connection can differ. With
 * two API instances behind a load balancer the old in-memory map was empty
 * on the other instance about half the time, and the connection was refused.
 *
 * Single use: consuming is a DELETE of the row, so of any number of
 * instances asked at once, exactly one gets the row. Short lived: a ticket
 * past its time is refused when asked for and swept when the next one is
 * made. Only a hash of the ticket is stored, so a copy of the table cannot
 * open a connection.
 */
export const TICKET_TTL_MS = 30_000;

export type TicketKind = 'presence' | 'collab';

/** An AuthUser as it is stored: the capability set becomes a list. */
type StoredUser = Omit<AuthUser, 'capabilities'> & { capabilities: CapabilityKey[] };

export function packUser(user: AuthUser): StoredUser {
  return { ...user, capabilities: [...(user.capabilities ?? [])] };
}

export function unpackUser(stored: StoredUser): AuthUser {
  return { ...stored, capabilities: new Set(stored.capabilities) } as AuthUser;
}

function hashOf(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

type TicketDb = Pick<PrismaService, 'realtimeTicket'>;

/** Store a ticket and return it. The caller puts it in the connection address. */
export async function mintStoredTicket(
  db: TicketDb,
  kind: TicketKind,
  payload: Record<string, unknown>,
): Promise<string> {
  const ticket = randomBytes(24).toString('base64url');
  await db.realtimeTicket.create({
    data: {
      tokenHash: hashOf(ticket),
      kind,
      payload: payload as never,
      expiresAt: new Date(Date.now() + TICKET_TTL_MS),
    },
  });
  // Sweep expired tickets so ones nobody used cannot pile up.
  db.realtimeTicket.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => {
    /* best effort */
  });
  return ticket;
}

/**
 * Take a ticket. Returns its payload once, or null when it is unknown,
 * already used, expired or of the other kind. A ticket of the wrong kind
 * is used up too: it was presented, so it does not stay.
 */
export async function takeStoredTicket(
  db: TicketDb,
  kind: TicketKind,
  ticket: string,
): Promise<Record<string, unknown> | null> {
  // The connection arrives before anyone knows its org: the ticket is found by its hash,
  // so this runs as system work. The table holds no org column and is not locked.
  let row;
  try {
    row = await runAsSystem('realtime-ticket', async () =>
      await db.realtimeTicket.delete({ where: { tokenHash: hashOf(ticket) } }),
    );
  } catch {
    return null;
  }
  if (row.kind !== kind || row.expiresAt.getTime() < Date.now()) return null;
  return row.payload as Record<string, unknown>;
}
