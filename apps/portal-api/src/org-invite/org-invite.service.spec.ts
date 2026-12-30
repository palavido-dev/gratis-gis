// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { KeycloakClaims } from '../auth/jwt.strategy.js';
import {
  hashInviteToken,
  INVITE_NOT_VALID,
  INVITE_TTL_MS,
  OrgInviteService,
} from './org-invite.service.js';
import type { EmailTransport } from '../notifications/email-transport.js';
import type { PrismaService } from '../prisma/prisma.service.js';

type Invite = {
  id: string;
  orgId: string;
  email: string;
  orgRole: 'viewer' | 'contributor' | 'admin';
  tokenHash: string;
  state: 'pending' | 'accepted' | 'revoked';
  expiresAt: Date;
  invitedBy: string | null;
};
type Member = { id: string; orgId: string; username: string; email: string; subject: string | null; deletedAt: Date | null; orgRole?: string; disabledAt?: Date | null; pendingInviteAt?: Date | null; fullName?: string; kind?: 'person' | 'service' };

const ME = { id: 'admin-1', orgId: 'org-a', orgSlug: 'acme' } as unknown as AuthUser;
const HOST = { slug: 'acme', orgId: 'org-a', host: 'acme.example.test' };

function setup(opts: { mail?: boolean; members?: Member[] } = {}) {
  const invites: Invite[] = [];
  const members: Member[] = opts.members ?? [];
  const sent: Array<{ to: string; text: string }> = [];
  const grants = { revoked: [] as string[], membershipsCleared: [] as string[] };
  const tx = {
    oauthGrant: {
      updateMany: jest.fn(async (a: { where: { userId: string } }) => {
        grants.revoked.push(a.where.userId);
        return { count: 1 };
      }),
    },
    groupMember: {
      deleteMany: jest.fn(async (a: { where: { userId: string } }) => {
        grants.membershipsCleared.push(a.where.userId);
        return { count: 1 };
      }),
    },
    orgInvite: {
      updateMany: jest.fn(async (a: { where: Partial<Invite>; data: Partial<Invite> }) => {
        const hit = invites.filter((i) => Object.entries(a.where).every(([k, v]) => (i as Record<string, unknown>)[k] === v));
        hit.forEach((i) => Object.assign(i, a.data));
        return { count: hit.length };
      }),
      create: jest.fn(async (a: { data: Omit<Invite, 'id' | 'state'> }) => {
        const row = { id: `inv-${invites.length + 1}`, state: 'pending' as const, ...a.data };
        invites.push(row);
        return row;
      }),
      findFirst: jest.fn(async (a: { where: Partial<Invite> }) =>
        invites.find((i) => Object.entries(a.where).every(([k, v]) => (i as Record<string, unknown>)[k] === v)) ?? null,
      ),
    },
    user: {
      findFirst: jest.fn(async (a: { where: Partial<Member> & { email?: unknown; OR?: Array<{ subject: string | null }> } }) =>
        members.find(
          (m) =>
            m.orgId === a.where.orgId &&
            (a.where.subject === undefined || m.subject === a.where.subject) &&
            (a.where.OR === undefined ||
              a.where.OR.some((c: { subject: string | null }) => m.subject === c.subject)) &&
            (a.where.username === undefined || m.username === a.where.username) &&
            ((a.where as { kind?: string }).kind === undefined || (m.kind ?? 'person') === (a.where as { kind?: string }).kind) &&
            (a.where.email === undefined || m.email.toLowerCase() === (a.where.email as unknown as { equals: string }).equals) &&
            (a.where.deletedAt === undefined
              ? true
              : a.where.deletedAt !== null && typeof a.where.deletedAt === 'object'
                ? m.deletedAt !== null
                : m.deletedAt === null),
        ) ?? null,
      ),
      update: jest.fn(async (a: { where: { id: string }; data: Partial<Member> }) => {
        const m = members.find((x) => x.id === a.where.id)!;
        Object.assign(m, a.data);
        return m;
      }),
      updateMany: jest.fn(async (a: { where: { id: string; subject: null; deletedAt: null }; data: Partial<Member> }) => {
        const m = members.find((x) => x.id === a.where.id && x.subject === null && x.deletedAt === null);
        if (!m) return { count: 0 };
        Object.assign(m, a.data);
        return { count: 1 };
      }),
      create: jest.fn(async (a: { data: Member }) => {
        members.push({ ...a.data, deletedAt: null });
        return a.data;
      }),
    },
  };
  const organization = {
    findFirst: jest.fn(async () => ({ name: 'Acme <Water>' })),
  };
  const prisma = { ...tx, organization, $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
  const mail = {
    isAvailable: jest.fn(async () => opts.mail !== false),
    send: jest.fn(async (m: { to: string; text: string; html?: string }) => void sent.push(m)),
  };
  const svc = new OrgInviteService(prisma as unknown as PrismaService, mail as unknown as EmailTransport);
  return { svc, invites, members, sent, mail, grants };
}

const login = (over: Partial<KeycloakClaims> = {}): KeycloakClaims => ({
  sub: 'sub-pat',
  preferred_username: 'pat',
  email: 'pat@example.org',
  email_verified: true,
  name: 'Pat',
  ...over,
});

const tokenIn = (text: string): string => /token=([^\s&]+)/.exec(text)![1]!;

describe('sending an invitation', () => {
  it('stores a hash, mails a link at the org address, and keeps one pending per address', async () => {
    const { svc, invites, sent, mail } = setup();
    await svc.invite(ME, ' Pat@Example.org ', 'contributor');
    await svc.invite(ME, 'pat@example.org', 'viewer');
    expect(sent).toHaveLength(2);
    expect(invites.filter((i) => i.state === 'pending')).toHaveLength(1);
    expect(invites[0]!.state).toBe('revoked');
    const token = tokenIn(sent[1]!.text);
    expect(invites[1]!.tokenHash).toBe(hashInviteToken(token));
    expect(JSON.stringify(invites)).not.toContain(token);
    expect(invites[1]!.email).toBe('pat@example.org');
    expect(invites[1]!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(INVITE_TTL_MS);
    expect(sent[1]!.text).toContain('/invite/accept?token=');
    expect(sent[1]!.text).toContain('invited to join Acme <Water>.');
    expect(mail.send.mock.calls[1]![0]!.html).toContain('Acme &lt;Water&gt;');
  });

  it('answers the same for an existing member and sends nothing', async () => {
    const { svc, invites, sent } = setup({
      members: [{ id: 'm', orgId: 'org-a', username: 'pat', email: 'Pat@example.org', subject: 'x', deletedAt: null }],
    });
    await expect(svc.invite(ME, 'pat@example.org', 'viewer')).resolves.toBeUndefined();
    expect(invites).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('fails the same way for every address when e-mail is not set up', async () => {
    const { svc } = setup({ mail: false });
    await expect(svc.invite(ME, 'a@example.org', 'viewer')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('accepting an invitation', () => {
  async function invited(role: 'viewer' | 'admin' = 'viewer') {
    const s = setup();
    await s.svc.invite(ME, 'pat@example.org', role);
    return { ...s, token: tokenIn(s.sent[0]!.text) };
  }

  it('creates a member row with its own id and the invited role, once', async () => {
    const { svc, members, invites, token } = await invited('admin');
    await expect(svc.accept(HOST, login(), token)).resolves.toEqual({ orgSlug: 'acme' });
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ orgId: 'org-a', subject: 'sub-pat', email: 'pat@example.org', username: 'pat@example.org' });
    expect(members[0]!.id).not.toBe('sub-pat');
    expect(invites[0]!.state).toBe('accepted');
    await expect(svc.accept(HOST, login(), token)).rejects.toThrow(INVITE_NOT_VALID);
    expect(members).toHaveLength(1);
  });

  it('claims an imported row: invited role, waiting state cleared, account switched on', async () => {
    const { svc, members, token } = await invited('viewer');
    members.push({ id: 'm-imp', orgId: 'org-a', username: 'pat@example.org', email: 'pat@example.org', subject: null, deletedAt: null, orgRole: 'admin', disabledAt: new Date(1), pendingInviteAt: new Date(1) });
    await expect(svc.accept(HOST, login(), token)).resolves.toEqual({ orgSlug: 'acme' });
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ id: 'm-imp', subject: 'sub-pat', orgRole: 'viewer', disabledAt: null, pendingInviteAt: null });
  });

  it('never hands a service account to an invitation, even when its username is the invited address', async () => {
    const { svc, members, token } = await invited('admin');
    members.push({ id: 'm-svc', orgId: 'org-a', username: 'pat@example.org', email: 'service-1@local.gratisgis', subject: null, deletedAt: null, orgRole: 'viewer', kind: 'service' });
    await expect(svc.accept(HOST, login(), token)).rejects.toThrow(INVITE_NOT_VALID);
    expect(members[0]).toMatchObject({ subject: null, orgRole: 'viewer' });
  });

  it('keeps an account an admin turned off on purpose switched off', async () => {
    const { svc, members, token } = await invited('viewer');
    members.push({ id: 'm-imp', orgId: 'org-a', username: 'pat@example.org', email: 'pat@example.org', subject: null, deletedAt: null, orgRole: 'contributor', disabledAt: new Date(1), pendingInviteAt: null });
    await svc.accept(HOST, login(), token);
    expect(members[0]).toMatchObject({ subject: 'sub-pat', orgRole: 'viewer' });
    expect(members[0]!.disabledAt).toEqual(new Date(1));
  });

  it('still refuses when that live row already belongs to another login', async () => {
    const { svc, members, token } = await invited();
    members.push({ id: 'm-imp', orgId: 'org-a', username: 'pat@example.org', email: 'pat@example.org', subject: 'sub-other', deletedAt: null });
    await expect(svc.accept(HOST, login(), token)).rejects.toThrow(INVITE_NOT_VALID);
    expect(members[0]!.subject).toBe('sub-other');
  });

  it.each([
    ['an unverified e-mail', login({ email_verified: false })],
    ['an e-mail claim that is not verified-true', login({ email_verified: undefined as unknown as boolean })],
    ['another e-mail', login({ email: 'someone@example.org' })],
    ['no e-mail', login({ email: undefined as unknown as string })],
  ])('refuses %s with the one refusal', async (_n, claims) => {
    const { svc, members, token } = await invited();
    await expect(svc.accept(HOST, claims, token)).rejects.toThrow(INVITE_NOT_VALID);
    expect(members).toHaveLength(0);
  });

  it('refuses a wrong token, an expired invitation, another org, and a revoked one alike', async () => {
    const a = await invited();
    await expect(a.svc.accept(HOST, login(), 'not-the-token-not-the-token')).rejects.toBeInstanceOf(BadRequestException);
    a.invites[0]!.expiresAt = new Date(Date.now() - 1);
    await expect(a.svc.accept(HOST, login(), a.token)).rejects.toThrow(INVITE_NOT_VALID);
    const b = await invited();
    await expect(b.svc.accept({ ...HOST, orgId: 'org-b' }, login(), b.token)).rejects.toThrow(INVITE_NOT_VALID);
    const c = await invited();
    c.invites[0]!.state = 'revoked';
    await expect(c.svc.accept(HOST, login(), c.token)).rejects.toThrow(INVITE_NOT_VALID);
  });

  it('brings back a removed member whose row was kept', async () => {
    const { svc, members, token } = await invited();
    members.push({ id: 'm-1', orgId: 'org-a', username: 'pat@example.org', email: 'pat@example.org', subject: null, deletedAt: new Date(1) });
    await svc.accept(HOST, login(), token);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ deletedAt: null, subject: 'sub-pat' });
  });

  it('revives a removed row without its old connections and groups', async () => {
    const { svc, members, token, grants } = await invited();
    members.push({ id: 'm-1', orgId: 'org-a', username: 'pat@example.org', email: 'pat@example.org', subject: null, deletedAt: new Date(1) });
    await svc.accept(HOST, login(), token);
    expect(grants.revoked).toEqual(['m-1']);
    expect(grants.membershipsCleared).toEqual(['m-1']);
  });

  it('does not take over a removed row that belongs to another login', async () => {
    const { svc, members, token } = await invited();
    members.push({ id: 'm-1', orgId: 'org-a', username: 'pat@example.org', email: 'pat@example.org', subject: 'sub-someone-else', deletedAt: new Date(1) });
    await expect(svc.accept(HOST, login(), token)).rejects.toThrow(INVITE_NOT_VALID);
    expect(members[0]).toMatchObject({ subject: 'sub-someone-else' });
    expect(members[0]!.deletedAt).not.toBeNull();
  });

  it('does not create a second row for a login that is already a member', async () => {
    const { svc, members, token } = await invited();
    members.push({ id: 'm-1', orgId: 'org-a', username: 'old', email: 'pat@example.org', subject: 'sub-pat', deletedAt: null });
    await svc.accept(HOST, login(), token);
    expect(members).toHaveLength(1);
  });
});
