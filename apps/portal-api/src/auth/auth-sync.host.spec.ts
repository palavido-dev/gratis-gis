// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnauthorizedException } from '@nestjs/common';

import { AuthSyncService, LoginWithoutAddressException, NOT_ATTACHED_MESSAGE, NotAMemberHereException } from './auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { runWithHost } from '../common/tenant-host.js';
import type { KeycloakClaims } from './jwt.strategy.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * A request at an organization's own address: the principal is the
 * login's member row in that organization, the token's org and role
 * claims are not read, and the cache is per (sub, org).
 */

const ORG_A = { id: 'org-a', slug: 'acme', name: 'Acme', state: 'active' };
const ORG_B = { id: 'org-b', slug: 'beta', name: 'Beta', state: 'active' };
const HOST_A = { slug: 'acme', orgId: 'org-a', host: 'acme.example.test' };
const UUID = '3f2b8a1e-9c4d-4e6a-8b7f-1a2b3c4d5e6f';
const HOST_B = { slug: 'beta', orgId: 'org-b', host: 'beta.example.test' };

type Row = {
  id: string;
  orgId: string;
  username: string;
  subject: string | null;
  email: string;
  fullName: string;
  orgRole: 'admin' | 'viewer';
  deletedAt: Date | null;
  disabledAt: Date | null;
  autoDisableAt: Date | null;
  lastSeenAt: Date | null;
  kind?: 'person' | 'service';
};

function row(over: Partial<Row>): Row {
  return {
    id: 'm-1',
    orgId: 'org-a',
    username: 'pat@example.org',
    subject: 'sub-pat',
    email: 'pat@example.org',
    fullName: 'Pat',
    orgRole: 'viewer',
    deletedAt: null,
    disabledAt: null,
    autoDisableAt: null,
    lastSeenAt: null,
    ...over,
  };
}

function build(rows: Row[]) {
  const orgs = [ORG_A, ORG_B];
  const prisma = {
    organization: { findFirst: jest.fn(async (a: { where: { id: string } }) => orgs.find((o) => o.id === a.where.id) ?? null) },
    user: {
      findFirst: jest.fn(
        async (a: { where: { orgId: string; subject?: string | null; id?: string; username?: string; kind?: string } }) =>
          rows.find(
            (r) =>
              r.orgId === a.where.orgId &&
              (a.where.subject === undefined || r.subject === a.where.subject) &&
              (a.where.id === undefined || r.id === a.where.id) &&
              (a.where.username === undefined || r.username === a.where.username) &&
              (a.where.kind === undefined || (r.kind ?? 'person') === a.where.kind),
          ) ?? null,
      ),
      updateMany: jest.fn(async (a: { where: { id: string; subject: null }; data: Partial<Row> }) => {
        const r = rows.find((x) => x.id === a.where.id && x.subject === a.where.subject);
        if (!r) return { count: 0 };
        Object.assign(r, a.data);
        return { count: 1 };
      }),
      update: jest.fn(async (a: { where: { id: string }; data: Partial<Row> }) => {
        const r = rows.find((x) => x.id === a.where.id)!;
        Object.assign(r, a.data);
        return r;
      }),
    },
    groupMember: { findMany: jest.fn(async () => []) },
    userCapabilityOverride: { findMany: jest.fn(async () => []) },
  };
  return { svc: new AuthSyncService(prisma as unknown as PrismaService), prisma, rows };
}

const claims = (over: Partial<KeycloakClaims> = {}): KeycloakClaims => ({
  sub: 'sub-pat',
  preferred_username: 'pat@example.org',
  email: 'pat@example.org',
  name: 'Pat',
  // Deliberately wrong: the address decides, not these.
  org: 'beta',
  org_role: 'admin',
  ...over,
});

describe('principal by address', () => {
  const SAVED = process.env.GRATIS_TENANCY;
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    if (SAVED === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = SAVED;
    resetTenancyModeForTests();
  });

  it('uses the member row of the address org and ignores the org and role claims', async () => {
    const { svc } = build([row({ orgRole: 'viewer' })]);
    const u = await runWithHost(HOST_A, () => svc.upsertFromClaims(claims()));
    expect(u).toMatchObject({ id: 'm-1', orgId: 'org-a', orgSlug: 'acme', orgRole: 'viewer' });
  });

  it('gives one login a different principal at each address, even inside the cache window', async () => {
    const { svc } = build([
      row({ id: 'm-a', orgId: 'org-a', orgRole: 'admin' }),
      row({ id: 'm-b', orgId: 'org-b', orgRole: 'viewer' }),
    ]);
    const a1 = await runWithHost(HOST_A, () => svc.upsertFromClaims(claims()));
    const b1 = await runWithHost(HOST_B, () => svc.upsertFromClaims(claims()));
    const a2 = await runWithHost(HOST_A, () => svc.upsertFromClaims(claims()));
    expect([a1.id, b1.id, a2.id]).toEqual(['m-a', 'm-b', 'm-a']);
    expect([a1.orgRole, b1.orgRole]).toEqual(['admin', 'viewer']);
  });

  it('refuses a login that has no member row here, with the unknown-org words', async () => {
    const { svc } = build([row({ orgId: 'org-a' })]);
    const err = await runWithHost(HOST_B, () => svc.upsertFromClaims(claims())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotAMemberHereException);
    expect((err as NotAMemberHereException).getResponse()).toMatchObject({
      code: 'org_mismatch',
      hostOrg: 'beta',
      message: NOT_ATTACHED_MESSAGE,
    });
  });

  it('puts the login subject on the principal, and gives a request with no address no principal', async () => {
    const { svc } = build([row({ orgRole: 'viewer' })]);
    const u = await runWithHost(HOST_A, () => svc.upsertFromClaims(claims()));
    expect(u.loginSubject).toBe('sub-pat');
    const prior = process.env.CLOUD_BASE_DOMAIN;
    process.env.CLOUD_BASE_DOMAIN = 'example.test';
    try {
      const err = await svc.upsertFromClaims(claims({ org: 'acme' })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LoginWithoutAddressException);
      expect((err as LoginWithoutAddressException).claims?.sub).toBe('sub-pat');
    } finally {
      if (prior === undefined) delete process.env.CLOUD_BASE_DOMAIN;
      else process.env.CLOUD_BASE_DOMAIN = prior;
    }
  });

  it('never creates a member row on sign-in', async () => {
    const { svc, rows } = build([]);
    await expect(runWithHost(HOST_A, () => svc.upsertFromClaims(claims()))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(rows).toHaveLength(0);
  });

  it('takes over a row made before it had a subject, once, by id or by username', async () => {
    const byUsername = build([row({ id: 'seed-1', subject: null })]);
    await runWithHost(HOST_A, () => byUsername.svc.upsertFromClaims(claims({ email_verified: true })));
    expect(byUsername.rows[0]!.subject).toBe('sub-pat');
    const byId = build([row({ id: UUID, username: 'other', subject: null })]);
    await runWithHost(HOST_A, () => byId.svc.upsertFromClaims(claims({ sub: UUID })));
    expect(byId.rows[0]!.subject).toBe(UUID);
  });

  it('does not take over a row by username on the stand-in address, even when verified', async () => {
    const stand = 'pat@example.org@local.gratisgis';
    const placeholder = build([row({ id: 'seed-1', subject: null, email: stand })]);
    await expect(
      runWithHost(HOST_A, () => placeholder.svc.upsertFromClaims(claims({ email: stand, email_verified: true }))),
    ).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    expect(placeholder.rows[0]!.subject).toBeNull();
  });

  it('does not take over by username when the e-mail is not verified, but still by id', async () => {
    const byName = build([row({ id: 'seed-1', subject: null })]);
    await expect(
      runWithHost(HOST_A, () => byName.svc.upsertFromClaims(claims({ email_verified: false }))),
    ).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    const byId = build([row({ id: UUID, username: 'other', subject: null })]);
    await expect(
      runWithHost(HOST_A, () => byId.svc.upsertFromClaims(claims({ sub: UUID, email_verified: false }))),
    ).resolves.toMatchObject({ id: UUID });
  });

  it('does not take over by username on an absent verified claim or a different e-mail', async () => {
    const absent = build([row({ id: 'seed-1', subject: null })]);
    await expect(
      runWithHost(HOST_A, () => absent.svc.upsertFromClaims((({ email_verified: _omit, ...rest }) => rest)(claims()))),
    ).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    const other = build([row({ id: 'seed-1', subject: null })]);
    await expect(
      runWithHost(HOST_A, () => other.svc.upsertFromClaims(claims({ email: 'someone@else.org' }))),
    ).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    expect(absent.rows[0]!.subject).toBeNull();
    expect(other.rows[0]!.subject).toBeNull();
  });

  it('does not let another organization\'s sign-in provider take over a row with no login yet', async () => {
    const other = build([row({ id: 'seed-1', subject: null })]);
    await expect(
      runWithHost(HOST_A, () =>
        other.svc.upsertFromClaims(claims({ email_verified: true, idp_alias: 'beta-sso', org: 'beta' })),
      ),
    ).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    expect(other.rows[0]!.subject).toBeNull();
    const own = build([row({ id: 'seed-1', subject: null })]);
    await runWithHost(HOST_A, () =>
      own.svc.upsertFromClaims(claims({ email_verified: true, idp_alias: 'acme-sso', org: 'acme' })),
    );
    expect(own.rows[0]!.subject).toBe('sub-pat');
  });

  it('does not take over an administrator row by name for a provider login, but a password login still can', async () => {
    const viaProvider = build([row({ id: 'seed-1', subject: null, orgRole: 'admin' })]);
    await expect(
      runWithHost(HOST_A, () =>
        viaProvider.svc.upsertFromClaims(claims({ email_verified: true, idp_alias: 'acme-sso', org: 'acme' })),
      ),
    ).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    expect(viaProvider.rows[0]!.subject).toBeNull();
    const viaPassword = build([row({ id: 'seed-1', subject: null, orgRole: 'admin' })]);
    await runWithHost(HOST_A, () => viaPassword.svc.upsertFromClaims(claims({ email_verified: true })));
    expect(viaPassword.rows[0]!.subject).toBe('sub-pat');
  });

  it('loses a takeover race: the row was taken by another login between the read and the write', async () => {
    const { svc, rows, prisma } = build([row({ id: 'seed-1', subject: null })]);
    prisma.user.updateMany.mockImplementationOnce(async () => {
      rows[0]!.subject = 'sub-other';
      return { count: 0 };
    });
    await expect(runWithHost(HOST_A, () => svc.upsertFromClaims(claims({ email_verified: true })))).rejects.toThrow(NOT_ATTACHED_MESSAGE);
    expect(rows[0]!.subject).toBe('sub-other');
  });

  it('does not take over a row that already belongs to another login', async () => {
    const { svc } = build([row({ subject: 'sub-someone-else' })]);
    await expect(runWithHost(HOST_A, () => svc.upsertFromClaims(claims()))).rejects.toThrow(NOT_ATTACHED_MESSAGE);
  });

  it('refuses a disabled member and treats a removed one as not a member', async () => {
    const d = build([row({ disabledAt: new Date(1) })]);
    await expect(runWithHost(HOST_A, () => d.svc.upsertFromClaims(claims()))).rejects.toThrow(/disabled/);
    const x = build([row({ deletedAt: new Date(1) })]);
    // A removed member is answered like a stranger, so an invitation can bring them back.
    await expect(runWithHost(HOST_A, () => x.svc.upsertFromClaims(claims()))).rejects.toThrow(NOT_ATTACHED_MESSAGE);
  });

  it('disabling the member at one org leaves the other working after invalidate', async () => {
    const { svc, rows } = build([row({ id: 'm-a', orgId: 'org-a' }), row({ id: 'm-b', orgId: 'org-b' })]);
    await runWithHost(HOST_A, () => svc.upsertFromClaims(claims()));
    await runWithHost(HOST_B, () => svc.upsertFromClaims(claims()));
    rows[0]!.disabledAt = new Date();
    svc.invalidate('m-a');
    await expect(runWithHost(HOST_A, () => svc.upsertFromClaims(claims()))).rejects.toThrow(/disabled/);
    await expect(runWithHost(HOST_B, () => svc.upsertFromClaims(claims()))).resolves.toMatchObject({ id: 'm-b' });
  });

  it('copies the login name and e-mail to the row but never the role or username', async () => {
    const { svc, rows } = build([row({ orgRole: 'viewer' })]);
    await runWithHost(HOST_A, () => svc.upsertFromClaims(claims({ email: 'new@example.org', name: 'Pat New', org_role: 'admin' })));
    expect(rows[0]).toMatchObject({ email: 'new@example.org', fullName: 'Pat New', orgRole: 'viewer', username: 'pat@example.org' });
  });

  it('refuses when the org is not available to sign in to', async () => {
    const { svc } = build([row({ orgId: 'org-a' })]);
    (ORG_A as { state: string }).state = 'suspended';
    try {
      await expect(runWithHost(HOST_A, () => svc.upsertFromClaims(claims()))).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      (ORG_A as { state: string }).state = 'active';
    }
  });

  it('without an address the claims decide, as before', async () => {
    const { svc } = build([]);
    await expect(svc.upsertFromClaims(claims({ org: undefined as unknown as string }))).rejects.toThrow(/org/);
  });
});

describe('a service account is never handed to a login', () => {
  const SAVED = process.env.GRATIS_TENANCY;
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    if (SAVED === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = SAVED;
    resetTenancyModeForTests();
  });
  const service = () =>
    row({ id: UUID, kind: 'service', subject: null, username: 'svc.nightly.3f2b8a', email: 'service-3f2b8a1e9c4d@local.gratisgis', fullName: 'Nightly refresh' });

  it('does not take the row by id', async () => {
    const { svc, rows } = build([service()]);
    await expect(runWithHost(HOST_A, () => svc.upsertFromClaims(claims({ sub: UUID, preferred_username: 'someone@else.org', email: 'someone@else.org' })))).rejects.toBeInstanceOf(NotAMemberHereException);
    expect(rows[0]!.subject).toBeNull();
  });

  it('does not take the row by its name and a verified address', async () => {
    const { svc, rows } = build([service()]);
    await expect(
      runWithHost(HOST_A, () =>
        svc.upsertFromClaims(claims({ sub: 'sub-x', preferred_username: 'svc.nightly.3f2b8a', email: 'service-3f2b8a1e9c4d@local.gratisgis', email_verified: true })),
      ),
    ).rejects.toBeInstanceOf(NotAMemberHereException);
    expect(rows[0]!.subject).toBeNull();
    expect(rows[0]!.orgRole).toBe('viewer');
  });
});
