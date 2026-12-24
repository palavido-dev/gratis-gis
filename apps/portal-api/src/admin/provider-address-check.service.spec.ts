// SPDX-License-Identifier: AGPL-3.0-or-later
import { answerFor, ProviderAddressCheckService, UNKNOWN_NOTICE_AFTER } from './provider-address-check.service.js';

const pub = async () => ['203.0.113.10'];
const priv = async () => ['10.0.0.5'];
const down = async () => {
  throw new Error('SERVFAIL');
};

function make(onlyWayIn = false) {
  const keycloak = {
    isConfigured: () => true,
    listProviderAddresses: jest.fn(async () => [
      { alias: 'corp', enabled: true, urls: ['https://login.example.org/auth', 'https://login.example.org/token'] },
    ]),
    disableIdentityProvider: jest.fn(async () => undefined),
  };
  const prisma = {
    organization: {
      findFirst: jest.fn(async (args: { where?: { signInProviderOnly?: string } }) =>
        args.where?.signInProviderOnly ? (onlyWayIn ? { id: 'o1' } : null) : { id: 'o1' },
      ),
    },
  };
  const audit = { record: jest.fn(async () => undefined) };
  const svc = new ProviderAddressCheckService(keycloak as never, { shouldRun: () => true } as never, prisma as never, audit as never);
  return { svc, keycloak, audit };
}

describe('answerFor', () => {
  it('tells public, private and no answer apart', async () => {
    expect(await answerFor('login.example.org', pub)).toBe('public');
    expect(await answerFor('login.example.org', priv)).toBe('private');
    expect(await answerFor('login.example.org', down)).toBe('unknown');
    expect(await answerFor('login.example.org', async () => [])).toBe('unknown');
    expect(await answerFor('10.1.2.3', down)).toBe('private');
  });
  it('counts one private answer beside public ones as private', async () => {
    expect(await answerFor('x.example.org', async () => ['203.0.113.1', '192.168.1.5'])).toBe('private');
  });
});

describe('ProviderAddressCheckService', () => {
  it('never turns off a single-organization install, only reports', async () => {
    const { svc, keycloak, audit } = make();
    for (let i = 0; i < 5; i++) await svc.check(priv, false);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });
  it('hosted: turns off after two matching private answers in a row', async () => {
    const { svc, keycloak } = make();
    expect(await svc.check(priv, true)).toEqual([]);
    expect(await svc.check(priv, true)).toEqual(['corp']);
    expect(keycloak.disableIdentityProvider).toHaveBeenCalledWith('corp');
  });
  it('hosted: a public answer between resets the count', async () => {
    const { svc, keycloak } = make();
    await svc.check(priv, true);
    await svc.check(pub, true);
    await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
  });
  it('hosted: leaves an organization\'s only way in on and reports it', async () => {
    const { svc, keycloak, audit } = make(true);
    await svc.check(priv, true);
    await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalled();
  });
  it('no answer never changes anything, and is mentioned once after three days', async () => {
    const { svc, keycloak, audit } = make();
    for (let i = 0; i < UNKNOWN_NOTICE_AFTER + 5; i++) await svc.check(down, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });
  it('a no-answer run does not reset a private count', async () => {
    const { svc, keycloak } = make();
    await svc.check(priv, true);
    await svc.check(down, true);
    expect(keycloak.disableIdentityProvider).not.toHaveBeenCalled();
    await svc.check(priv, true);
    expect(keycloak.disableIdentityProvider).toHaveBeenCalled();
  });
});
