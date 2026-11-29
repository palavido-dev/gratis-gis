// SPDX-License-Identifier: AGPL-3.0-or-later
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { SAMPLE_PAYLOADS } from './sample-payloads.js';
import { NotificationsWorker } from './notifications.worker.js';
import { renderNotification } from './templates.js';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  resetTenancyModeForTests();
});

/** A type whose mail holds a link on the base URL. */
function linkType(): string {
  for (const type of Object.keys(SAMPLE_PAYLOADS)) {
    const r = renderNotification(type as never, SAMPLE_PAYLOADS[type as never], {
      orgLabel: 'X',
      baseUrl: 'https://MARK.example',
    });
    if (r && /https:\/\/MARK\.example(?![\w.-])/.test(r.text)) return type;
  }
  throw new Error('no notification type writes a link');
}

async function mailFor(orgSlug: string): Promise<string> {
  const type = linkType();
  const sent: string[] = [];
  const prisma = {
    notification: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({
        id: 'n1',
        userId: 'u1',
        type,
        channel: 'email',
        address: 'x@example.org',
        payload: SAMPLE_PAYLOADS[type as never],
        attempts: 0,
        scheduledAt: new Date(),
      }),
      update: async () => ({}),
    },
    user: {
      findUnique: async () => ({ orgId: 'o1', org: { slug: orgSlug } }),
    },
  };
  const worker = new NotificationsWorker(
    prisma as never,
    { send: async (m: { text: string; html: string }) => void sent.push(m.text + m.html) } as never,
    { get: (k: string) => (k === 'PORTAL_BASE_URL' ? 'https://one.example' : undefined) } as never,
    { renderOverride: async () => null } as never,
    { shouldRun: () => true } as never,
  );
  await (worker as unknown as { processOne(id: string): Promise<void> }).processOne('n1');
  return sent.join('\n');
}

describe('links in a notification email', () => {
  it('point at the recipient org own address when addresses are routed', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
    const acme = await mailFor('acme');
    expect(acme).toContain('https://acme.cloud.test');
    expect(acme).not.toContain('globex.cloud.test');
    expect(acme).not.toContain('one.example');
    const globex = await mailFor('globex');
    expect(globex).toContain('https://globex.cloud.test');
    expect(globex).not.toContain('acme.cloud.test');
  });

  it('keep using the one configured URL otherwise', async () => {
    resetTenancyModeForTests();
    delete process.env.CLOUD_BASE_DOMAIN;
    const mail = await mailFor('acme');
    expect(mail).toContain('https://one.example');
    expect(mail).not.toContain('cloud.test');
  });
});
