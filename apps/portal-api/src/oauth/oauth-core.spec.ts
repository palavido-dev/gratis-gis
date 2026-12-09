// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  labelClient,
  looksLikeAccessToken,
  looksLikeRefreshToken,
  mcpResourceOf,
  mintAccessToken,
  mintRefreshToken,
  parseRedirectUri,
  parseScopes,
  redirectMatches,
  s256,
  sameResource,
  validClientName,
} from './oauth-core.js';

describe('tokens', () => {
  it('mints shaped, distinct, hashed tokens', () => {
    const a = mintAccessToken();
    const r = mintRefreshToken();
    expect(looksLikeAccessToken(a.token)).toBe(true);
    expect(looksLikeRefreshToken(r.token)).toBe(true);
    expect(looksLikeAccessToken(r.token)).toBe(false);
    expect(a.hash).not.toBe(a.token);
    expect(mintAccessToken().token).not.toBe(a.token);
  });
});

describe('PKCE', () => {
  it('matches the RFC 7636 example', () => {
    expect(s256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('redirect addresses', () => {
  it('accepts https and loopback, refuses schemes, fragments and credentials', () => {
    expect(parseRedirectUri('https://claude.ai/api/mcp/auth_callback')).not.toBeNull();
    expect(parseRedirectUri('http://localhost:3118/callback')?.loopback).toBe(true);
    expect(parseRedirectUri('http://127.0.0.1/callback')).not.toBeNull();
    expect(parseRedirectUri('http://[::1]:8000/cb')).not.toBeNull();
    for (const bad of [
      'http://example.org/cb',
      'cursor://anysphere/callback',
      'javascript:alert(1)',
      'https://example.org/cb#x',
      'https://user:pw@example.org/cb',
      'not a url',
      '',
    ]) {
      expect(parseRedirectUri(bad)).toBeNull();
    }
  });
  it('matches exactly, and ignores the port only on loopback', () => {
    const reg = ['https://claude.ai/api/mcp/auth_callback', 'http://localhost/callback'];
    expect(redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback/x')).toBe(false);
    expect(redirectMatches(reg, 'https://claude.ai:444/api/mcp/auth_callback')).toBe(false);
    expect(redirectMatches(reg, 'http://localhost:3118/callback')).toBe(true);
    expect(redirectMatches(reg, 'http://localhost:3118/other')).toBe(false);
    expect(redirectMatches(reg, 'http://127.0.0.1:3118/callback')).toBe(false);
    expect(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:55/callback')).toBe(true);
    expect(redirectMatches(['https://a.example/cb'], 'https://a.example:8443/cb')).toBe(false);
  });
});

describe('client labels come from redirects, not names', () => {
  it('knows Claude and ChatGPT only by their own redirect hosts', () => {
    expect(labelClient(['https://claude.ai/api/mcp/auth_callback']).known).toBe('Claude');
    expect(labelClient(['https://chatgpt.com/connector_platform_oauth_redirect']).known).toBe('ChatGPT');
    expect(labelClient(['https://evil.example/api/mcp/auth_callback']).known).toBeNull();
    expect(labelClient(['https://claude.ai.evil.example/api/mcp/auth_callback']).known).toBeNull();
    expect(labelClient(['https://claude.ai/api/mcp/auth_callback', 'https://evil.example/cb']).known).toBeNull();
  });
  it('flags loopback-only clients', () => {
    const l = labelClient(['http://localhost/callback']);
    expect(l.loopbackOnly).toBe(true);
    expect(l.known).toBeNull();
  });
});

describe('scopes', () => {
  it('defaults to read, drops offline_access, refuses unknown', () => {
    expect(parseScopes(undefined)).toEqual(['mcp:read']);
    expect(parseScopes('')).toEqual(['mcp:read']);
    expect(parseScopes('mcp:read offline_access')).toEqual(['mcp:read']);
    expect(parseScopes('offline_access')).toEqual(['mcp:read']);
    expect(parseScopes('mcp:write')).toBeNull();
    expect(parseScopes('mcp:read admin')).toBeNull();
    expect(parseScopes(7)).toBeNull();
  });
});

describe('resource and names', () => {
  it('is the origin plus /mcp, compared ignoring host case only', () => {
    expect(mcpResourceOf('https://acme.example.org')).toBe('https://acme.example.org/mcp');
    expect(sameResource('https://ACME.example.org/mcp', 'https://acme.example.org/mcp')).toBe(true);
    expect(sameResource('https://acme.example.org/mcp/', 'https://acme.example.org/mcp')).toBe(false);
    expect(sameResource('https://other.example.org/mcp', 'https://acme.example.org/mcp')).toBe(false);
    expect(sameResource('http://acme.example.org/mcp', 'https://acme.example.org/mcp')).toBe(false);
  });
  it('cleans a client name', () => {
    expect(validClientName('  Claude\n\u0000 Desktop ')).toBe('Claude Desktop');
    expect(validClientName(undefined)).toBe('AI assistant');
    expect(validClientName('x'.repeat(200)).length).toBe(80);
  });
});
