// SPDX-License-Identifier: AGPL-3.0-or-later
import { isPlainHttp, redirectAddress, signInAddressOf } from './sign-in-address';

// The shape portal-api's portal-info route really returns: the address is under auth, not at the top level.
const realInfo = { auth: { type: 'oidc', issuer: 'https://auth.example.org/realms/gratis-gis', providerOnly: null, providerOnlyName: null } };

describe('sign-in address', () => {
  it('reads the address from auth.issuer of the real portal-info document', () => {
    expect(signInAddressOf(realInfo as never)).toBe('https://auth.example.org/realms/gratis-gis');
    expect(redirectAddress(signInAddressOf(realInfo as never), 'microsoft')).toBe('https://auth.example.org/realms/gratis-gis/broker/microsoft/endpoint');
  });
  it('is empty, never a half address, when the document has no usable address', () => {
    // The released page read `info.issuer`, which the document does not have.
    expect(signInAddressOf({ issuer: 'https://auth.example.org/realms/x' } as never)).toBe('');
    expect(signInAddressOf(null)).toBe('');
    expect(signInAddressOf({ auth: { issuer: '' } } as never)).toBe('');
    expect(signInAddressOf({ auth: { issuer: '/realms/x' } } as never)).toBe('');
    expect(signInAddressOf({ auth: { issuer: 'ftp://x.example.org/realms/x' } } as never)).toBe('');
    expect(redirectAddress('', 'microsoft')).toBeNull();
  });
  it('drops a trailing slash and keeps a plain http address, which the page notes', () => {
    expect(signInAddressOf({ auth: { issuer: 'http://auth.lan:8080/realms/r/' } } as never)).toBe('http://auth.lan:8080/realms/r');
    expect(isPlainHttp('http://auth.lan:8080/realms/r')).toBe(true);
    expect(isPlainHttp('https://auth.example.org/realms/r')).toBe(false);
  });
});
