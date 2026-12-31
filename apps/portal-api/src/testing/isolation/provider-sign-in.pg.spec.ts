// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The portal's record of which sign-in methods have been tested, run against
// a migrated database. Every write is one statement on that method's entry, so
// these specs run the races that a read, change and write back would lose:
// a test sign-in against an edit, two methods saved together, and a removal.
//
// Skipped unless TEST_DATABASE_URL is set; CI sets REQUIRE_PG_SPECS.

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { acceptedSinceChange } from '../../admin/sign-in-tested.js';
import { ProviderSignInService } from '../../auth/provider-sign-in.js';
import {
  createLockLogins,
  createMigratedDatabase,
  dropDatabase,
  dropLockLogins,
  type LockLogins,
} from './harness.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the provider sign-in suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const DB = 'gg_provider_sign_in';
const ORG = '6c000000-0000-4000-8000-00000000000c';
const OTHER = '6d000000-0000-4000-8000-00000000000d';

const T1 = new Date('2026-12-28T10:00:00.000Z');
const T2 = new Date('2026-12-28T11:00:00.000Z');
const T3 = new Date('2026-12-28T12:00:00.000Z');
const secs = (t: Date): number => Math.floor(t.getTime() / 1000);

d('provider_sign_ins on organization, as the system login', () => {
  let owner: Pool;
  let logins: LockLogins;
  let system: PrismaClient;
  let svc: ProviderSignInService;

  const stored = async (org = ORG): Promise<Record<string, { changedAt?: string; acceptedAt?: string }>> =>
    (await owner.query('SELECT provider_sign_ins AS j FROM organization WHERE id = $1', [org])).rows[0].j ?? {};
  /** A fresh service, so the in-memory 60 second cache never hides a database result. */
  const fresh = (): ProviderSignInService => new ProviderSignInService(system as never);

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    logins = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: url, max: 4 });
    for (const [org, slug] of [[ORG, 'psi-a'], [OTHER, 'psi-b']] as const) {
      await owner.query('INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)', [org, slug]);
    }
    system = new PrismaClient({ adapter: new PrismaPg({ connectionString: logins.systemUrl, max: 8 }) });
  });

  beforeEach(async () => {
    await owner.query('UPDATE organization SET provider_sign_ins = NULL');
    svc = fresh();
  });

  afterAll(async () => {
    await system?.$disconnect();
    await owner?.end();
    await dropDatabase(TEST_URL!, DB);
    await dropLockLogins(TEST_URL!, logins);
  });

  it('records a change, then a sign-in that came after it, and reads both back', async () => {
    await svc.markChanged(ORG, 'entra', T1);
    await svc.noteAccepted(ORG, 'entra', secs(T2));
    expect((await fresh().records(ORG)).entra).toEqual({ changedAt: T1.toISOString(), acceptedAt: T2.toISOString() });
  });

  it('a sign-in from before the change is not recorded, and an unknown time never is', async () => {
    await svc.markChanged(ORG, 'entra', T2);
    await svc.noteAccepted(ORG, 'entra', secs(T1));
    await svc.noteAccepted(ORG, 'entra', null);
    await svc.noteAccepted(ORG, null, secs(T3));
    expect((await stored()).entra).toEqual({ changedAt: T2.toISOString() });
  });

  it('a method never edited can still be proven, and an older sign-in never lowers the record', async () => {
    await svc.noteAccepted(ORG, 'entra', secs(T2));
    await fresh().noteAccepted(ORG, 'entra', secs(T1));
    expect((await stored()).entra).toEqual({ acceptedAt: T2.toISOString() });
  });

  it('one organization never touches another', async () => {
    await svc.markChanged(ORG, 'entra', T1);
    await svc.noteAccepted(OTHER, 'entra', secs(T2));
    expect(await stored(ORG)).toEqual({ entra: { changedAt: T1.toISOString() } });
    expect(await stored(OTHER)).toEqual({ entra: { acceptedAt: T2.toISOString() } });
  });

  it('race: an edit and a sign-in from before it at the same moment never leave the method looking tested', async () => {
    for (let round = 0; round < 25; round++) {
      await owner.query('UPDATE organization SET provider_sign_ins = NULL');
      await fresh().markChanged(ORG, 'entra', T1);
      // A sign-in from T2 is accepted while the admin edits the method at T3.
      await Promise.all([fresh().noteAccepted(ORG, 'entra', secs(T2)), fresh().markChanged(ORG, 'entra', T3)]);
      const rec = (await stored()).entra!;
      expect(rec.changedAt).toBe(T3.toISOString());
      // Whichever statement ran first, the sign-in from T2 is older than the change at T3,
      // so it may only count if it ran first and was then outdated by the change.
      if (rec.acceptedAt !== undefined) {
        expect(acceptedSinceChange(rec.acceptedAt, rec.changedAt)).toBe(false);
      }
    }
  });

  it('race: a late test sign-in cannot bring back an older changed time', async () => {
    for (let round = 0; round < 25; round++) {
      await owner.query('UPDATE organization SET provider_sign_ins = NULL');
      await Promise.all([
        fresh().markChanged(ORG, 'entra', T2),
        fresh().noteAccepted(ORG, 'entra', secs(T1)),
        fresh().markChanged(ORG, 'entra', T3),
      ]);
      const rec = (await stored()).entra!;
      expect(rec.changedAt).toBe(T3.toISOString());
      // The sign-in may be stored (if it ran before any change) but it is older than the change, so it proves nothing.
      expect(acceptedSinceChange(rec.acceptedAt, rec.changedAt)).toBe(false);
    }
  });

  it('race: two methods saved together keep both entries', async () => {
    for (let round = 0; round < 25; round++) {
      await owner.query('UPDATE organization SET provider_sign_ins = NULL');
      const aliases = ['entra', 'okta', 'google', 'ping', 'auth0', 'onelogin'];
      await Promise.all(aliases.flatMap((a) => [fresh().markChanged(ORG, a, T1), fresh().noteAccepted(ORG, a, secs(T2))]));
      const rec = await stored();
      expect(Object.keys(rec).sort()).toEqual([...aliases].sort());
      for (const a of aliases) expect(rec[a]!.changedAt).toBe(T1.toISOString());
    }
  });

  it('race: removing one method keeps the others, and a late sign-in cannot revive the removed one as tested', async () => {
    for (let round = 0; round < 25; round++) {
      await owner.query('UPDATE organization SET provider_sign_ins = NULL');
      await fresh().markChanged(ORG, 'entra', T1);
      await fresh().markChanged(ORG, 'okta', T1);
      await Promise.all([fresh().forget(ORG, 'entra'), fresh().markChanged(ORG, 'okta', T3), fresh().noteAccepted(ORG, 'okta', secs(T2))]);
      const rec = await stored();
      expect(rec.entra).toBeUndefined();
      expect(rec.okta!.changedAt).toBe(T3.toISOString());
      expect(rec.okta!.acceptedAt === undefined || rec.okta!.acceptedAt === T2.toISOString()).toBe(true);
    }
    // A name that is removed and used again starts with nothing proven.
    await svc.markChanged(ORG, 'entra', T1);
    await svc.noteAccepted(ORG, 'entra', secs(T2));
    await fresh().forget(ORG, 'entra');
    await fresh().markChanged(ORG, 'entra', T3);
    expect((await stored()).entra).toEqual({ changedAt: T3.toISOString() });
  });

  it('a method removed and created again under the same name starts untested, even for an old session', async () => {
    await svc.markChanged(ORG, 'entra', T1);
    await svc.noteAccepted(ORG, 'entra', secs(T2));
    await fresh().forget(ORG, 'entra');
    // The new method is marked changed before it is created.
    await fresh().markChanged(ORG, 'entra', T3);
    // The old session keeps being accepted with its old sign-in time.
    await fresh().noteAccepted(ORG, 'entra', secs(T2));
    const rec = (await stored()).entra!;
    expect(acceptedSinceChange(rec.acceptedAt, rec.changedAt)).toBe(false);
  });

  it('a late note from an old session between the removal and the new method never counts', async () => {
    await svc.markChanged(ORG, 'entra', T1);
    await fresh().forget(ORG, 'entra');
    await fresh().noteAccepted(ORG, 'entra', secs(T2));
    await fresh().markChanged(ORG, 'entra', T3);
    const rec = (await stored()).entra!;
    expect(rec.changedAt).toBe(T3.toISOString());
    expect(acceptedSinceChange(rec.acceptedAt, rec.changedAt)).toBe(false);
  });

  it('forgetting a method that is not recorded changes nothing', async () => {
    await fresh().forget(ORG, 'nothing');
    expect(await stored()).toEqual({});
  });
});
