// SPDX-License-Identifier: AGPL-3.0-or-later
import { websocketOriginOk } from './ws-origin.js';

const req = (headers: Record<string, string>) => ({ headers });

describe('websocketOriginOk', () => {
  it('allows a call with no Origin', () => {
    expect(websocketOriginOk(req({ host: 'a.example' }), [])).toBe(true);
  });
  it('allows the page served from the same address', () => {
    expect(
      websocketOriginOk(req({ origin: 'https://demo.example', 'x-forwarded-host': 'demo.example' }), []),
    ).toBe(true);
    // The proxy forwards the name without a port; the page's origin has one.
    expect(
      websocketOriginOk(req({ origin: 'https://nas.tail1234.ts.net:8443', 'x-forwarded-host': 'nas.tail1234.ts.net' }), []),
    ).toBe(true);
  });
  it('cannot judge a request the proxy gave no forwarded host, so allows it', () => {
    expect(websocketOriginOk(req({ origin: 'https://demo.example', host: 'portal-api:4000' }), [])).toBe(true);
  });
  it('refuses a page on another site', () => {
    expect(
      websocketOriginOk(req({ origin: 'https://evil.example', 'x-forwarded-host': 'demo.example' }), []),
    ).toBe(false);
  });
  it('allows an origin the operator listed', () => {
    expect(
      websocketOriginOk(req({ origin: 'https://app.example', 'x-forwarded-host': 'api.example' }), ['https://app.example']),
    ).toBe(true);
  });
  it('refuses an unreadable Origin', () => {
    expect(websocketOriginOk(req({ origin: 'null', 'x-forwarded-host': 'a.example' }), [])).toBe(false);
  });
});
