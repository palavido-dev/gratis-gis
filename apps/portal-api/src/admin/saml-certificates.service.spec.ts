// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { SamlCertificatesService, refusalReason } from './saml-certificates.service.js';
import type { SamlWatch } from './saml-pin.js';
import { CERT_EC_P256, CERT_RSA_2048, CERT_RSA_2048_ENDED, CERT_RSA_2048_NEXT } from './saml-test-certs.js';

const DAY = 86_400_000;
const ENTITY = 'https://idp.example.org/saml';
const META = `<?xml version="1.0"?><EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${ENTITY}"></EntityDescriptor>`;

jest.mock('./saml-metadata.js', () => {
  const real = jest.requireActual('./saml-metadata.js');
  return { ...real, fetchSamlMetadata: jest.fn(async () => META) };
});
import { fetchSamlMetadata } from './saml-metadata.js';

function build(opts: { stored: string[]; listed: string[] | 'outage' | 'refused' | 'unreachable'; entity?: string; url?: string | null; watch?: Partial<SamlWatch> }) {
  const w: SamlWatch = {
    orgId: 'o', alias: 'campus', entityId: ENTITY, metadataUrl: opts.url === undefined ? 'https://idp.example.org/meta' : opts.url, fetchOkAt: null,
    unreachableSince: null, unreachableMailedAt: null, pending: null, pendingSeenAt: null, pendingMailedAt: null, pendingRemindedAt: null, refusedReason: null, refusedSeenAt: null, refusedMailedAt: null, ...opts.watch,
  };
  const pins = {
    live: jest.fn(async () => [w]),
    withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()),
    get: jest.fn(async () => ({ entityId: ENTITY, preset: 'other' })),
    setWatch: jest.fn(async (_o: string, _a: string, d: Record<string, unknown>) => {
      Object.assign(w, d.pending !== undefined ? { ...d, pending: d.pending } : d);
    }),
  };
  const config = { idpEntityId: ENTITY, signingCertificate: opts.stored.join(',') };
  const kc = {
    readSamlMethod: jest.fn(async () => ({ config })),
    replaceSamlMetadata: jest.fn(async () => ({ undo: async () => true })),
    inspectSamlMetadata: jest.fn(async () => {
      if (opts.listed === 'refused') throw new BadRequestException('weak key');
      if (opts.listed === 'outage') throw new Error('keycloak down');
      return { imported: { signingCertificate: (opts.listed as string[]).join(',') }, entityId: opts.entity ?? ENTITY };
    }),
  };
  const expiry = { set: jest.fn(async () => undefined) };
  const notifications = { notifyMany: jest.fn(async () => 1) };
  const prisma = { user: { findMany: jest.fn(async () => [{ id: 'admin1' }]) } };
  const audit = { record: jest.fn(async () => undefined) };
  const svc = new SamlCertificatesService(pins as never, kc as never, expiry as never, notifications as never, prisma as never, { shouldRun: () => true } as never, audit as never);
  return { svc, w, pins, kc, expiry, notifications, audit };
}

describe('SamlCertificatesService', () => {
  beforeEach(() => {
    (fetchSamlMetadata as jest.Mock).mockImplementation(async () => META);
  });

  it('keeps the last valid day of the held certificates as the notice date', async () => {
    const { svc, expiry } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048] });
    await svc.run();
    expect(expiry.set).toHaveBeenCalledWith('o', 'campus', 'cert', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
  });

  it('says nothing when the metadata lists what is held', async () => {
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048] });
    expect(await svc.run()).toEqual([]);
    expect(notifications.notifyMany).not.toHaveBeenCalled();
    expect(w.fetchOkAt).not.toBeNull();
  });

  it('mails both fingerprints for a new certificate, changes nothing, and mails once', async () => {
    const t0 = new Date();
    const { svc, notifications, kc, w } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048, CERT_EC_P256] });
    expect(await svc.run(t0)).toEqual(['campus:new']);
    expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
    const payload = (notifications.notifyMany.mock.calls[0] as unknown[])[2] as { fresh: unknown[]; certStep: string };
    expect(payload.certStep).toBe('new');
    expect(payload.fresh).toHaveLength(1);
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
    expect(w.pending?.fresh).toHaveLength(1);
    // The next day: same change, no second mail.
    expect(await svc.run(new Date(t0.getTime() + DAY))).toEqual([]);
    expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
  });

  it('sends one reminder at 7 days, and no more', async () => {
    const t0 = new Date();
    const { svc, notifications } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048, CERT_EC_P256] });
    await svc.run(t0);
    expect(await svc.run(new Date(t0.getTime() + 6 * DAY))).toEqual([]);
    expect(await svc.run(new Date(t0.getTime() + 7 * DAY))).toEqual(['campus:new-reminder']);
    expect(await svc.run(new Date(t0.getTime() + 8 * DAY))).toEqual([]);
    expect(notifications.notifyMany).toHaveBeenCalledTimes(2);
  });

  it('retries a mail that was not queued the next day', async () => {
    const t0 = new Date();
    const { svc, notifications } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048, CERT_EC_P256] });
    notifications.notifyMany.mockResolvedValueOnce(0);
    await svc.run(t0);
    await svc.run(new Date(t0.getTime() + DAY));
    expect(notifications.notifyMany).toHaveBeenCalledTimes(2);
  });

  it('stays quiet when the provider drops an old certificate while a held one is still listed (a normal rotation)', async () => {
    const { svc, notifications, kc, w } = build({ stored: [CERT_RSA_2048, CERT_EC_P256], listed: [CERT_EC_P256] });
    expect(await svc.run()).toEqual([]);
    expect(notifications.notifyMany).not.toHaveBeenCalled();
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
    // The page can offer "Stop trusting it" for the dropped one, and no reminder follows later.
    expect(w.pending?.gone).toHaveLength(1);
    expect(w.pending?.fresh).toEqual([]);
    expect(await svc.run(new Date(Date.now() + 10 * DAY))).toEqual([]);
    expect(notifications.notifyMany).not.toHaveBeenCalled();
  });

  it('marks a change as mailed only after the mail was queued, so a failed or interrupted mail goes again', async () => {
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048, CERT_EC_P256] });
    notifications.notifyMany.mockResolvedValueOnce(0);
    await svc.run();
    expect(w.pendingMailedAt).toBeNull();
    await svc.run();
    expect(notifications.notifyMany).toHaveBeenCalledTimes(2);
    expect(w.pendingMailedAt).not.toBeNull();
  });

  it('does not count a sign-in server outage as the provider being silent', async () => {
    const { svc, w } = build({ stored: [CERT_RSA_2048], listed: 'outage' });
    expect(await svc.run()).toEqual([]);
    expect(w.unreachableSince).toBeNull();
  });

  it('flags a different provider ID and never offers to trust it here', async () => {
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048], entity: 'https://evil.example/saml' });
    expect(await svc.run()).toEqual(['campus:entity']);
    expect(((notifications.notifyMany.mock.calls[0] as unknown[])[2] as { certStep: string }).certStep).toBe('entity');
    expect(w.pending?.entityChanged).toBe(true);
  });

  it('warns once when the address has not answered for 7 days, and recovers quietly', async () => {
    const t0 = new Date();
    (fetchSamlMetadata as jest.Mock).mockRejectedValue(new Error('down'));
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: 'unreachable' });
    expect(await svc.run(t0)).toEqual([]);
    expect(await svc.run(new Date(t0.getTime() + 6 * DAY))).toEqual([]);
    expect(await svc.run(new Date(t0.getTime() + 7 * DAY))).toEqual(['campus:unreachable']);
    expect(await svc.run(new Date(t0.getTime() + 9 * DAY))).toEqual([]);
    expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
    expect(w.unreachableSince).not.toBeNull();
  });

  it('shows the next certificate a provider lists early, with its start date, and mails it', async () => {
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048, CERT_RSA_2048_NEXT] });
    expect(await svc.run()).toEqual(['campus:new']);
    expect(w.pending?.fresh[0]?.notBefore?.slice(0, 10)).toBe('2099-01-01');
    expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
  });

  it('counts metadata the checks refuse as an answer, never as silence', async () => {
    const t0 = new Date();
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: 'refused' });
    await svc.run(t0);
    await svc.run(new Date(t0.getTime() + 8 * DAY));
    expect(w.unreachableSince).toBeNull();
    expect(w.fetchOkAt).not.toBeNull();
    // It is written down for the page and mailed once, not every day.
    expect(w.refusedReason).toBe('weak key');
    expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
    expect(notifications.notifyMany).toHaveBeenCalledWith(['admin1'], 'sign_in_address', expect.objectContaining({ certStep: 'refused', reason: 'weak key' }));
    expect(w.refusedMailedAt).not.toBeNull();
  });

  it('leaves the state alone and sends nothing when the sign-in server fails (not the provider\'s fault)', async () => {
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: 'outage' });
    await svc.run(new Date());
    expect(w.refusedReason).toBeNull();
    expect(notifications.notifyMany).not.toHaveBeenCalled();
  });

  it('stores only plain, short, markup-free text as the reason', () => {
    expect(refusalReason('weak key')).toBe('weak key');
    expect(refusalReason('has <b>markup</b>')).toBe("The metadata did not pass the portal's checks.");
    expect(refusalReason('x'.repeat(301))).toBe("The metadata did not pass the portal's checks.");
    expect(refusalReason('line\nbreak')).toBe("The metadata did not pass the portal's checks.");
  });

  it('mails a refused read again only when the reason changes, and clears it when the metadata is fine', async () => {
    const t0 = new Date();
    const { svc, notifications, w } = build({ stored: [CERT_RSA_2048], listed: 'refused' });
    await svc.run(t0);
    await svc.run(new Date(t0.getTime() + DAY));
    expect(notifications.notifyMany).toHaveBeenCalledTimes(1);
    w.refusedReason = 'a different reason';
    await svc.run(new Date(t0.getTime() + 2 * DAY));
    expect(notifications.notifyMany).toHaveBeenCalledTimes(2);
    const ok = build({ stored: [CERT_RSA_2048], listed: [CERT_RSA_2048], watch: { refusedReason: 'old', refusedSeenAt: t0, refusedMailedAt: t0 } });
    await ok.svc.run(t0);
    expect(ok.w.refusedReason).toBeNull();
  });

  it('skips the fetch for a method added from a file', async () => {
    const { svc, kc, expiry } = build({ stored: [CERT_RSA_2048], listed: [CERT_EC_P256], url: null });
    await svc.run();
    expect(kc.inspectSamlMetadata).not.toHaveBeenCalled();
    expect(expiry.set).toHaveBeenCalled();
  });

  it('drops an ended certificate when a valid one remains, with an audit row', async () => {
    const { svc, kc, audit } = build({ stored: [CERT_RSA_2048_ENDED, CERT_RSA_2048], listed: [CERT_RSA_2048], url: null });
    expect(await svc.run()).toEqual(['campus:dropped-expired']);
    expect(kc.replaceSamlMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ certificatesOnly: { expected: `${CERT_RSA_2048_ENDED},${CERT_RSA_2048}`, next: CERT_RSA_2048 } }),
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ op: 'drop-expired-certificates' }) }));
  });

  it('never drops the only certificate, even when it has ended', async () => {
    const { svc, kc } = build({ stored: [CERT_RSA_2048_ENDED], listed: [CERT_RSA_2048_ENDED], url: null });
    await svc.run();
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });
});
