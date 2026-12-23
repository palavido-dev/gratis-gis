// SPDX-License-Identifier: AGPL-3.0-or-later
import { chromiumEndpoints } from './chromium-endpoints.js';

const LAUNCH = 'launch=%7B%22args%22%3A%5B%22--enable-unsafe-swiftshader%22%5D%7D';

describe('chromiumEndpoints', () => {
  it('adds the software WebGL flag to a Chromium service URL', () => {
    expect(chromiumEndpoints('ws://a:3000?token=x+y, ws://b:3000,wss://c/chromium')).toEqual([
      `ws://a:3000?token=x+y&${LAUNCH}`,
      `ws://b:3000?${LAUNCH}`,
      `wss://c/chromium?${LAUNCH}`,
    ]);
  });

  it('leaves a URL with its own launch value, and a DevTools URL, alone', () => {
    const urls = [`ws://a:3000?token=x&${LAUNCH}`, 'ws://127.0.0.1:9222/devtools/browser/abc'];
    expect(chromiumEndpoints(urls.join(','))).toEqual(urls);
  });

  it('is empty when unset', () => {
    expect(chromiumEndpoints('')).toEqual([]);
  });
});
