// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseScriptNets, peerInScriptNet, scriptNetGuard } from './script-net-guard.js';

function run(peer: string, url: string, headers: Record<string, string> = {}, cidr?: string) {
  const req = { socket: { remoteAddress: peer }, originalUrl: url, url, headers: { ...headers } } as never;
  const sent: { status?: number } = {};
  const res = {
    status(n: number) {
      sent.status = n;
      return this;
    },
    json() {
      return this;
    },
  } as never;
  let nexted = false;
  scriptNetGuard(cidr ?? '172.19.0.10/32')(req, res, () => {
    nexted = true;
  });
  return { nexted, sent, headers: (req as { headers: Record<string, string> }).headers };
}

describe('script network guard', () => {
  it('matches only addresses inside the range', () => {
    const nets = parseScriptNets('172.19.0.0/16');
    expect(peerInScriptNet('172.19.128.5', nets)).toBe(true);
    expect(peerInScriptNet('::ffff:172.19.0.10', nets)).toBe(true);
    expect(peerInScriptNet('172.20.0.5', nets)).toBe(false);
    expect(peerInScriptNet(undefined, nets)).toBe(false);
  });

  it('hides operator, internal and metrics routes from the script network', () => {
    for (const url of ['/api/operator/orgs', '/api/internal/tls-ask?domain=x', '/metrics', '/API//Operator/x', '/api/%6Fperator/x']) {
      const r = run('172.19.0.10', url);
      expect(r.nexted).toBe(false);
      expect(r.sent.status).toBe(404);
    }
  });

  it('replaces a forwarded address from the script network with the connection address', () => {
    const r = run('172.19.0.10', '/api/items', { 'x-forwarded-for': '9.9.9.9' });
    expect(r.nexted).toBe(true);
    expect(r.headers['x-forwarded-for']).toBe('172.19.0.10');
  });

  it('matches nothing when the range is not set, and leaves other callers alone', () => {
    const edge = run('172.18.0.4', '/api/operator/orgs', { 'x-forwarded-for': '9.9.9.9' });
    expect(edge.nexted).toBe(true);
    expect(edge.headers['x-forwarded-for']).toBe('9.9.9.9');
    const off = run('172.19.0.10', '/api/operator/orgs', {}, 'none');
    expect(off.nexted).toBe(true);
  });
});
