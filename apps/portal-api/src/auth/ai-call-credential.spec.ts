// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  looksLikeAiCallCredential,
  signAiCallCredential,
  verifyAiCallCredential,
} from './ai-call-credential.js';
import { signMcpCallCredential, verifyMcpCallCredential } from './mcp-call-credential.js';

const KEY = Buffer.alloc(32, 7);
const claims = { uid: 'u1', org: 'o1', host: 'a.example.org', tid: 't1', exp: Date.now() + 10_000 };

describe('ai call credential', () => {
  it('round-trips and names person, org, address and turn', () => {
    const t = signAiCallCredential(claims, KEY);
    expect(looksLikeAiCallCredential(t)).toBe(true);
    expect(verifyAiCallCredential(t, KEY)).toEqual(claims);
  });

  it('rejects a wrong key, a changed body, an expired one and junk', () => {
    const t = signAiCallCredential(claims, KEY);
    expect(verifyAiCallCredential(t, Buffer.alloc(32, 8))).toBeNull();
    const sig = t.split('.')[2]!;
    const forged = Buffer.from(JSON.stringify({ ...claims, org: 'o2' })).toString('base64url');
    expect(verifyAiCallCredential(`ggai.${forged}.${sig}`, KEY)).toBeNull();
    expect(verifyAiCallCredential(signAiCallCredential({ ...claims, exp: 1 }, KEY), KEY)).toBeNull();
    expect(verifyAiCallCredential('ggai.x.y', KEY)).toBeNull();
    expect(verifyAiCallCredential(undefined, KEY)).toBeNull();
  });

  it('never verifies as the connector credential, nor the reverse, even with the same key', () => {
    const ai = signAiCallCredential(claims, KEY);
    const mcp = signMcpCallCredential({ cap: 'read', gid: 'g', uid: 'u1', org: 'o1', exp: claims.exp }, KEY);
    expect(verifyMcpCallCredential(ai, KEY)).toBeNull();
    expect(verifyAiCallCredential(mcp, KEY)).toBeNull();
    // Same body and signature moved under the other prefix still fails: the MAC domains differ.
    const [, body, sig] = ai.split('.');
    expect(verifyMcpCallCredential(`ggmcp.${body}.${sig}`, KEY)).toBeNull();
    const [, mbody, msig] = mcp.split('.');
    expect(verifyAiCallCredential(`ggai.${mbody}.${msig}`, KEY)).toBeNull();
  });
});
