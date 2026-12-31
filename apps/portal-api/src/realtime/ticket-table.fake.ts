// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A stand-in for the `realtimeTicket` table, for unit tests. Two services
 * given the same table behave like two API instances on one database.
 * `delete` removes the row and returns it, or throws when it is not there,
 * as Prisma does, so a second take of the same ticket fails.
 */
export type FakeTicketRow = {
  tokenHash: string;
  kind: string;
  payload: unknown;
  expiresAt: Date;
};

export function fakeTicketTable() {
  const rows = new Map<string, FakeTicketRow>();
  return {
    rows,
    create: async ({ data }: { data: FakeTicketRow }) => {
      rows.set(data.tokenHash, { ...data, payload: JSON.parse(JSON.stringify(data.payload)) });
      return data;
    },
    delete: async ({ where }: { where: { tokenHash: string } }) => {
      const row = rows.get(where.tokenHash);
      if (!row) throw new Error('Record to delete does not exist.');
      rows.delete(where.tokenHash);
      return row;
    },
    deleteMany: async ({ where }: { where: { expiresAt: { lt: Date } } }) => {
      let count = 0;
      for (const [k, v] of rows) {
        if (v.expiresAt < where.expiresAt.lt) {
          rows.delete(k);
          count += 1;
        }
      }
      return { count };
    },
  };
}
