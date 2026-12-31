// SPDX-License-Identifier: AGPL-3.0-or-later
import { PrismaProviderCheckStore } from './provider-check.service.js';

/** findFirst drops an undefined filter and returns any row, so empty ids must never reach it. */
describe('PrismaProviderCheckStore lookups', () => {
  function make() {
    const findToken = jest.fn(async () => ({ userId: 'someone-else' }));
    const findSecret = jest.fn(async () => ({ ciphertext: 'x', iv: 'y' }));
    const prisma = { providerToken: { findFirst: findToken }, providerCheckSecret: { findFirst: findSecret } };
    return { store: new PrismaProviderCheckStore(prisma as never), findToken, findSecret };
  }

  it('returns null without querying when the user id is missing or empty', async () => {
    const { store, findToken } = make();
    expect(await store.getToken('')).toBeNull();
    expect(await store.getToken(undefined as unknown as string)).toBeNull();
    expect(findToken).not.toHaveBeenCalled();
    expect(await store.getToken('u1')).not.toBeNull();
    expect(findToken).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  });

  it('returns null without querying when the org or alias is missing or empty', async () => {
    const { store, findSecret } = make();
    expect(await store.getSecret('', 'entra')).toBeNull();
    expect(await store.getSecret('o1', '')).toBeNull();
    expect(await store.getSecret(undefined as unknown as string, 'entra')).toBeNull();
    expect(findSecret).not.toHaveBeenCalled();
    expect(await store.getSecret('o1', 'entra')).not.toBeNull();
  });
});
