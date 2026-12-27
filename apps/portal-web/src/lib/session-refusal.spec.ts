// SPDX-License-Identifier: AGPL-3.0-or-later
import { refusalPath } from './session-refusal';

describe('refusalPath', () => {
  it('sends a provider-required refusal to the page with the provider', () => {
    expect(refusalPath({ code: 'provider_required', provider: 'entra' })).toBe('/session-refused?code=provider_required&provider=entra');
  });
  it.each(['account_disabled', 'account_deleted', 'org_unavailable', 'not_attached', 'emergency_address'])('knows %s', (code) => {
    expect(refusalPath({ code })).toBe(`/session-refused?code=${code}`);
  });
  it('drops a provider that is not a plain alias', () => {
    expect(refusalPath({ code: 'provider_required', provider: '../x?y' })).toBe('/session-refused?code=provider_required');
  });
  it('leaves every other answer alone', () => {
    expect(refusalPath({ code: 'org_mismatch' })).toBeNull();
    expect(refusalPath({ message: 'Invalid token.' })).toBeNull();
    expect(refusalPath(null)).toBeNull();
  });
});
