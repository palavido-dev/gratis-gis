// SPDX-License-Identifier: AGPL-3.0-or-later
import { resetOrgLinksForTests, orgBaseUrlForOrgId } from '../common/org-links.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { OrgFinderController } from './org-finder.controller.js';
import { OrgFinderService } from './org-finder.service.js';

const saved = { ...process.env };
beforeEach(() => {
  process.env.GRATIS_TENANCY = 'multi';
  process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
  resetTenancyModeForTests();
  resetOrgLinksForTests();
});
afterAll(() => {
  process.env = saved;
  resetTenancyModeForTests();
});

const tick = () => new Promise((r) => setTimeout(r, 20));

function build(users: Array<{ org: { slug: string; name: string } }>, mailOn = true) {
  const send = jest.fn(async () => undefined);
  const findMany = jest.fn(async () => users);
  const service = new OrgFinderService(
    { user: { findMany } } as never,
    { isAvailable: async () => mailOn, send } as never,
  );
  return { service, send, findMany };
}

describe('organization finder', () => {
  it('answers the same way for an address with accounts and one without', () => {
    const a = build([{ org: { slug: 'acme', name: 'Acme' } }]);
    const b = build([]);
    expect(new OrgFinderController(a.service).find({ email: 'x@example.org' })).toEqual({
      ok: true,
    });
    expect(new OrgFinderController(b.service).find({ email: 'y@example.org' })).toEqual({
      ok: true,
    });
  });

  it('mails each org address once, on that org own address', async () => {
    const { service, send } = build([
      { org: { slug: 'acme', name: 'Acme' } },
      { org: { slug: 'acme', name: 'Acme' } },
      { org: { slug: 'globex', name: 'Globex <b>' } },
    ]);
    service.request('Someone@Example.org');
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    const mail = (send.mock.calls[0] as unknown as [{ to: string; text: string; html: string }])[0];
    expect(mail.to).toBe('Someone@Example.org');
    expect(mail.text.match(/https:\/\/acme\.cloud\.test/g)).toHaveLength(1);
    expect(mail.text).toContain('https://globex.cloud.test');
    expect(mail.html).not.toContain('<b>');
  });

  it('sends nothing when the address has no account or mail is off', async () => {
    const none = build([]);
    none.service.request('nobody@example.org');
    const off = build([{ org: { slug: 'acme', name: 'Acme' } }], false);
    off.service.request('x@example.org');
    await tick();
    expect(none.send).not.toHaveBeenCalled();
    expect(off.send).not.toHaveBeenCalled();
  });

  it('looks an address up once per cooldown, matched or not', async () => {
    const { service, findMany } = build([{ org: { slug: 'acme', name: 'Acme' } }]);
    service.request('Same@Example.org');
    service.request(' same@example.org ');
    await tick();
    expect(findMany).toHaveBeenCalledTimes(1);
    service.request('other@example.org');
    await tick();
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('is not there on an install with one organization', () => {
    delete process.env.CLOUD_BASE_DOMAIN;
    const { service } = build([]);
    expect(() => new OrgFinderController(service).find({ email: 'x@example.org' })).toThrow();
  });
});

describe('links for work that is not serving a request', () => {
  it('looks the org up once and uses its own address', async () => {
    const findFirst = jest.fn(async () => ({ slug: 'acme' }));
    const prisma = { organization: { findFirst } } as never;
    expect(await orgBaseUrlForOrgId(prisma, 'org-1')).toBe('https://acme.cloud.test');
    expect(await orgBaseUrlForOrgId(prisma, 'org-1')).toBe('https://acme.cloud.test');
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('uses the configured URL when addresses are not routed', async () => {
    delete process.env.CLOUD_BASE_DOMAIN;
    process.env.PORTAL_BASE_URL = 'https://portal.example.org/';
    const findFirst = jest.fn();
    expect(await orgBaseUrlForOrgId({ organization: { findFirst } } as never, 'org-1')).toBe(
      'https://portal.example.org',
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
