// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PrismaService } from '../prisma/prisma.service.js';

/** Most groups kept per sign-in method, so a provider that sends thousands cannot fill the table. */
export const MAX_GROUPS_SEEN = 1000;
/** Most groups taken from one sign-in. */
const PER_SIGN_IN = 100;
const MAX_ID_LEN = 256;
const THROTTLE_MS = 10 * 60 * 1000;

const lastWritten = new Map<string, number>();

/**
 * Remember the groups a provider reported for a sign-in, for the "groups
 * seen" pick list. Best effort: it never fails or slows a sign-in, and the
 * same set from the same method is written at most once every ten minutes.
 */
export async function recordGroupsSeen(
  prisma: Pick<PrismaService, 'providerGroupSeen'>,
  orgId: string,
  alias: string,
  groups: string[],
): Promise<void> {
  try {
    const ids = [...new Set(groups.map((g) => g.trim()).filter((g) => g !== '' && g.length <= MAX_ID_LEN))]
      .sort()
      .slice(0, PER_SIGN_IN);
    if (ids.length === 0) return;
    const key = `${orgId}|${alias}|${ids.join(',')}`;
    const now = Date.now();
    if (now - (lastWritten.get(key) ?? 0) < THROTTLE_MS) return;
    lastWritten.set(key, now);
    if (lastWritten.size > 5000) lastWritten.clear();
    const known = await prisma.providerGroupSeen.count({ where: { orgId, alias } });
    if (known < MAX_GROUPS_SEEN) {
      await prisma.providerGroupSeen.createMany({
        data: ids.map((groupId) => ({ orgId, alias, groupId })),
        skipDuplicates: true,
      });
    }
    await prisma.providerGroupSeen.updateMany({
      where: { orgId, alias, groupId: { in: ids } },
      data: { lastSeen: new Date() },
    });
  } catch {
    // Never let a pick-list note break a sign-in.
  }
}
