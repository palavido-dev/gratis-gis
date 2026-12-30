// SPDX-License-Identifier: AGPL-3.0-or-later
import { idpThemeKind, THEME_KIND_KEY } from './microsoft-tenant';

describe('idpThemeKind', () => {
  it('recognises Microsoft by its sign-in host', () => {
    expect(idpThemeKind('https://login.microsoftonline.com/0f0f0f0f-0000-0000-0000-000000000000/oauth2/v2.0/authorize')).toBe('microsoft');
    expect(idpThemeKind('https://LOGIN.microsoftonline.com/tenant/oauth2/v2.0/authorize')).toBe('microsoft');
  });
  it('recognises Google by its sign-in host', () => {
    expect(idpThemeKind('https://accounts.google.com/o/oauth2/v2/auth')).toBe('google');
  });
  it('gives no kind to anything else, whatever its path or the name an admin typed', () => {
    expect(idpThemeKind('https://idp.example.org/login.microsoftonline.com/authorize')).toBeNull();
    expect(idpThemeKind('https://login.microsoftonline.com.evil.example/authorize')).toBeNull();
    expect(idpThemeKind('https://acme.okta.com/oauth2/v1/authorize')).toBeNull();
    expect(idpThemeKind('not a url')).toBeNull();
    expect(idpThemeKind(undefined)).toBeNull();
  });
  it('uses the setting name the login theme reads', () => {
    expect(THEME_KIND_KEY).toBe('kcTheme-kind');
  });
});
