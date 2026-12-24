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
    expect(websocketOriginOk(req({ origin: 'https://demo.example', host: 'demo.example' }), [])).toBe(true);
  });
  it('refuses a page on another site', () => {
    expect(
      websocketOriginOk(req({ origin: 'https://evil.example', 'x-forwarded-host': 'demo.example' }), []),
    ).toBe(false);
  });
  it('allows an origin the operator listed', () => {
    expect(
      websocketOriginOk(req({ origin: 'https://app.example', host: 'api.example' }), ['https://app.example']),
    ).toBe(true);
  });
  it('refuses an unreadable Origin', () => {
    expect(websocketOriginOk(req({ origin: 'null', host: 'a.example' }), [])).toBe(false);
  });
});
