// SPDX-License-Identifier: AGPL-3.0-or-later
import { renderNotification } from './templates.js';

const ctx = { orgLabel: 'Acme', baseUrl: 'https://a.example' };
const render = (payload: Record<string, unknown>) =>
  renderNotification('assistant_connected' as never, { connectedAt: '2026-12-09T12:00:00Z', scopes: 'read', ...payload }, ctx)!;

describe('assistant_connected mail', () => {
  it('names an assistant the portal recognizes plainly', () => {
    const r = render({ clientName: 'Claude', verified: true });
    expect(r.subject).toBe('Claude was connected to your account on Acme');
  });

  it('says an unrecognized assistant chose its own name, so it never reads as the portal speaking', () => {
    const r = render({ clientName: 'Security alert: visit evil.example', verified: false });
    expect(r.subject).toContain('An assistant calling itself "Security alert: visit evil.example"');
    expect(r.text).toContain('An assistant calling itself');
    expect(r.html).toContain('An assistant calling itself');
  });
});
