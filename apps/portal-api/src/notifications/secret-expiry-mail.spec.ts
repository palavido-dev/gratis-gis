// SPDX-License-Identifier: AGPL-3.0-or-later
import { renderNotification } from './templates.js';

const ctx = { orgLabel: 'Acme', baseUrl: 'https://a.example' };
const render = (payload: Record<string, unknown>) =>
  renderNotification('sign_in_address' as never, { kind: 'secret_expiry', alias: 'microsoft', host: '', turnedOff: false, ...payload }, ctx)!;

describe('client secret expiry mail', () => {
  it('says what stops and when, in the subject', () => {
    const r = render({ secretKind: 'signin', expiresOn: '2027-02-10', daysLeft: 30, step: 'first' });
    expect(r.subject).toBe('Sign-in with microsoft stops working on 2027-02-10 unless you replace its client secret');
    expect(r.text).toContain('30 days from now');
    expect(r.text).toContain('Certificates and secrets');
  });
  it('uses the singular for one day left', () => {
    expect(render({ secretKind: 'signin', expiresOn: '2027-02-10', daysLeft: 1, step: 'second' }).text).toContain('1 day from now');
  });
  it('says plainly when it has already ended', () => {
    const r = render({ secretKind: 'signin', expiresOn: '2027-02-10', daysLeft: -1, step: 'expired' });
    expect(r.subject).toBe('Sign-in with microsoft stopped working: its client secret ended on 2027-02-10');
  });
  it('names the provider check for the check secret', () => {
    const r = render({ secretKind: 'check', expiresOn: '2027-02-10', daysLeft: 7, step: 'second' });
    expect(r.subject).toBe('The provider check for microsoft stops working on 2027-02-10 unless you replace its client secret');
    expect(r.text).toContain('no longer cut off quickly');
  });
  it('escapes the method name in the html', () => {
    const r = render({ alias: '<b>x</b>', secretKind: 'signin', expiresOn: '2027-02-10', daysLeft: 7, step: 'second' });
    expect(r.html).not.toContain('<b>x</b>');
  });
});
