// SPDX-License-Identifier: AGPL-3.0-or-later
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { CustomDomainService, FAILING_GRACE_MS, MAX_CUSTOM_DOMAINS } from './custom-domain.service.js';
import { challengeValue, type DnsLookup } from './dns-check.js';

type Row = {
  id: string; orgId: string; hostname: string; state: string; verifyToken: string;
  lastCheckedAt: Date | null; lastError: string | null; verifiedAt: Date | null; failingSince: Date | null; createdAt: Date;
};

function setup(dns: Partial<DnsLookup> = {}, others: Row[] = [], audit?: { record: jest.Mock }) {
  const rows: Row[] = [...others];
  let n = 0;
  const match = (r: Row, w: Record<string, unknown>) => Object.entries(w).every(([k, v]) => (r as never)[k] === v);
  const table = {
    findMany: async ({ where }: { where: Record<string, unknown> }) => rows.filter((r) => match(r, where)),
    count: async ({ where }: { where: Record<string, unknown> }) => rows.filter((r) => match(r, where)).length,
    findFirst: async ({ where }: { where: Record<string, unknown> }) => rows.find((r) => match(r, where)) ?? null,
    create: async ({ data }: { data: Partial<Row> }) => {
      const r = { id: `id-${++n}`, state: 'pending', lastCheckedAt: null, lastError: null, verifiedAt: null, failingSince: null, createdAt: new Date(), ...data } as Row;
      rows.push(r);
      return r;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      const r = rows.find((x) => x.id === where.id)!;
      if (data.state === 'verified' && rows.some((x) => x !== r && x.hostname === r.hostname && ['verified', 'active'].includes(x.state))) {
        throw Object.assign(new Error('dup'), { code: 'P2002' });
      }
      Object.assign(r, data);
      return r;
    },
    deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
      for (const r of rows.filter((x) => match(x, where))) rows.splice(rows.indexOf(r), 1);
    },
  };
  const lookup: DnsLookup = { txt: async () => [], cname: async () => [], addresses: async () => [], ...dns };
  const sent: Array<{ to: string; subject: string }> = [];
  const mail = { send: jest.fn(async (m: { to: string; subject: string }) => { sent.push(m); }) };
  const ended: Array<{ table: string; where: unknown }> = [];
  const endTable = (name: string) => ({ deleteMany: async (a: { where: unknown }) => { ended.push({ table: name, where: a.where }); return { count: name === 'grant' ? 2 : 0 }; } });
  const prisma = { orgCustomDomain: table, customSession: endTable('session'), customLoginCode: endTable('code'), oauthGrant: endTable('grant'), oauthPending: endTable('pending'), user: { findMany: async () => [{ email: 'boss@example.test' }, { email: 'nobody' }] } };
  const svc = new CustomDomainService(prisma as never, lookup, audit as never, mail as never);
  return { svc, rows, sent, ended };
}

const me = (orgId: string, orgSlug: string) => ({ id: 'u', orgId, orgSlug }) as never;
const A = me('orgA', 'acme');

describe('CustomDomainService', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
  });
  afterAll(() => { process.env = saved; resetTenancyModeForTests(); });

  it('answers 404 when the install does not route by address', async () => {
    delete process.env.CLOUD_BASE_DOMAIN;
    resetTenancyModeForTests();
    await expect(setup().svc.list(A)).rejects.toMatchObject({ status: 404 });
  });

  it('adds a normalized address with a token and shows what to put in DNS', async () => {
    const { svc } = setup();
    const v = await svc.add(A, 'https://Maps.Example.org/');
    expect(v).toMatchObject({ hostname: 'maps.example.org', state: 'pending', cnameTarget: 'acme.cloud.test' });
    expect(v.txtName).toBe('_gratisgis-challenge.maps.example.org');
    expect(v.txtValue).toMatch(/^gratisgis-verify=[0-9a-f]{36}$/);
  });

  it('refuses our own domain, a bare domain, a duplicate and a sixth address', async () => {
    const { svc } = setup();
    await expect(svc.add(A, 'x.cloud.test')).rejects.toMatchObject({ status: 400 });
    await expect(svc.add(A, 'example.org')).rejects.toMatchObject({ status: 400 });
    await svc.add(A, 'a.example.org');
    await expect(svc.add(A, 'a.example.org')).rejects.toMatchObject({ status: 409 });
    for (let i = 1; i < MAX_CUSTOM_DOMAINS; i++) await svc.add(A, `h${i}.example.org`);
    await expect(svc.add(A, 'z.example.org')).rejects.toMatchObject({ status: 400 });
  });

  it('lists and removes only the caller org\'s rows', async () => {
    const { svc, ended } = setup();
    const mine = await svc.add(A, 'a.example.org');
    const theirs = await svc.add(me('orgB', 'beta'), 'b.example.org');
    expect((await svc.list(A)).map((d) => d.hostname)).toEqual(['a.example.org']);
    await expect(svc.remove(A, theirs.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.check(A, theirs.id)).rejects.toMatchObject({ status: 404 });
    await svc.remove(A, mine.id);
    expect(await svc.list(A)).toEqual([]);
    // Sign-ins and assistant connections made at the name end with it, for this org and name only.
    expect(ended.map((e) => e.table).sort()).toEqual(['code', 'grant', 'pending', 'session']);
    for (const e of ended) expect(e.where).toEqual({ orgId: 'orgA', hostname: 'a.example.org' });
  });

  it('records how many assistant connections ended when a domain is removed', async () => {
    const audit = { record: jest.fn(async (_e: unknown) => undefined) };
    const { svc } = setup({}, [], audit);
    const mine = await svc.add(A, 'a.example.org');
    await svc.remove(A, mine.id);
    const removal = audit.record.mock.calls.map((c) => c[0] as { detail: Record<string, unknown> }).find((e) => e.detail.change === 'domain.remove');
    expect(removal?.detail).toMatchObject({ hostname: 'a.example.org', endedAssistantConnections: 2 });
  });

  it('verifies when DNS is right, and says what is missing when it is not', async () => {
    let txt: string[] = [];
    const { svc, rows } = setup({ txt: async () => txt, cname: async () => ['acme.cloud.test'] });
    const v = await svc.add(A, 'maps.example.org');
    const pending = await svc.check(A, v.id);
    expect(pending.state).toBe('pending');
    expect(pending.lastError).toMatch(/not found yet/);
    rows[0]!.lastCheckedAt = new Date(0);
    txt = [challengeValue(rows[0]!.verifyToken)];
    const done = await svc.check(A, v.id);
    expect(done).toMatchObject({ state: 'verified', lastError: null });
    expect(done.verifiedAt).not.toBeNull();
  });

  it('limits how often one address is checked', async () => {
    const { svc } = setup();
    const v = await svc.add(A, 'maps.example.org');
    await svc.check(A, v.id);
    await expect(svc.check(A, v.id)).rejects.toMatchObject({ status: 429 });
  });

  it('fails a claim when another org already verified the name', async () => {
    const taken: Row = {
      id: 'x', orgId: 'orgB', hostname: 'maps.example.org', state: 'verified', verifyToken: 't',
      lastCheckedAt: null, lastError: null, verifiedAt: new Date(), failingSince: null, createdAt: new Date(),
    };
    const { svc, rows } = setup({ txt: async () => [challengeValue('tok')], cname: async () => ['acme.cloud.test'] }, [taken]);
    const v = await svc.add(A, 'maps.example.org');
    rows.find((r) => r.id === v.id)!.verifyToken = 'tok';
    const res = await svc.check(A, v.id);
    expect(res.state).toBe('failed');
    expect(res.lastError).toMatch(/another organization/);
    expect(taken.state).toBe('verified');
  });

  it('keeps a verified address live when a later DNS lookup fails', async () => {
    const { svc, rows } = setup({ txt: async () => { throw new Error('SERVFAIL'); } });
    const v = await svc.add(A, 'maps.example.org');
    rows[0]!.state = 'verified';
    const res = await svc.check(A, v.id);
    expect(res.state).toBe('verified');
    expect(res.lastError).toMatch(/did not answer/);
  });

  describe('letting go of a lapsed address', () => {
    async function live(dns: Partial<DnsLookup>) {
      const ctx = setup(dns);
      const v = await ctx.svc.add(A, 'maps.example.org');
      const row = ctx.rows[0]!;
      row.state = 'verified';
      return { ...ctx, id: v.id, row };
    }
    const gone = { txt: async () => [], cname: async () => ['other.example.net'] };

    it('starts a clock on a definite failure but keeps the address live', async () => {
      const { svc, row, id } = await live(gone);
      const res = await svc.check(A, id);
      expect(res.state).toBe('verified');
      expect((row as unknown as { failingSince: Date }).failingSince).toBeInstanceOf(Date);
    });

    it('lets it go after the grace period, which frees the name', async () => {
      const { svc, row, id } = await live(gone);
      (row as unknown as { failingSince: Date }).failingSince = new Date(Date.now() - FAILING_GRACE_MS - 1000);
      const res = await svc.check(A, id);
      expect(res.state).toBe('failed');
      expect(res.lastError).toMatch(/released/);
    });

    it('keeps a live address whose TXT record was tidied away while the CNAME still points here', async () => {
      const { svc, row, id } = await live({ txt: async () => [], cname: async () => ['acme.cloud.test'] });
      (row as unknown as { failingSince: Date }).failingSince = new Date(Date.now() - 10 * FAILING_GRACE_MS);
      const res = await svc.check(A, id);
      expect(res.state).toBe('verified');
      expect(res.failingSince).toBeNull();
    });

    it('keeps a live address whose CNAME is proxied or moved while the TXT token is still there', async () => {
      const ctx = setup({ txt: async () => [], cname: async () => ['elsewhere.example.net'] });
      const v = await ctx.svc.add(A, 'maps.example.org');
      ctx.rows[0]!.state = 'verified';
      const tok = challengeValue(ctx.rows[0]!.verifyToken);
      (ctx.svc as unknown as { dns: DnsLookup }).dns = { txt: async () => [tok], cname: async () => ['elsewhere.example.net'], addresses: async () => [] };
      expect((await ctx.svc.check(A, v.id)).state).toBe('verified');
    });

    it('shows when a failing live address will be released', async () => {
      const { svc, id } = await live(gone);
      const res = await svc.check(A, id);
      expect(res.releaseAt).not.toBeNull();
      expect(new Date(res.releaseAt!).getTime() - new Date(res.failingSince!).getTime()).toBe(FAILING_GRACE_MS);
    });

    it('never lets it go because DNS itself did not answer', async () => {
      const { svc, row, id } = await live({ txt: async () => { throw new Error('SERVFAIL'); } });
      (row as unknown as { failingSince: Date }).failingSince = new Date(Date.now() - 10 * FAILING_GRACE_MS);
      const res = await svc.check(A, id);
      expect(res.state).toBe('verified');
    });

    it('clears the clock when the records come back', async () => {
      let txt: string[] = [];
      const { svc, row, id } = await live({ txt: async () => txt, cname: async () => ['acme.cloud.test'] });
      await svc.check(A, id);
      row.lastCheckedAt = new Date(0);
      txt = [challengeValue(row.verifyToken)];
      await svc.check(A, id);
      expect((row as unknown as { failingSince: Date | null }).failingSince).toBeNull();
    });
  });

  describe('telling the admins', () => {
    const gone = { txt: async () => [], cname: async () => ['other.example.net'] };
    it('mails them when a live address starts failing, once', async () => {
      const { svc, rows, sent } = setup(gone);
      const v = await svc.add(A, 'a.example.org');
      rows[0]!.state = 'verified';
      await svc.check(A, v.id);
      expect(sent.map((m) => m.to)).toEqual(['boss@example.test']);
      expect(sent[0]!.subject).toMatch(/Check the DNS records/);
      rows[0]!.lastCheckedAt = new Date(0);
      await svc.check(A, v.id);
      expect(sent).toHaveLength(1);
    });
    it('mails them when it is released', async () => {
      const { svc, rows, sent } = setup(gone);
      const v = await svc.add(A, 'a.example.org');
      rows[0]!.state = 'verified';
      (rows[0] as unknown as { failingSince: Date }).failingSince = new Date(Date.now() - FAILING_GRACE_MS - 1000);
      await svc.check(A, v.id);
      expect(sent[0]!.subject).toMatch(/was released/);
    });
    it('does not mail for a DNS outage or a passing check', async () => {
      const { svc, rows, sent } = setup({ txt: async () => { throw new Error('SERVFAIL'); } });
      const v = await svc.add(A, 'a.example.org');
      rows[0]!.state = 'verified';
      await svc.check(A, v.id);
      expect(sent).toHaveLength(0);
    });
  });
});
