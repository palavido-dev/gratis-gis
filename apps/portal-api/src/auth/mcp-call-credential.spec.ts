// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  looksLikeMcpAccessToken,
  looksLikeMcpCallCredential,
  signMcpCallCredential,
  verifyMcpCallCredential,
} from './mcp-call-credential.js';

const KEY = Buffer.alloc(32, 7);
const claims = { cap: 'read' as const, gid: 'g1', uid: 'u1', org: 'o1', exp: Date.now() + 10_000 };

describe('assistant call credential', () => {
  it('round-trips and names grant, person and org', () => {
    const t = signMcpCallCredential(claims, KEY);
    expect(looksLikeMcpCallCredential(t)).toBe(true);
    expect(verifyMcpCallCredential(t, KEY)).toEqual(claims);
  });
  it('rejects a wrong key, a changed body, an expired one and junk', () => {
    const t = signMcpCallCredential(claims, KEY);
    expect(verifyMcpCallCredential(t, Buffer.alloc(32, 8))).toBeNull();
    const [head, sig] = t.split('.').slice(1);
    const forged = Buffer.from(JSON.stringify({ ...claims, uid: 'u2' })).toString('base64url');
    expect(verifyMcpCallCredential(`ggmcp.${forged}.${sig}`, KEY)).toBeNull();
    expect(head).toBeTruthy();
    expect(verifyMcpCallCredential(signMcpCallCredential({ ...claims, exp: 1 }, KEY), KEY)).toBeNull();
    expect(verifyMcpCallCredential('ggmcp.x.y', KEY)).toBeNull();
    expect(verifyMcpCallCredential(undefined, KEY)).toBeNull();
  });
  it('tells the two assistant tokens apart from each other and from other keys', () => {
    expect(looksLikeMcpAccessToken('ggo_' + 'a'.repeat(43))).toBe(true);
    expect(looksLikeMcpAccessToken('ggo_short')).toBe(false);
    expect(looksLikeMcpAccessToken('ggk_' + 'a'.repeat(43))).toBe(false);
    expect(looksLikeMcpCallCredential('ggo_' + 'a'.repeat(43))).toBe(false);
  });
});
