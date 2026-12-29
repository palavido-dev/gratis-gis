// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveAddress } from './notifications.service.js';

describe('resolveAddress', () => {
  it('uses a real address', () => {
    expect(resolveAddress('email', { email: 'ana@example.test' })).toBe('ana@example.test');
  });

  it('gives no address for the placeholder an account without an email carries', () => {
    expect(resolveAddress('email', { email: 'ana@palavido.org@local.gratisgis' })).toBeNull();
    expect(resolveAddress('email', { email: 'DEMO@LOCAL.GRATISGIS' })).toBeNull();
  });

  it('gives no address for an empty or malformed one, and none for other channels', () => {
    expect(resolveAddress('email', { email: '' })).toBeNull();
    expect(resolveAddress('email', { email: 'not-an-address' })).toBeNull();
    expect(resolveAddress('webhook' as never, { email: 'ana@example.test' })).toBeNull();
  });
});
